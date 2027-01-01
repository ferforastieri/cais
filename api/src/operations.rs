//! Operações de arquivo, lixeira e checagem de espaço.
//!
//! Toda remoção de produto passa por `move_to_trash_at`; o único caminho que
//! apaga de verdade é o esvaziamento da lixeira e a limpeza de itens vencidos.
//! Caminhos são sempre normalizados, canonicalizados e conferidos contra a
//! raiz antes de qualquer acesso.

use std::{
    collections::BTreeSet,
    ffi::{CString, OsStr},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::{Duration, Instant, UNIX_EPOCH},
};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

use crate::{
    config::{Config, RootConfig},
    db::{self, TrashRecord},
    filesystem::{self, BrowseError, EntryKind},
};

/// Maior componente de nome aceito no Linux.
pub const MAX_COMPONENT_BYTES: usize = 255;
/// Maior caminho relativo aceito.
pub const MAX_RELATIVE_PATH_BYTES: usize = 4096;
/// Prefixo reservado para temporários de upload no diretório de destino.
pub const RESERVED_UPLOAD_PREFIX: &str = ".cais-upload-";
/// Nome reservado da lixeira escondida na mesma montagem da origem.
pub const RESERVED_TRASH_DIR: &str = ".cais-trash";
/// Arquivo marcador que prova que um diretório `.cais-trash` é do Cais.
const TRASH_MARKER_FILE: &str = "marker";
const TRASH_DIR_MARKER: &[u8] = b"cais-trash-v1\n";
/// Subdiretório da lixeira com manifestos de recuperação.
const TRASH_META_DIR: &str = "meta";
/// Tempo mínimo antes de reconciliar uma linha pendente da lixeira.
const TRASH_PENDING_GRACE_MS: i64 = 60_000;
/// Reserva mínima que não pode ser consumida por uma transferência.
pub const MIN_FREE_BYTES: u64 = 1024 * 1024;
const MAX_COPY_ENTRIES: usize = 200_000;
const COPY_TIME_LIMIT: Duration = Duration::from_secs(600);

/// Política de conflito exigida explicitamente em toda operação de destino.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OverwritePolicy {
    Refuse,
    Rename,
    Overwrite,
}

impl OverwritePolicy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "refuse" | "recusar" => Some(Self::Refuse),
            "rename" | "renomear" => Some(Self::Rename),
            "overwrite" | "sobrescrever" => Some(Self::Overwrite),
            _ => None,
        }
    }
}

/// Falha de operação sem detalhe interno.
#[derive(Debug, Clone)]
pub enum OpsError {
    InvalidPath,
    InvalidName(&'static str),
    NotFound,
    PermissionDenied,
    NotDirectory,
    RootReadOnly,
    Conflict { existing: String },
    MissingParent,
    NoSpace { required: u64, available: u64 },
    TooLarge { limit: u64, size: u64 },
    InvalidPolicy,
    Unsupported(&'static str),
    UploadBusy,
    UploadTampered,
    IntegrityCheck,
    CrossDevice,
    RemovalAborted,
    MetadataPreservation,
    MountPoint,
    Internal,
}

impl std::fmt::Display for OpsError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidPath => write!(formatter, "caminho inválido"),
            Self::InvalidName(reason) => write!(formatter, "nome inválido: {reason}"),
            Self::NotFound => write!(formatter, "caminho não encontrado"),
            Self::PermissionDenied => write!(formatter, "permissão negada"),
            Self::NotDirectory => write!(formatter, "o caminho não é um diretório"),
            Self::RootReadOnly => write!(formatter, "raiz somente leitura"),
            Self::Conflict { existing } => write!(formatter, "destino ocupado: {existing}"),
            Self::MissingParent => write!(formatter, "a pasta de origem não existe mais"),
            Self::NoSpace {
                required,
                available,
            } => {
                write!(
                    formatter,
                    "sem espaço: precisa de {required}, disponível {available}"
                )
            }
            Self::TooLarge { limit, size } => {
                write!(formatter, "tamanho {size} excede o limite {limit}")
            }
            Self::InvalidPolicy => write!(formatter, "política de conflito inválida"),
            Self::Unsupported(reason) => write!(formatter, "operação não suportada: {reason}"),
            Self::UploadBusy => {
                write!(formatter, "outro envio deste arquivo está em andamento")
            }
            Self::UploadTampered => write!(
                formatter,
                "o temporário do upload mudou no disco; reinicie o envio"
            ),
            Self::IntegrityCheck => write!(
                formatter,
                "a cópia não pôde ser confirmada; a origem foi preservada"
            ),
            Self::CrossDevice => write!(formatter, "a operação cruzou dispositivos"),
            Self::RemovalAborted => write!(
                formatter,
                "a remoção foi interrompida porque a árvore mudou; o restante foi preservado"
            ),
            Self::MetadataPreservation => write!(
                formatter,
                "não foi possível preservar dono, modo ou ACL do arquivo substituído"
            ),
            Self::MountPoint => write!(
                formatter,
                "a operação atravessaria um ponto de montagem; nada foi alterado"
            ),
            Self::Internal => write!(formatter, "erro interno"),
        }
    }
}

/// Entrada criada, movida, copiada ou restaurada.
#[derive(Debug, Clone, Serialize)]
pub struct EntryInfo {
    pub path: String,
    pub name: String,
    pub kind: EntryKind,
    pub size: u64,
    pub modified_ms: Option<i64>,
}

/// Item da lixeira exposto pela API, sem caminho absoluto.
#[derive(Debug, Clone, Serialize)]
pub struct TrashItem {
    pub id: String,
    pub root: String,
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub mode: u32,
    pub deleted_at_ms: i64,
    pub expires_at_ms: i64,
    pub deleted_by: String,
}

impl From<TrashRecord> for TrashItem {
    fn from(item: TrashRecord) -> Self {
        Self {
            id: item.id,
            root: item.root_name,
            path: item.original_path,
            kind: item.kind,
            size: u64::try_from(item.size_bytes).unwrap_or(0),
            mode: item.mode as u32,
            deleted_at_ms: item.deleted_at_ms,
            expires_at_ms: item.expires_at_ms,
            deleted_by: item.deleted_by,
        }
    }
}

/// Resultado do esvaziamento, inclusive quando algum objeto não pôde sair.
#[derive(Debug, Clone, Serialize)]
pub struct EmptyTrashResult {
    pub removed: usize,
    pub failed: usize,
    pub bytes: u64,
}

struct ResolvedSource {
    root: RootConfig,
    relative: String,
    lexical: PathBuf,
    canonical: Option<PathBuf>,
    metadata: Metadata,
    kind: EntryKind,
}

/// Pedido de cópia ou movimento entre raízes.
pub struct Transfer<'a> {
    pub source_root: &'a str,
    pub source_path: &'a str,
    pub target_root: &'a str,
    pub target_path: &'a str,
    pub policy: OverwritePolicy,
}

/// Destino de upload já validado, antes de criar o temporário.
pub struct UploadStart {
    pub root: RootConfig,
    pub relative: String,
    pub path: PathBuf,
    pub exists: bool,
}

/// Destino já validado; `replaced` indica que o item anterior foi para a lixeira.
pub struct PreparedDestination {
    pub root: RootConfig,
    pub relative: String,
    pub path: PathBuf,
    pub replaced: bool,
}

/// Dono, modo, ACL e xattrs do arquivo que um upload vai substituir.
pub struct ReplacedFile {
    metadata: Metadata,
    xattrs: Vec<(Vec<u8>, Vec<u8>)>,
}

struct CopyState {
    entries: usize,
    started: Instant,
    base_dev: u64,
    base_mount_id: Option<u64>,
}

/// Pontos de montagem vistos em `/proc/self/mountinfo`.
///
/// A tabela é uma foto por operação: `load` é chamado uma vez no início de
/// cada request e a referência desce para as funções que percorrem árvores.
/// Recarregar por item tornava esvaziar a lixeira linear no número de itens.
#[derive(Debug, Clone, Default)]
pub(crate) struct MountTable {
    points: BTreeSet<PathBuf>,
    volumes: std::collections::BTreeMap<PathBuf, (String, PathBuf)>,
}

