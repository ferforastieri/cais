//! Atualização automática assinada com rollback.
//!
//! O processo HTTP roda como o usuário `cais` e não pode escrever em
//! `/usr/local/bin`. Por isso a checagem, o download e a troca do binário
//! acontecem no comando `cais update`, executado como root pelo
//! `cais-update.timer`. A interface apenas lê
//! `/var/lib/cais-update/state.json`; ela nunca baixa nem instala nada.
//!
//! O manifesto é JSON com dois campos: `payload` (coberto pela assinatura) e
//! `signature` (Ed25519 em hexadecimal). A assinatura vale sobre a
//! serialização compacta de `payload`, com os campos na ordem do struct. O
//! comando `cais update sign` produz exatamente esses bytes, e o comando
//! `cais update verify` confere o resultado com a chave pública embutida.

use std::{
    fmt, fs,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    os::fd::AsRawFd,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use rusqlite::{Connection, OpenFlags};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{cli::DEFAULT_BINARY, config::Config};

/// Versão do formato do manifesto aceito por este binário.
pub const UPDATE_SCHEMA: u32 = 1;
/// Nome do asset de manifesto publicado pela release.
pub const MANIFEST_FILE_NAME: &str = "update.json";
/// Base das releases usadas quando nenhuma URL é configurada.
pub const DEFAULT_MANIFEST_BASE: &str =
    "https://github.com/ferforastieri/cais/releases/latest/download";

/// Manifesto padrão da arquitetura deste binário.
pub fn default_manifest_url() -> String {
    format!(
        "{DEFAULT_MANIFEST_BASE}/update-{}.json",
        std::env::consts::ARCH
    )
}
/// Chave pública Ed25519 embutida. A privada fica fora do repositório.
pub const UPDATE_PUBLIC_KEY_HEX: &str =
    "cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399";
/// Teto do manifesto, antes de qualquer parse.
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
/// Teto do binário baixado (64 MiB).
pub const MAX_BINARY_BYTES: u64 = 64 * 1024 * 1024;
/// Maior versão aceita em manifesto e estado.
pub const MAX_VERSION_LEN: usize = 64;
/// Maior mensagem guardada em `last_error`.
pub const MAX_ERROR_CHARS: usize = 512;
/// Teto da resposta de saúde lida depois do restart.
pub const MAX_HEALTH_BYTES: usize = 8 * 1024;
/// Prazo de uma sonda de saúde.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(1);
/// Tempo máximo esperando o serviço voltar depois do restart.
pub const HEALTH_WAIT: Duration = Duration::from_secs(60);
/// Nova tentativa depois de uma falha de checagem/download.
pub const CHECK_RETRY: Duration = Duration::from_secs(15 * 60);
/// Prazo total de um download de binário; fica abaixo do TimeoutStartSec.
pub const DOWNLOAD_DEADLINE: Duration = Duration::from_secs(600);
/// O timer roda a cada 15 min; a checagem pode começar até um período antes
/// do vencimento para não escapar da janela de manutenção.
pub const SCHEDULE_TOLERANCE: Duration = Duration::from_secs(15 * 60);
/// Diretório root-only do estado e dos binários em trânsito. Fica fora do
/// `data_dir` (que é do usuário `cais`) para o root não seguir um symlink
/// plantado pelo serviço.
pub const STATE_DIR: &str = "/var/lib/cais-update";
/// Arquivo de estado lido pela interface.
pub const STATE_FILE_NAME: &str = "state.json";
/// Snapshot do SQLite tirado antes da troca do binário.
pub const DB_SNAPSHOT_FILE: &str = "cais.sqlite3.pre-update";

/// Caminho fixo do estado, fora do `data_dir`.
pub fn state_path() -> PathBuf {
    Path::new(STATE_DIR).join(STATE_FILE_NAME)
}

/// Snapshot consistente do SQLite feito antes da troca do binário.
#[derive(Debug, Clone)]
pub struct DatabaseSnapshot {
    pub path: PathBuf,
    pub original: PathBuf,
    pub uid: u32,
    pub gid: u32,
    pub mode: u32,
}

/// Copia o banco com `VACUUM INTO` para um arquivo root-only. Devolve `None`
/// quando o banco ainda não existe.
pub fn snapshot_database(
    config: &Config,
    state_dir: &Path,
) -> Result<Option<DatabaseSnapshot>, UpdateError> {
    let original = config.database_path();
    let metadata = match fs::metadata(&original) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(UpdateError::new(
                "snapshot_falhou",
                "o banco existe, mas não pôde ser lido para o snapshot",
            ));
        }
    };
    if !metadata.is_file() {
        return Err(UpdateError::new(
            "snapshot_falhou",
            "o banco não é um arquivo regular",
        ));
    }

    ensure_directory(state_dir)?;
    let path = state_dir.join(DB_SNAPSHOT_FILE);
    let _ = fs::remove_file(&path);

    let connection = Connection::open_with_flags(
        &original,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| {
        UpdateError::new(
            "snapshot_falhou",
            "não foi possível abrir o banco para snapshot",
        )
    })?;
    let escaped = path.display().to_string().replace('\'', "''");
    #[cfg(test)]
    let _umask_test_lock = UMASK_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _umask = UmaskGuard::new(0o077);
    connection
        .execute_batch(&format!("VACUUM INTO '{escaped}'"))
        .map_err(|_| {
            UpdateError::new(
                "snapshot_falhou",
                "não foi possível tirar snapshot consistente do banco",
            )
        })?;
    drop(connection);

    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
        .map_err(|_| UpdateError::new("snapshot_falhou", "não foi possível proteger o snapshot"))?;
    let snapshot_metadata = fs::metadata(&path)
        .map_err(|_| UpdateError::new("snapshot_falhou", "o snapshot do banco não foi criado"))?;
    if !snapshot_metadata.is_file() || snapshot_metadata.len() == 0 {
        return Err(UpdateError::new(
            "snapshot_falhou",
            "o snapshot do banco ficou vazio ou inválido",
        ));
    }
    // Um snapshot truncado não pode virar o banco restaurado.
    let snapshot_db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| UpdateError::new("snapshot_falhou", "snapshot ilegível"))?;
    let integrity: String = snapshot_db
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|_| UpdateError::new("snapshot_falhou", "snapshot sem integrity_check"))?;
    if integrity != "ok" {
        return Err(UpdateError::new(
            "snapshot_falhou",
            "o integrity_check do snapshot não passou",
        ));
    }
    drop(snapshot_db);

    Ok(Some(DatabaseSnapshot {
        path,
        original,
        uid: metadata.uid(),
        gid: metadata.gid(),
        mode: metadata.permissions().mode() & 0o777,
    }))
}

/// Cópia do snapshot já preparada e sincronizada no diretório do banco. A
/// cópia é feita antes de parar o serviço; o rollback só troca o arquivo.
#[derive(Debug)]
pub struct PreparedRestore {
    temp: PathBuf,
    original: PathBuf,
    uid: u32,
    gid: u32,
    mode: u32,
}

/// Copia o snapshot para um temporário root-only no diretório de staging,
/// com 0600, e faz fsync. O banco em uso não é tocado e a cópia não nasce no
/// `data_dir` do usuário `cais`.
pub fn prepare_restore(
    snapshot: &DatabaseSnapshot,
    staging_dir: &Path,
) -> Result<PreparedRestore, UpdateError> {
    ensure_directory(staging_dir)?;
    let metadata = fs::symlink_metadata(staging_dir)
        .map_err(|_| UpdateError::new("rollback_falhou", "staging de restauração indisponível"))?;
    if !metadata.is_dir() {
        return Err(UpdateError::new(
            "rollback_falhou",
            "staging de restauração não é um diretório",
        ));
    }
    fs::set_permissions(staging_dir, fs::Permissions::from_mode(0o700)).map_err(|_| {
        UpdateError::new(
            "rollback_falhou",
            "não foi possível proteger o staging de restauração",
        )
    })?;
    let temp = staging_dir.join(format!(
        "restore-{}.{}.tmp",
        std::process::id(),
        monotonic_nonce()
    ));

    let result = (|| -> io::Result<()> {
        let mut source = File::open(&snapshot.path)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&temp)?;
        io::copy(&mut source, &mut output)?;
        output.sync_all()?;
        if let Ok(directory) = File::open(staging_dir) {
            let _ = directory.sync_all();
        }
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }

    result.map_err(|_| {
        UpdateError::new(
            "rollback_falhou",
            "não foi possível preparar a cópia de restauração do banco",
        )
    })?;

    Ok(PreparedRestore {
        temp,
        original: snapshot.original.clone(),
        uid: snapshot.uid,
        gid: snapshot.gid,
        mode: snapshot.mode,
    })
}

impl PreparedRestore {
    pub fn cleanup(&self) {
        let _ = fs::remove_file(&self.temp);
    }

    pub fn keep(&self) -> bool {
        self.temp.is_file()
    }
}

/// Troca o banco pelo temporário já copiado. O chamador precisa ter parado o
/// serviço e confirmado que ele está inativo. WAL/SHM são movidos para o lado
/// antes do rename e removidos só depois do banco novo estar no lugar.
pub fn commit_restore(restore: &PreparedRestore) -> Result<(), UpdateError> {
    let parent = restore.original.parent().ok_or_else(|| {
        UpdateError::new("rollback_falhou", "banco sem diretório para restauração")
    })?;
    let metadata = fs::symlink_metadata(&restore.temp)
        .map_err(|_| UpdateError::new("rollback_falhou", "cópia de restauração ausente"))?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(UpdateError::new(
            "rollback_falhou",
            "cópia de restauração vazia ou inválida",
        ));
    }

    // WAL/SHM ficam ao lado do banco, não junto da cópia root-only.
    let nonce = monotonic_nonce();
    let mut aside: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["-wal", "-shm"] {
        let mut source = restore.original.as_os_str().to_os_string();
        source.push(suffix);
        let source = PathBuf::from(source);
        if source.exists() {
            let target = parent.join(format!(
                ".cais-db-aside-{}.{nonce}{suffix}",
                std::process::id()
            ));
            if fs::rename(&source, &target).is_err() {
                for (moved, original) in aside.iter().rev() {
                    let _ = fs::rename(moved, original);
                }
                return Err(UpdateError::new(
                    "rollback_falhou",
                    "não foi possível afastar o WAL antes de restaurar",
                ));
            }
            aside.push((source, target));
        }
    }

    let mut installed = fs::rename(&restore.temp, &restore.original).is_ok();
    if !installed {
        // Staging e data_dir podem estar em filesystems diferentes. A cópia
        // final nasce no data_dir só agora, com o serviço já parado.
        let temp = parent.join(format!(
            ".cais-db-restore-{}.{nonce}.tmp",
            std::process::id()
        ));
        let copied = copy_private_file(&restore.temp, &temp).and_then(|()| {
            fs::rename(&temp, &restore.original).inspect_err(|_| {
                let _ = fs::remove_file(&temp);
            })
        });
        if copied.is_ok() {
            let _ = fs::remove_file(&restore.temp);
            installed = true;
        }
    }

    if !installed {
        for (moved, original) in aside.iter().rev() {
            let _ = fs::rename(moved, original);
        }
        return Err(UpdateError::new(
            "rollback_falhou",
            "não foi possível trocar o banco pelo snapshot",
        ));
    }

    for (_, moved) in &aside {
        let _ = fs::remove_file(moved);
    }
    std::os::unix::fs::chown(&restore.original, Some(restore.uid), Some(restore.gid)).map_err(
        |_| {
            UpdateError::new(
                "rollback_falhou",
                "o banco foi restaurado, mas o dono não pôde ser devolvido ao serviço",
            )
        },
    )?;
    fs::set_permissions(&restore.original, fs::Permissions::from_mode(restore.mode)).map_err(
        |_| {
            UpdateError::new(
                "rollback_falhou",
                "o banco foi restaurado, mas o modo não pôde ser devolvido",
            )
        },
    )?;
    if let Ok(directory) = File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