#[cfg(test)]
thread_local! {
    static MOUNT_TABLE_LOADS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn mount_table_loads() -> usize {
    MOUNT_TABLE_LOADS.with(std::cell::Cell::get)
}

#[cfg(test)]
pub(crate) fn measure_mount_table_load() -> std::time::Duration {
    let started = std::time::Instant::now();
    let _ = MountTable::load();
    started.elapsed()
}

impl MountTable {
    pub(crate) fn isolated(&self, base: &Path, path: &Path) -> bool {
        !self.points.is_empty()
            && !self.points.iter().any(|p| {
                p != base && p.starts_with(base) && (p.starts_with(path) || path.starts_with(p))
            })
    }
    pub(crate) fn load() -> Self {
        #[cfg(test)]
        MOUNT_TABLE_LOADS.with(|count| count.set(count.get() + 1));

        let Ok(contents) = fs::read_to_string("/proc/self/mountinfo") else {
            tracing::warn!(
                "não foi possível ler /proc/self/mountinfo; a checagem usa apenas st_dev"
            );
            return Self::default();
        };

        Self::parse(&contents)
    }

    pub(crate) fn parse(contents: &str) -> Self {
        let mut table = Self::default();
        for line in contents.lines() {
            let mut fields = line.split_whitespace().skip(2);
            if let (Some(device), Some(root), Some(point)) =
                (fields.next(), fields.next(), fields.next())
            {
                let path = unescape_mountinfo(point);
                table.points.insert(path.clone());
                table
                    .volumes
                    .insert(path, (device.to_owned(), unescape_mountinfo(root)));
            }
        }
        table
    }

    // O campo root de mountinfo identifica a subárvore no volume, mesmo
    // quando o bind começa abaixo do ancestral visível no outro caminho.
    pub(crate) fn volume_path(&self, path: &Path) -> Option<(&str, PathBuf)> {
        path.ancestors().find_map(|point| {
            let (device, base) = self.volumes.get(point)?;
            Some((device.as_str(), base.join(path.strip_prefix(point).ok()?)))
        })
    }

    pub(crate) fn is_mount_point(&self, path: &Path) -> bool {
        self.points.contains(path)
    }

    #[cfg(test)]
    pub(crate) fn with_points(points: impl IntoIterator<Item = PathBuf>) -> Self {
        Self {
            points: points.into_iter().collect(),
            ..Self::default()
        }
    }
}

fn unescape_mountinfo(raw: &str) -> PathBuf {
    use std::os::unix::ffi::OsStringExt;

    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\'
            && index + 3 < bytes.len()
            && bytes[index + 1..index + 4]
                .iter()
                .all(|byte| (b'0'..=b'7').contains(byte))
        {
            let value = (bytes[index + 1] - b'0') * 64
                + (bytes[index + 2] - b'0') * 8
                + (bytes[index + 3] - b'0');
            decoded.push(value);
            index += 4;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    PathBuf::from(std::ffi::OsString::from_vec(decoded))
}

fn log_mount_refusal(path: &Path, reason: &'static str) {
    tracing::error!(
        nome = %log_field(
            &path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default()
        ),
        motivo = reason,
        "operação recusada: ponto de montagem na árvore"
    );
}

/// Item da lixeira cujo caminho original hoje aponta para um mount.
///
/// Mesmo que a cópia física seja normal, o metadado registra que a origem era
/// uma fronteira de mount; esvaziar não pode apagar esse conteúdo.
fn trash_record_touches_mount(config: &Config, item: &TrashRecord, mounts: &MountTable) -> bool {
    use std::os::unix::fs::MetadataExt;

    let Some(root) = config.roots.iter().find(|root| root.name == item.root_name) else {
        return false;
    };
    if root.cross_mounts {
        return false;
    }
    let Ok(relative) = validate_relative_path(&item.original_path) else {
        return false;
    };
    let original = root.path.join(relative);
    if mounts.is_mount_point(&original) {
        return true;
    }
    match (fs::symlink_metadata(&original), fs::metadata(&root.path)) {
        (Ok(metadata), Ok(root_metadata)) => metadata.dev() != root_metadata.dev(),
        _ => false,
    }
}

/// Percorre a árvore antes da operação e recusa qualquer fronteira de mount.
///
/// Devolve o espaço ocupado; assim delete, cópia e movimento pagam uma única
/// varredura de segurança e já usam o tamanho para checar espaço.
fn scan_tree(path: &Path, mounts: &MountTable) -> Result<u64, OpsError> {
    use std::os::unix::fs::MetadataExt;

    let root_metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if mounts.is_mount_point(path) {
        log_mount_refusal(path, "o alvo é um ponto de montagem");
        return Err(OpsError::MountPoint);
    }
    if let Some(parent) = path.parent()
        && let Ok(parent_metadata) = fs::symlink_metadata(parent)
        && root_metadata.dev() != parent_metadata.dev()
    {
        log_mount_refusal(path, "o alvo está em outro dispositivo");
        return Err(OpsError::MountPoint);
    }
    if !root_metadata.is_dir() {
        return Ok(root_metadata.len());
    }

    let base_dev = root_metadata.dev();
    let started = Instant::now();
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];

    while let Some(current) = stack.pop() {
        if started.elapsed() > COPY_TIME_LIMIT {
            tracing::error!("varredura de mounts interrompida no limite de tempo");
            return Err(OpsError::Unsupported(
                "a árvore é grande demais para verificar pontos de montagem",
            ));
        }
        let entries = fs::read_dir(&current).map_err(map_io)?;
        for entry in entries {
            let entry = entry.map_err(map_io)?;
            let child = entry.path();
            let metadata = fs::symlink_metadata(&child).map_err(map_io)?;
            if metadata.dev() != base_dev {
                log_mount_refusal(&child, "um filho está em outro dispositivo");
                return Err(OpsError::MountPoint);
            }
            if mounts.is_mount_point(&child) {
                log_mount_refusal(&child, "um filho é ponto de montagem");
                return Err(OpsError::MountPoint);
            }
            if metadata.is_dir() {
                stack.push(child);
            } else {
                total = total.saturating_add(metadata.len());
            }
        }
    }

    Ok(total)
}

/// Confere o `mnt_id` do descritor contra a raiz da operação.
fn ensure_same_mount(base: Option<u64>, file: &File) -> Result<(), OpsError> {
    if let (Some(base), Some(actual)) =
        (base, filesystem::descriptor_mount_id(file).map_err(map_io)?)
        && base != actual
    {
        tracing::error!("operação recusada: descritor em outro mount");
        return Err(OpsError::MountPoint);
    }
    Ok(())
}

/// Confere que um caminho não entra em um mount aninhado sob a raiz declarada.
///
/// Com `cross_mounts` ligado na raiz, caminhos internos a mounts aninhados são
/// aceitos, mas o próprio ponto de montagem continua sendo recusado como alvo,
/// assim como qualquer operação que atravesse um mount abaixo do alvo.
fn ensure_path_within_root_mount(
    root: &Path,
    path: &Path,
    mounts: &MountTable,
    cross_mounts: bool,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let root_metadata = fs::metadata(root).map_err(map_io)?;
    let parent = path.parent().ok_or(OpsError::InvalidPath)?;
    let parent_metadata = fs::metadata(parent).map_err(map_io)?;
    if !cross_mounts && parent_metadata.dev() != root_metadata.dev() {
        log_mount_refusal(path, "o caminho está em outro dispositivo");
        return Err(OpsError::MountPoint);
    }

    let mut current = parent;
    while current != root {
        if !cross_mounts && mounts.is_mount_point(current) {
            log_mount_refusal(current, "o caminho está dentro de um mount aninhado");
            return Err(OpsError::MountPoint);
        }
        let Some(next) = current.parent() else {
            return Err(OpsError::InvalidPath);
        };
        if !next.starts_with(root) {
            return Err(OpsError::NotFound);
        }
        current = next;
    }

    if let Ok(metadata) = fs::symlink_metadata(path) {
        if mounts.is_mount_point(path) {
            log_mount_refusal(path, "o caminho é um ponto de montagem");
            return Err(OpsError::MountPoint);
        }
        if !cross_mounts && metadata.is_dir() && metadata.dev() != parent_metadata.dev() {
            log_mount_refusal(path, "o caminho é um ponto de montagem");
            return Err(OpsError::MountPoint);
        }
    }

    Ok(())
}

/// Diretório aberto sem seguir symlink, com o caminho real já confirmado.
struct DirectoryFd {
    file: File,
}

impl DirectoryFd {
    fn proc_path(&self) -> PathBuf {
        Path::new("/proc/self/fd").join(std::os::fd::AsRawFd::as_raw_fd(&self.file).to_string())
    }

    fn identity(&self) -> Result<(u64, u64), OpsError> {
        use std::os::unix::fs::MetadataExt;

        let metadata = self.file.metadata().map_err(map_io)?;
        Ok((metadata.dev(), metadata.ino()))
    }

    fn mount_id(&self) -> Result<Option<u64>, OpsError> {
        filesystem::descriptor_mount_id(&self.file).map_err(map_io)
    }

    /// Confere pelo descritor que o diretório continua sob a raiz.
    fn ensure_inside(&self, canonical_root: &Path) -> Result<(), OpsError> {
        let opened = filesystem::opened_descriptor_path(&self.file).map_err(map_io)?;
        if !opened.starts_with(canonical_root) {
            tracing::error!("remoção abortada: o diretório saiu da raiz");
            return Err(OpsError::RemovalAborted);
        }
        Ok(())
    }
}

/// Abre um subdiretório relativo ao descritor do pai, sem seguir symlink.
fn open_dir_at(parent: &DirectoryFd, name: &OsStr) -> Result<DirectoryFd, OpsError> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let fd = unsafe {
        libc::openat(
            parent.file.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(DirectoryFd {
        file: unsafe { File::from_raw_fd(fd) },
    })
}

/// Abre o diretório pai por descritor, recusando symlink e troca de inode.
fn open_dir_checked(root: &Path, canonical: &Path) -> Result<DirectoryFd, OpsError> {
    use std::os::unix::fs::MetadataExt;

    let lexical = fs::symlink_metadata(canonical).map_err(map_io)?;
    if lexical.file_type().is_symlink() {
        return Err(OpsError::NotFound);
    }
    if !lexical.is_dir() {
        return Err(OpsError::NotDirectory);
    }

    let canonical_root = fs::canonicalize(root).map_err(map_io)?;
    let canonical_path = fs::canonicalize(canonical).map_err(map_io)?;
    let file = filesystem::open_directory_nofollow(canonical).map_err(map_browse)?;
    let opened = filesystem::opened_descriptor_path(&file).map_err(map_io)?;
    if !opened.starts_with(&canonical_root) || opened != canonical_path {
        tracing::warn!(
            esperado = %log_field(&canonical_path.to_string_lossy()),
            aberto = %log_field(&opened.to_string_lossy()),
            "o diretório aberto não é mais o caminho validado"
        );
        return Err(OpsError::NotFound);
    }

    let metadata = file.metadata().map_err(map_io)?;
    if metadata.dev() != lexical.dev() || metadata.ino() != lexical.ino() {
        return Err(OpsError::Conflict {
            existing: "a pasta mudou durante a operação".to_string(),
        });
    }

    Ok(DirectoryFd { file })
}

fn stat_at(dir: &DirectoryFd, name: &OsStr) -> Result<libc::stat, OpsError> {
    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    let result = unsafe {
        libc::fstatat(
            std::os::fd::AsRawFd::as_raw_fd(&dir.file),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result != 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(unsafe { stat.assume_init() })
}

fn verify_target_at(dir: &DirectoryFd, name: &OsStr, expected: &Metadata) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let stat = stat_at(dir, name)?;
    let actual_kind = stat.st_mode & libc::S_IFMT;
    let expected_kind = if expected.file_type().is_symlink() {
        libc::S_IFLNK
    } else if expected.is_dir() {
        libc::S_IFDIR
    } else if expected.is_file() {
        libc::S_IFREG
    } else {
        0
    };
    let same_type = expected_kind == 0 || actual_kind == expected_kind;
    let same_content_size = !expected.is_file() && !expected.file_type().is_symlink()
        || stat.st_size as u64 == expected.len();
    if stat.st_dev != expected.dev()
        || stat.st_ino != expected.ino()
        || !same_type
        || !same_content_size
    {
        tracing::warn!(
            alvo = %log_field(&name.to_string_lossy()),
            "o tipo, tamanho ou inode do alvo mudou entre a validação e a operação"
        );
        return Err(OpsError::Conflict {
            existing: "o alvo mudou durante a operação".to_string(),
        });
    }
    Ok(())
}

fn rename_at(
    source_dir: &DirectoryFd,
    source_name: &OsStr,
    target_dir: &DirectoryFd,
    target_name: &OsStr,
) -> io::Result<()> {
    let source_name = CString::new(source_name.as_encoded_bytes())
        .map_err(|_| io::Error::other("nome inválido"))?;
    let target_name = CString::new(target_name.as_encoded_bytes())
        .map_err(|_| io::Error::other("nome inválido"))?;
    let result = unsafe {
        libc::renameat(
            std::os::fd::AsRawFd::as_raw_fd(&source_dir.file),
            source_name.as_ptr(),
            std::os::fd::AsRawFd::as_raw_fd(&target_dir.file),
            target_name.as_ptr(),
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Renomeia relativo aos descritores e confere o inode antes e depois.
fn rename_checked(
    source_dir: &DirectoryFd,
    source_name: &OsStr,
    expected: &Metadata,
    target_dir: &DirectoryFd,
    target_name: &OsStr,
) -> Result<(), OpsError> {
    verify_target_at(source_dir, source_name, expected)?;

    #[cfg(test)]
    fire_rename_hook(source_name);

    match rename_at(source_dir, source_name, target_dir, target_name) {
        Ok(()) => {}
        Err(error) if error.raw_os_error() == Some(libc::EXDEV) => {
            return Err(OpsError::CrossDevice);
        }
        Err(error) => return Err(map_io(error)),
    }

    if verify_target_at(target_dir, target_name, expected).is_err() {
        // O alvo foi trocado no intervalo entre a checagem e o syscall.
        // Devolve o que foi movido e recusa, sem tocar no alvo externo.
        let _ = rename_at(target_dir, target_name, source_dir, source_name);
        return Err(OpsError::Conflict {
            existing: "o alvo mudou durante a operação".to_string(),
        });
    }

    Ok(())
}

fn mkdir_at(dir: &DirectoryFd, name: &OsStr, mode: u32) -> Result<(), OpsError> {
    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let result = unsafe {
        libc::mkdirat(
            std::os::fd::AsRawFd::as_raw_fd(&dir.file),
            name.as_ptr(),
            mode as libc::mode_t,
        )
    };
    if result != 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::AlreadyExists {
            return Err(OpsError::Conflict {
                existing: name.to_string_lossy().into_owned(),
            });
        }
        return Err(map_io(error));
    }
    Ok(())
}

fn create_file_at(dir: &DirectoryFd, name: &OsStr) -> Result<File, OpsError> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let fd = unsafe {
        libc::openat(
            dir.file.as_raw_fd(),
            name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn symlink_at(dir: &DirectoryFd, name: &OsStr, target: &Path) -> Result<(), OpsError> {
    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let target =
        CString::new(target.as_os_str().as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let result = unsafe {
        libc::symlinkat(
            target.as_ptr(),
            std::os::fd::AsRawFd::as_raw_fd(&dir.file),
            name.as_ptr(),
        )
    };
    if result != 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(())
}

fn unlink_at(dir: &DirectoryFd, name: &OsStr, directory: bool) -> Result<(), OpsError> {
    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let flags = if directory { libc::AT_REMOVEDIR } else { 0 };
    let result = unsafe {
        libc::unlinkat(
            std::os::fd::AsRawFd::as_raw_fd(&dir.file),
            name.as_ptr(),
            flags,
        )
    };
    if result != 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(())
}

/// Garante escrita no diretório antes de apagar o conteúdo.
///
/// Primeiro respeita grupo/ACL: se o acesso efetivo já permite escrever e
/// atravessar, nada muda. Só quando o dono do serviço é o dono do diretório e
/// o modo bloqueia a escrita é que ele ganha `u+rwx` temporário. Sem essa
/// permissão, o erro vira 403 claro em vez de 500.
fn ensure_directory_removable(dir: &DirectoryFd) -> Result<(), OpsError> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;

    let fd = dir.file.as_raw_fd();
    let dot = c".".as_ptr();
    let required = libc::R_OK | libc::W_OK | libc::X_OK;
    if unsafe { libc::faccessat(fd, dot, required, libc::AT_EACCESS) } == 0 {
        return Ok(());
    }

    let metadata = dir.file.metadata().map_err(map_io)?;
    let mode = metadata.mode() & 0o7777;
    let result = unsafe { libc::fchmod(fd, (mode | 0o700) as libc::mode_t) };
    if result != 0 {
        let error = io::Error::last_os_error();
        tracing::error!(
            %error,
            "sem permissão para escrever no diretório; a remoção não pode continuar"
        );
        return Err(map_io(error));
    }

    if unsafe { libc::faccessat(fd, dot, libc::W_OK | libc::X_OK, libc::AT_EACCESS) } != 0 {
        let error = io::Error::last_os_error();
        tracing::error!(
            %error,
            "diretório continua sem escrita depois de ajustar o modo"
        );
        return Err(map_io(error));
    }
    tracing::debug!("modo do diretório elevado temporariamente para remoção");
    Ok(())
}

/// Remove uma entrada relativa ao descritor pai, inclusive árvores.
///
/// A remoção nunca reconstrói caminho: cada diretório é aberto por `openat`
/// relativo ao pai e mantido por descritor. Antes de cada remoção conferimos
/// que o diretório continua dentro da raiz e que o nome no pai ainda aponta
/// para o mesmo dev+ino. Qualquer mudança aborta e preserva o que restou.
fn remove_at_checked(
    dir: &DirectoryFd,
    name: &OsStr,
    canonical_root: &Path,
    expected: Option<(u64, u64)>,
    mounts: &MountTable,
    base_dev: u64,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    dir.ensure_inside(canonical_root)?;

    #[cfg(test)]
    fire_remove_hook(name);

    let before = match stat_at(dir, name) {
        Ok(stat) => stat,
        Err(OpsError::NotFound) => {
            tracing::error!(
                alvo = %log_field(&name.to_string_lossy()),
                "remoção abortada: a entrada sumiu durante a operação"
            );
            return Err(OpsError::RemovalAborted);
        }
        Err(error) => return Err(error),
    };
    if let Some((dev, ino)) = expected
        && (before.st_dev != dev || before.st_ino != ino)
    {
        tracing::error!(
            alvo = %log_field(&name.to_string_lossy()),
            "remoção abortada: a entrada mudou de identidade desde a validação"
        );
        return Err(OpsError::RemovalAborted);
    }
    if before.st_dev != base_dev {
        log_mount_refusal(dir.proc_path().as_path(), "a remoção cruzaria dispositivo");
        return Err(OpsError::MountPoint);
    }

    if before.st_mode & libc::S_IFMT == libc::S_IFDIR {
        let child = match open_dir_at(dir, name) {
            Ok(child) => child,
            Err(OpsError::Internal | OpsError::NotFound) => {
                tracing::error!(
                    alvo = %log_field(&name.to_string_lossy()),
                    "remoção abortada: o diretório não pôde ser reaberto com segurança"
                );
                return Err(OpsError::RemovalAborted);
            }
            Err(error) => return Err(error),
        };
        let (child_dev, child_ino) = child.identity()?;
        if child_dev != before.st_dev || child_ino != before.st_ino {
            tracing::error!(
                alvo = %log_field(&name.to_string_lossy()),
                "remoção abortada: o diretório aberto não é o mesmo que estava no nome"
            );
            return Err(OpsError::RemovalAborted);
        }
        if let (Some(child_mount), Some(parent_mount)) = (child.mount_id()?, dir.mount_id()?)
            && child_mount != parent_mount
        {
            log_mount_refusal(&child.proc_path(), "a remoção cruzaria um mount");
            return Err(OpsError::MountPoint);
        }
        child.ensure_inside(canonical_root)?;
        let child_path = filesystem::opened_descriptor_path(&child.file).map_err(map_io)?;
        if mounts.is_mount_point(&child_path) {
            log_mount_refusal(&child_path, "a remoção encontraria um ponto de montagem");
            return Err(OpsError::MountPoint);
        }

        ensure_directory_removable(&child)?;
        let entries = fs::read_dir(child.proc_path())
            .map_err(map_io)?
            .map(|entry| entry.map(|entry| entry.file_name()).map_err(map_io))
            .collect::<Result<Vec<_>, _>>()?;
        for entry in entries {
            remove_at_checked(&child, &entry, canonical_root, None, mounts, base_dev)?;
        }

        // Imediatamente antes do rmdir: o descritor continua na raiz e o
        // nome no pai ainda aponta para este mesmo diretório.
        child.ensure_inside(canonical_root)?;
        let current_child = child.file.metadata().map_err(map_io)?;
        let current = stat_at(dir, name)?;
        if current.st_dev != current_child.dev()
            || current.st_ino != current_child.ino()
            || current.st_mode & libc::S_IFMT != libc::S_IFDIR
        {
            tracing::error!(
                alvo = %log_field(&name.to_string_lossy()),
                "remoção abortada: o diretório mudou de identidade antes do rmdir"
            );
            return Err(OpsError::RemovalAborted);
        }
        unlink_at(dir, name, true)
    } else {
        let current = match stat_at(dir, name) {
            Ok(stat) => stat,
            Err(OpsError::NotFound) => {
                tracing::error!(
                    alvo = %log_field(&name.to_string_lossy()),
                    "remoção abortada: a entrada sumiu antes do unlink"
                );
                return Err(OpsError::RemovalAborted);
            }
            Err(error) => return Err(error),
        };
        let same_type = current.st_mode & libc::S_IFMT == before.st_mode & libc::S_IFMT;
        if current.st_dev != before.st_dev || current.st_ino != before.st_ino || !same_type {
            tracing::error!(
                alvo = %log_field(&name.to_string_lossy()),
                "remoção abortada: a entrada mudou de identidade antes do unlink"
            );
            return Err(OpsError::RemovalAborted);
        }
        unlink_at(dir, name, false)
    }
}

/// Remove o alvo já validado, relativo ao descritor pai.
fn remove_source_at(
    parent: &DirectoryFd,
    name: &OsStr,
    expected: &Metadata,
    root: &Path,
    mounts: &MountTable,
    base_dev: u64,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let canonical_root = fs::canonicalize(root).map_err(map_io)?;
    parent.ensure_inside(&canonical_root)?;
    verify_target_at(parent, name, expected)?;
    remove_at_checked(
        parent,
        name,
        &canonical_root,
        Some((expected.dev(), expected.ino())),
        mounts,
        base_dev,
    )
}

/// Remove um caminho validado sem nunca seguir symlink nem usar `remove_dir_all`.
fn remove_path_checked(path: &Path, root: &Path, mounts: &MountTable) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(map_io(error)),
    };
    scan_tree(path, mounts)?;
    let parent_path = path.parent().ok_or(OpsError::InvalidPath)?;
    let name = path.file_name().ok_or(OpsError::InvalidPath)?;
    let canonical_root = fs::canonicalize(root).map_err(map_io)?;
    let parent = open_dir_checked(&canonical_root, parent_path)?;
    parent.ensure_inside(&canonical_root)?;
    remove_at_checked(
        &parent,
        name,
        &canonical_root,
        Some((metadata.dev(), metadata.ino())),
        mounts,
        metadata.dev(),
    )
}

#[cfg(test)]
type RenameHook = Box<dyn FnOnce() + Send + 'static>;

#[cfg(test)]
static RENAME_HOOKS: std::sync::Mutex<Vec<(std::ffi::OsString, RenameHook)>> =
    std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub(crate) fn set_rename_hook(name: &str, hook: impl FnOnce() + Send + 'static) {
    RENAME_HOOKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push((std::ffi::OsString::from(name), Box::new(hook)));
}

#[cfg(test)]
fn fire_rename_hook(name: &OsStr) {
    let hook = {
        let mut guard = RENAME_HOOKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .iter()
            .position(|(expected, _)| expected == name)
            .map(|index| guard.remove(index).1)
    };
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
type RemoveHook = Box<dyn FnOnce() + Send + 'static>;

#[cfg(test)]
static REMOVE_HOOKS: std::sync::Mutex<Vec<(std::ffi::OsString, RemoveHook)>> =
    std::sync::Mutex::new(Vec::new());

#[cfg(test)]
pub(crate) fn set_remove_hook(name: &str, hook: impl FnOnce() + Send + 'static) {
    REMOVE_HOOKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push((std::ffi::OsString::from(name), Box::new(hook)));
}

#[cfg(test)]
fn fire_remove_hook(name: &OsStr) {
    let hook = {
        let mut guard = REMOVE_HOOKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .iter()
            .position(|(expected, _)| expected == name)
            .map(|index| guard.remove(index).1)
    };
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(test)]
type UploadFinalizeHook = Box<dyn FnOnce() + Send + 'static>;

#[cfg(test)]
static UPLOAD_FINALIZE_HOOK: std::sync::Mutex<Option<(PathBuf, UploadFinalizeHook)>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
pub(crate) fn set_upload_finalize_hook(temp_path: &Path, hook: impl FnOnce() + Send + 'static) {
    *UPLOAD_FINALIZE_HOOK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Some((temp_path.to_path_buf(), Box::new(hook)));
}

#[cfg(test)]
fn fire_upload_finalize_hook(temp_path: &Path) {
    let hook = {
        let mut guard = UPLOAD_FINALIZE_HOOK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard
            .as_ref()
            .is_some_and(|(expected, _)| expected == temp_path)
        {
            guard.take().map(|(_, hook)| hook)
        } else {
            None
        }
    };
    if let Some(hook) = hook {
        hook();
    }
}

/// Normaliza e valida um caminho relativo completo, componente a componente.
pub fn validate_relative_path(raw: &str) -> Result<PathBuf, OpsError> {
    if raw.is_empty() || raw.len() > MAX_RELATIVE_PATH_BYTES || raw.starts_with('/') {
        return Err(OpsError::InvalidPath);
    }

    let mut clean = PathBuf::new();
    for part in raw.split('/') {
        if part.is_empty() {
            return Err(OpsError::InvalidPath);
        }
        let name = validate_name(part)?;
        clean.push(name);
    }

    if clean.as_os_str().is_empty() {
        return Err(OpsError::InvalidPath);
    }
    if clean.as_os_str().as_encoded_bytes().len() > MAX_RELATIVE_PATH_BYTES {
        return Err(OpsError::InvalidPath);
    }

    Ok(clean)
}

/// Valida um único nome e devolve a forma NFC.
pub fn validate_name(raw: &str) -> Result<String, OpsError> {
    if raw.is_empty() || raw == "." || raw == ".." {
        return Err(OpsError::InvalidName("nome vazio ou reservado"));
    }

    let normalized: String = raw.nfc().collect();
    if normalized.len() > MAX_COMPONENT_BYTES {
        return Err(OpsError::InvalidName("nome maior que 255 bytes"));
    }
    if normalized.contains(['/', '\\', ':', '\0']) {
        return Err(OpsError::InvalidName(
            "nome não pode conter barra, barra invertida ou dois-pontos",
        ));
    }
    if normalized.chars().any(char::is_control) {
        return Err(OpsError::InvalidName(
            "nome não pode conter caracteres de controle",
        ));
    }
    if normalized.ends_with('.') || normalized.ends_with(' ') {
        return Err(OpsError::InvalidName(
            "nome não pode terminar em ponto ou espaço",
        ));
    }
    if is_windows_reserved(&normalized) {
        return Err(OpsError::InvalidName(
            "nome reservado pelo Windows (CON, NUL, COM1 etc.)",
        ));
    }
    if normalized.starts_with(RESERVED_UPLOAD_PREFIX) || normalized == RESERVED_TRASH_DIR {
        return Err(OpsError::NotFound);
    }

    Ok(normalized)
}

fn is_windows_reserved(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn find_root(config: &Config, name: &str) -> Result<RootConfig, OpsError> {
    config
        .roots
        .iter()
        .find(|root| root.name == name)
        .cloned()
        .ok_or(OpsError::NotFound)
}

fn canonical_parent(root: &RootConfig, relative: &Path) -> Result<(PathBuf, String), OpsError> {
    let name = relative.file_name().ok_or(OpsError::InvalidPath)?;
    let total = root
        .path
        .as_os_str()
        .as_encoded_bytes()
        .len()
        .saturating_add(relative.as_os_str().as_encoded_bytes().len())
        .saturating_add(1);
    if total > MAX_RELATIVE_PATH_BYTES {
        return Err(OpsError::InvalidPath);
    }
    let parent_relative = relative
        .parent()
        .filter(|path| !path.as_os_str().is_empty());

    let parent = match parent_relative {
        Some(path) => fs::canonicalize(root.path.join(path)).map_err(map_io)?,
        None => root.path.clone(),
    };

    if !parent.starts_with(&root.path) {
        return Err(OpsError::NotFound);
    }
    if !fs::metadata(&parent).map_err(map_io)?.is_dir() {
        return Err(OpsError::NotDirectory);
    }

    Ok((parent.join(name), parent_display(parent_relative)))
}

fn parent_display(path: Option<&Path>) -> String {
    path.map(filesystem::display_relative).unwrap_or_default()
}

fn resolve_source(
    config: &Config,
    root_name: &str,
    raw_path: &str,
    mounts: &MountTable,
) -> Result<ResolvedSource, OpsError> {
    let relative_path = validate_relative_path(raw_path)?;
    let root = find_root(config, root_name)?;
    let (lexical, _) = canonical_parent(&root, &relative_path)?;
    let metadata = fs::symlink_metadata(&lexical).map_err(map_io)?;
    ensure_path_within_root_mount(&root.path, &lexical, mounts, root.cross_mounts)?;
    let kind = filesystem::entry_kind(&metadata);

    let canonical = match kind {
        EntryKind::Symlink => None,
        _ => {
            let canonical = fs::canonicalize(&lexical).map_err(map_io)?;
            if !canonical.starts_with(&root.path) {
                return Err(OpsError::NotFound);
            }
            Some(canonical)
        }
    };

    Ok(ResolvedSource {
        relative: filesystem::display_relative(&relative_path),
        root,
        lexical,
        canonical,
        metadata,
        kind,
    })
}

/// Confere e prepara o destino, movendo o item existente para a lixeira
/// quando a política for `overwrite`.
pub fn prepare_destination(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    target_raw: &str,
    policy: OverwritePolicy,
) -> Result<PreparedDestination, OpsError> {
    let mounts = MountTable::load();
    prepare_destination_with_mounts(
        config, connection, user, root_name, target_raw, policy, &mounts,
    )
}

fn prepare_destination_with_mounts(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    target_raw: &str,
    policy: OverwritePolicy,
    mounts: &MountTable,
) -> Result<PreparedDestination, OpsError> {
    let relative_path = validate_relative_path(target_raw)?;
    let root = find_root(config, root_name)?;
    if root.read_only {
        return Err(OpsError::RootReadOnly);
    }

    let (path, parent_rel) = canonical_parent(&root, &relative_path)?;
    ensure_path_within_root_mount(&root.path, &path, mounts, root.cross_mounts)?;
    let relative = if parent_rel.is_empty() {
        filesystem::display_relative(&relative_path)
    } else {
        format!(
            "{parent_rel}/{}",
            relative_path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        )
    };

    let mut replaced = false;
    match fs::symlink_metadata(&path) {
        Ok(metadata) => match policy {
            OverwritePolicy::Refuse => {
                return Err(OpsError::Conflict {
                    existing: relative.clone(),
                });
            }
            OverwritePolicy::Rename => {
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .ok_or(OpsError::InvalidPath)?;
                let unique = unique_name(path.parent().ok_or(OpsError::InvalidPath)?, name)?;
                let candidate = path.parent().ok_or(OpsError::InvalidPath)?.join(&unique);
                return Ok(PreparedDestination {
                    root,
                    relative: if parent_rel.is_empty() {
                        unique
                    } else {
                        format!("{parent_rel}/{unique}")
                    },
                    path: candidate,
                    replaced: false,
                });
            }
            OverwritePolicy::Overwrite => {
                move_to_trash_at(
                    config, connection, user, &root, &relative, &path, &metadata, mounts,
                )?;
                replaced = true;
            }
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(map_io(error)),
    }

    Ok(PreparedDestination {
        root,
        relative,
        path,
        replaced,
    })
}

/// Valida o destino do upload sem mover nada para a lixeira.
pub fn prepare_upload_start(
    config: &Config,
    root_name: &str,
    target_raw: &str,
) -> Result<UploadStart, OpsError> {
    let relative_path = validate_relative_path(target_raw)?;
    let root = find_root(config, root_name)?;
    if root.read_only {
        return Err(OpsError::RootReadOnly);
    }

    let (path, parent_rel) = canonical_parent(&root, &relative_path)?;
    ensure_path_within_root_mount(&root.path, &path, &MountTable::load(), root.cross_mounts)?;
    let relative = if parent_rel.is_empty() {
        filesystem::display_relative(&relative_path)
    } else {
        format!(
            "{parent_rel}/{}",
            relative_path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        )
    };
    let exists = match fs::symlink_metadata(&path) {
        Ok(_) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(map_io(error)),
    };

    Ok(UploadStart {
        root,
        relative,
        path,
        exists,
    })
}

/// Abre um arquivo relativo ao descritor do pai, sem seguir symlink.
fn open_file_at(parent: &DirectoryFd, name: &OsStr) -> Result<File, OpsError> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let name = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let fd = unsafe {
        libc::openat(
            parent.file.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// Captura dono, modo, ACL e xattrs do arquivo que um upload vai substituir.
///
/// Isso acontece antes de o alvo ir para a lixeira: se a leitura falhar, a
/// sobrescrita é recusada sem tocar no arquivo original.
pub fn capture_replaced_file(
    config: &Config,
    root_name: &str,
    target_raw: &str,
) -> Result<Option<ReplacedFile>, OpsError> {
    use std::os::unix::fs::MetadataExt;

    let relative_path = validate_relative_path(target_raw)?;
    let root = find_root(config, root_name)?;
    let (path, _) = canonical_parent(&root, &relative_path)?;
    let parent_path = path.parent().ok_or(OpsError::InvalidPath)?;
    let name = path.file_name().ok_or(OpsError::InvalidPath)?;
    let parent = open_dir_checked(&root.path, parent_path)?;

    let stat = match stat_at(&parent, name) {
        Ok(stat) => stat,
        Err(OpsError::NotFound) => return Ok(None),
        Err(error) => return Err(error),
    };
    if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Ok(None);
    }

    let file = open_file_at(&parent, name)?;
    let metadata = file.metadata().map_err(map_io)?;
    if metadata.dev() != stat.st_dev || metadata.ino() != stat.st_ino {
        return Err(OpsError::Conflict {
            existing: "o arquivo substituído mudou durante o envio".to_string(),
        });
    }
    let xattrs = filesystem::snapshot_preservable_xattrs(&file).map_err(|error| {
        tracing::error!(
            %error,
            "não foi possível ler ACL/xattrs do alvo; a sobrescrita será recusada"
        );
        OpsError::MetadataPreservation
    })?;

    Ok(Some(ReplacedFile { metadata, xattrs }))
}

/// Aplica dono e ACL/xattrs do alvo no temporário antes da troca.
pub fn prepare_replaced_file(file: &File, replaced: &ReplacedFile) -> Result<(), OpsError> {
    filesystem::preserve_ownership_checked(&replaced.metadata, file).map_err(|error| {
        tracing::error!(
            %error,
            "não foi possível preservar o dono do arquivo substituído; a sobrescrita será recusada"
        );
        OpsError::MetadataPreservation
    })?;
    filesystem::apply_preservable_xattrs(file, &replaced.xattrs).map_err(|error| {
        tracing::error!(
            %error,
            "não foi possível preservar ACL/xattrs do arquivo substituído; a sobrescrita será recusada"
        );
        OpsError::MetadataPreservation
    })
}

fn replaced_mode(replaced: &ReplacedFile) -> u32 {
    replaced.metadata.permissions().mode() & 0o777
}

fn replaced_mtime_ms(replaced: &ReplacedFile) -> Option<i64> {
    replaced
        .metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
}

/// Cria uma pasta; `overwrite` não faz sentido e é recusado.
pub fn create_directory(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    target_raw: &str,
    policy: OverwritePolicy,
) -> Result<EntryInfo, OpsError> {
    if policy == OverwritePolicy::Overwrite {
        return Err(OpsError::InvalidPolicy);
    }

    let mounts = MountTable::load();
    let prepared = prepare_destination_with_mounts(
        config, connection, user, root_name, target_raw, policy, &mounts,
    )?;
    let parent_path = prepared.path.parent().ok_or(OpsError::InvalidPath)?;
    let name = prepared.path.file_name().ok_or(OpsError::InvalidPath)?;
    let parent = open_dir_checked(&prepared.root.path, parent_path)?;
    mkdir_at(&parent, name, 0o777)?;

    if let Err(error) = verify_destination(&prepared.root.path, &prepared.path) {
        cleanup_destination(&prepared.root.path, &prepared.path);
        return Err(error);
    }

    let mode = directory_mode();
    if let Err(error) = fs::set_permissions(&prepared.path, fs::Permissions::from_mode(mode)) {
        tracing::warn!(%error, "não foi possível aplicar o modo da pasta criada");
    }

    describe_entry(&prepared.relative, &prepared.path)
}

/// Renomeia dentro da mesma pasta.
pub fn rename_entry(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    raw_path: &str,
    new_name: &str,
    policy: OverwritePolicy,
) -> Result<EntryInfo, OpsError> {
    let mounts = MountTable::load();
    let source = resolve_source(config, root_name, raw_path, &mounts)?;
    if source.root.read_only {
        return Err(OpsError::RootReadOnly);
    }

    let name = validate_name(new_name)?;
    let parent = source.lexical.parent().ok_or(OpsError::InvalidPath)?;
    let destination = parent.join(&name);
    let target_relative = if source.relative.contains('/') {
        let prefix = source
            .relative
            .rsplit_once('/')
            .map(|(prefix, _)| prefix)
            .unwrap_or("");
        format!("{prefix}/{name}")
    } else {
        name.clone()
    };

    if destination == source.lexical {
        return describe_entry(&source.relative, &source.lexical);
    }

    scan_tree(&source.lexical, &mounts)?;

    let prepared = prepare_destination_with_mounts(
        config,
        connection,
        user,
        root_name,
        &target_relative,
        policy,
        &mounts,
    )?;

    let source_parent_path = source.lexical.parent().ok_or(OpsError::InvalidPath)?;
    let source_name = source.lexical.file_name().ok_or(OpsError::InvalidPath)?;
    let target_parent_path = prepared.path.parent().ok_or(OpsError::InvalidPath)?;
    let target_name = prepared.path.file_name().ok_or(OpsError::InvalidPath)?;
    let source_parent = open_dir_checked(&source.root.path, source_parent_path)?;
    let target_parent = open_dir_checked(&prepared.root.path, target_parent_path)?;
    rename_checked(
        &source_parent,
        source_name,
        &source.metadata,
        &target_parent,
        target_name,
    )?;

    describe_entry(&prepared.relative, &prepared.path)
}

/// Copia sem seguir o symlink final: o link é copiado como link.
pub fn copy_entry(
    config: &Config,
    connection: &Connection,
    user: &str,
    transfer: Transfer<'_>,
) -> Result<EntryInfo, OpsError> {
    let mounts = MountTable::load();
    let source = resolve_source(config, transfer.source_root, transfer.source_path, &mounts)?;
    let target_path = validate_relative_path(transfer.target_path)?;
    if transfer.source_root == transfer.target_root
        && validate_relative_path(transfer.source_path)? == target_path
    {
        return Err(OpsError::Conflict {
            existing: source.relative.clone(),
        });
    }

    let needed = scan_tree(&source.lexical, &mounts)?;

    let prepared = prepare_destination_with_mounts(
        config,
        connection,
        user,
        transfer.target_root,
        transfer.target_path,
        transfer.policy,
        &mounts,
    )?;

    reject_recursive_copy(&source, &prepared.path)?;

    ensure_space(prepared.path.parent().ok_or(OpsError::InvalidPath)?, needed)?;

    let source_path = source
        .canonical
        .as_deref()
        .unwrap_or(&source.lexical)
        .to_path_buf();

    copy_tree_verified(
        &source.root.path,
        &source_path,
        &prepared.root.path,
        &prepared.path,
        &mounts,
    )?;

    audit(
        "copiar",
        user,
        &prepared.root.name,
        &prepared.relative,
        needed,
        "ok",
    );
    describe_entry(&prepared.relative, &prepared.path)
}

/// Move de verdade: rename no mesmo filesystem; cópia e lixeira na origem
/// quando as raízes são diferentes ou o rename cruza dispositivos.
pub fn move_entry(
    config: &Config,
    connection: &Connection,
    user: &str,
    transfer: Transfer<'_>,
) -> Result<EntryInfo, OpsError> {
    let mounts = MountTable::load();
    let source = resolve_source(config, transfer.source_root, transfer.source_path, &mounts)?;
    if source.root.read_only {
        return Err(OpsError::RootReadOnly);
    }
    let target_path = validate_relative_path(transfer.target_path)?;
    if transfer.source_root == transfer.target_root
        && validate_relative_path(transfer.source_path)? == target_path
    {
        return describe_entry(&source.relative, &source.lexical);
    }

    let needed = scan_tree(&source.lexical, &mounts)?;

    let prepared = prepare_destination_with_mounts(
        config,
        connection,
        user,
        transfer.target_root,
        transfer.target_path,
        transfer.policy,
        &mounts,
    )?;

    if source.lexical == prepared.path {
        return describe_entry(&prepared.relative, &prepared.path);
    }
    reject_recursive_copy(&source, &prepared.path)?;

    let same_root = source.root.name == prepared.root.name;
    let renamed = if same_root {
        let source_parent_path = source.lexical.parent().ok_or(OpsError::InvalidPath)?;
        let source_name = source.lexical.file_name().ok_or(OpsError::InvalidPath)?;
        let target_parent_path = prepared.path.parent().ok_or(OpsError::InvalidPath)?;
        let target_name = prepared.path.file_name().ok_or(OpsError::InvalidPath)?;
        let source_parent = open_dir_checked(&source.root.path, source_parent_path)?;
        let target_parent = open_dir_checked(&prepared.root.path, target_parent_path)?;
        match rename_checked(
            &source_parent,
            source_name,
            &source.metadata,
            &target_parent,
            target_name,
        ) {
            Ok(()) => true,
            Err(OpsError::CrossDevice) => false,
            Err(error) => return Err(error),
        }
    } else {
        false
    };

    if !renamed {
        ensure_space(prepared.path.parent().ok_or(OpsError::InvalidPath)?, needed)?;
        let source_path = source
            .canonical
            .as_deref()
            .unwrap_or(&source.lexical)
            .to_path_buf();
        copy_tree_verified(
            &source.root.path,
            &source_path,
            &prepared.root.path,
            &prepared.path,
            &mounts,
        )?;
        move_to_trash_at(
            config,
            connection,
            user,
            &source.root,
            &source.relative,
            &source.lexical,
            &source.metadata,
            &mounts,
        )?;
    }

    audit(
        "mover",
        user,
        &prepared.root.name,
        &prepared.relative,
        prepared.path.metadata().map(|item| item.len()).unwrap_or(0),
        "ok",
    );
    describe_entry(&prepared.relative, &prepared.path)
}

/// Resultado da extração de um ZIP para uma pasta nova.
#[derive(Debug, Clone, Serialize)]
pub struct ExtractZipResult {
    pub path: String,
    pub entries: usize,
    pub bytes: u64,
}

/// Extrai um arquivo `.zip` para uma pasta nova ao lado do arquivo.
///
/// A pasta de destino é criada primeiro com a política de conflito escolhida.
/// Caminhos absolutos, `..`, links simbólicos e outros tipos especiais são
/// recusados; nada é extraído fora da pasta nova.
pub fn extract_zip(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    raw_path: &str,
    policy: OverwritePolicy,
) -> Result<ExtractZipResult, OpsError> {
    const MAX_EXTRACT_ENTRIES: usize = 20_000;

    let mounts = MountTable::load();
    let source = resolve_source(config, root_name, raw_path, &mounts)?;
    if source.root.read_only {
        return Err(OpsError::RootReadOnly);
    }
    if source.kind != EntryKind::File {
        return Err(OpsError::Unsupported(
            "só é possível extrair um arquivo ZIP",
        ));
    }

    let file_name = source
        .lexical
        .file_name()
        .and_then(OsStr::to_str)
        .ok_or(OpsError::InvalidPath)?;
    if !file_name.to_ascii_lowercase().ends_with(".zip") {
        return Err(OpsError::Unsupported("o arquivo precisa ter extensão .zip"));
    }
    let stem = file_name[..file_name.len() - 4].trim();
    let folder_name = validate_name(if stem.is_empty() { "arquivo" } else { stem })
        .unwrap_or_else(|_| "arquivo".to_string());
    let parent_prefix = source
        .relative
        .rsplit_once('/')
        .map(|(prefix, _)| prefix.to_string())
        .unwrap_or_default();
    let target_raw = if parent_prefix.is_empty() {
        folder_name
    } else {
        format!("{parent_prefix}/{folder_name}")
    };

    let prepared = prepare_destination_with_mounts(
        config,
        connection,
        user,
        root_name,
        &target_raw,
        policy,
        &mounts,
    )?;
    let root_canonical = fs::canonicalize(&prepared.root.path).map_err(map_io)?;

    let file = File::open(&source.lexical).map_err(map_io)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|_| OpsError::Unsupported("arquivo ZIP inválido ou corrompido"))?;
    if archive.len() > MAX_EXTRACT_ENTRIES {
        return Err(OpsError::TooLarge {
            limit: MAX_EXTRACT_ENTRIES as u64,
            size: archive.len() as u64,
        });
    }

    // Primeira passada: valida todos os nomes e tipos antes de criar a pasta.
    let mut expected_bytes = 0_u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| OpsError::Unsupported("arquivo ZIP inválido ou corrompido"))?;
        let Some(relative) = entry.enclosed_name() else {
            return Err(OpsError::Unsupported("ZIP contém caminho inválido"));
        };
        if relative
            .components()
            .any(|component| component.as_os_str() == OsStr::new(RESERVED_TRASH_DIR))
        {
            return Err(OpsError::Unsupported(
                "ZIP contém nome reservado da lixeira",
            ));
        }
        if let Some(mode) = entry.unix_mode() {
            let kind = mode & 0o170000;
            if kind == 0o120000 {
                return Err(OpsError::Unsupported("ZIP contém link simbólico"));
            }
            if kind != 0 && kind != 0o100000 && kind != 0o040000 {
                return Err(OpsError::Unsupported(
                    "ZIP contém tipo de arquivo não suportado",
                ));
            }
        }
        expected_bytes = expected_bytes.saturating_add(entry.size());
    }
    let parent_path = prepared.path.parent().ok_or(OpsError::InvalidPath)?;
    ensure_space(parent_path, expected_bytes)?;

    fs::create_dir(&prepared.path).map_err(map_io)?;
    let cleanup = |path: &Path| {
        let _ = fs::remove_dir_all(path);
    };
    if let Err(error) =
        fs::set_permissions(&prepared.path, fs::Permissions::from_mode(directory_mode()))
    {
        tracing::warn!(%error, "não foi possível aplicar o modo da pasta extraída");
    }

    let result = (|| -> Result<(usize, u64), OpsError> {
        let mut entries = 0_usize;
        let mut bytes = 0_u64;
        for index in 0..archive.len() {
            let mut entry = archive
                .by_index(index)
                .map_err(|_| OpsError::Unsupported("arquivo ZIP inválido ou corrompido"))?;
            let relative = entry
                .enclosed_name()
                .ok_or(OpsError::Unsupported("ZIP contém caminho inválido"))?;
            let destination = prepared.path.join(&relative);
            if entry.is_dir() {
                fs::create_dir_all(&destination).map_err(map_io)?;
                continue;
            }
            let parent = destination.parent().ok_or(OpsError::InvalidPath)?;
            fs::create_dir_all(parent).map_err(map_io)?;
            let canonical_parent = fs::canonicalize(parent).map_err(map_io)?;
            if !canonical_parent.starts_with(&root_canonical) {
                return Err(OpsError::InvalidPath);
            }
            let mut output = File::create(&destination).map_err(map_io)?;
            let written = io::copy(&mut entry, &mut output).map_err(map_io)?;
            bytes = bytes.saturating_add(written);
            entries += 1;
        }
        Ok((entries, bytes))
    })();

    let (entries, bytes) = match result {
        Ok(value) => value,
        Err(error) => {
            cleanup(&prepared.path);
            return Err(error);
        }
    };

    audit(
        "extrair_zip",
        user,
        &prepared.root.name,
        &prepared.relative,
        bytes,
        "ok",
    );
    Ok(ExtractZipResult {
        path: prepared.relative,
        entries,
        bytes,
    })
}

/// Remove uma entrada da raiz e a coloca na lixeira.
pub fn delete_entry(
    config: &Config,
    connection: &Connection,
    user: &str,
    root_name: &str,
    raw_path: &str,
) -> Result<TrashItem, OpsError> {
    let mounts = MountTable::load();
    let source = resolve_source(config, root_name, raw_path, &mounts)?;
    if source.root.read_only {
        return Err(OpsError::RootReadOnly);
    }

    let record = move_to_trash_at(
        config,
        connection,
        user,
        &source.root,
        &source.relative,
        &source.lexical,
        &source.metadata,
        &mounts,
    )?;

    Ok(record.into())
}

/// Caminho de um objeto dentro de uma lixeira já validada.
fn trash_object_in(trash_dir: &Path, id: &str) -> Result<PathBuf, OpsError> {
    if id.is_empty()
        || id == "."
        || id == ".."
        || id == TRASH_META_DIR
        || id == TRASH_MARKER_FILE
        || id.contains(['/', '\\', '\0'])
    {
        return Err(OpsError::Internal);
    }
    let candidate = trash_dir.join(id);
    if candidate.parent() != Some(trash_dir) {
        return Err(OpsError::Internal);
    }
    Ok(candidate)
}

/// Identidade do mount do diretório, usada para escolher a lixeira da mesma
/// montagem sem confundir bind mounts que compartilham `st_dev`.
fn path_mount_id(path: &Path) -> Option<u64> {
    let directory = filesystem::open_directory_nofollow(path).ok()?;
    filesystem::descriptor_mount_id(&directory).ok().flatten()
}

/// Topo da montagem que contém a origem, visto de dentro da raiz.
///
/// `rename` só é instantâneo dentro do mesmo mount; para uma origem em outra
/// montagem, a lixeira escondida fica no topo dessa montagem (a própria raiz
/// ou o ponto de montagem aninhado mais alto).
fn trash_anchor_for_source(
    root: &RootConfig,
    source: &Path,
    mounts: &MountTable,
) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;

    let root_path = root.path.as_path();
    let mut current = source.parent()?.to_path_buf();
    loop {
        if current == root_path {
            return Some(current);
        }
        if !current.starts_with(root_path) {
            return None;
        }
        let parent = current.parent()?.to_path_buf();
        if !parent.starts_with(root_path) {
            return None;
        }
        let boundary = mounts.is_mount_point(&current)
            || match (
                fs::symlink_metadata(&current),
                fs::symlink_metadata(&parent),
            ) {
                (Ok(child), Ok(parent)) => child.dev() != parent.dev(),
                _ => true,
            }
            || match (path_mount_id(&current), path_mount_id(&parent)) {
                (Some(child), Some(parent)) => child != parent,
                _ => false,
            };
        if boundary {
            return Some(current);
        }
        current = parent;
    }
}

/// Confere que um diretório `.cais-trash` é uma lixeira válida do Cais.
///
/// Nunca segue symlink: exige diretório comum, modo 0700, marcador regular com
/// o conteúdo esperado e caminho canônico igual ao informado.
fn validate_hidden_trash_dir(path: &Path) -> Result<(), OpsError> {
    if !path.is_absolute() || path.file_name() != Some(OsStr::new(RESERVED_TRASH_DIR)) {
        return Err(OpsError::Internal);
    }
    let metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(OpsError::Internal);
    }
    if metadata.permissions().mode() & 0o777 != 0o700 {
        return Err(OpsError::Internal);
    }
    let canonical = fs::canonicalize(path).map_err(map_io)?;
    if canonical != path {
        return Err(OpsError::Internal);
    }
    let parent = path.parent().ok_or(OpsError::Internal)?;
    let directory = open_dir_checked(parent, path)?;
    let marker = stat_at(&directory, OsStr::new(TRASH_MARKER_FILE))?;
    if marker.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Err(OpsError::Internal);
    }
    let marker_path = path.join(TRASH_MARKER_FILE);
    let mut file = filesystem::open_file_nonblock(parent, &marker_path).map_err(map_browse)?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(128)
        .read_to_end(&mut bytes)
        .map_err(map_io)?;
    if bytes != TRASH_DIR_MARKER {
        return Err(OpsError::Internal);
    }
    Ok(())
}

/// Cria ou valida `.cais-trash` no topo da raiz ou do mount.
///
/// Se já existir algo com esse nome que não seja uma lixeira válida (por
/// exemplo, um symlink ou uma pasta do usuário), devolve erro sem tocar nela;
/// o chamador cai no fallback de cópia para a lixeira central.
fn ensure_hidden_trash_dir(anchor: &Path) -> Result<PathBuf, OpsError> {
    let anchor_metadata = fs::symlink_metadata(anchor).map_err(map_io)?;
    if anchor_metadata.file_type().is_symlink() || !anchor_metadata.is_dir() {
        return Err(OpsError::Internal);
    }
    let canonical_anchor = fs::canonicalize(anchor).map_err(map_io)?;
    if canonical_anchor != anchor {
        return Err(OpsError::Internal);
    }
    let anchor_dir = open_dir_checked(anchor, anchor)?;
    let name = OsStr::new(RESERVED_TRASH_DIR);
    let candidate = anchor.join(RESERVED_TRASH_DIR);

    match stat_at(&anchor_dir, name) {
        Ok(_) => {
            validate_hidden_trash_dir(&candidate)?;
            return Ok(candidate);
        }
        Err(OpsError::NotFound) => {}
        Err(error) => return Err(error),
    }

    match mkdir_at(&anchor_dir, name, 0o700) {
        Ok(()) => {}
        Err(OpsError::Conflict { .. }) => {
            validate_hidden_trash_dir(&candidate)?;
            return Ok(candidate);
        }
        Err(error) => return Err(error),
    }

    let directory = match open_dir_at(&anchor_dir, name) {
        Ok(directory) => directory,
        Err(error) => {
            let _ = unlink_at(&anchor_dir, name, true);
            return Err(error);
        }
    };
    if let Err(error) = directory
        .file
        .set_permissions(fs::Permissions::from_mode(0o700))
    {
        drop(directory);
        let _ = unlink_at(&anchor_dir, name, true);
        return Err(map_io(error));
    }
    let marker_result = (|| -> Result<(), OpsError> {
        let mut marker = create_file_at(&directory, OsStr::new(TRASH_MARKER_FILE))?;
        marker.write_all(TRASH_DIR_MARKER).map_err(map_io)?;
        marker.sync_all().map_err(map_io)?;
        Ok(())
    })();
    if let Err(error) = marker_result {
        let _ = unlink_at(&directory, OsStr::new(TRASH_MARKER_FILE), false);
        drop(directory);
        let _ = unlink_at(&anchor_dir, name, true);
        return Err(error);
    }
    drop(directory);
    validate_hidden_trash_dir(&candidate)?;
    Ok(candidate)
}

/// Localiza a lixeira física e o objeto de um registro do banco.
fn trash_location(config: &Config, item: &TrashRecord) -> Result<(PathBuf, PathBuf), OpsError> {
    let trash_dir = match item.trash_dir.as_deref() {
        Some(stored) => {
            let path = PathBuf::from(stored);
            validate_hidden_trash_dir(&path)?;
            path
        }
        None => fs::canonicalize(config.trash_dir()).map_err(map_io)?,
    };
    let physical = trash_object_in(&trash_dir, &item.id)?;
    Ok((trash_dir, physical))
}

/// Manifesto de recuperação gravado antes da linha do banco e do objeto.
///
/// Se o processo cair entre a cópia para a lixeira e o registro no SQLite, a
/// limpeza consegue provar de onde o objeto veio e nunca o descarta às cegas.
#[derive(Debug, Serialize, Deserialize)]
struct TrashManifest {
    record: TrashRecord,
    source_dev: u64,
    source_ino: u64,
}

fn trash_meta_dir(trash_dir: &Path) -> PathBuf {
    trash_dir.join(TRASH_META_DIR)
}

fn ensure_trash_meta_dir(trash_dir: &Path) -> Result<PathBuf, OpsError> {
    let directory = trash_meta_dir(trash_dir);
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => {
            tracing::error!("o diretório de manifestos da lixeira não é um diretório comum");
            return Err(OpsError::Internal);
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match fs::create_dir(&directory) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(map_io(error)),
            }
            let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
        }
        Err(error) => return Err(map_io(error)),
    }
    Ok(directory)
}

pub(crate) fn write_trash_manifest(
    trash_dir: &Path,
    record: &TrashRecord,
    metadata: &Metadata,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let manifest = TrashManifest {
        record: TrashRecord {
            ready: true,
            ..record.clone()
        },
        source_dev: metadata.dev(),
        source_ino: metadata.ino(),
    };
    let bytes = serde_json::to_vec(&manifest).map_err(|error| {
        tracing::error!(%error, "falha ao serializar manifesto da lixeira");
        OpsError::Internal
    })?;
    let directory = ensure_trash_meta_dir(trash_dir)?;
    let destination = directory.join(format!("{}.json", record.id));
    let temporary = directory.join(format!(".{}.{}.tmp", record.id, Uuid::new_v4()));

    let result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, &destination)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(map_io)
}