fn copy_private_file(source: &Path, target: &Path) -> io::Result<()> {
    let mut input = File::open(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(target)?;
    io::copy(&mut input, &mut output)?;
    output.sync_all()?;
    Ok(())
}

/// Conveniência para testes e chamadas antigas: prepara e troca em seguida.
pub fn restore_database(
    snapshot: &DatabaseSnapshot,
    staging_dir: &Path,
) -> Result<(), UpdateError> {
    let prepared = prepare_restore(snapshot, staging_dir)?;
    commit_restore(&prepared)
}

struct UmaskGuard(libc::mode_t);

/// Serializa os testes que mudam o umask do processo com os que leem o modo
/// efetivo de um arquivo novo. Sem isso, um teste de snapshot pode deixar o
/// umask em 077 enquanto outro cria um upload e o modo observado diverge.
#[cfg(test)]
pub(crate) static UMASK_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl UmaskGuard {
    fn new(mask: libc::mode_t) -> Self {
        // SAFETY: umask é atômico e não acessa memória; o valor anterior é
        // restaurado no Drop, inclusive em erro.
        let previous = unsafe { libc::umask(mask) };
        Self(previous)
    }
}

impl Drop for UmaskGuard {
    fn drop(&mut self) {
        // SAFETY: restaura o valor capturado no construtor.
        unsafe {
            libc::umask(self.0);
        }
    }
}

/// Trava de instância única: timer e operador não podem aplicar ao mesmo tempo.
struct UpdateLock(File);

impl UpdateLock {
    fn acquire() -> Result<Self, UpdateError> {
        let file = OpenOptions::new()
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open("/run/cais-update.lock")
            .map_err(|_| UpdateError::state("não foi possível abrir a trava de atualização"))?;
        // SAFETY: o descritor pertence a `file` e continua aberto até o Drop.
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result != 0 {
            return Err(UpdateError::new(
                "em_andamento",
                "outra atualização já está em andamento",
            ));
        }
        Ok(Self(file))
    }
}

impl Drop for UpdateLock {
    fn drop(&mut self) {
        // SAFETY: o descritor ainda é válido enquanto `self.0` existe.
        unsafe {
            libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

/// Erro classificado da atualização. O código vira `last_status` na interface.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateError {
    pub code: &'static str,
    pub message: String,
}

impl UpdateError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn invalid_manifest(message: impl Into<String>) -> Self {
        Self::new("manifesto_invalido", message)
    }

    fn bad_signature() -> Self {
        Self::new(
            "assinatura_invalida",
            "a assinatura Ed25519 do manifesto não confere",
        )
    }

    fn bad_hash() -> Self {
        Self::new("hash_invalido", "o SHA-256 do binário não confere")
    }

    fn download(message: impl Into<String>) -> Self {
        Self::new("download_falhou", message)
    }

    fn no_release() -> Self {
        Self::new(
            "sem_release",
            "nenhuma release publicada no endereço configurado",
        )
    }

    fn apply(message: impl Into<String>) -> Self {
        Self::new("aplicacao_falhou", message)
    }

    pub(crate) fn state(message: impl Into<String>) -> Self {
        Self::new("estado_invalido", message)
    }
}

impl fmt::Display for UpdateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for UpdateError {}

/// Resultado de uma execução do verificador.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunOutcome {
    Disabled,
    OutsideWindow,
    NotDue,
    NoRelease,
    UpToDate,
    Available { version: String },
    Applied { version: String },
    RolledBack { version: String },
    RollbackFailed { version: String },
}

/// Opções do comando `cais update`.
#[derive(Debug, Clone, Copy, Default)]
pub struct RunOptions {
    /// Ignora intervalo e janela de manutenção. Só para operação e teste.
    pub force: bool,
    /// Só confere o manifesto e informa a versão; não baixa nem instala.
    pub check_only: bool,
}

/// Payload coberto pela assinatura.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestPayload {
    pub schema: u32,
    pub version: String,
    pub architecture: String,
    pub sha256: String,
    pub size: u64,
    pub url: String,
    pub published_at: String,
    #[serde(default)]
    pub notes_url: String,
}

/// Manifesto completo: payload assinado e assinatura destacada.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateManifest {
    pub payload: ManifestPayload,
    #[serde(default)]
    pub signature: String,
}

impl UpdateManifest {
    /// Bytes exatos cobertos pela assinatura.
    pub fn canonical_payload(&self) -> Result<Vec<u8>, UpdateError> {
        serde_json::to_vec(&self.payload)
            .map_err(|_| UpdateError::invalid_manifest("JSON inválido"))
    }

    /// Confere schema, versão, arquitetura, hash, tamanho e URL.
    pub fn validate(&self) -> Result<(), UpdateError> {
        let payload = &self.payload;

        if payload.schema != UPDATE_SCHEMA {
            return Err(UpdateError::invalid_manifest(format!(
                "schema {} não suportado; esperado {UPDATE_SCHEMA}",
                payload.schema
            )));
        }

        Version::parse(&payload.version)
            .map_err(|_| UpdateError::invalid_manifest("version não é semver válido"))?;
        if payload.version.len() > MAX_VERSION_LEN {
            return Err(UpdateError::invalid_manifest("version longa demais"));
        }

        if !matches!(payload.architecture.as_str(), "x86_64" | "aarch64") {
            return Err(UpdateError::new(
                "arquitetura_invalida",
                "arquitetura do manifesto não suportada",
            ));
        }

        if payload.sha256.len() != 64 || hex_decode(&payload.sha256).is_none() {
            return Err(UpdateError::invalid_manifest(
                "sha256 precisa ter 64 dígitos hexadecimais",
            ));
        }

        if payload.size == 0 || payload.size > MAX_BINARY_BYTES {
            return Err(UpdateError::invalid_manifest(format!(
                "size precisa ficar entre 1 e {MAX_BINARY_BYTES} bytes"
            )));
        }

        if !allowed_update_url(&payload.url) {
            return Err(UpdateError::invalid_manifest(
                "url do binário precisa usar https; http só é aceito em loopback de teste",
            ));
        }

        Ok(())
    }

    /// Valida os campos e a assinatura com a chave pública informada.
    ///
    /// A assinatura vem primeiro: um manifesto não assinado não deve conseguir
    /// gastar validação nem gravar campos crus no estado de erro.
    pub fn verify(&self, public_key_hex: &str) -> Result<(), UpdateError> {
        verify_signature(self, public_key_hex)?;
        self.validate()
    }

    /// Recusa manifesto de outra arquitetura antes de baixar o binário.
    pub fn ensure_current_architecture(&self) -> Result<(), UpdateError> {
        if self.payload.architecture != std::env::consts::ARCH {
            return Err(UpdateError::new(
                "arquitetura_invalida",
                format!(
                    "o manifesto é para {} e este binário é {}",
                    self.payload.architecture,
                    std::env::consts::ARCH
                ),
            ));
        }
        Ok(())
    }
}

/// Lê a chave pública em hexadecimal e verifica a assinatura do payload.
pub fn verify_signature(
    manifest: &UpdateManifest,
    public_key_hex: &str,
) -> Result<(), UpdateError> {
    let key_bytes = hex_decode(public_key_hex.trim())
        .filter(|bytes| bytes.len() == 32)
        .ok_or_else(|| UpdateError::invalid_manifest("chave pública inválida"))?;
    let key: [u8; 32] = key_bytes
        .try_into()
        .map_err(|_| UpdateError::invalid_manifest("chave pública inválida"))?;
    let verifying = VerifyingKey::from_bytes(&key)
        .map_err(|_| UpdateError::invalid_manifest("chave pública inválida"))?;

    let signature_bytes = hex_decode(manifest.signature.trim())
        .filter(|bytes| bytes.len() == 64)
        .ok_or_else(UpdateError::bad_signature)?;
    let signature =
        Signature::from_slice(&signature_bytes).map_err(|_| UpdateError::bad_signature())?;
    let payload = manifest.canonical_payload()?;

    verifying
        .verify_strict(&payload, &signature)
        .map_err(|_| UpdateError::bad_signature())
}

/// Assina o payload do manifesto com uma chave privada de 32 bytes.
///
/// A chave pode estar em arquivo binário de 32 bytes ou em arquivo texto com
/// 64 dígitos hexadecimais. Ela nunca é impressa.
pub fn sign_manifest(
    manifest: &mut UpdateManifest,
    key_path: &Path,
) -> Result<String, UpdateError> {
    if !manifest.signature.trim().is_empty() {
        return Err(UpdateError::invalid_manifest(
            "o manifesto já tem assinatura; remova o campo antes de assinar",
        ));
    }

    manifest.signature.clear();
    manifest.validate()?;

    let secret = read_signing_key(key_path)?;
    let signing = SigningKey::from_bytes(&secret);
    let signature = signing.sign(&manifest.canonical_payload()?);
    manifest.signature = hex_encode(&signature.to_bytes());

    Ok(hex_encode(signing.verifying_key().as_bytes()))
}

/// Gera um par Ed25519 novo. A privada vai para `out` com modo 0600; devolve a
/// pública em hexadecimal.
pub fn generate_keypair(out: &Path) -> Result<String, UpdateError> {
    let mut secret = [0u8; 32];
    File::open("/dev/urandom")
        .and_then(|mut source| source.read_exact(&mut secret))
        .map_err(|_| UpdateError::state("não foi possível ler entropia do sistema"))?;
    let signing = SigningKey::from_bytes(&secret);

    let parent = out
        .parent()
        .ok_or_else(|| UpdateError::state("caminho da chave sem diretório"))?;
    if !parent.is_dir() {
        return Err(UpdateError::state("o diretório da chave não existe"));
    }

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(out)
        .map_err(|_| UpdateError::state("não foi possível criar a chave; ela já existe?"))?;
    file.write_all(&secret)
        .and_then(|_| file.sync_all())
        .map_err(|_| UpdateError::state("não foi possível gravar a chave"))?;
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|_| UpdateError::state("não foi possível proteger a chave"))?;

    Ok(hex_encode(signing.verifying_key().as_bytes()))
}

fn read_signing_key(path: &Path) -> Result<[u8; 32], UpdateError> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|_| UpdateError::state("não foi possível abrir a chave privada"))?;
    let metadata = file
        .metadata()
        .map_err(|_| UpdateError::state("não foi possível ler a chave privada"))?;
    if !metadata.is_file() {
        return Err(UpdateError::state(
            "a chave privada não é um arquivo regular",
        ));
    }
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(UpdateError::state(
            "a chave privada precisa ter permissão 0600",
        ));
    }

    let mut raw = Vec::new();
    std::io::Read::by_ref(&mut file)
        .take(1024)
        .read_to_end(&mut raw)
        .map_err(|_| UpdateError::state("não foi possível ler a chave privada"))?;

    if raw.len() == 32 {
        return raw
            .try_into()
            .map_err(|_| UpdateError::state("chave privada inválida"));
    }

    let text = String::from_utf8_lossy(&raw);
    let trimmed = text.trim();
    if trimmed.len() == 64
        && let Some(bytes) = hex_decode(trimmed)
        && bytes.len() == 32
    {
        return bytes
            .try_into()
            .map_err(|_| UpdateError::state("chave privada inválida"));
    }

    Err(UpdateError::state(
        "chave privada precisa ter 32 bytes binários ou 64 dígitos hexadecimais",
    ))
}

/// Estado persistido pelo verificador e lido pela interface.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct UpdateState {
    pub schema: u32,
    pub last_check_ms: i64,
    pub last_attempt_ms: i64,
    pub last_apply_ms: i64,
    pub last_error_ms: i64,
    pub last_status: String,
    pub current_version: String,
    pub available_version: Option<String>,
    pub last_error: Option<String>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            schema: 1,
            last_check_ms: 0,
            last_attempt_ms: 0,
            last_apply_ms: 0,
            last_error_ms: 0,
            last_status: "never".to_string(),
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            available_version: None,
            last_error: None,
        }
    }
}

impl UpdateState {
    /// Lê o estado sem seguir symlink e com teto de tamanho.
    ///
    /// Estado inválido nunca desliga o updater: o arquivo é movido para
    /// `.corrupt-<nonce>` no mesmo diretório root-only e a leitura segue com o
    /// padrão. Um atacante sem a chave não consegue parar a atualização
    /// plantando um JSON enorme ou um symlink.
    pub fn read(path: &Path) -> Result<Self, UpdateError> {
        match Self::read_inner(path) {
            Ok(state) => Ok(state),
            Err(error) if error.code == "estado_invalido" => {
                quarantine_state(path);
                Ok(Self::default())
            }
            Err(error) => Err(error),
        }
    }

    fn read_inner(path: &Path) -> Result<Self, UpdateError> {
        let mut file = match OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(_) => return Err(UpdateError::state("estado de atualização ilegível")),
        };

        let metadata = file
            .metadata()
            .map_err(|_| UpdateError::state("estado de atualização ilegível"))?;
        if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
            return Err(UpdateError::state("estado de atualização ilegível"));
        }

        let mut raw = String::new();
        std::io::Read::by_ref(&mut file)
            .take(MAX_MANIFEST_BYTES + 1)
            .read_to_string(&mut raw)
            .map_err(|_| UpdateError::state("estado de atualização ilegível"))?;
        if raw.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(UpdateError::state("estado de atualização ilegível"));
        }

        serde_json::from_str(&raw).map_err(|_| UpdateError::state("estado de atualização ilegível"))
    }

    /// Grava o estado de forma atômica; o rename nunca segue symlink.
    pub fn write(path: &Path, state: &Self) -> Result<(), UpdateError> {
        let parent = path
            .parent()
            .ok_or_else(|| UpdateError::state("caminho do estado sem diretório"))?;
        ensure_directory(parent)?;

        let temp = parent.join(format!(
            ".state.{}.{}.tmp",
            std::process::id(),
            monotonic_nonce()
        ));
        let raw = serde_json::to_vec_pretty(state)
            .map_err(|_| UpdateError::state("não foi possível serializar o estado"))?;
        if raw.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(UpdateError::state("estado de atualização grande demais"));
        }

        let result = (|| -> io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o644)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&temp)?;
            file.write_all(&raw)?;
            file.sync_all()?;
            file.set_permissions(fs::Permissions::from_mode(0o644))?;
            drop(file);
            fs::rename(&temp, path)?;
            if let Ok(directory) = File::open(parent) {
                let _ = directory.sync_all();
            }
            Ok(())
        })();

        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }

        result.map_err(|_| UpdateError::state("não foi possível gravar o estado"))
    }
}

/// Lê o estado a partir da configuração.
pub fn read_state(path: &Path) -> Result<UpdateState, UpdateError> {
    UpdateState::read(path)
}

/// Executa uma checagem. Instala assim que encontra uma versão nova, sem
/// esperar horário fixo; uma janela configurada ainda pode restringir a aplicação.
pub fn run(config: &Config, options: RunOptions) -> Result<RunOutcome, UpdateError> {
    if !config.update_enabled {
        return Ok(RunOutcome::Disabled);
    }

    let _lock = UpdateLock::acquire()?;
    let state_dir = Path::new(STATE_DIR);
    ensure_directory(state_dir)?;
    cleanup_stale_staging(state_dir);
    cleanup_stale_restore_temps(state_dir, &config.data_dir);
    if let Some(bin_dir) = Path::new(DEFAULT_BINARY).parent() {
        cleanup_stale_binary_temps(bin_dir);
    }
    let state_dir_metadata = fs::symlink_metadata(state_dir)
        .map_err(|_| UpdateError::state("diretório de atualização indisponível"))?;
    if !state_dir_metadata.is_dir()
        || state_dir_metadata.uid() != 0
        || state_dir_metadata.permissions().mode() & 0o022 != 0
    {
        return Err(UpdateError::new(
            "diretorio_inseguro",
            "o diretório de atualização precisa ser do root e não gravável por grupo ou outros",
        ));
    }

    let now = crate::db::now_ms();
    let state_path = state_path();
    let mut state = UpdateState::read(&state_path)?;
    state.current_version = env!("CARGO_PKG_VERSION").to_string();

    // `--check` só valida o manifesto: não reinicia serviço nem respeita a
    // janela. A reconciliação de um apply interrompido fica para a execução
    // normal, dentro da janela configurada (ou com --force).
    if !options.check_only && !options.force {
        let window = MaintenanceWindow::parse(&config.update_maintenance_window)
            .map_err(UpdateError::invalid_manifest)?;
        if let Some(window) = window {
            let (hour, minute) = local_hour_minute();
            if !window.contains(hour, minute) {
                return Ok(RunOutcome::OutsideWindow);
            }
        }
    }

    if !options.check_only {
        // Reconcilia um update interrompido entre o rename e o restart: se o
        // serviço responde com versão diferente do binário em disco, reinicia.
        if let Some(running) = health_version(config.bind)
            && running != env!("CARGO_PKG_VERSION")
            && (restart_service().is_err()
                || !wait_health(config.bind, Some(env!("CARGO_PKG_VERSION"))))
        {
            let error = UpdateError::new(
                "reconciliacao_falhou",
                "o serviço ficou em uma versão diferente do binário em disco",
            );
            record_failure(&state_path, &mut state, now, &error);
            return Err(error);
        }
    }

    if !options.check_only
        && !options.force
        && !is_due(&state, now, config.update_check_interval_hours)
    {
        return Ok(RunOutcome::NotDue);
    }

    if !options.check_only
        && let Err(error) = ensure_apply_environment()
    {
        record_failure(&state_path, &mut state, now, &error);
        return Err(error);
    }

    let manifest = match fetch_manifest(&config.update_manifest_url) {
        Ok(manifest) => manifest,
        Err(error) if error.code == "sem_release" => {
            state.last_attempt_ms = now;
            state.last_check_ms = now;
            state.last_status = "sem_release".to_string();
            state.last_error = None;
            state.last_error_ms = 0;
            state.available_version = None;
            let _ = UpdateState::write(&state_path, &state);
            return Ok(RunOutcome::NoRelease);
        }
        Err(error) => {
            record_failure(&state_path, &mut state, now, &error);
            return Err(error);
        }
    };

    if let Err(error) = manifest.verify(UPDATE_PUBLIC_KEY_HEX) {
        record_failure(&state_path, &mut state, now, &error);
        return Err(error);
    }

    if let Err(error) = manifest.ensure_current_architecture() {
        record_failure(&state_path, &mut state, now, &error);
        return Err(error);
    }

    let current = current_version()?;
    let available = Version::parse(&manifest.payload.version)
        .map_err(|_| UpdateError::invalid_manifest("version não é semver válido"))?;

    state.last_attempt_ms = now;
    if available <= current {
        state.last_check_ms = now;
        state.last_status = "up_to_date".to_string();
        state.last_error = None;
        state.last_error_ms = 0;
        state.available_version = None;
        UpdateState::write(&state_path, &state)?;
        return Ok(RunOutcome::UpToDate);
    }

    state.available_version = Some(bounded_version(&available.to_string()));

    if options.check_only {
        state.last_check_ms = now;
        state.last_status = "update_available".to_string();
        state.last_error = None;
        state.last_error_ms = 0;
        UpdateState::write(&state_path, &state)?;
        return Ok(RunOutcome::Available {
            version: available.to_string(),
        });
    }

    let update_dir = Path::new(STATE_DIR);
    ensure_directory(update_dir)?;
    let staged = update_dir.join(format!("cais-{}", available));
    if let Err(error) = download_binary(&manifest, &staged) {
        record_failure(&state_path, &mut state, now, &error);
        return Err(error);
    }

    if let Err(error) = ensure_update_space(config) {
        let _ = fs::remove_file(&staged);
        record_failure(&state_path, &mut state, now, &error);
        return Err(error);
    }

    let snapshot = match snapshot_database(config, Path::new(STATE_DIR)) {
        Ok(snapshot) => snapshot,
        Err(error) => {
            let _ = fs::remove_file(&staged);
            record_failure(&state_path, &mut state, now, &error);
            return Err(error);
        }
    };
    let prepared = match snapshot.as_ref() {
        Some(snapshot) => match prepare_restore(snapshot, Path::new(STATE_DIR)) {
            Ok(prepared) => Some(prepared),
            Err(error) => {
                let _ = fs::remove_file(&staged);
                record_failure(&state_path, &mut state, now, &error);
                return Err(error);
            }
        },
        None => None,
    };

    let previous = PathBuf::from(format!("{DEFAULT_BINARY}.previous"));
    let rollback = || {
        let Some(prepared) = &prepared else {
            return Ok(());
        };
        // Se o serviço não parar, não toca no banco: fica para intervenção.
        stop_service()?;
        commit_restore(prepared).map_err(|error| error.message)
    };
    let apply = apply_staged(
        &staged,
        &manifest,
        Path::new(DEFAULT_BINARY),
        &previous,
        restart_service,
        |version| wait_health(config.bind, version),
        rollback,
    );

    let _ = fs::remove_file(&staged);

    match apply {
        Ok(ApplyOutcome::Applied { version }) => {
            state.last_check_ms = now;
            state.last_attempt_ms = now;
            state.last_apply_ms = now;
            state.last_status = "applied".to_string();
            state.current_version = version.clone();
            state.available_version = None;
            state.last_error = None;
            state.last_error_ms = 0;
            UpdateState::write(&state_path, &state)?;
            if let Some(snapshot) = &snapshot {
                let _ = fs::remove_file(&snapshot.path);
            }
            if let Some(prepared) = &prepared {
                prepared.cleanup();
            }
            Ok(RunOutcome::Applied { version })
        }
        Ok(ApplyOutcome::RolledBack { version, reason }) => {
            state.last_check_ms = now;
            state.last_attempt_ms = now;
            state.last_status = "rolled_back".to_string();
            state.current_version = env!("CARGO_PKG_VERSION").to_string();
            state.available_version = Some(bounded_version(&version));
            state.last_error = Some(sanitize_error(&reason));
            state.last_error_ms = now;
            UpdateState::write(&state_path, &state)?;
            if let Some(snapshot) = &snapshot {
                let _ = fs::remove_file(&snapshot.path);
            }
            if let Some(prepared) = &prepared {
                prepared.cleanup();
            }
            Ok(RunOutcome::RolledBack { version })
        }
        Ok(ApplyOutcome::RollbackFailed {
            version,
            reason,
            rollback_error,
        }) => {
            state.last_check_ms = now;
            state.last_attempt_ms = now;
            state.last_status = "rollback_failed".to_string();
            state.current_version = env!("CARGO_PKG_VERSION").to_string();
            state.available_version = Some(bounded_version(&version));
            state.last_error = Some(sanitize_error(&format!(
                "{reason}; rollback: {rollback_error}"
            )));
            state.last_error_ms = now;
            UpdateState::write(&state_path, &state)?;
            Ok(RunOutcome::RollbackFailed { version })
        }
        Err(error) => {
            record_failure(&state_path, &mut state, now, &error);
            if let Some(snapshot) = &snapshot {
                let _ = fs::remove_file(&snapshot.path);
            }
            if let Some(prepared) = &prepared {
                prepared.cleanup();
            }
            Err(error)
        }
    }
}