fn read_trash_manifest(trash_dir: &Path, id: &str) -> Option<TrashManifest> {
    let path = trash_meta_dir(trash_dir).join(format!("{id}.json"));
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            tracing::error!(%error, id = %log_field(id), "falha ao ler manifesto da lixeira");
            return None;
        }
    };
    match serde_json::from_slice(&bytes) {
        Ok(manifest) => Some(manifest),
        Err(error) => {
            tracing::error!(%error, id = %log_field(id), "manifesto da lixeira inválido; objeto preservado");
            None
        }
    }
}

fn remove_trash_manifest(trash_dir: &Path, id: &str) {
    let path = trash_meta_dir(trash_dir).join(format!("{id}.json"));
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(
            %error,
            id = %log_field(id),
            "falha ao remover manifesto da lixeira"
        ),
    }
}

/// Confere se a origem ainda é exatamente o objeto que gerou o manifesto.
fn manifest_origin_matches(config: &Config, manifest: &TrashManifest) -> bool {
    use std::os::unix::fs::MetadataExt;

    let Some(root) = config
        .roots
        .iter()
        .find(|root| root.name == manifest.record.root_name)
    else {
        return false;
    };
    let Ok(relative) = validate_relative_path(&manifest.record.original_path) else {
        return false;
    };
    match fs::symlink_metadata(root.path.join(relative)) {
        Ok(metadata) => {
            metadata.dev() == manifest.source_dev && metadata.ino() == manifest.source_ino
        }
        Err(_) => false,
    }
}

/// Remove reserva e objeto quando nada foi confirmado. Se o objeto não puder
/// ser removido, a linha pendente fica para a reconciliação preservar.
fn discard_trash_reservation(
    connection: &Connection,
    trash_dir: &Path,
    id: &str,
    object: Option<&Path>,
    mounts: &MountTable,
) {
    if object.is_none() && fs::symlink_metadata(trash_dir.join(id)).is_ok() {
        tracing::error!(
            id = %log_field(id),
            "objeto inesperado já está na lixeira; reserva mantida para reconciliação"
        );
        return;
    }
    if let Some(path) = object
        && let Err(error) = remove_path_checked(path, trash_dir, mounts)
    {
        tracing::error!(
            %error,
            id = %log_field(id),
            "falha ao desfazer objeto da lixeira; reserva mantida para reconciliação"
        );
        return;
    }
    if let Err(error) = db::delete_trash_row(connection, id) {
        tracing::error!(%error, id = %log_field(id), "falha ao remover reserva da lixeira");
        return;
    }
    remove_trash_manifest(trash_dir, id);
}

#[allow(clippy::too_many_arguments)]
fn move_to_trash_at(
    config: &Config,
    connection: &Connection,
    user: &str,
    root: &RootConfig,
    relative: &str,
    source: &Path,
    metadata: &Metadata,
    mounts: &MountTable,
) -> Result<TrashRecord, OpsError> {
    use std::os::unix::fs::MetadataExt;

    let size = scan_tree(source, mounts)?;

    let central_dir = config.trash_dir();
    fs::create_dir_all(&central_dir).map_err(map_io)?;
    let _ = fs::set_permissions(&central_dir, fs::Permissions::from_mode(0o700));
    let central_dir = fs::canonicalize(&central_dir).map_err(map_io)?;
    let central_parent = open_dir_checked(&central_dir, &central_dir)?;

    let source_parent_path = source.parent().ok_or(OpsError::InvalidPath)?;
    let source_name = source.file_name().ok_or(OpsError::InvalidPath)?;
    let source_parent = open_dir_checked(&root.path, source_parent_path)?;
    let source_mount = source_parent.mount_id()?;
    let central_mount = central_parent.mount_id()?;

    let (trash_dir, trash_parent, hidden) = if source_mount == central_mount {
        (central_dir, central_parent, false)
    } else {
        match trash_anchor_for_source(root, source, mounts) {
            Some(anchor) => match ensure_hidden_trash_dir(&anchor) {
                Ok(hidden_dir) => match open_dir_checked(&hidden_dir, &hidden_dir) {
                    Ok(hidden_parent) => {
                        if hidden_parent.mount_id()? == source_mount {
                            (hidden_dir, hidden_parent, true)
                        } else {
                            tracing::warn!(
                                "a lixeira da mesma montagem ficou em outro mount; usando a lixeira central"
                            );
                            (central_dir, central_parent, false)
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            "não foi possível abrir a lixeira da mesma montagem; usando a lixeira central"
                        );
                        (central_dir, central_parent, false)
                    }
                },
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "não foi possível preparar a lixeira da mesma montagem; usando a lixeira central"
                    );
                    (central_dir, central_parent, false)
                }
            },
            None => {
                tracing::warn!(
                    "origem fora da raiz ao escolher a lixeira da mesma montagem; usando a lixeira central"
                );
                (central_dir, central_parent, false)
            }
        }
    };

    let id = Uuid::new_v4().to_string();
    let destination = trash_dir.join(&id);
    let now = db::now_ms();
    let mut record = TrashRecord {
        id: id.clone(),
        root_name: root.name.clone(),
        original_path: relative.to_string(),
        kind: kind_label(filesystem::entry_kind(metadata)).to_string(),
        size_bytes: i64::try_from(size).unwrap_or(i64::MAX),
        mode: i64::from(metadata.permissions().mode() & 0o7777),
        deleted_at_ms: now,
        expires_at_ms: now.saturating_add(config.trash_retention_seconds() * 1000),
        deleted_by: user.to_string(),
        ready: false,
        trash_dir: hidden.then(|| trash_dir.to_string_lossy().into_owned()),
    };

    // A ordem importa: manifesto, linha pendente, objeto e só então remoção da
    // origem. Um crash em qualquer ponto deixa a origem intacta ou uma cópia
    // registrada/recuperável, nunca um objeto anônimo que a limpeza apagaria.
    write_trash_manifest(&trash_dir, &record, metadata)?;
    if let Err(error) = db::insert_trash(connection, &record) {
        tracing::error!(
            %error,
            id = %log_field(&id),
            "falha ao reservar item na lixeira; a origem não foi tocada"
        );
        remove_trash_manifest(&trash_dir, &id);
        return Err(OpsError::Internal);
    }

    let target_name = OsStr::new(&id);

    let renamed = match rename_checked_with_directory_fallback(
        &source_parent,
        source_name,
        &root.path,
        source,
        metadata,
        &trash_parent,
        target_name,
    ) {
        Ok(()) => true,
        Err(OpsError::CrossDevice) => false,
        Err(error) => {
            tracing::error!(
                %error,
                id = %log_field(&id),
                "falha ao mover para a lixeira; a origem não foi tocada"
            );
            discard_trash_reservation(connection, &trash_dir, &id, None, mounts);
            return Err(error);
        }
    };

    if !renamed {
        tracing::warn!(
            origem = %log_field(&source.to_string_lossy()),
            destino = %log_field(&destination.to_string_lossy()),
            "rename cruzou dispositivos (EXDEV); copiando para a lixeira antes de confirmar o registro"
        );
        if let Err(error) = copy_tree_verified(&root.path, source, &trash_dir, &destination, mounts)
        {
            tracing::error!(
                %error,
                id = %log_field(&id),
                "falha ao copiar para a lixeira; a origem não foi tocada"
            );
            discard_trash_reservation(connection, &trash_dir, &id, None, mounts);
            return Err(error);
        }
    }

    if let Err(error) = db::mark_trash_ready(connection, &id) {
        tracing::error!(
            %error,
            id = %log_field(&id),
            "falha ao confirmar item da lixeira; tentando reverter"
        );
        if renamed {
            let object_metadata = fs::symlink_metadata(&destination).map_err(map_io)?;
            if let Err(rollback) = rename_checked(
                &trash_parent,
                target_name,
                &object_metadata,
                &source_parent,
                source_name,
            ) {
                tracing::error!(
                    %rollback,
                    id = %log_field(&id),
                    "falha ao devolver o item após erro no banco; reserva preservada para reconciliação"
                );
            } else {
                discard_trash_reservation(connection, &trash_dir, &id, None, mounts);
            }
        } else {
            discard_trash_reservation(connection, &trash_dir, &id, Some(&destination), mounts);
        }
        return Err(OpsError::Internal);
    }

    if !renamed
        && let Err(error) = remove_source_at(
            &source_parent,
            source_name,
            metadata,
            &root.path,
            mounts,
            metadata.dev(),
        )
    {
        // A cópia foi verificada e já está registrada. Se a remoção da origem
        // parou no meio, apagar a cópia perderia justamente o que já saiu.
        tracing::error!(
            %error,
            id = %log_field(&id),
            "falha ao remover a origem após copiar; cópia íntegra preservada na lixeira"
        );
        remove_trash_manifest(&trash_dir, &id);
        return Err(error);
    }

    record.ready = true;
    remove_trash_manifest(&trash_dir, &id);
    audit("lixeira", user, &root.name, relative, size, "ok");
    Ok(record)
}