fn record_failure(path: &Path, state: &mut UpdateState, now: i64, error: &UpdateError) {
    state.last_attempt_ms = now;
    state.last_error_ms = now;
    state.last_status = error.code.to_string();
    state.last_error = Some(sanitize_error(&error.message));
    state.available_version = None;
    state.current_version = env!("CARGO_PKG_VERSION").to_string();
    let _ = UpdateState::write(path, state);
}

/// Espaço livre no filesystem do caminho, em bytes.
#[cfg(unix)]
fn available_bytes(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let raw = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `raw` é C string válida e `stats` é preenchido pela chamada.
    let mut stats = unsafe { std::mem::zeroed::<libc::statvfs>() };
    // SAFETY: o ponteiro aponta para memória válida durante a chamada.
    if unsafe { libc::statvfs(raw.as_ptr(), &mut stats) } != 0 {
        return None;
    }
    Some(stats.f_bavail.saturating_mul(stats.f_frsize.max(1)))
}

#[cfg(not(unix))]
fn available_bytes(_path: &Path) -> Option<u64> {
    None
}

/// Evita começar um apply que não caberia: snapshot + cópia preparada no
/// staging e uma cópia final no `data_dir` se os filesystems forem diferentes.
fn ensure_update_space(config: &Config) -> Result<(), UpdateError> {
    let database = config.database_path();
    let metadata = match fs::metadata(&database) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(UpdateError::new(
                "snapshot_falhou",
                "o banco existe, mas não pôde ser lido para checar espaço",
            ));
        }
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return Ok(());
    }

    let required = metadata.len().saturating_add(16 * 1024 * 1024);
    let state_free = available_bytes(Path::new(STATE_DIR)).ok_or_else(|| {
        UpdateError::new(
            "espaco_insuficiente",
            "não foi possível medir o espaço do diretório de atualização",
        )
    })?;
    if state_free < required.saturating_mul(2) {
        return Err(UpdateError::new(
            "espaco_insuficiente",
            "não há espaço no diretório de atualização para o snapshot e a cópia de rollback",
        ));
    }

    let data_parent = database.parent().unwrap_or(Path::new("."));
    let data_free = available_bytes(data_parent).ok_or_else(|| {
        UpdateError::new(
            "espaco_insuficiente",
            "não foi possível medir o espaço do data_dir",
        )
    })?;
    if data_free < required {
        return Err(UpdateError::new(
            "espaco_insuficiente",
            "não há espaço no data_dir para restaurar o banco em um rollback",
        ));
    }
    Ok(())
}

fn sanitize_error(message: &str) -> String {
    message
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_ERROR_CHARS)
        .collect()
}

fn bounded_version(version: &str) -> String {
    version.chars().take(MAX_VERSION_LEN).collect()
}

/// Remove temporários antigos do diretório root-only de atualização.
fn cleanup_stale_staging(directory: &Path) {
    let Ok(reader) = fs::read_dir(directory) else {
        return;
    };
    let now = SystemTime::now();
    for entry in reader.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.starts_with(".download.")
            || name.starts_with(".state.")
            || name.ends_with(".new"))
        {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let old = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > Duration::from_secs(60 * 60));
        if old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Remove cópias de restauração antigas no staging e no `data_dir`.
fn cleanup_stale_restore_temps(staging: &Path, data_dir: &Path) {
    let now = SystemTime::now();
    for directory in [staging, data_dir] {
        let Ok(reader) = fs::read_dir(directory) else {
            continue;
        };
        for entry in reader.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let candidate = (name.starts_with("restore-")
                || name.starts_with(".cais-db-restore-")
                || name.starts_with(".cais-db-aside-"))
                && (name.ends_with(".tmp") || name.contains("-wal") || name.contains("-shm"));
            if !candidate {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            let old = metadata
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age > Duration::from_secs(60 * 60));
            if old {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Remove temporários `.cais*.new` antigos deixados por um install matado.
fn cleanup_stale_binary_temps(directory: &Path) {
    let Ok(reader) = fs::read_dir(directory) else {
        return;
    };
    let now = SystemTime::now();
    for entry in reader.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(".cais") || !name.ends_with(".new") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let old = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > Duration::from_secs(60 * 60));
        if old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Move um estado ilegível para fora do caminho sem seguir symlink.
fn quarantine_state(path: &Path) {
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return;
    };
    let target = path.with_file_name(format!("{name}.corrupt-{}", monotonic_nonce()));
    if fs::rename(path, &target).is_ok() {
        tracing::warn!(
            arquivo = %target.display(),
            "estado de atualização inválido foi isolado"
        );
    }
}

/// Cria ou confere o diretório de estado sem seguir symlink.
fn ensure_directory(path: &Path) -> Result<(), UpdateError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(UpdateError::state(
                    "o diretório de atualização não é um diretório regular",
                ));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(|_| {
                UpdateError::state("não foi possível criar o diretório de atualização")
            })?;
            let metadata = fs::symlink_metadata(path).map_err(|_| {
                UpdateError::state("não foi possível conferir o diretório de atualização")
            })?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(UpdateError::state(
                    "o diretório de atualização não é um diretório regular",
                ));
            }
        }
        Err(_) => {
            return Err(UpdateError::state(
                "não foi possível conferir o diretório de atualização",
            ));
        }
    }

    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
        .map_err(|_| UpdateError::state("não foi possível proteger o diretório de atualização"))?;

    Ok(())
}

/// Verdadeiro quando já passou o intervalo desde a última tentativa, com
/// tolerância de um tick do timer. Intervalo zero confere a cada tick.
/// Falhas de checagem ou download tentam de novo em 15 minutos.
pub fn is_due(state: &UpdateState, now_ms: i64, interval_hours: u32) -> bool {
    if state.last_attempt_ms == 0 {
        return true;
    }

    if state.last_error_ms > state.last_check_ms {
        return now_ms.saturating_sub(state.last_error_ms) >= duration_ms(CHECK_RETRY);
    }

    if interval_hours == 0 {
        return true;
    }

    let interval = i64::from(interval_hours).saturating_mul(60 * 60 * 1000);
    let tolerance = duration_ms(SCHEDULE_TOLERANCE).min(interval / 10);
    now_ms.saturating_sub(state.last_attempt_ms) >= interval.saturating_sub(tolerance)
}

fn duration_ms(duration: Duration) -> i64 {
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

/// Janela de manutenção no horário local do servidor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MaintenanceWindow {
    start_minute: u16,
    end_minute: u16,
}

impl MaintenanceWindow {
    /// Aceita `HH:MM-HH:MM`, inclusive atravessando a meia-noite. Vazio
    /// significa qualquer horário; início igual ao fim significa o dia todo.
    pub fn parse(raw: &str) -> Result<Option<Self>, String> {
        let raw = raw.trim();
        if raw.is_empty() {
            return Ok(None);
        }

        let (start, end) = raw
            .split_once('-')
            .ok_or_else(|| "use o formato HH:MM-HH:MM".to_string())?;

        Ok(Some(Self {
            start_minute: parse_clock(start)?,
            end_minute: parse_clock(end)?,
        }))
    }

    pub fn contains(&self, hour: u8, minute: u8) -> bool {
        let now = u16::from(hour) * 60 + u16::from(minute);
        if self.start_minute == self.end_minute {
            return true;
        }
        if self.start_minute < self.end_minute {
            now >= self.start_minute && now < self.end_minute
        } else {
            now >= self.start_minute || now < self.end_minute
        }
    }
}

fn parse_clock(raw: &str) -> Result<u16, String> {
    let raw = raw.trim();
    let (hour, minute) = raw
        .split_once(':')
        .ok_or_else(|| format!("horário inválido: {raw}"))?;
    let hour: u8 = hour.parse().map_err(|_| format!("hora inválida: {raw}"))?;
    let minute: u8 = minute
        .parse()
        .map_err(|_| format!("minuto inválido: {raw}"))?;
    if hour > 23 || minute > 59 {
        return Err(format!("horário inválido: {raw}"));
    }
    Ok(u16::from(hour) * 60 + u16::from(minute))
}

/// Hora e minuto locais do processo. Em sistemas sem `localtime_r`, usa UTC.
pub fn local_hour_minute() -> (u8, u8) {
    #[cfg(unix)]
    {
        // SAFETY: `time` e `localtime_r` recebem ponteiros para dados locais
        // válidos; `tm` é zerado antes e só é lido depois do retorno não nulo.
        unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut tm: libc::tm = std::mem::zeroed();
            if libc::localtime_r(&now, &mut tm).is_null() {
                return (0, 0);
            }
            (tm.tm_hour.clamp(0, 23) as u8, tm.tm_min.clamp(0, 59) as u8)
        }
    }

    #[cfg(not(unix))]
    {
        let seconds = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let day = seconds % 86_400;
        ((day / 3_600) as u8, ((day % 3_600) / 60) as u8)
    }
}

/// Resultado da troca do binário.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyOutcome {
    Applied {
        version: String,
    },
    RolledBack {
        version: String,
        reason: String,
    },
    RollbackFailed {
        version: String,
        reason: String,
        rollback_error: String,
    },
}

/// Preserva o binário atual, instala o novo por rename atômico e confere a
/// saúde. Se o serviço não voltar, chama `prepare_rollback` (parar o serviço e
/// restaurar o banco), reinstala o anterior e confere de novo.
pub fn apply_staged<F, H, R>(
    staged: &Path,
    manifest: &UpdateManifest,
    bin_path: &Path,
    previous_path: &Path,
    mut restart: F,
    mut health: H,
    mut prepare_rollback: R,
) -> Result<ApplyOutcome, UpdateError>
where
    F: FnMut() -> Result<(), String>,
    H: FnMut(Option<&str>) -> bool,
    R: FnMut() -> Result<(), String>,
{
    verify_file_against_manifest(staged, manifest)?;

    if symlink_metadata_exists(bin_path) {
        atomic_install(bin_path, previous_path)
            .map_err(|_| UpdateError::apply("não foi possível preservar o binário anterior"))?;
    }

    atomic_install(staged, bin_path)
        .map_err(|_| UpdateError::apply("não foi possível instalar o binário novo"))?;

    let version = manifest.payload.version.clone();
    let reason = match restart() {
        Ok(()) => {
            if health(Some(&version)) {
                return Ok(ApplyOutcome::Applied { version });
            }
            "o serviço não respondeu ao health check".to_string()
        }
        Err(error) => format!("o serviço não reiniciou: {error}"),
    };

    let prepare_error = prepare_rollback().err();
    if !symlink_metadata_exists(previous_path) {
        let mut rollback_error = "não há binário anterior para restaurar".to_string();
        if let Some(error) = prepare_error {
            rollback_error = format!("rollback do banco: {error}; {rollback_error}");
        }
        return Ok(ApplyOutcome::RollbackFailed {
            version,
            reason,
            rollback_error,
        });
    }

    let installed = atomic_install(previous_path, bin_path);
    let restarted = if installed.is_ok() {
        restart()
    } else {
        Err("não foi possível restaurar o binário anterior".to_string())
    };
    let healthy = restarted.is_ok() && health(None);

    if healthy && prepare_error.is_none() {
        Ok(ApplyOutcome::RolledBack { version, reason })
    } else {
        let mut errors = Vec::new();
        if let Some(error) = prepare_error {
            errors.push(format!("rollback do banco: {error}"));
        }
        match (installed, restarted) {
            (Err(error), _) => errors.push(format!("restauração do binário falhou: {error}")),
            (_, Err(error)) => errors.push(error),
            (_, Ok(())) if !healthy => {
                errors.push("o serviço anterior não respondeu ao health check".to_string());
            }
            _ => {}
        }
        Ok(ApplyOutcome::RollbackFailed {
            version,
            reason,
            rollback_error: errors.join("; "),
        })
    }
}

/// Copia `source` para um temporário no diretório de `destination` e faz
/// rename atômico. A origem é aberta sem seguir symlink.
fn atomic_install(source: &Path, destination: &Path) -> io::Result<()> {
    let parent = destination
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "destino sem pai"))?;
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("cais");
    let temp = parent.join(format!(
        ".{name}.{}.{}.new",
        std::process::id(),
        monotonic_nonce()
    ));

    let result = (|| -> io::Result<()> {
        let mut source_file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(source)?;
        if !source_file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "origem não é arquivo regular",
            ));
        }

        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o755)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&temp)?;
        io::copy(&mut source_file, &mut output)?;
        output.set_permissions(fs::Permissions::from_mode(0o755))?;
        output.sync_all()?;
        drop(output);

        fs::rename(&temp, destination)?;
        if let Ok(directory) = File::open(parent) {
            let _ = directory.sync_all();
        }
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }

    result
}

fn symlink_metadata_exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Confere tamanho e SHA-256 do arquivo baixado contra o manifesto.
pub fn verify_file_against_manifest(
    path: &Path,
    manifest: &UpdateManifest,
) -> Result<(), UpdateError> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| UpdateError::apply("binário baixado não encontrado"))?;
    if !metadata.is_file() {
        return Err(UpdateError::apply("binário baixado não é arquivo regular"));
    }
    if metadata.len() != manifest.payload.size {
        return Err(UpdateError::bad_hash());
    }

    let actual =
        sha256_file(path).map_err(|_| UpdateError::apply("falha ao ler o binário baixado"))?;
    if !actual.eq_ignore_ascii_case(&manifest.payload.sha256) {
        return Err(UpdateError::bad_hash());
    }

    Ok(())
}

fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "não é arquivo regular",
        ));
    }

    let mut hasher = Sha256::new();
    io::copy(&mut file, &mut hasher)?;
    Ok(hex_encode(&hasher.finalize()))
}

fn ensure_apply_environment() -> Result<(), UpdateError> {
    if !crate::config::is_root() {
        return Err(UpdateError::new(
            "sem_permissao",
            "cais update precisa de root para trocar o binário e reiniciar o serviço",
        ));
    }

    if !systemd_available() {
        return Err(UpdateError::new(
            "sem_systemd",
            "systemd não está disponível para reiniciar o serviço com segurança",
        ));
    }

    let bin_dir = Path::new(DEFAULT_BINARY)
        .parent()
        .ok_or_else(|| UpdateError::apply("caminho do binário sem diretório"))?;
    let metadata = fs::symlink_metadata(bin_dir)
        .map_err(|_| UpdateError::apply("diretório do binário não existe"))?;
    if !metadata.is_dir() || metadata.uid() != 0 || metadata.permissions().mode() & 0o022 != 0 {
        return Err(UpdateError::new(
            "diretorio_inseguro",
            "o diretório do binário precisa ser do root e não gravável por grupo ou outros",
        ));
    }

    let state_dir = fs::symlink_metadata(Path::new(STATE_DIR))
        .map_err(|_| UpdateError::state("diretório de atualização indisponível"))?;
    if !state_dir.is_dir() || state_dir.uid() != 0 || state_dir.permissions().mode() & 0o022 != 0 {
        return Err(UpdateError::new(
            "diretorio_inseguro",
            "o diretório de atualização precisa ser do root e não gravável por grupo ou outros",
        ));
    }

    Ok(())
}

fn systemd_available() -> bool {
    Path::new("/run/systemd/system").is_dir()
        && Command::new("systemctl")
            .arg("--version")
            .output()
            .is_ok_and(|output| output.status.success())
}

fn restart_service() -> Result<(), String> {
    let status = Command::new("systemctl")
        .args(["restart", "cais"])
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("systemctl restart cais saiu com {status}"))
    }
}

fn stop_service() -> Result<(), String> {
    let status = Command::new("systemctl")
        .args(["stop", "cais"])
        .status()
        .map_err(|error| error.to_string())?;
    if !status.success() {
        return Err(format!("systemctl stop cais saiu com {status}"));
    }
    let active = Command::new("systemctl")
        .args(["show", "-p", "ActiveState", "--value", "cais"])
        .output()
        .map_err(|error| error.to_string())?;
    let active = String::from_utf8_lossy(&active.stdout);
    let active = active.trim();
    if matches!(active, "inactive" | "failed") {
        Ok(())
    } else {
        Err(format!("o serviço ainda está {active} depois do stop"))
    }
}

fn current_version() -> Result<Version, UpdateError> {
    Version::parse(env!("CARGO_PKG_VERSION"))
        .map_err(|_| UpdateError::invalid_manifest("versão compilada inválida"))
}