/// Esvazia a lixeira de verdade. Falhas são registradas e contadas.
pub fn empty_trash(
    config: &Config,
    connection: &Connection,
    user: &str,
) -> Result<EmptyTrashResult, OpsError> {
    let mounts = MountTable::load();
    empty_trash_with_mounts(config, connection, user, &mounts)
}

/// Esvazia a lixeira usando uma foto de mounts já carregada pelo chamador.
///
/// Uma foto por request é o comportamento correto desta checagem: montagens
/// que mudem no meio da operação ainda são barradas pela conferência de
/// `st_dev`/`mnt_id` de cada descritor.
pub(crate) fn empty_trash_with_mounts(
    config: &Config,
    connection: &Connection,
    user: &str,
    mounts: &MountTable,
) -> Result<EmptyTrashResult, OpsError> {
    let items = db::all_trash(connection).map_err(|error| {
        tracing::debug!(%error, "falha ao listar a lixeira");
        OpsError::Internal
    })?;

    let mut result = EmptyTrashResult {
        removed: 0,
        failed: 0,
        bytes: 0,
    };

    for item in items {
        if !config.roots.iter().any(|r| r.name == item.root_name) {
            continue;
        }
        if trash_record_touches_mount(config, &item, mounts) {
            tracing::error!(
                id = %item.id,
                "item da lixeira aponta para mount; esvaziamento recusado para este item"
            );
            result.failed += 1;
            continue;
        }
        let (trash_root, physical) = match trash_location(config, &item) {
            Ok(value) => value,
            Err(error) => {
                tracing::error!(
                    %error,
                    id = %item.id,
                    "não foi possível localizar o item da lixeira; ele será preservado"
                );
                result.failed += 1;
                continue;
            }
        };
        match remove_path_checked(&physical, &trash_root, mounts) {
            Ok(()) => {
                if let Err(error) = db::delete_trash_row(connection, &item.id) {
                    tracing::error!(%error, id = %item.id, "falha ao remover linha da lixeira");
                    result.failed += 1;
                    continue;
                }
                remove_trash_manifest(&trash_root, &item.id);
                result.removed += 1;
                result.bytes = result
                    .bytes
                    .saturating_add(u64::try_from(item.size_bytes).unwrap_or(0));
                audit(
                    "lixeira_esvaziada",
                    user,
                    &item.root_name,
                    &item.original_path,
                    u64::try_from(item.size_bytes).unwrap_or(0),
                    "ok",
                );
            }
            Err(error) => {
                tracing::error!(
                    %error,
                    id = %item.id,
                    "não foi possível apagar o item da lixeira; ele será tentado de novo"
                );
                result.failed += 1;
            }
        }
    }

    Ok(result)
}

/// Reaplica o modo registrado sem seguir symlink.
fn apply_recorded_mode(root: &Path, path: &Path, mode: i64) -> Result<(), OpsError> {
    let metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if metadata.file_type().is_symlink() {
        return Ok(());
    }
    let mode = (u32::try_from(mode).unwrap_or(0) & 0o7777) as libc::mode_t;
    if metadata.is_dir() {
        let directory = open_dir_checked(root, path)?;
        directory
            .file
            .set_permissions(fs::Permissions::from_mode(mode))
            .map_err(map_io)?;
    } else if metadata.is_file() {
        let file = filesystem::open_file(root, path).map_err(map_browse)?;
        file.set_permissions(fs::Permissions::from_mode(mode))
            .map_err(map_io)?;
    }
    Ok(())
}

/// Restaura um item para a raiz original, exigindo política de conflito.
pub fn restore_trash(
    config: &Config,
    connection: &Connection,
    user: &str,
    id: &str,
    policy: OverwritePolicy,
) -> Result<EntryInfo, OpsError> {
    let item = db::get_trash(connection, id)
        .map_err(|error| {
            tracing::debug!(%error, "falha ao buscar item da lixeira");
            OpsError::Internal
        })?
        .filter(|item| item.ready)
        .ok_or(OpsError::NotFound)?;

    let root = find_root(config, &item.root_name).map_err(|_| OpsError::NotFound)?;
    if root.read_only {
        return Err(OpsError::RootReadOnly);
    }

    let (trash_dir, physical) = trash_location(config, &item)?;
    let mounts = MountTable::load();
    scan_tree(&physical, &mounts)?;
    let metadata = fs::symlink_metadata(&physical).map_err(map_io)?;

    let prepared = prepare_destination_with_mounts(
        config,
        connection,
        user,
        &root.name,
        &item.original_path,
        policy,
        &mounts,
    )
    .map_err(|error| match error {
        OpsError::NotFound => OpsError::MissingParent,
        other => other,
    })?;

    move_path(
        &physical,
        &prepared.path,
        &trash_dir,
        &root.path,
        &metadata,
        &mounts,
    )?;

    // O rename/cópia preserva o modo, mas o registro é a autoridade final.
    // Reaplica de forma segura e não falha a restauração se o dono do serviço
    // não puder alterar o modo (por exemplo, arquivo de outro usuário).
    if let Err(error) = apply_recorded_mode(&root.path, &prepared.path, item.mode) {
        tracing::warn!(
            %error,
            id = %item.id,
            "não foi possível reaplicar o modo registrado na restauração"
        );
    }

    if let Err(error) = db::delete_trash_row(connection, &item.id) {
        tracing::error!(%error, id = %item.id, "falha ao remover item restaurado da lixeira");
        return Err(OpsError::Internal);
    }
    remove_trash_manifest(&trash_dir, &item.id);

    audit(
        "restaurar",
        user,
        &root.name,
        &prepared.relative,
        u64::try_from(item.size_bytes).unwrap_or(0),
        "ok",
    );
    describe_entry(&prepared.relative, &prepared.path)
}

/// Limpeza agendada da lixeira. Cada item removido ou falho é logado.
pub fn purge_expired_trash(config: &Config, connection: &Connection, now_ms: i64) -> (usize, u64) {
    let mounts = MountTable::load();
    let mut removed = 0usize;
    let mut bytes = 0u64;

    for _ in 0..10 {
        let items = match db::expired_trash(connection, now_ms, 200) {
            Ok(items) if !items.is_empty() => items,
            Ok(_) => break,
            Err(error) => {
                tracing::error!(%error, "falha ao consultar itens vencidos da lixeira");
                break;
            }
        };

        let mut batch_removed = 0usize;
        for item in items {
            if trash_record_touches_mount(config, &item, &mounts) {
                tracing::error!(
                    id = %item.id,
                    "item vencido aponta para mount; limpeza recusada para este item"
                );
                continue;
            }
            let (trash_root, physical) = match trash_location(config, &item) {
                Ok(value) => value,
                Err(error) => {
                    tracing::error!(
                        %error,
                        id = %item.id,
                        "não foi possível localizar item vencido da lixeira; preservado"
                    );
                    continue;
                }
            };
            match remove_path_checked(&physical, &trash_root, &mounts) {
                Ok(()) => {
                    if let Err(error) = db::delete_trash_row(connection, &item.id) {
                        tracing::error!(%error, id = %item.id, "falha ao remover linha vencida");
                        continue;
                    }
                    remove_trash_manifest(&trash_root, &item.id);
                    removed += 1;
                    batch_removed += 1;
                    bytes = bytes.saturating_add(u64::try_from(item.size_bytes).unwrap_or(0));
                    tracing::info!(
                        id = %item.id,
                        raiz = %log_field(&item.root_name),
                        caminho = %log_field(&item.original_path),
                        tamanho = item.size_bytes,
                        "item vencido removido da lixeira"
                    );
                }
                Err(error) => {
                    tracing::error!(
                        %error,
                        id = %item.id,
                        "falha ao remover item vencido da lixeira; será tentado de novo"
                    );
                }
            }
        }

        if batch_removed == 0 {
            break;
        }
    }

    (removed, bytes)
}

/// Identidade capturada pelo descritor de criação, independente da permissão.
fn upload_identity(base: &Path, parent: &DirectoryFd, file: &Metadata) -> Result<String, OpsError> {
    use std::os::unix::fs::MetadataExt;
    let root = fs::metadata(base).map_err(map_io)?;
    let dir = parent.file.metadata().map_err(map_io)?;
    Ok(format!(
        "{}:{}:{}:{}:{}:{}:{:?}",
        root.dev(),
        root.ino(),
        dir.dev(),
        dir.ino(),
        file.dev(),
        file.ino(),
        file.created().ok()
    ))
}

fn valid_upload_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|v| v.get_version_num() == 4 && v.to_string() == id)
}

fn remove_expired(config: &Config, item: &db::PendingUpload) -> Result<(), OpsError> {
    if !valid_upload_id(&item.id) {
        return Err(OpsError::InvalidPath);
    }
    let name = format!("{RESERVED_UPLOAD_PREFIX}{}", item.id);
    let parent = item.temp.parent().ok_or(OpsError::InvalidPath)?;
    if item.temp.file_name() != Some(OsStr::new(&name))
        || fs::canonicalize(parent).map_err(map_io)? != parent
    {
        return Err(OpsError::InvalidPath);
    }
    // Antes da versão 22 só havia raízes administrativas.
    let base = match (&item.base, &item.identity) {
        (Some(base), Some(_)) => base,
        (None, None) => {
            &config
                .roots
                .iter()
                .find(|r| Some(&r.name) == item.legacy_root.as_ref())
                .ok_or(OpsError::InvalidPath)?
                .path
        }
        _ => return Err(OpsError::InvalidPath),
    };
    if !parent.starts_with(base)
        || fs::canonicalize(base).map_err(map_io)? != *base
        || item
            .target
            .as_ref()
            .is_some_and(|t| base.join(t).parent() != Some(parent))
    {
        return Err(OpsError::InvalidPath);
    }
    let dir = open_dir_checked(base, parent)?;
    let file = match fs::symlink_metadata(&item.temp) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(map_io(e)),
    };
    if !file.is_file() {
        return Err(OpsError::InvalidPath);
    }
    if let Some(expected) = &item.identity
        && upload_identity(base, &dir, &file)? != *expected
    {
        return Err(OpsError::InvalidPath);
    }
    verify_target_at(&dir, OsStr::new(&name), &file)?;
    unlink_at(&dir, OsStr::new(&name), false)
}

pub fn purge_expired_uploads(config: &Config, connection: &Connection, now_ms: i64) -> usize {
    let Ok(items) = db::expired_uploads(connection, now_ms) else {
        tracing::error!("falha ao consultar uploads vencidos");
        return 0;
    };
    let mut removed = 0;
    for item in items {
        if remove_expired(config, &item).is_err() {
            tracing::warn!(id=%item.id,"temporário indisponível ou alterado");
            if let Err(e) = connection.execute(
                "UPDATE upload_cleanup SET due=? WHERE id=?",
                rusqlite::params![now_ms.saturating_add(3600000), item.id],
            ) {
                tracing::error!(%e,"falha ao adiar limpeza")
            }
            continue;
        }
        if let Err(e) = db::delete_upload(connection, &item.id)
            .and_then(|_| connection.execute("DELETE FROM upload_cleanup WHERE id=?", [&item.id]))
        {
            tracing::error!(%e,"falha ao remover registro vencido");
            continue;
        }
        removed += 1;
    }
    removed
}

/// Remove temporários `.cais-upload-*` sem linha no banco e já vencidos.
pub fn purge_orphan_uploads(config: &Config, connection: &Connection, now_ms: i64) -> usize {
    let ttl_ms = config.upload_temp_ttl_seconds().saturating_mul(1000);
    let mut removed = 0usize;
    let mut visited = 0usize;
    let started = Instant::now();

    for root in &config.roots {
        let mut stack = vec![root.path.clone()];
        while let Some(directory) = stack.pop() {
            if visited >= MAX_COPY_ENTRIES || started.elapsed() > Duration::from_secs(10) {
                tracing::warn!(
                    raiz = %log_field(&root.name),
                    "varredura de temporários órfãos interrompida no limite"
                );
                break;
            }
            let Ok(entries) = fs::read_dir(&directory) else {
                continue;
            };
            for entry in entries.flatten() {
                visited += 1;
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    continue;
                };
                let path = entry.path();
                let Ok(metadata) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if name == RESERVED_TRASH_DIR {
                    continue;
                }

                if let Some(id) = name.strip_prefix(RESERVED_UPLOAD_PREFIX) {
                    if !valid_upload_id(id)
                        || !metadata.is_file()
                        || !older_than(&metadata, now_ms, ttl_ms)
                    {
                        continue;
                    }
                    match db::upload_temp_known(connection, &path.to_string_lossy()) {
                        Ok(true) => {}
                        Ok(false) => match fs::remove_file(&path) {
                            Ok(()) => {
                                removed += 1;
                                tracing::info!(
                                    raiz = %log_field(&root.name),
                                    caminho = %log_field(&path.to_string_lossy()),
                                    "temporário de upload órfão removido"
                                );
                            }
                            Err(error) => tracing::error!(
                                %error,
                                caminho = %log_field(&path.to_string_lossy()),
                                "falha ao remover temporário de upload órfão"
                            ),
                        },
                        Err(error) => tracing::error!(
                            %error,
                            caminho = %log_field(&path.to_string_lossy()),
                            "falha ao consultar temporário de upload órfão"
                        ),
                    }
                    continue;
                }

                if metadata.is_dir() {
                    stack.push(path);
                }
            }
        }
    }

    removed
}

/// Confirma ou descarta reservas que ficaram pendentes por crash/erro.
fn reconcile_pending_trash(
    config: &Config,
    connection: &Connection,
    now_ms: i64,
    mounts: &MountTable,
) -> usize {
    let cutoff = now_ms.saturating_sub(TRASH_PENDING_GRACE_MS);
    let items = match db::pending_trash(connection, cutoff, 500) {
        Ok(items) => items,
        Err(error) => {
            tracing::error!(%error, "falha ao consultar reservas pendentes da lixeira");
            return 0;
        }
    };

    let mut reconciled = 0usize;
    for item in items {
        let (trash_dir, physical) = match trash_location(config, &item) {
            Ok(value) => value,
            Err(error) => {
                tracing::error!(
                    %error,
                    id = %log_field(&item.id),
                    "falha ao localizar reserva pendente da lixeira; preservada"
                );
                continue;
            }
        };
        let metadata = match fs::symlink_metadata(&physical) {
            Ok(metadata) => Some(metadata),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => {
                tracing::error!(
                    %error,
                    id = %log_field(&item.id),
                    "falha ao ler reserva pendente da lixeira"
                );
                continue;
            }
        };

        if metadata.is_none() {
            match db::delete_trash_row(connection, &item.id) {
                Ok(()) => {
                    remove_trash_manifest(&trash_dir, &item.id);
                    reconciled += 1;
                    tracing::info!(
                        id = %log_field(&item.id),
                        "reserva pendente sem objeto removida; origem não foi tocada"
                    );
                }
                Err(error) => tracing::error!(
                    %error,
                    id = %log_field(&item.id),
                    "falha ao remover reserva pendente sem objeto"
                ),
            }
            continue;
        }

        let manifest = read_trash_manifest(&trash_dir, &item.id);
        let origin_intact = manifest
            .as_ref()
            .map(|manifest| manifest_origin_matches(config, manifest))
            .unwrap_or_else(|| trash_origin_exists(config, &item));

        if origin_intact {
            // A origem continua no lugar: o objeto é só uma cópia parcial ou
            // redundante de uma operação que não chegou a concluir.
            match remove_path_checked(&physical, &trash_dir, mounts) {
                Ok(()) => match db::delete_trash_row(connection, &item.id) {
                    Ok(()) => {
                        remove_trash_manifest(&trash_dir, &item.id);
                        reconciled += 1;
                        tracing::info!(
                            id = %log_field(&item.id),
                            "cópia pendente descartada; origem intacta"
                        );
                    }
                    Err(error) => tracing::error!(
                        %error,
                        id = %log_field(&item.id),
                        "falha ao remover reserva pendente após descartar cópia"
                    ),
                },
                Err(error) => tracing::error!(
                    %error,
                    id = %log_field(&item.id),
                    "falha ao descartar cópia pendente; origem intacta e objeto preservado"
                ),
            }
            continue;
        }

        // A origem sumiu: só confirma o item se o tamanho da cópia bate com o
        // registrado. Um objeto parcial fica preservado para inspeção.
        let expected = u64::try_from(item.size_bytes).unwrap_or(u64::MAX);
        let actual = scan_tree(&physical, mounts).ok();
        if actual == Some(expected) {
            match db::mark_trash_ready(connection, &item.id) {
                Ok(()) => {
                    remove_trash_manifest(&trash_dir, &item.id);
                    reconciled += 1;
                    tracing::warn!(
                        id = %log_field(&item.id),
                        "reserva pendente confirmada; a origem já havia sumido e a cópia foi preservada"
                    );
                }
                Err(error) => tracing::error!(
                    %error,
                    id = %log_field(&item.id),
                    "falha ao confirmar reserva pendente com origem ausente"
                ),
            }
        } else {
            tracing::error!(
                id = %log_field(&item.id),
                esperado = expected,
                encontrado = ?actual,
                "cópia pendente incompleta preservada para inspeção; nada foi apagado"
            );
        }
    }

    reconciled
}

fn trash_origin_exists(config: &Config, item: &TrashRecord) -> bool {
    let Some(root) = config.roots.iter().find(|root| root.name == item.root_name) else {
        return false;
    };
    let Ok(relative) = validate_relative_path(&item.original_path) else {
        return false;
    };
    fs::symlink_metadata(root.path.join(relative)).is_ok()
}

/// Varre uma lixeira física em busca de objetos e manifestos órfãos.
fn purge_orphan_trash_in_dir(
    config: &Config,
    connection: &Connection,
    trash_root: &Path,
    hidden: bool,
    now_ms: i64,
    ttl_ms: i64,
    mounts: &MountTable,
) -> usize {
    let mut removed = 0usize;

    // Manifestos órfãos, sem linha e sem objeto: a operação nem chegou a
    // criar a cópia, então não há dado para recuperar.
    let meta_dir = trash_meta_dir(trash_root);
    if let Ok(entries) = fs::read_dir(&meta_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            if id.is_empty() || id.contains('/') || id.contains('\\') {
                continue;
            }
            if fs::symlink_metadata(trash_root.join(id)).is_ok() {
                continue;
            }
            match db::get_trash(connection, id) {
                Ok(Some(_)) => continue,
                Ok(None) => {}
                Err(error) => {
                    tracing::error!(%error, id = %log_field(id), "falha ao consultar manifesto órfão");
                    continue;
                }
            }
            match fs::remove_file(entry.path()) {
                Ok(()) => tracing::info!(
                    id = %log_field(id),
                    "manifesto de lixeira sem objeto removido"
                ),
                Err(error) => tracing::error!(
                    %error,
                    id = %log_field(id),
                    "falha ao remover manifesto de lixeira sem objeto"
                ),
            }
        }
    }

    let Ok(entries) = fs::read_dir(trash_root) else {
        return removed;
    };

    for entry in entries.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if id == TRASH_META_DIR || id == TRASH_MARKER_FILE {
            continue;
        }
        if id.is_empty() || id.contains('/') || id.contains('\\') {
            tracing::error!(id = %log_field(&id), "entrada inválida na lixeira; preservada");
            continue;
        }
        match db::get_trash(connection, &id) {
            Ok(Some(_)) => continue,
            Ok(None) => {}
            Err(error) => {
                tracing::error!(%error, id = %log_field(&id), "falha ao consultar órfão da lixeira");
                continue;
            }
        }
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !older_than(&metadata, now_ms, ttl_ms) {
            continue;
        }

        let Some(manifest) = read_trash_manifest(trash_root, &id) else {
            tracing::error!(
                id = %log_field(&id),
                "objeto sem metadado e sem origem comprovada preservado; inspeção manual necessária"
            );
            continue;
        };

        if !manifest_origin_matches(config, &manifest) {
            // A origem sumiu ou mudou: este objeto pode ser a única cópia.
            // Registra em vez de apagar.
            let mut record = manifest.record;
            record.ready = true;
            record.trash_dir = if hidden {
                Some(trash_root.to_string_lossy().into_owned())
            } else {
                None
            };
            match db::insert_trash(connection, &record) {
                Ok(()) => tracing::warn!(
                    id = %log_field(&id),
                    "objeto órfão com origem ausente registrado na lixeira em vez de apagado"
                ),
                Err(error) => tracing::error!(
                    %error,
                    id = %log_field(&id),
                    "objeto órfão com origem ausente preservado; falha ao registrar"
                ),
            }
            continue;
        }

        match remove_path_checked(&entry.path(), trash_root, mounts) {
            Ok(()) => {
                remove_trash_manifest(trash_root, &id);
                removed += 1;
                tracing::info!(
                    id = %log_field(&id),
                    "objeto órfão removido da lixeira; origem comprovadamente intacta"
                );
            }
            Err(error) => tracing::error!(
                %error,
                id = %log_field(&id),
                "falha ao remover objeto órfão da lixeira"
            ),
        }
    }

    removed
}

/// Remove objetos físicos da lixeira sem linha correspondente e já vencidos.
///
/// Um objeto sem metadado só sai se o manifesto provar que a origem continua
/// intacta. Caso contrário ele é registrado (quando possível) ou preservado e
/// logado; a limpeza nunca apaga a única cópia de um arquivo.
pub fn purge_orphan_trash(config: &Config, connection: &Connection, now_ms: i64) -> usize {
    let ttl_ms = config.trash_retention_seconds().saturating_mul(1000);
    let mounts = MountTable::load();
    let mut removed = reconcile_pending_trash(config, connection, now_ms, &mounts);

    let mut candidates: BTreeSet<(PathBuf, bool)> = BTreeSet::new();
    if let Ok(central) = fs::canonicalize(config.trash_dir()) {
        candidates.insert((central, false));
    }
    if let Ok(stored_dirs) = db::trash_dirs(connection) {
        for stored in stored_dirs {
            let path = PathBuf::from(stored);
            if fs::symlink_metadata(&path).is_ok() {
                candidates.insert((path, true));
            }
        }
    }
    for root in &config.roots {
        let root_candidate = root.path.join(RESERVED_TRASH_DIR);
        if fs::symlink_metadata(&root_candidate).is_ok() {
            candidates.insert((root_candidate, true));
        }
        for point in &mounts.points {
            if point != &root.path && point.starts_with(&root.path) {
                let candidate = point.join(RESERVED_TRASH_DIR);
                if fs::symlink_metadata(&candidate).is_ok() {
                    candidates.insert((candidate, true));
                }
            }
        }
    }

    for (trash_root, hidden) in candidates {
        if hidden && let Err(error) = validate_hidden_trash_dir(&trash_root) {
            tracing::warn!(
                %error,
                "lixeira alternativa inválida ignorada na limpeza de órfãos"
            );
            continue;
        }
        removed = removed.saturating_add(purge_orphan_trash_in_dir(
            config,
            connection,
            &trash_root,
            hidden,
            now_ms,
            ttl_ms,
            &mounts,
        ));
    }

    removed
}

fn older_than(metadata: &Metadata, now_ms: i64, ttl_ms: i64) -> bool {
    let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(now_ms);
    now_ms.saturating_sub(modified_ms) >= ttl_ms
}

/// Verifica espaço antes de uma transferência, com reserva de segurança.
pub fn ensure_space(directory: &Path, required: u64) -> Result<(), OpsError> {
    let available = free_bytes(directory).map_err(|error| {
        tracing::debug!(%error, "falha ao consultar espaço livre");
        OpsError::Internal
    })?;
    check_space(required, available)
}

pub fn check_space(required: u64, available: u64) -> Result<(), OpsError> {
    if required.saturating_add(MIN_FREE_BYTES) > available {
        return Err(OpsError::NoSpace {
            required,
            available,
        });
    }
    Ok(())
}

/// Espaço disponível para o usuário no filesystem do caminho.
pub fn free_bytes(path: &Path) -> io::Result<u64> {
    let path = CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "caminho com byte nulo"))?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    let result = unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats = unsafe { stats.assume_init() };
    let block_size = if stats.f_frsize == 0 {
        stats.f_bsize
    } else {
        stats.f_frsize
    };
    let available = (stats.f_bavail as u128).saturating_mul(block_size as u128);
    Ok(available.min(u128::from(u64::MAX)) as u64)
}