fn fetch_manifest(url: &str) -> Result<UpdateManifest, UpdateError> {
    if !allowed_update_url(url) {
        return Err(UpdateError::invalid_manifest(
            "update_manifest_url precisa usar https; http só é aceito em loopback",
        ));
    }

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(30))
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(10))
        .redirects(5)
        .build();

    let response = match agent.get(url).call() {
        Ok(response) => response,
        Err(ureq::Error::Status(404, _)) => return Err(UpdateError::no_release()),
        Err(ureq::Error::Status(status, _)) => {
            return Err(UpdateError::download(format!(
                "o manifesto respondeu HTTP {status}"
            )));
        }
        Err(ureq::Error::Transport(_)) => {
            return Err(UpdateError::download(
                "não foi possível consultar o manifesto (rede)",
            ));
        }
    };

    if response.status() != 200 {
        return Err(UpdateError::download(format!(
            "o manifesto respondeu HTTP {}",
            response.status()
        )));
    }
    if !allowed_update_url(response.get_url()) {
        return Err(UpdateError::download(
            "o manifesto foi redirecionado para um endereço não permitido",
        ));
    }

    let mut raw = Vec::new();
    response
        .into_reader()
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| UpdateError::download("falha ao ler o manifesto"))?;
    if raw.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(UpdateError::invalid_manifest("manifesto grande demais"));
    }

    serde_json::from_slice(&raw)
        .map_err(|_| UpdateError::invalid_manifest("manifesto não é JSON válido"))
}

fn download_binary(manifest: &UpdateManifest, destination: &Path) -> Result<(), UpdateError> {
    let payload = &manifest.payload;
    if !allowed_update_url(&payload.url) {
        return Err(UpdateError::invalid_manifest(
            "url do binário não permitida",
        ));
    }

    let agent = ureq::AgentBuilder::new()
        .timeout(DOWNLOAD_DEADLINE)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(30))
        .timeout_write(Duration::from_secs(10))
        .redirects(5)
        .build();

    let response = match agent.get(&payload.url).call() {
        Ok(response) => response,
        Err(ureq::Error::Status(status, _)) => {
            return Err(UpdateError::download(format!(
                "o binário respondeu HTTP {status}"
            )));
        }
        Err(ureq::Error::Transport(_)) => {
            return Err(UpdateError::download("não foi possível baixar o binário"));
        }
    };

    if response.status() != 200 {
        return Err(UpdateError::download(format!(
            "o binário respondeu HTTP {}",
            response.status()
        )));
    }
    if !allowed_update_url(response.get_url()) {
        return Err(UpdateError::download(
            "o binário foi redirecionado para um endereço não permitido",
        ));
    }
    if let Some(length) = response
        .header("Content-Length")
        .and_then(|raw| raw.parse::<u64>().ok())
        && length != payload.size
    {
        return Err(UpdateError::download(
            "Content-Length diferente do manifesto",
        ));
    }

    let parent = destination
        .parent()
        .ok_or_else(|| UpdateError::apply("destino do binário sem diretório"))?;
    let temp = parent.join(format!(
        ".download.{}.{}.tmp",
        std::process::id(),
        monotonic_nonce()
    ));

    let deadline = Instant::now() + DOWNLOAD_DEADLINE;
    let result = (|| -> Result<(), UpdateError> {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&temp)
            .map_err(|_| UpdateError::download("não foi possível criar o temporário"))?;

        let mut reader = response.into_reader();
        let mut hasher = Sha256::new();
        let mut total: u64 = 0;
        let mut buffer = [0u8; 64 * 1024];

        loop {
            if Instant::now() >= deadline {
                return Err(UpdateError::download("o download passou do prazo total"));
            }
            let read = reader
                .read(&mut buffer)
                .map_err(|_| UpdateError::download("falha de rede durante o download"))?;
            if read == 0 {
                break;
            }
            total = total.saturating_add(read as u64);
            if total > payload.size || total > MAX_BINARY_BYTES {
                return Err(UpdateError::download("o binário é maior que o manifesto"));
            }
            hasher.update(&buffer[..read]);
            output
                .write_all(&buffer[..read])
                .map_err(|_| UpdateError::download("não foi possível gravar o binário"))?;
        }

        output
            .sync_all()
            .map_err(|_| UpdateError::download("não foi possível sincronizar o binário"))?;
        output
            .set_permissions(fs::Permissions::from_mode(0o700))
            .map_err(|_| UpdateError::download("não foi possível proteger o binário"))?;

        if total != payload.size {
            return Err(UpdateError::bad_hash());
        }
        let actual = hex_encode(&hasher.finalize());
        if !actual.eq_ignore_ascii_case(&payload.sha256) {
            return Err(UpdateError::bad_hash());
        }

        Ok(())
    })();

    if result.is_ok() {
        fs::rename(&temp, destination)
            .map_err(|_| UpdateError::download("não foi possível fixar o binário baixado"))?;
    } else {
        let _ = fs::remove_file(&temp);
    }

    result
}

/// Sonda `/health` no endereço local do serviço. Se `expected_version` existir,
/// confere também a versão para não aceitar o processo antigo voltando.
pub fn probe_health(bind: SocketAddr, expected_version: Option<&str>) -> bool {
    let Some(parsed) = health_info(bind) else {
        return false;
    };
    if let Some(expected) = expected_version
        && parsed.get("version").and_then(Value::as_str) != Some(expected)
    {
        return false;
    }
    true
}

/// Lê `/health` e devolve o JSON quando o status é `ok`.
pub fn health_info(bind: SocketAddr) -> Option<serde_json::Value> {
    let address = probe_address(bind);
    let agent = ureq::AgentBuilder::new().timeout(HEALTH_TIMEOUT).build();
    let url = format!("http://{address}/health");
    let response = agent.get(&url).call().ok()?;
    if response.status() != 200 {
        return None;
    }

    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_HEALTH_BYTES as u64 + 1)
        .read_to_string(&mut body)
        .ok()?;
    if body.len() > MAX_HEALTH_BYTES {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(&body).ok()?;
    if parsed.get("status").and_then(Value::as_str) != Some("ok") {
        return None;
    }
    Some(parsed)
}

pub fn health_version(bind: SocketAddr) -> Option<String> {
    health_info(bind)?
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn wait_health(bind: SocketAddr, expected_version: Option<&str>) -> bool {
    let deadline = Instant::now() + HEALTH_WAIT;
    loop {
        if probe_health(bind, expected_version) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn probe_address(bind: SocketAddr) -> SocketAddr {
    if !bind.ip().is_unspecified() {
        return bind;
    }

    match bind {
        SocketAddr::V4(_) => SocketAddr::new(Ipv4Addr::LOCALHOST.into(), bind.port()),
        SocketAddr::V6(_) => SocketAddr::new(Ipv6Addr::LOCALHOST.into(), bind.port()),
    }
}

/// Aceita `https://` em qualquer host e `http://` apenas em loopback, para
/// desenvolvimento e teste. Nunca aceita `file://` nem userinfo.
pub fn allowed_update_url(raw: &str) -> bool {
    let raw = raw.trim();
    if raw.is_empty() || raw.chars().any(char::is_whitespace) {
        return false;
    }

    if let Some(rest) = raw.strip_prefix("https://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        return !authority.is_empty() && !authority.contains('@');
    }

    if let Some(rest) = raw.strip_prefix("http://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        if authority.is_empty() || authority.contains('@') {
            return false;
        }
        let host = match authority.rsplit_once(':') {
            Some((host, port)) if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
                host
            }
            _ => authority,
        };
        return matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    }

    false
}

fn monotonic_nonce() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(encoded, "{byte:02x}");
    }
    encoded
}