/// Soma o espaço ocupado sem seguir symlinks e sem carregar a árvore inteira.
pub fn disk_usage(path: &Path) -> u64 {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return 0;
    };
    if !metadata.is_dir() {
        return metadata.len();
    }

    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    let mut visited = 0usize;
    let started = Instant::now();

    while let Some(current) = stack.pop() {
        if visited >= MAX_COPY_ENTRIES || started.elapsed() > COPY_TIME_LIMIT {
            tracing::warn!(
                "cálculo de espaço interrompido no limite; o tamanho da lixeira pode ser parcial"
            );
            break;
        }

        let Ok(read) = fs::read_dir(&current) else {
            continue;
        };
        for entry in read.flatten() {
            visited += 1;
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.is_dir() {
                stack.push(path);
            } else {
                total = total.saturating_add(metadata.len());
            }
        }
    }

    total
}

fn copy_path(
    source_root: &Path,
    source: &Path,
    target_root: &Path,
    destination: &Path,
    mounts: &MountTable,
    state: &mut CopyState,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    state.entries += 1;
    if state.entries > MAX_COPY_ENTRIES || state.started.elapsed() > COPY_TIME_LIMIT {
        cleanup_destination(target_root, destination);
        return Err(OpsError::Unsupported(
            "a árvore é grande demais para copiar; divida em partes menores",
        ));
    }

    let metadata = fs::symlink_metadata(source).map_err(map_io)?;
    if metadata.dev() != state.base_dev || mounts.is_mount_point(source) {
        cleanup_destination(target_root, destination);
        log_mount_refusal(source, "a cópia encontraria um ponto de montagem");
        return Err(OpsError::MountPoint);
    }
    let kind = filesystem::entry_kind(&metadata);
    let parent_path = destination.parent().ok_or(OpsError::InvalidPath)?;
    let name = destination.file_name().ok_or(OpsError::InvalidPath)?;

    match kind {
        EntryKind::Symlink => {
            let target = fs::read_link(source).map_err(map_io)?;
            let parent = open_dir_checked(target_root, parent_path)?;
            symlink_at(&parent, name, &target)?;
        }
        EntryKind::Directory => {
            let parent = open_dir_checked(target_root, parent_path)?;
            mkdir_at(&parent, name, 0o700)?;
            let created = stat_at(&parent, name)?;
            let output = open_dir_at(&parent, name)?;
            let opened = output.file.metadata().map_err(map_io)?;
            if opened.dev() != created.st_dev || opened.ino() != created.st_ino {
                cleanup_destination(target_root, destination);
                return Err(OpsError::Conflict {
                    existing: "o destino mudou durante a cópia".to_string(),
                });
            }
            output.ensure_inside(&fs::canonicalize(target_root).map_err(map_io)?)?;
            // Mesmo que o diretório destino tenha herdado uma ACL default
            // restritiva do pai, a cópia precisa de escrita até terminar.
            if let Err(error) = output
                .file
                .set_permissions(fs::Permissions::from_mode(0o700))
            {
                cleanup_destination(target_root, destination);
                return Err(map_io(error));
            }

            let directory =
                filesystem::open_directory_handle(source_root, source).map_err(map_browse)?;
            if let Err(error) = ensure_same_mount(state.base_mount_id, directory.file()) {
                cleanup_destination(target_root, destination);
                return Err(error);
            }
            let base = directory.proc_path();
            let real_base = filesystem::opened_descriptor_path(directory.file()).map_err(map_io)?;
            for entry in directory.read().map_err(map_browse)? {
                let entry = entry.map_err(map_io)?;
                let entry_name = entry.file_name();
                if mounts.is_mount_point(&real_base.join(&entry_name)) {
                    cleanup_destination(target_root, destination);
                    log_mount_refusal(source, "a cópia encontraria um ponto de montagem");
                    return Err(OpsError::MountPoint);
                }
                copy_path(
                    source_root,
                    &base.join(&entry_name),
                    target_root,
                    &destination.join(&entry_name),
                    mounts,
                    state,
                )?;
            }

            // ACL, dono e modo final entram só depois dos filhos. Aplicar uma
            // ACL restritiva antes bloquearia a criação do conteúdo copiado.
            filesystem::preserve_ownership(&metadata, &output.file);
            filesystem::copy_preservable_attributes(directory.file(), &output.file);
            apply_metadata(&output.file, &metadata);
        }
        EntryKind::File => {
            let mut input = filesystem::open_file(source_root, source).map_err(map_browse)?;
            if let Err(error) = ensure_same_mount(state.base_mount_id, &input) {
                cleanup_destination(target_root, destination);
                return Err(error);
            }
            let parent = open_dir_checked(target_root, parent_path)?;
            let mut output = create_file_at(&parent, name)?;
            filesystem::verify_file_descriptor(target_root, &output).map_err(map_browse)?;
            io::copy(&mut input, &mut output).map_err(map_io)?;
            filesystem::preserve_ownership(&metadata, &output);
            filesystem::copy_preservable_attributes(&input, &output);
            output.sync_all().map_err(map_io)?;
            apply_metadata(&output, &metadata);
        }
        EntryKind::Other => {
            return Err(OpsError::Unsupported(
                "o tipo de arquivo não pode ser copiado nesta versão",
            ));
        }
    }

    Ok(())
}

fn apply_metadata(file: &File, metadata: &Metadata) {
    let mode = metadata.permissions().mode() & 0o777;
    if let Err(error) = file.set_permissions(fs::Permissions::from_mode(mode)) {
        tracing::warn!(%error, "não foi possível preservar o modo na cópia");
    }
    if let Ok(modified) = metadata.modified()
        && let Err(error) = file.set_times(fs::FileTimes::new().set_modified(modified))
    {
        tracing::warn!(%error, "não foi possível preservar o mtime na cópia");
    }
}

fn copy_tree_verified(
    source_root: &Path,
    source: &Path,
    target_root: &Path,
    destination: &Path,
    mounts: &MountTable,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let source_metadata = fs::symlink_metadata(source).map_err(map_io)?;
    let base_dev = source_metadata.dev();
    let base_mount_id = if source_metadata.file_type().is_symlink() {
        None
    } else {
        File::open(source)
            .ok()
            .and_then(|file| filesystem::descriptor_mount_id(&file).ok().flatten())
    };
    let mut state = CopyState {
        entries: 0,
        started: Instant::now(),
        base_dev,
        base_mount_id,
    };
    if let Err(error) = copy_path(
        source_root,
        source,
        target_root,
        destination,
        mounts,
        &mut state,
    ) {
        cleanup_destination(target_root, destination);
        return Err(error);
    }
    if let Err(error) = verify_copy(source_root, source, destination) {
        cleanup_destination(target_root, destination);
        return Err(error);
    }
    Ok(())
}

/// Renomeia e, para diretório sem escrita própria, libera escrita temporária
/// até o rename e devolve o modo original em seguida.
fn rename_checked_with_directory_fallback(
    source_parent: &DirectoryFd,
    source_name: &OsStr,
    source_root: &Path,
    source: &Path,
    expected: &Metadata,
    target_parent: &DirectoryFd,
    target_name: &OsStr,
) -> Result<(), OpsError> {
    let mut renamed = rename_checked(
        source_parent,
        source_name,
        expected,
        target_parent,
        target_name,
    );
    if let Err(OpsError::PermissionDenied) = &renamed
        && expected.is_dir()
    {
        // Renomear um diretório atualiza o `..` dentro dele; sem escrita no
        // próprio diretório o rename devolve EACCES. Dá escrita temporária só
        // para o rename e o modo registrado é reaplicado depois.
        match open_dir_checked(source_root, source) {
            Ok(directory) => match directory.file.metadata() {
                Ok(current) => {
                    let original = current.permissions().mode() & 0o7777;
                    if let Err(error) = directory
                        .file
                        .set_permissions(fs::Permissions::from_mode(original | 0o300))
                    {
                        tracing::warn!(
                            %error,
                            origem = %log_field(&source.to_string_lossy()),
                            "não foi possível liberar escrita temporária para restaurar"
                        );
                    } else {
                        renamed = rename_checked(
                            source_parent,
                            source_name,
                            expected,
                            target_parent,
                            target_name,
                        );
                        if let Err(error) = directory
                            .file
                            .set_permissions(fs::Permissions::from_mode(original))
                        {
                            tracing::warn!(
                                %error,
                                origem = %log_field(&source.to_string_lossy()),
                                "não conseguiu devolver o modo original após o rename"
                            );
                        }
                    }
                }
                Err(error) => tracing::warn!(
                    %error,
                    origem = %log_field(&source.to_string_lossy()),
                    "não foi possível reler o modo para restaurar"
                ),
            },
            Err(error) => tracing::warn!(
                %error,
                origem = %log_field(&source.to_string_lossy()),
                "não foi possível abrir o diretório para restaurar"
            ),
        }
    }
    renamed
}

fn move_path(
    source: &Path,
    destination: &Path,
    source_root: &Path,
    target_root: &Path,
    expected: &Metadata,
    mounts: &MountTable,
) -> Result<(), OpsError> {
    let source_parent_path = source.parent().ok_or(OpsError::InvalidPath)?;
    let source_name = source.file_name().ok_or(OpsError::InvalidPath)?;
    let target_parent_path = destination.parent().ok_or(OpsError::InvalidPath)?;
    let target_name = destination.file_name().ok_or(OpsError::InvalidPath)?;
    let source_parent = open_dir_checked(source_root, source_parent_path)?;
    let target_parent = open_dir_checked(target_root, target_parent_path)?;

    let renamed = rename_checked_with_directory_fallback(
        &source_parent,
        source_name,
        source_root,
        source,
        expected,
        &target_parent,
        target_name,
    );

    match renamed {
        Ok(()) => Ok(()),
        Err(OpsError::CrossDevice) => {
            tracing::warn!(
                origem = %log_field(&source.to_string_lossy()),
                destino = %log_field(&destination.to_string_lossy()),
                "rename cruzou dispositivos (EXDEV); usando cópia verificada e remoção"
            );
            copy_tree_verified(source_root, source, target_root, destination, mounts)?;
            use std::os::unix::fs::MetadataExt;

            remove_source_at(
                &source_parent,
                source_name,
                expected,
                source_root,
                mounts,
                expected.dev(),
            )
        }
        Err(error) => Err(error),
    }
}

/// Fallback de EXDEV: copia, confere nome/tamanho/hash e só então remove.
///
/// Se a remoção falhar no meio, a cópia íntegra é mantida para não perder
/// dados; o chamador deve tratar o erro como operação incompleta.
#[cfg(test)]
fn move_with_copy_fallback(
    source: &Path,
    destination: &Path,
    source_root: &Path,
    target_root: &Path,
) -> Result<(), OpsError> {
    let metadata = fs::symlink_metadata(source).map_err(map_io)?;
    let mounts = MountTable::load();
    copy_tree_verified(source_root, source, target_root, destination, &mounts)?;
    let parent_path = source.parent().ok_or(OpsError::InvalidPath)?;
    let name = source.file_name().ok_or(OpsError::InvalidPath)?;
    let parent = open_dir_checked(source_root, parent_path)?;
    use std::os::unix::fs::MetadataExt;

    if let Err(error) = remove_source_at(
        &parent,
        name,
        &metadata,
        source_root,
        &mounts,
        metadata.dev(),
    ) {
        tracing::error!(
            %error,
            origem = %log_field(&source.to_string_lossy()),
            destino = %log_field(&destination.to_string_lossy()),
            "cópia por EXDEV ficou íntegra, mas a remoção da origem falhou; destino preservado"
        );
        return Err(error);
    }
    Ok(())
}

/// Confere a árvore copiada antes de apagar a origem.
fn verify_copy(source_root: &Path, source: &Path, destination: &Path) -> Result<(), OpsError> {
    let source_metadata = fs::symlink_metadata(source).map_err(map_io)?;
    let destination_metadata = fs::symlink_metadata(destination).map_err(map_io)?;
    let source_kind = filesystem::entry_kind(&source_metadata);
    if source_kind != filesystem::entry_kind(&destination_metadata) {
        tracing::error!(
            origem = %log_field(&source.to_string_lossy()),
            "a cópia mudou o tipo da entrada"
        );
        return Err(OpsError::IntegrityCheck);
    }

    match source_kind {
        EntryKind::Symlink => {
            let source_target = fs::read_link(source).map_err(map_io)?;
            let destination_target = fs::read_link(destination).map_err(map_io)?;
            if source_target != destination_target {
                tracing::error!(
                    origem = %log_field(&source.to_string_lossy()),
                    "a cópia do symlink aponta para outro alvo"
                );
                return Err(OpsError::IntegrityCheck);
            }
        }
        EntryKind::File => {
            let mut source_file = filesystem::open_file(source_root, source).map_err(map_browse)?;
            let mut destination_file = File::open(destination).map_err(map_io)?;
            if sha256(&mut source_file)? != sha256(&mut destination_file)? {
                tracing::error!(
                    origem = %log_field(&source.to_string_lossy()),
                    "o hash do arquivo copiado não bate com a origem"
                );
                return Err(OpsError::IntegrityCheck);
            }
        }
        EntryKind::Directory => {
            let source_directory =
                filesystem::open_directory_handle(source_root, source).map_err(map_browse)?;
            let source_base = source_directory.proc_path();
            let mut source_names = BTreeSet::new();
            for entry in source_directory.read().map_err(map_browse)? {
                source_names.insert(entry.map_err(map_io)?.file_name());
            }
            let mut destination_names = BTreeSet::new();
            for entry in fs::read_dir(destination).map_err(map_io)? {
                destination_names.insert(entry.map_err(map_io)?.file_name());
            }
            if source_names != destination_names {
                tracing::error!(
                    origem = %log_field(&source.to_string_lossy()),
                    "a cópia não contém exatamente as mesmas entradas"
                );
                return Err(OpsError::IntegrityCheck);
            }
            for name in &source_names {
                verify_copy(
                    source_root,
                    &source_base.join(name),
                    &destination.join(name),
                )?;
            }
        }
        EntryKind::Other => return Err(OpsError::IntegrityCheck),
    }

    Ok(())
}

fn sha256(file: &mut File) -> Result<[u8; 32], OpsError> {
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(map_io)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().into())
}

fn cleanup_destination(root: &Path, path: &Path) {
    // Só roda no caminho de erro; a foto fresca aqui não custa no sucesso.
    let mounts = MountTable::load();
    if let Err(error) = remove_path_checked(path, root, &mounts) {
        tracing::error!(%error, "falha ao limpar destino parcial; o restante foi preservado");
    }
}

fn reject_recursive_copy(source: &ResolvedSource, destination: &Path) -> Result<(), OpsError> {
    if source.kind != EntryKind::Directory {
        return Ok(());
    }
    let Some(canonical) = &source.canonical else {
        return Ok(());
    };
    if destination.starts_with(canonical) {
        return Err(OpsError::InvalidPath);
    }
    Ok(())
}

fn unique_name(parent: &Path, name: &str) -> Result<String, OpsError> {
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(name);
    let extension = path.extension().and_then(|value| value.to_str());

    for index in 1..10_000 {
        let candidate = match extension {
            Some(extension) => format!("{stem} ({index}).{extension}"),
            None => format!("{stem} ({index})"),
        };
        if fs::symlink_metadata(parent.join(&candidate)).is_err() {
            return Ok(candidate);
        }
    }

    Err(OpsError::Conflict {
        existing: name.to_string(),
    })
}

pub fn describe_entry(relative: &str, path: &Path) -> Result<EntryInfo, OpsError> {
    let metadata = fs::symlink_metadata(path).map_err(map_io)?;
    let kind = filesystem::entry_kind(&metadata);
    Ok(EntryInfo {
        path: relative.to_string(),
        name: path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default(),
        kind,
        size: if kind == EntryKind::Directory {
            disk_usage(path)
        } else {
            metadata.len()
        },
        modified_ms: filesystem::modified_ms(&metadata),
    })
}

fn kind_label(kind: EntryKind) -> &'static str {
    match kind {
        EntryKind::File => "file",
        EntryKind::Directory => "directory",
        EntryKind::Symlink => "symlink",
        EntryKind::Other => "other",
    }
}

fn directory_mode() -> u32 {
    0o777 & !read_umask() & 0o777
}

pub fn upload_mode() -> u32 {
    0o666 & !read_umask() & 0o777
}

/// Lê o umask sem alterar o processo. `/proc/self/status` tem o valor em octal.
fn read_umask() -> u32 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|contents| {
            contents.lines().find_map(|line| {
                let value = line.strip_prefix("Umask:")?.trim();
                u32::from_str_radix(value, 8).ok()
            })
        })
        .unwrap_or(0o022)
        & 0o777
}