fn hex_decode(raw: &str) -> Option<Vec<u8>> {
    if !raw.len().is_multiple_of(2) {
        return None;
    }

    let (pairs, _) = raw.as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map(|pair| Some((hex_value(pair[0])? << 4) | hex_value(pair[1])?))
        .collect()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::{net::TcpListener, thread};

    use super::*;
    use tempfile::tempdir;

    const TEST_KEY: [u8; 32] = [7u8; 32];
    const TEST_SHA: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    fn test_public_key() -> String {
        hex_encode(SigningKey::from_bytes(&TEST_KEY).verifying_key().as_bytes())
    }

    fn payload(sha256: &str, size: u64) -> ManifestPayload {
        ManifestPayload {
            schema: UPDATE_SCHEMA,
            version: "0.2.0".to_string(),
            architecture: std::env::consts::ARCH.to_string(),
            sha256: sha256.to_string(),
            size,
            url: "https://example.com/cais".to_string(),
            published_at: "2026-12-10T22:00:00Z".to_string(),
            notes_url: String::new(),
        }
    }

    fn signed_manifest(sha256: &str, size: u64) -> UpdateManifest {
        let mut manifest = UpdateManifest {
            payload: payload(sha256, size),
            signature: String::new(),
        };
        let signing = SigningKey::from_bytes(&TEST_KEY);
        manifest.signature = hex_encode(
            &signing
                .sign(&manifest.canonical_payload().expect("payload canônico"))
                .to_bytes(),
        );
        manifest
    }

    fn write_manifest(path: &Path, manifest: &UpdateManifest) {
        fs::write(path, serde_json::to_vec_pretty(manifest).expect("JSON")).expect("manifesto");
    }

    fn write_private_key(path: &Path, bytes: &[u8]) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, bytes).expect("chave");
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).expect("modo 0600");
    }

    #[test]
    fn manifest_roundtrip_signs_and_verifies() {
        let manifest = signed_manifest(TEST_SHA, 5);
        manifest
            .verify(&test_public_key())
            .expect("assinatura válida");
    }

    #[test]
    fn manifest_rejects_wrong_signature_and_tampering() {
        let mut manifest = signed_manifest(TEST_SHA, 5);
        manifest.signature = "00".repeat(64);
        assert_eq!(
            manifest.verify(&test_public_key()).unwrap_err().code,
            "assinatura_invalida"
        );

        let mut tampered = signed_manifest(TEST_SHA, 5);
        tampered.payload.version = "9.9.9".to_string();
        assert_eq!(
            tampered.verify(&test_public_key()).unwrap_err().code,
            "assinatura_invalida"
        );
    }

    #[test]
    fn signing_accepts_other_supported_architecture_but_updater_rejects() {
        let mut manifest = signed_manifest(TEST_SHA, 5);
        manifest.payload.architecture = if std::env::consts::ARCH == "x86_64" {
            "aarch64".to_string()
        } else {
            "x86_64".to_string()
        };

        manifest
            .validate()
            .expect("a release pode assinar outra arquitetura suportada");
        assert_eq!(
            manifest.ensure_current_architecture().unwrap_err().code,
            "arquitetura_invalida"
        );
    }

    #[test]
    fn invalid_manifest_fields_are_rejected() {
        let mut schema = signed_manifest(TEST_SHA, 5);
        schema.payload.schema = 2;
        assert_eq!(schema.validate().unwrap_err().code, "manifesto_invalido");

        let mut architecture = signed_manifest(TEST_SHA, 5);
        architecture.payload.architecture = "mips".to_string();
        assert_eq!(
            architecture.validate().unwrap_err().code,
            "arquitetura_invalida"
        );

        let hash = signed_manifest("abc", 5);
        assert_eq!(hash.validate().unwrap_err().code, "manifesto_invalido");

        let size = signed_manifest(TEST_SHA, 0);
        assert_eq!(size.validate().unwrap_err().code, "manifesto_invalido");
    }

    #[test]
    fn unsigned_manifest_with_huge_architecture_fails_generically() {
        let mut manifest = signed_manifest(TEST_SHA, 5);
        manifest.payload.architecture = "x".repeat(60_000);
        manifest.signature = "00".repeat(64);

        let error = manifest.verify(&test_public_key()).unwrap_err();
        assert_eq!(error.code, "assinatura_invalida");
        assert!(
            error.message.len() < 200,
            "erro não pode carregar o payload"
        );
    }

    #[test]
    fn signed_manifest_with_unknown_architecture_does_not_echo_it() {
        let mut manifest = signed_manifest(TEST_SHA, 5);
        manifest.payload.architecture = "x".repeat(60_000);
        let signing = SigningKey::from_bytes(&TEST_KEY);
        manifest.signature = hex_encode(
            &signing
                .sign(&manifest.canonical_payload().expect("payload"))
                .to_bytes(),
        );

        let error = manifest.verify(&test_public_key()).unwrap_err();
        assert_eq!(error.code, "arquitetura_invalida");
        assert!(!error.message.contains("xxxx"));
        assert!(error.message.len() < 200);
    }

    #[test]
    fn last_error_is_bounded_in_state() {
        let dir = tempdir().expect("temp");
        let path = dir.path().join("state.json");
        let mut state = UpdateState::default();
        let huge = format!("erro {}", "x".repeat(100_000));
        record_failure(
            &path,
            &mut state,
            10,
            &UpdateError::new("check_failed", huge),
        );

        let read = UpdateState::read(&path).expect("estado");
        let message = read.last_error.expect("erro");
        assert!(message.chars().count() <= MAX_ERROR_CHARS);
        assert!(!message.contains('\n'));
    }

    #[test]
    fn manifest_rejects_unknown_fields() {
        let raw = format!(
            r#"{{"payload":{{"schema":1,"version":"0.2.0","architecture":"{}","sha256":"{}","size":5,"url":"https://example.com/cais","published_at":"2026-12-10T22:00:00Z","notes_url":"","extra":true}},"signature":""}}"#,
            std::env::consts::ARCH,
            TEST_SHA
        );
        assert!(serde_json::from_str::<UpdateManifest>(&raw).is_err());
    }

    #[test]
    fn tampered_staged_file_is_rejected_before_swap() {
        let dir = tempdir().expect("temp");
        let staged = dir.path().join("staged");
        fs::write(&staged, b"hello").expect("staged");
        let manifest = signed_manifest(TEST_SHA, 6);

        let error = verify_file_against_manifest(&staged, &manifest).unwrap_err();
        assert_eq!(error.code, "hash_invalido");
    }

    #[test]
    fn apply_preserves_previous_and_swaps_atomically() {
        let dir = tempdir().expect("temp");
        let staged = dir.path().join("staged");
        let bin = dir.path().join("cais");
        let previous = dir.path().join("cais.previous");

        fs::write(&staged, b"hello").expect("staged");
        fs::write(&bin, b"old").expect("bin");
        let manifest = signed_manifest(TEST_SHA, 5);

        let mut restarts = 0;
        let outcome = apply_staged(
            &staged,
            &manifest,
            &bin,
            &previous,
            || {
                restarts += 1;
                Ok(())
            },
            |version| version == Some("0.2.0"),
            || Ok(()),
        )
        .expect("aplicação");

        assert_eq!(
            outcome,
            ApplyOutcome::Applied {
                version: "0.2.0".to_string()
            }
        );
        assert_eq!(restarts, 1);
        assert_eq!(fs::read(&bin).expect("bin novo"), b"hello");
        assert_eq!(fs::read(&previous).expect("anterior"), b"old");
    }

    #[test]
    fn apply_rolls_back_when_health_fails() {
        let dir = tempdir().expect("temp");
        let staged = dir.path().join("staged");
        let bin = dir.path().join("cais");
        let previous = dir.path().join("cais.previous");

        fs::write(&staged, b"hello").expect("staged");
        fs::write(&bin, b"old").expect("bin");
        let manifest = signed_manifest(TEST_SHA, 5);

        let mut restarts = 0;
        let mut probes = 0;
        let outcome = apply_staged(
            &staged,
            &manifest,
            &bin,
            &previous,
            || {
                restarts += 1;
                Ok(())
            },
            |_| {
                probes += 1;
                probes > 1
            },
            || Ok(()),
        )
        .expect("aplicação");

        assert_eq!(
            outcome,
            ApplyOutcome::RolledBack {
                version: "0.2.0".to_string(),
                reason: "o serviço não respondeu ao health check".to_string()
            }
        );
        assert_eq!(restarts, 2);
        assert_eq!(fs::read(&bin).expect("bin antigo"), b"old");
        assert_eq!(fs::read(&previous).expect("anterior"), b"old");
    }

    #[test]
    fn apply_reports_rollback_failure_without_previous_binary() {
        let dir = tempdir().expect("temp");
        let staged = dir.path().join("staged");
        let bin = dir.path().join("cais");
        let previous = dir.path().join("cais.previous");

        fs::write(&staged, b"hello").expect("staged");
        let manifest = signed_manifest(TEST_SHA, 5);

        let outcome = apply_staged(
            &staged,
            &manifest,
            &bin,
            &previous,
            || Ok(()),
            |_| false,
            || Ok(()),
        )
        .expect("aplicação");

        assert!(matches!(outcome, ApplyOutcome::RollbackFailed { .. }));
        assert_eq!(fs::read(&bin).expect("bin novo"), b"hello");
    }

    #[test]
    fn database_snapshot_restores_the_pre_update_state() {
        let dir = tempdir().expect("temp");
        let config = Config {
            data_dir: dir.path().to_path_buf(),
            ..Config::default()
        };
        let database = config.database_path();
        {
            let connection = crate::db::open(&database).expect("banco");
            connection
                .execute_batch(
                    "CREATE TABLE marcador (valor TEXT); INSERT INTO marcador VALUES ('antes');",
                )
                .expect("dados");
        }

        let staging = dir.path().join("staging");
        fs::create_dir(&staging).expect("staging");
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o700)).expect("modo staging");
        let snapshot = snapshot_database(&config, dir.path())
            .expect("snapshot")
            .expect("banco existia");
        assert_eq!(
            fs::metadata(&snapshot.path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        {
            let connection = rusqlite::Connection::open(&database).expect("banco");
            connection
                .execute_batch("DROP TABLE marcador; CREATE TABLE depois (valor TEXT);")
                .expect("migração simulada");
        }

        restore_database(&snapshot, &staging).expect("restaura");
        let connection = rusqlite::Connection::open(&database).expect("banco");
        let value: String = connection
            .query_row("SELECT valor FROM marcador", [], |row| row.get(0))
            .expect("marcador restaurado");
        assert_eq!(value, "antes");
        let depois: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'depois'",
                [],
                |row| row.get(0),
            )
            .expect("sem tabela nova");
        assert_eq!(depois, 0);
    }

    #[test]
    fn unreadable_database_is_a_snapshot_failure_not_missing() {
        let dir = tempdir().expect("temp");
        let data_dir = dir.path().join("dados");
        fs::create_dir(&data_dir).expect("data_dir");
        let config = Config {
            data_dir: data_dir.clone(),
            ..Config::default()
        };
        let database = config.database_path();
        drop(crate::db::open(&database).expect("banco"));
        fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o000)).expect("fecha dados");

        let result = snapshot_database(&config, dir.path());

        fs::set_permissions(&data_dir, fs::Permissions::from_mode(0o700)).expect("reabre dados");
        let error = result.expect_err("EACCES não pode virar banco ausente");
        assert_eq!(error.code, "snapshot_falhou");
    }

    #[test]
    fn restore_reports_chown_failure_as_rollback_failure() {
        if crate::config::is_root() {
            return;
        }
        let dir = tempdir().expect("temp");
        let config = Config {
            data_dir: dir.path().to_path_buf(),
            ..Config::default()
        };
        let database = config.database_path();
        drop(crate::db::open(&database).expect("banco"));
        let staging = dir.path().join("staging");
        fs::create_dir(&staging).expect("staging");
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o700)).expect("modo staging");
        let mut snapshot = snapshot_database(&config, dir.path())
            .expect("snapshot")
            .expect("banco");
        snapshot.uid = 0;
        let prepared = prepare_restore(&snapshot, &staging).expect("cópia");
        let error = commit_restore(&prepared).expect_err("chown inválido precisa falhar");
        assert_eq!(error.code, "rollback_falhou");
    }

    #[test]
    fn failed_prepared_restore_keeps_the_current_database() {
        let dir = tempdir().expect("temp");
        let config = Config {
            data_dir: dir.path().to_path_buf(),
            ..Config::default()
        };
        let database = config.database_path();
        {
            let connection = crate::db::open(&database).expect("banco");
            connection
                .execute_batch("CREATE TABLE marcador (valor TEXT);")
                .expect("schema");
        }
        let staging = dir.path().join("staging");
        fs::create_dir(&staging).expect("staging");
        fs::set_permissions(&staging, fs::Permissions::from_mode(0o700)).expect("modo staging");
        let snapshot = snapshot_database(&config, dir.path())
            .expect("snapshot")
            .expect("banco");
        let prepared = prepare_restore(&snapshot, &staging).expect("cópia");
        fs::remove_file(&prepared.temp).expect("remove cópia");
        assert!(commit_restore(&prepared).is_err());
        assert!(database.is_file());
        let connection = rusqlite::Connection::open(&database).expect("banco atual");
        let exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'marcador'",
                [],
                |row| row.get(0),
            )
            .expect("schema atual");
        assert_eq!(exists, 1);
    }

    #[test]
    fn rollback_hook_failure_is_reported_as_partial_rollback() {
        let dir = tempdir().expect("temp");
        let staged = dir.path().join("staged");
        let bin = dir.path().join("cais");
        let previous = dir.path().join("cais.previous");
        fs::write(&staged, b"hello").expect("staged");
        fs::write(&bin, b"old").expect("bin");
        let manifest = signed_manifest(TEST_SHA, 5);

        let outcome = apply_staged(
            &staged,
            &manifest,
            &bin,
            &previous,
            || Ok(()),
            |_| false,
            || Err("banco indisponível".to_string()),
        )
        .expect("aplicação");

        match outcome {
            ApplyOutcome::RollbackFailed { rollback_error, .. } => {
                assert!(rollback_error.contains("banco indisponível"));
            }
            other => panic!("esperava rollback parcial: {other:?}"),
        }
    }

    #[test]
    fn maintenance_window_parses_and_wraps_midnight() {
        let daytime = MaintenanceWindow::parse("03:00-05:00")
            .expect("janela")
            .expect("alguma");
        assert!(daytime.contains(3, 0));
        assert!(daytime.contains(4, 59));
        assert!(!daytime.contains(5, 0));
        assert!(!daytime.contains(2, 59));

        let overnight = MaintenanceWindow::parse("23:00-01:00")
            .expect("janela")
            .expect("alguma");
        assert!(overnight.contains(23, 0));
        assert!(overnight.contains(0, 59));
        assert!(!overnight.contains(1, 0));

        let all_day = MaintenanceWindow::parse("00:00-00:00")
            .expect("janela")
            .expect("alguma");
        assert!(all_day.contains(12, 30));

        assert!(MaintenanceWindow::parse("").expect("vazio").is_none());
        assert!(MaintenanceWindow::parse("25:00-26:00").is_err());
        assert!(MaintenanceWindow::parse("03:00").is_err());
    }

    #[test]
    fn due_logic_respects_interval_and_failure_retry() {
        let mut state = UpdateState::default();
        assert!(is_due(&state, 1_000, 24));

        state.last_attempt_ms = 1_000;
        state.last_check_ms = 1_000;
        let interval = 24 * 60 * 60 * 1000;
        let tolerance = duration_ms(SCHEDULE_TOLERANCE);
        assert!(!is_due(&state, 1_000 + 60_000, 24));
        assert!(is_due(&state, 1_000 + 60_000, 0));
        assert!(!is_due(&state, 1_000 + interval - tolerance - 1, 24));
        assert!(is_due(&state, 1_000 + interval - tolerance, 24));
        assert!(is_due(&state, 1_000 + interval, 24));

        state.last_check_ms = 0;
        state.last_error_ms = 1_000;
        state.last_status = "check_failed".to_string();
        assert!(!is_due(&state, 1_000 + 60_000, 24));
        assert!(is_due(&state, 1_000 + 15 * 60 * 1000, 24));
    }

    #[test]
    fn state_roundtrip_and_symlink_are_safe() {
        let dir = tempdir().expect("temp");
        let path = dir.path().join("update").join(STATE_FILE_NAME);
        let state = UpdateState {
            last_status: "rolled_back".to_string(),
            available_version: Some("0.2.0".to_string()),
            ..UpdateState::default()
        };

        UpdateState::write(&path, &state).expect("grava");
        let read = UpdateState::read(&path).expect("lê");
        assert_eq!(read.last_status, "rolled_back");
        assert_eq!(read.available_version.as_deref(), Some("0.2.0"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let target = dir.path().join("target.json");
            fs::write(&target, b"{}").expect("target");
            let link = dir.path().join("update").join("link.json");
            symlink(&target, &link).expect("symlink");
            let read = UpdateState::read(&link).expect("default");
            assert_eq!(read.last_status, "never");
            assert!(!link.exists(), "o symlink inválido foi isolado");
            assert!(
                fs::read_dir(dir.path().join("update"))
                    .expect("diretório")
                    .flatten()
                    .any(|entry| entry.file_name().to_string_lossy().contains(".corrupt-")),
                "o estado inválido foi movido para .corrupt"
            );
        }

        let corrupt = dir.path().join("update").join("corrupt.json");
        fs::write(&corrupt, b"{invalido").expect("json inválido");
        let read = UpdateState::read(&corrupt).expect("default");
        assert_eq!(read.last_status, "never");
        assert!(!corrupt.exists());

        assert_eq!(
            fs::metadata(&path).expect("metadata").permissions().mode() & 0o777,
            0o644
        );
    }

    #[test]
    fn allowed_urls_are_strict_except_loopback_http() {
        for url in [
            "https://example.com/update.json",
            "https://github.com/ferforastieri/cais/releases/download/v1/update.json",
            "http://127.0.0.1:8080/update.json",
            "http://localhost:8080/update.json",
            "http://[::1]:8080/update.json",
        ] {
            assert!(allowed_update_url(url), "{url} deveria ser aceita");
        }

        for url in [
            "http://example.com/update.json",
            "http://127.0.0.1.evil.com/update.json",
            "file:///etc/passwd",
            "https://user@example.com/update.json",
            "https://",
            "",
        ] {
            assert!(!allowed_update_url(url), "{url} deveria ser recusada");
        }
    }

    #[test]
    fn signature_key_file_accepts_raw_and_hex() {
        let dir = tempdir().expect("temp");
        let raw_path = dir.path().join("raw.key");
        write_private_key(&raw_path, &TEST_KEY);
        assert_eq!(read_signing_key(&raw_path).expect("raw key"), TEST_KEY);

        let hex_path = dir.path().join("hex.key");
        write_private_key(&hex_path, hex_encode(&TEST_KEY).as_bytes());
        assert_eq!(read_signing_key(&hex_path).expect("hex key"), TEST_KEY);
    }

    fn serve_once(body: &'static [u8]) -> (SocketAddr, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(body);
            }
        });
        (address, handle)
    }

    #[test]
    fn health_probe_checks_status_and_version() {
        let (address, handle) = serve_once(br#"{"status":"ok","version":"0.2.0"}"#);
        assert!(probe_health(address, Some("0.2.0")));
        handle.join().expect("thread");

        let (address, handle) = serve_once(br#"{"status":"ok","version":"0.1.1"}"#);
        assert!(!probe_health(address, Some("0.2.0")));
        handle.join().expect("thread");

        let (address, handle) = serve_once(br#"{"status":"degraded"}"#);
        assert!(!probe_health(address, None));
        handle.join().expect("thread");
    }

    #[test]
    fn download_validates_hash_and_size() {
        let (address, handle) = serve_once(b"hello");
        let manifest = signed_manifest(TEST_SHA, 5);
        let mut manifest = manifest;
        manifest.payload.url = format!("http://{address}/cais");
        let dir = tempdir().expect("temp");
        let destination = dir.path().join("cais");

        download_binary(&manifest, &destination).expect("download válido");
        assert_eq!(fs::read(&destination).expect("arquivo"), b"hello");
        handle.join().expect("thread");

        let (address, handle) = serve_once(b"hello");
        let mut wrong = manifest.clone();
        wrong.payload.url = format!("http://{address}/cais");
        wrong.payload.sha256 = "00".repeat(32);
        let destination = dir.path().join("cais-errado");
        assert_eq!(
            download_binary(&wrong, &destination).unwrap_err().code,
            "hash_invalido"
        );
        assert!(!destination.exists());
        handle.join().expect("thread");
    }

    #[test]
    fn health_probe_rejects_an_oversized_response() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 99999\r\n\r\n");
                let _ = stream.write_all(&vec![b'x'; MAX_HEALTH_BYTES + 1]);
            }
        });
        assert!(!probe_health(address, None));
        handle.join().expect("thread");
    }

    #[test]
    fn keypair_generation_writes_a_private_key() {
        let dir = tempdir().expect("temp");
        let path = dir.path().join("new.key");
        let public = generate_keypair(&path).expect("gera chave");
        assert_eq!(public.len(), 64);
        assert_eq!(
            fs::metadata(&path).expect("metadata").permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read(&path).expect("chave").len(), 32);
        assert!(generate_keypair(&path).is_err(), "não sobrescreve");
    }

    #[test]
    fn signing_command_produces_a_verifiable_manifest() {
        let dir = tempdir().expect("temp");
        let key = dir.path().join("key");
        write_private_key(&key, &TEST_KEY);
        let mut manifest = UpdateManifest {
            payload: payload(TEST_SHA, 5),
            signature: String::new(),
        };
        let public = sign_manifest(&mut manifest, &key).expect("assina");
        assert_eq!(manifest.signature.len(), 128);
        manifest.verify(&public).expect("assinatura confere");

        let path = dir.path().join("update.json");
        write_manifest(&path, &manifest);
        let parsed: UpdateManifest =
            serde_json::from_slice(&fs::read(&path).expect("arquivo")).expect("parse");
        assert_eq!(parsed, manifest);
    }

    #[test]
    fn signing_command_rejects_existing_signature() {
        let dir = tempdir().expect("temp");
        let key = dir.path().join("key");
        write_private_key(&key, &TEST_KEY);
        let mut manifest = signed_manifest(TEST_SHA, 5);
        assert_eq!(
            sign_manifest(&mut manifest, &key).unwrap_err().code,
            "manifesto_invalido"
        );
    }

    #[test]
    fn disabled_config_is_a_noop() {
        let config = Config {
            update_enabled: false,
            ..Config::default()
        };
        assert_eq!(
            run(&config, RunOptions::default()).expect("desativada"),
            RunOutcome::Disabled
        );
    }

    #[test]
    fn version_comparison_rejects_downgrade() {
        let current = Version::parse("0.1.1").expect("versão");
        let older = Version::parse("0.1.0").expect("versão");
        let same = Version::parse("0.1.1").expect("versão");
        let newer = Version::parse("0.2.0").expect("versão");
        assert!(older <= current);
        assert!(same <= current);
        assert!(newer > current);
    }

    #[test]
    fn default_manifest_url_is_allowed() {
        assert!(allowed_update_url(&default_manifest_url()));
    }

    #[test]
    fn config_validation_uses_the_window_parser() {
        assert!(MaintenanceWindow::parse("").is_ok());
        assert!(MaintenanceWindow::parse("00:00-23:59").is_ok());
        assert!(MaintenanceWindow::parse("23:59-00:00").is_ok());
        assert!(MaintenanceWindow::parse("7:00-8:00").is_ok());
    }

    #[test]
    fn sha256_of_known_input() {
        let dir = tempdir().expect("temp");
        let path = dir.path().join("file");
        fs::write(&path, b"hello").expect("arquivo");
        assert_eq!(sha256_file(&path).expect("hash"), TEST_SHA);
    }
}