pub fn set_mtime(file: &File, mtime_ms: i64) -> io::Result<()> {
    let time = if mtime_ms >= 0 {
        UNIX_EPOCH + Duration::from_millis(mtime_ms as u64)
    } else {
        UNIX_EPOCH
            .checked_sub(Duration::from_millis(mtime_ms.unsigned_abs()))
            .unwrap_or(UNIX_EPOCH)
    };
    file.set_times(fs::FileTimes::new().set_modified(time))
}

fn set_file_mode(file: &File, mode: u32) -> io::Result<()> {
    let result = unsafe {
        libc::fchmod(
            std::os::fd::AsRawFd::as_raw_fd(file),
            (mode & 0o777) as libc::mode_t,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn verify_destination(root: &Path, path: &Path) -> Result<(), OpsError> {
    let file = File::open(path).map_err(map_io)?;
    filesystem::verify_file_descriptor(root, &file).map_err(map_browse)
}

fn map_browse(error: BrowseError) -> OpsError {
    match error {
        BrowseError::InvalidPath => OpsError::InvalidPath,
        BrowseError::NotFound => OpsError::NotFound,
        BrowseError::PermissionDenied => OpsError::PermissionDenied,
        BrowseError::NotDirectory => OpsError::NotDirectory,
        BrowseError::NotFile => OpsError::Unsupported("o caminho não é um arquivo regular"),
        BrowseError::InvalidOptions | BrowseError::InvalidCursor => OpsError::InvalidPath,
        BrowseError::TooManyEntries | BrowseError::TimeLimit | BrowseError::Cancelled => {
            OpsError::Unsupported("a árvore é grande demais para copiar")
        }
        BrowseError::UnsupportedPlatform => {
            OpsError::Unsupported("a plataforma não permite confirmar o descritor aberto")
        }
    }
}

fn map_io(error: io::Error) -> OpsError {
    match error.kind() {
        io::ErrorKind::NotFound => OpsError::NotFound,
        io::ErrorKind::PermissionDenied => OpsError::PermissionDenied,
        io::ErrorKind::AlreadyExists => OpsError::Conflict {
            existing: "destino ocupado".to_string(),
        },
        _ => {
            tracing::debug!(%error, "falha de filesystem em operação");
            OpsError::Internal
        }
    }
}

/// Campo de log JSON-escapado, inclusive para nomes com quebra de linha.
pub fn log_field(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

pub fn audit(action: &str, user: &str, root: &str, path: &str, size: u64, result: &str) {
    tracing::info!(
        usuario = %log_field(user),
        raiz = %log_field(root),
        caminho = %log_field(path),
        tamanho = size,
        resultado = %log_field(result),
        acao = %log_field(action),
        "operação de arquivo"
    );
}

/// Tamanho de um arquivo em bytes, útil para upload.
pub fn file_size(path: &Path) -> io::Result<u64> {
    Ok(fs::symlink_metadata(path)?.len())
}

/// Lê um arquivo com o mesmo teto de descritor seguro.
pub fn open_for_read(root: &Path, path: &Path) -> Result<File, OpsError> {
    filesystem::open_file(root, path).map_err(map_browse)
}

/// Abre o temporário para o próximo chunk segurando um lock exclusivo.
///
/// O lock é do descritor: enquanto uma requisição grava, qualquer outra
/// recebe `UploadBusy` (409) em vez de entrelaçar bytes fora de ordem.
pub fn open_upload_for_chunk(root: &Path, path: &Path) -> Result<File, OpsError> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    if !path.starts_with(root) {
        return Err(OpsError::NotFound);
    }
    let path_metadata = fs::symlink_metadata(path).map_err(map_io)?;
    if !path_metadata.is_file() {
        return Err(OpsError::Unsupported(
            "o temporário não é um arquivo regular",
        ));
    }
    let file = fs::OpenOptions::new()
        .append(true)
        .create(false)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(map_io)?;
    let metadata = file.metadata().map_err(map_io)?;
    if !metadata.is_file()
        || metadata.dev() != path_metadata.dev()
        || metadata.ino() != path_metadata.ino()
    {
        return Err(OpsError::UploadTampered);
    }
    filesystem::verify_file_descriptor(root, &file).map_err(map_browse)?;

    let locked = unsafe {
        libc::flock(
            std::os::fd::AsRawFd::as_raw_fd(&file),
            libc::LOCK_EX | libc::LOCK_NB,
        )
    };
    if locked != 0 {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::WouldBlock {
            return Err(OpsError::UploadBusy);
        }
        return Err(map_io(error));
    }

    Ok(file)
}

fn verify_upload_identity(path: &Path, file: &File) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let path_metadata = fs::symlink_metadata(path).map_err(map_io)?;
    let file_metadata = file.metadata().map_err(map_io)?;
    if !path_metadata.is_file()
        || path_metadata.dev() != file_metadata.dev()
        || path_metadata.ino() != file_metadata.ino()
    {
        tracing::error!("o temporário do upload mudou de identidade; a conclusão foi recusada");
        return Err(OpsError::UploadTampered);
    }
    Ok(())
}

/// Aplica metadados e publica o temporário no destino usando descritores.
///
/// O modo final entra por `fchmod` no descritor já verificado e o rename é
/// `renameat` relativo aos pais abertos, nunca por caminho reconstruído.
pub fn finalize_upload(
    root: &RootConfig,
    temp_path: &Path,
    destination: &Path,
    file: &File,
    mode: u32,
    mtime_ms: Option<i64>,
    replaced: Option<&ReplacedFile>,
) -> Result<(), OpsError> {
    verify_upload_identity(temp_path, file)?;
    ensure_path_within_root_mount(
        &root.path,
        destination,
        &MountTable::load(),
        root.cross_mounts,
    )?;

    #[cfg(test)]
    fire_upload_finalize_hook(temp_path);

    let final_mode = replaced.map(replaced_mode).unwrap_or(mode & 0o777);
    let final_mtime = mtime_ms.or_else(|| replaced.and_then(replaced_mtime_ms));

    set_file_mode(file, final_mode).map_err(|error| {
        tracing::error!(%error, "falha ao aplicar modo no temporário do upload");
        OpsError::Internal
    })?;
    if let Some(mtime_ms) = final_mtime
        && let Err(error) = set_mtime(file, mtime_ms)
    {
        tracing::warn!(%error, "não foi possível aplicar o mtime do upload");
    }

    let result = publish_upload(&root.path, temp_path, destination, file);
    if result.is_err() {
        let _ = set_file_mode(file, 0o600);
    }
    result
}

fn publish_upload(
    root: &Path,
    temp_path: &Path,
    destination: &Path,
    file: &File,
) -> Result<(), OpsError> {
    use std::os::unix::fs::MetadataExt;

    let temp_parent_path = temp_path.parent().ok_or(OpsError::InvalidPath)?;
    let destination_parent_path = destination.parent().ok_or(OpsError::InvalidPath)?;
    let temp_name = temp_path.file_name().ok_or(OpsError::InvalidPath)?;
    let destination_name = destination.file_name().ok_or(OpsError::InvalidPath)?;
    let temp_parent = open_dir_checked(root, temp_parent_path)?;
    let destination_parent = open_dir_checked(root, destination_parent_path)?;

    let expected = file.metadata().map_err(map_io)?;
    let current = stat_at(&temp_parent, temp_name)?;
    if !expected.is_file()
        || current.st_dev != expected.dev()
        || current.st_ino != expected.ino()
        || current.st_mode & libc::S_IFMT != libc::S_IFREG
    {
        tracing::error!(
            "o temporário mudou imediatamente antes do rename; a publicação foi recusada"
        );
        return Err(OpsError::UploadTampered);
    }

    rename_at(
        &temp_parent,
        temp_name,
        &destination_parent,
        destination_name,
    )
    .map_err(map_io)?;

    let published = stat_at(&destination_parent, destination_name)?;
    if published.st_dev != expected.dev()
        || published.st_ino != expected.ino()
        || published.st_mode & libc::S_IFMT != libc::S_IFREG
    {
        tracing::error!("o destino não é o arquivo publicado; tentando reverter");
        let rollback = rename_at(
            &destination_parent,
            destination_name,
            &temp_parent,
            temp_name,
        );
        if let Err(error) = rollback {
            tracing::error!(%error, "falha ao reverter publicação com identidade errada");
        }
        return Err(OpsError::UploadTampered);
    }

    Ok(())
}

/// Abre o temporário de upload para escrita, sem seguir symlink.
fn open_temp_for_append(root: &Path, path: &Path, offset: u64) -> Result<File, OpsError> {
    let file = open_upload_for_chunk(root, path)?;
    if file.metadata().map_err(map_io)?.len() != offset {
        return Err(OpsError::Conflict {
            existing: "deslocamento do upload mudou".to_string(),
        });
    }
    Ok(file)
}

/// Cria o temporário relativo ao diretório de destino já validado.
pub fn create_upload_temp_in(
    root: &Path,
    parent: &Path,
    name: &OsStr,
) -> Result<(PathBuf, String), OpsError> {
    use std::os::fd::{AsRawFd, FromRawFd};

    let directory = open_dir_checked(root, parent)?;
    let name_c = CString::new(name.as_encoded_bytes()).map_err(|_| OpsError::InvalidPath)?;
    let fd = unsafe {
        libc::openat(
            directory.file.as_raw_fd(),
            name_c.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if fd < 0 {
        return Err(map_io(io::Error::last_os_error()));
    }
    let file = unsafe { File::from_raw_fd(fd) };
    filesystem::verify_file_descriptor(root, &file).map_err(map_browse)?;
    Ok((
        parent.join(name),
        upload_identity(root, &directory, &file.metadata().map_err(map_io)?)?,
    ))
}

/// Grava bytes adicionais conferindo o offset e o teto total.
pub fn append_upload_bytes(
    root: &Path,
    path: &Path,
    offset: u64,
    total: u64,
    bytes: &[u8],
) -> Result<u64, OpsError> {
    if offset.saturating_add(bytes.len() as u64) > total {
        return Err(OpsError::TooLarge {
            limit: total,
            size: offset.saturating_add(bytes.len() as u64),
        });
    }
    let mut file = open_temp_for_append(root, path, offset)?;
    file.write_all(bytes).map_err(map_io)?;
    file.sync_data().map_err(map_io)?;
    Ok(offset + bytes.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_errors_map_to_forbidden() {
        for code in [libc::EACCES, libc::EPERM] {
            assert!(matches!(
                map_io(io::Error::from_raw_os_error(code)),
                OpsError::PermissionDenied
            ));
        }
    }

    #[test]
    fn removal_keeps_mode_when_effective_access_allows() {
        use std::os::unix::fs::PermissionsExt;

        let base = tempfile::tempdir().expect("base");
        let path = base.path().join("gravavel");
        fs::create_dir(&path).expect("pasta");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o770)).expect("modo");
        let directory = open_dir_checked(base.path(), &path).expect("descritor");

        ensure_directory_removable(&directory).expect("acesso efetivo já permite");

        assert_eq!(
            fs::metadata(&path)
                .expect("modo final")
                .permissions()
                .mode()
                & 0o777,
            0o770,
            "grupo/ACL com escrita não pode sofrer chmod desnecessário"
        );
    }

    #[test]
    fn name_validation_normalizes_and_rejects_windows_names() {
        assert_eq!(validate_name("cafe\u{301}.txt").unwrap(), "café.txt");
        for invalid in [
            "", ".", "..", "a/b", "a\\b", "a:b", "CON", "nul.txt", "COM1.log", "fim.", "fim ",
            "a\nb",
        ] {
            assert!(validate_name(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn space_check_keeps_a_reserve() {
        assert!(check_space(10, MIN_FREE_BYTES + 10).is_ok());
        assert!(matches!(
            check_space(10, MIN_FREE_BYTES + 9),
            Err(OpsError::NoSpace { .. })
        ));
    }

    #[test]
    fn path_validation_rejects_empty_components() {
        assert!(validate_relative_path("a/b").is_ok());
        for invalid in ["", "/a", "a//b", "a/../b", "a/./b", "a/"] {
            assert!(validate_relative_path(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn upload_mode_strips_special_bits() {
        assert_eq!(upload_mode() & 0o7000, 0);
    }

    #[test]
    fn mountinfo_paths_are_decoded() {
        assert_eq!(
            unescape_mountinfo("/tmp/espaco\\040aqui"),
            PathBuf::from("/tmp/espaco aqui")
        );
        assert_eq!(
            unescape_mountinfo("/tmp/barra\\134final"),
            PathBuf::from("/tmp/barra\\final")
        );
        assert_eq!(
            unescape_mountinfo("/tmp/simples"),
            PathBuf::from("/tmp/simples")
        );
    }

    #[test]
    fn exdev_fallback_copies_verifies_and_preserves_metadata() {
        use std::os::unix::fs::{MetadataExt, symlink};

        let base = tempfile::tempdir().expect("base");
        let source_root = base.path().join("origem");
        let target_root = base.path().join("destino");
        fs::create_dir_all(source_root.join("arvore/a/b")).expect("origem");
        fs::create_dir_all(&target_root).expect("destino");
        fs::write(source_root.join("arvore/raiz.txt"), b"raiz").expect("raiz");
        fs::write(source_root.join("arvore/a/meio.txt"), b"meio").expect("meio");
        let leaf = source_root.join("arvore/a/b/fim.txt");
        fs::write(&leaf, b"fim").expect("fim");
        fs::set_permissions(&leaf, fs::Permissions::from_mode(0o640)).expect("modo");
        let mtime = UNIX_EPOCH + Duration::from_millis(1_600_000_000_123);
        File::options()
            .write(true)
            .open(&leaf)
            .expect("abrir folha")
            .set_times(fs::FileTimes::new().set_modified(mtime))
            .expect("mtime");
        symlink("raiz.txt", source_root.join("arvore/link")).expect("link");

        move_with_copy_fallback(
            &source_root.join("arvore"),
            &target_root.join("arvore"),
            &source_root,
            &target_root,
        )
        .expect("fallback de EXDEV");

        assert!(!source_root.join("arvore").exists());
        assert_eq!(
            fs::read(target_root.join("arvore/a/b/fim.txt")).expect("cópia da folha"),
            b"fim"
        );
        assert_eq!(
            fs::read_link(target_root.join("arvore/link")).expect("link copiado"),
            PathBuf::from("raiz.txt")
        );
        let copied =
            fs::symlink_metadata(target_root.join("arvore/a/b/fim.txt")).expect("metadados");
        assert_eq!(copied.mode() & 0o777, 0o640);
        assert_eq!(copied.mtime(), 1_600_000_000);
        assert_eq!(copied.mtime_nsec(), 123_000_000);
    }

    #[test]
    fn overwrite_refuses_when_metadata_cannot_be_preserved() {
        let base = tempfile::tempdir().expect("base");
        let path = base.path().join("temporario");
        fs::write(&path, b"novo").expect("arquivo");
        let file = File::options()
            .read(true)
            .write(true)
            .open(&path)
            .expect("abrir");
        let metadata = fs::metadata(&path).expect("metadados");
        let replaced = ReplacedFile {
            metadata,
            xattrs: vec![(b"user.cais-grande".to_vec(), vec![0u8; 70_000])],
        };

        let error = prepare_replaced_file(&file, &replaced).expect_err("deve recusar");
        assert!(matches!(error, OpsError::MetadataPreservation));
    }

    #[test]
    fn integrity_check_refuses_a_copy_with_different_content() {
        let base = tempfile::tempdir().expect("base");
        let source_root = base.path().join("origem");
        let target_root = base.path().join("destino");
        fs::create_dir_all(source_root.join("arvore/a")).expect("origem");
        fs::create_dir_all(target_root.join("arvore/a")).expect("destino");
        fs::write(source_root.join("arvore/a/fim.txt"), b"original").expect("origem");
        fs::write(target_root.join("arvore/a/fim.txt"), b"alterado").expect("cópia");
        assert!(matches!(
            verify_copy(
                &source_root,
                &source_root.join("arvore"),
                &target_root.join("arvore")
            ),
            Err(OpsError::IntegrityCheck)
        ));
        assert!(
            source_root.join("arvore/a/fim.txt").exists(),
            "a origem precisa continuar intacta quando a cópia não confere"
        );
    }

    #[test]
    fn upload_chunk_lock_rejects_a_second_writer() {
        let directory = tempfile::tempdir().expect("diretório");
        let temp = directory.path().join(".cais-upload-teste");
        fs::write(&temp, b"").expect("temporário");

        let first = open_upload_for_chunk(directory.path(), &temp).expect("primeiro lock");
        assert!(matches!(
            open_upload_for_chunk(directory.path(), &temp),
            Err(OpsError::UploadBusy)
        ));

        drop(first);
        assert!(open_upload_for_chunk(directory.path(), &temp).is_ok());
    }
}
