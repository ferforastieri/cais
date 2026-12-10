//! Raízes, resolução segura de caminhos e listagem paginada.
//!
//! O cliente nunca informa um caminho absoluto nem escolhe um diretório por
//! identificador opaco: ele escolhe o nome de uma raiz configurada e um caminho
//! relativo. Tudo é canonicalizado e comparado com a raiz antes de abrir.
//!
//! A listagem é limitada por quantidade e tempo. O cursor é uma chave ordenada
//! (keyset), não um offset, então continua válido quando a pasta muda.

use std::{
    cmp::Ordering,
    fmt::Write,
    fs::{self, DirEntry as FsDirEntry, File, Metadata, ReadDir},
    io,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::config::{Config, RootConfig};

/// Tamanho de página padrão da listagem.
pub const DEFAULT_PAGE_SIZE: usize = 100;
/// Maior página aceita; acima disso o cliente pede de novo com cursor.
pub const MAX_PAGE_SIZE: usize = 500;
/// Teto de entradas visitadas em uma varredura.
pub const MAX_SCAN_ENTRIES: usize = 10_000;
/// Teto de tempo de uma varredura.
pub const SCAN_TIME_LIMIT: Duration = Duration::from_secs(2);
const MAX_PATH_BYTES: usize = 4096;
const CURSOR_VERSION: u8 = 1;

/// Atraso artificial para provar que a varredura roda fora do worker async.
#[cfg(test)]
pub(crate) static TEST_SCAN_DELAY_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// Falha de caminho ou listagem sem detalhe interno.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowseError {
    /// Caminho relativo malformado ou tentativa de escape lexical.
    InvalidPath,
    /// Página, ordenação ou filtro inválidos.
    InvalidOptions,
    /// Cursor ausente, corrompido ou de outra ordenação.
    InvalidCursor,
    /// Caminho inexistente ou fora da raiz, com resposta uniforme.
    NotFound,
    /// Sem permissão para abrir o diretório ou ler metadados.
    PermissionDenied,
    /// O caminho existe, mas não é diretório.
    NotDirectory,
    /// A varredura passou do teto de entradas.
    TooManyEntries,
    /// A varredura passou do teto de tempo.
    TimeLimit,
    /// A plataforma não permite confirmar o diretório aberto com segurança.
    UnsupportedPlatform,
}

/// Ordenação da listagem.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortBy {
    Name,
    Size,
    Modified,
}

impl SortBy {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "name" | "nome" => Some(Self::Name),
            "size" | "tamanho" => Some(Self::Size),
            "modified" | "date" | "data" => Some(Self::Modified),
            _ => None,
        }
    }
}

/// Direção da ordenação.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortOrder {
    Asc,
    Desc,
}

impl SortOrder {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "asc" => Some(Self::Asc),
            "desc" => Some(Self::Desc),
            _ => None,
        }
    }
}

/// Raiz exposta na API sem revelar o caminho absoluto do servidor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RootInfo {
    pub name: String,
    pub read_only: bool,
}

/// Tipo de entrada devolvido na listagem.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

/// Metadados de uma entrada; nunca inclui o caminho absoluto.
#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub name: String,
    pub kind: EntryKind,
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub hidden: bool,
}

/// Pedido de listagem já convertido pelo handler.
#[derive(Debug, Clone)]
pub struct ListOptions {
    pub path: String,
    pub cursor: Option<String>,
    pub limit: usize,
    pub sort: SortBy,
    pub order: SortOrder,
    pub extension: Option<String>,
}

/// Página de listagem.
#[derive(Debug, Clone, Serialize)]
pub struct DirectoryPage {
    pub root: String,
    pub read_only: bool,
    pub path: String,
    pub sort: SortBy,
    pub order: SortOrder,
    pub entries: Vec<Entry>,
    pub next_cursor: Option<String>,
}

/// Diretório já validado dentro de uma raiz.
#[derive(Debug, Clone)]
pub struct ResolvedDirectory {
    pub root_name: String,
    pub root_path: PathBuf,
    pub read_only: bool,
    pub canonical: PathBuf,
    pub relative: String,
}

#[derive(Debug, Clone, Copy)]
struct ScanLimits {
    max_entries: usize,
    time_limit: Duration,
}

impl Default for ScanLimits {
    fn default() -> Self {
        Self {
            max_entries: MAX_SCAN_ENTRIES,
            time_limit: SCAN_TIME_LIMIT,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Cursor {
    version: u8,
    sort: SortBy,
    order: SortOrder,
    name: String,
    size: u64,
    modified_ms: Option<i64>,
}

/// Lista as raízes configuradas, sem caminhos.
pub fn roots(config: &Config) -> Vec<RootInfo> {
    config
        .roots
        .iter()
        .map(|root| RootInfo {
            name: root.name.clone(),
            read_only: root.read_only,
        })
        .collect()
}

/// Resolve o diretório pedido e confirma que o alvo canonical está na raiz.
///
/// Caminho inexistente, symlink para fora e alvo removido devolvem o mesmo
/// `NotFound`; erro de permissão vira `PermissionDenied`.
pub fn resolve_directory(
    config: &Config,
    root_name: &str,
    raw_path: &str,
) -> Result<ResolvedDirectory, BrowseError> {
    let root = find_root(config, root_name)?;
    let relative = clean_relative(raw_path)?;
    let candidate = root.path.join(&relative);
    let canonical = fs::canonicalize(&candidate).map_err(map_io)?;

    if !canonical.starts_with(&root.path) {
        return Err(BrowseError::NotFound);
    }

    if !fs::metadata(&canonical).map_err(map_io)?.is_dir() {
        return Err(BrowseError::NotDirectory);
    }

    Ok(ResolvedDirectory {
        root_name: root.name.clone(),
        root_path: root.path.clone(),
        read_only: root.read_only,
        canonical,
        relative: display_relative(&relative),
    })
}

/// Lista uma página de diretório com os limites padrão.
pub fn list_directory(
    config: &Config,
    root_name: &str,
    options: &ListOptions,
) -> Result<DirectoryPage, BrowseError> {
    list_directory_with_limits(config, root_name, options, ScanLimits::default())
}

fn list_directory_with_limits(
    config: &Config,
    root_name: &str,
    options: &ListOptions,
    limits: ScanLimits,
) -> Result<DirectoryPage, BrowseError> {
    if options.limit == 0 || options.limit > MAX_PAGE_SIZE {
        return Err(BrowseError::InvalidOptions);
    }

    #[cfg(test)]
    {
        let delay = TEST_SCAN_DELAY_MS.load(std::sync::atomic::Ordering::Relaxed);
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
    }

    let extension = normalize_extension(options.extension.as_deref())?;
    let suffix = extension.as_ref().map(|value| format!(".{value}"));
    let cursor = options
        .cursor
        .as_deref()
        .map(|raw| decode_cursor(raw, options.sort, options.order))
        .transpose()?;

    let resolved = resolve_directory(config, root_name, &options.path)?;
    let entries_iter = open_directory(&resolved.root_path, &resolved.canonical)?;
    let started = Instant::now();
    let mut scanned = 0usize;
    let mut entries = Vec::new();

    for item in entries_iter {
        if scanned >= limits.max_entries {
            return Err(BrowseError::TooManyEntries);
        }
        scanned += 1;

        if scanned.is_multiple_of(64) && started.elapsed() > limits.time_limit {
            return Err(BrowseError::TimeLimit);
        }

        let entry = entry_from(item.map_err(map_io)?)?;

        if let Some(suffix) = &suffix
            && entry.kind != EntryKind::Directory
            && !entry.name.to_ascii_lowercase().ends_with(suffix)
        {
            continue;
        }

        if let Some(cursor) = &cursor
            && compare_with_cursor(&entry, cursor, options.sort, options.order) != Ordering::Greater
        {
            continue;
        }

        entries.push(entry);
    }

    if started.elapsed() > limits.time_limit {
        return Err(BrowseError::TimeLimit);
    }

    entries.sort_by(|left, right| {
        compare_keys(
            SortKey::from_entry(left),
            SortKey::from_entry(right),
            options.sort,
            options.order,
        )
    });

    let has_more = entries.len() > options.limit;
    entries.truncate(options.limit);

    let next_cursor = if has_more {
        entries
            .last()
            .map(|entry| encode_cursor(entry, options.sort, options.order))
    } else {
        None
    };

    Ok(DirectoryPage {
        root: resolved.root_name,
        read_only: resolved.read_only,
        path: resolved.relative,
        sort: options.sort,
        order: options.order,
        entries,
        next_cursor,
    })
}

/// Lê o caminho relativo sem componente `.`, `..`, raiz ou prefixo.
fn clean_relative(raw: &str) -> Result<PathBuf, BrowseError> {
    if raw.is_empty() {
        return Ok(PathBuf::new());
    }

    if raw.len() > MAX_PATH_BYTES || raw.contains('\0') || raw.starts_with('/') {
        return Err(BrowseError::InvalidPath);
    }

    if raw
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(BrowseError::InvalidPath);
    }

    let mut clean = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::Normal(name) => clean.push(name),
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => return Err(BrowseError::InvalidPath),
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(BrowseError::InvalidPath);
    }

    Ok(clean)
}

fn display_relative(path: &Path) -> String {
    path.components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn find_root<'a>(config: &'a Config, name: &str) -> Result<&'a RootConfig, BrowseError> {
    config
        .roots
        .iter()
        .find(|root| root.name == name)
        .ok_or(BrowseError::NotFound)
}

fn normalize_extension(raw: Option<&str>) -> Result<Option<String>, BrowseError> {
    let Some(raw) = raw else {
        return Ok(None);
    };

    let value = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    if value.is_empty() {
        return Ok(None);
    }

    if value.contains(['/', '\\', '\0']) {
        return Err(BrowseError::InvalidOptions);
    }

    Ok(Some(value))
}

fn entry_from(entry: FsDirEntry) -> Result<Entry, BrowseError> {
    let name = entry.file_name().to_string_lossy().into_owned();
    let metadata = entry.metadata().map_err(map_io)?;
    let kind = entry_kind(&metadata);

    Ok(Entry {
        hidden: name.starts_with('.'),
        name,
        kind,
        size: metadata.len(),
        modified_ms: modified_ms(&metadata),
    })
}

fn entry_kind(metadata: &Metadata) -> EntryKind {
    let file_type = metadata.file_type();

    if file_type.is_symlink() {
        EntryKind::Symlink
    } else if file_type.is_dir() {
        EntryKind::Directory
    } else if file_type.is_file() {
        EntryKind::File
    } else {
        EntryKind::Other
    }
}

fn modified_ms(metadata: &Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;

    match modified.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()
            .map(|value| -value),
    }
}

/// Garante, na subida, que a plataforma permite confirmar o descritor aberto.
///
/// No Linux, `/proc/self/fd/N` é a única forma de saber o caminho real que o
/// descritor abriu. Sem `/proc`, a checagem pós-abertura não existe e o produto
/// não deve subir fingindo que a garantia está ativa.
#[cfg(target_os = "linux")]
pub fn ensure_secure_open_support() -> anyhow::Result<()> {
    ensure_proc_fd(Path::new("/proc/self/fd"))
}

#[cfg(not(target_os = "linux"))]
pub fn ensure_secure_open_support() -> anyhow::Result<()> {
    anyhow::bail!(
        "esta versão exige Linux com /proc montado; sem /proc/self/fd não é possível confirmar que o diretório aberto continua dentro da raiz"
    )
}

#[cfg(target_os = "linux")]
fn ensure_proc_fd(path: &Path) -> anyhow::Result<()> {
    let metadata = std::fs::metadata(path).map_err(|_| {
        anyhow::anyhow!(
            "o Cais exige Linux com /proc montado: /proc/self/fd não está disponível para confirmar descritores de diretório"
        )
    })?;

    if !metadata.is_dir() {
        anyhow::bail!(
            "o Cais exige /proc/self/fd como diretório para confirmar descritores de diretório"
        );
    }

    Ok(())
}

/// Abre o diretório por um descritor e confirma o caminho real antes de listar.
///
/// No Linux, `/proc/self/fd/N` devolve o caminho que o descritor realmente
/// abriu. Se um symlink for trocado entre a canonicalização e a abertura, o
/// alvo de fora aparece aqui e a operação é recusada.
pub fn open_directory(root: &Path, canonical: &Path) -> Result<ReadDir, BrowseError> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;

        let file = File::open(canonical).map_err(map_io)?;

        if !file.metadata().map_err(map_io)?.is_dir() {
            return Err(BrowseError::NotDirectory);
        }

        let proc_fd = Path::new("/proc/self/fd");
        if !proc_fd.is_dir() {
            tracing::error!(
                "/proc/self/fd indisponível; não é possível confirmar o diretório aberto"
            );
            return Err(BrowseError::UnsupportedPlatform);
        }

        let fd_path = proc_fd.join(file.as_raw_fd().to_string());
        let opened = fs::read_link(&fd_path).map_err(map_io)?;

        if !opened.starts_with(root) {
            return Err(BrowseError::NotFound);
        }

        fs::read_dir(&fd_path).map_err(map_io)
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, canonical);
        tracing::error!(
            "abertura segura de diretório exige Linux com /proc; plataforma não suportada"
        );
        Err(BrowseError::UnsupportedPlatform)
    }
}

fn map_io(error: io::Error) -> BrowseError {
    match error.kind() {
        io::ErrorKind::PermissionDenied => BrowseError::PermissionDenied,
        io::ErrorKind::NotFound => BrowseError::NotFound,
        _ => BrowseError::NotFound,
    }
}

#[derive(Debug, Clone, Copy)]
struct SortKey<'a> {
    name: &'a str,
    size: u64,
    modified_ms: Option<i64>,
}

impl<'a> SortKey<'a> {
    fn from_entry(entry: &'a Entry) -> Self {
        Self {
            name: &entry.name,
            size: entry.size,
            modified_ms: entry.modified_ms,
        }
    }

    fn from_cursor(cursor: &'a Cursor) -> Self {
        Self {
            name: &cursor.name,
            size: cursor.size,
            modified_ms: cursor.modified_ms,
        }
    }
}

fn compare_keys(left: SortKey<'_>, right: SortKey<'_>, sort: SortBy, order: SortOrder) -> Ordering {
    let primary = match sort {
        SortBy::Name => left.name.cmp(right.name),
        SortBy::Size => left.size.cmp(&right.size),
        SortBy::Modified => left.modified_ms.cmp(&right.modified_ms),
    };
    let primary = if order == SortOrder::Desc {
        primary.reverse()
    } else {
        primary
    };

    primary.then_with(|| left.name.cmp(right.name))
}

fn compare_with_cursor(entry: &Entry, cursor: &Cursor, sort: SortBy, order: SortOrder) -> Ordering {
    compare_keys(
        SortKey::from_entry(entry),
        SortKey::from_cursor(cursor),
        sort,
        order,
    )
}

fn encode_cursor(entry: &Entry, sort: SortBy, order: SortOrder) -> String {
    let cursor = Cursor {
        version: CURSOR_VERSION,
        sort,
        order,
        name: entry.name.clone(),
        size: entry.size,
        modified_ms: entry.modified_ms,
    };
    let bytes = serde_json::to_vec(&cursor).expect("cursor serializável");
    hex_encode(&bytes)
}

fn decode_cursor(raw: &str, sort: SortBy, order: SortOrder) -> Result<Cursor, BrowseError> {
    let bytes = hex_decode(raw).ok_or(BrowseError::InvalidCursor)?;
    let cursor: Cursor = serde_json::from_slice(&bytes).map_err(|_| BrowseError::InvalidCursor)?;

    if cursor.version != CURSOR_VERSION || cursor.sort != sort || cursor.order != order {
        return Err(BrowseError::InvalidCursor);
    }

    Ok(cursor)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);

    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }

    output
}

fn hex_decode(raw: &str) -> Option<Vec<u8>> {
    if !raw.len().is_multiple_of(2) {
        return None;
    }

    raw.as_bytes()
        .chunks(2)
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
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use tempfile::tempdir;

    fn config(root: &Path, read_only: bool) -> Config {
        Config {
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: fs::canonicalize(root).expect("raiz canônica"),
                read_only,
            }],
            ..Config::default()
        }
    }

    fn options(path: &str) -> ListOptions {
        ListOptions {
            path: path.to_string(),
            cursor: None,
            limit: DEFAULT_PAGE_SIZE,
            sort: SortBy::Name,
            order: SortOrder::Asc,
            extension: None,
        }
    }

    #[test]
    fn rejects_lexical_escapes() {
        for raw in ["..", "../fora", "a/../b", "/etc", "a/./b", "a//b", "a/"] {
            assert_eq!(
                clean_relative(raw),
                Err(BrowseError::InvalidPath),
                "{raw} deveria ser recusado"
            );
        }

        assert_eq!(clean_relative("").expect("raiz"), PathBuf::new());
        assert_eq!(
            clean_relative("a/b").expect("relativo"),
            PathBuf::from("a/b")
        );
    }

    #[test]
    fn internal_symlink_is_allowed_and_external_is_refused() {
        let root = tempdir().expect("raiz");
        let outside = tempdir().expect("fora");
        fs::create_dir(root.path().join("dentro")).expect("dir interno");
        symlink(root.path().join("dentro"), root.path().join("link")).expect("symlink interno");
        symlink(outside.path(), root.path().join("fuga")).expect("symlink externo");

        let config = config(root.path(), false);
        let internal = resolve_directory(&config, "dados", "link").expect("link interno");
        assert_eq!(
            internal.canonical,
            fs::canonicalize(root.path().join("dentro")).expect("alvo")
        );

        assert!(matches!(
            resolve_directory(&config, "dados", "fuga"),
            Err(BrowseError::NotFound)
        ));
    }

    #[test]
    fn missing_and_removed_roots_are_uniform_not_found() {
        let root = tempdir().expect("raiz");
        let config = config(root.path(), false);

        assert!(matches!(
            resolve_directory(&config, "dados", "nao-existe"),
            Err(BrowseError::NotFound)
        ));
        assert!(matches!(
            resolve_directory(&config, "outra", ""),
            Err(BrowseError::NotFound)
        ));

        fs::remove_dir_all(root.path()).expect("remove raiz");
        assert!(matches!(
            resolve_directory(&config, "dados", ""),
            Err(BrowseError::NotFound)
        ));
    }

    #[test]
    fn permission_denied_is_reported() {
        let root = tempdir().expect("raiz");
        let denied = root.path().join("fechado");
        fs::create_dir(&denied).expect("dir negado");
        fs::set_permissions(&denied, fs::Permissions::from_mode(0o000)).expect("chmod");

        let config = config(root.path(), false);
        let result = list_directory(&config, "dados", &options("fechado"));

        fs::set_permissions(&denied, fs::Permissions::from_mode(0o700)).expect("restaura chmod");
        assert!(matches!(result, Err(BrowseError::PermissionDenied)));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn startup_requires_proc_fd_and_fails_with_a_clear_message() {
        let dir = tempdir().expect("diretório temporário");
        ensure_proc_fd(dir.path()).expect("diretório comum");

        let error = ensure_proc_fd(&dir.path().join("nao-existe"))
            .expect_err("sem /proc/self/fd a subida precisa falhar");
        assert!(
            error.to_string().contains("/proc/self/fd"),
            "mensagem precisa explicar a dependência de /proc: {error}"
        );
    }

    #[test]
    fn outside_directory_is_refused_after_the_descriptor_opens() {
        let root = tempdir().expect("raiz");
        let outside = tempdir().expect("fora");

        assert!(
            matches!(
                open_directory(root.path(), outside.path()),
                Err(BrowseError::NotFound)
            ),
            "a checagem do descritor precisa barrar um alvo fora da raiz"
        );
    }

    #[test]
    fn lists_metadata_sorts_filters_and_marks_hidden() {
        let root = tempdir().expect("raiz");
        fs::write(root.path().join("b.txt"), b"dois").expect("b");
        fs::write(root.path().join("a.rs"), b"um").expect("a");
        fs::write(root.path().join(".oculto"), b"x").expect("oculto");
        fs::create_dir(root.path().join("pasta")).expect("pasta");

        let config = config(root.path(), true);
        let page = list_directory(&config, "dados", &options("")).expect("listagem");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();

        assert_eq!(names, [".oculto", "a.rs", "b.txt", "pasta"]);
        assert!(page.read_only);
        assert_eq!(page.entries[0].kind, EntryKind::File);
        assert!(page.entries[0].hidden);
        assert_eq!(page.entries[3].kind, EntryKind::Directory);
        assert!(page.entries[1].modified_ms.is_some());

        let mut by_size = options("");
        by_size.sort = SortBy::Size;
        by_size.order = SortOrder::Desc;
        let page = list_directory(&config, "dados", &by_size).expect("por tamanho");
        assert_eq!(page.entries[0].name, "pasta");

        let mut only_rs = options("");
        only_rs.extension = Some("rs".to_string());
        let page = list_directory(&config, "dados", &only_rs).expect("por extensão");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["a.rs", "pasta"]);
    }

    #[test]
    fn cursor_survives_changes_in_the_directory() {
        let root = tempdir().expect("raiz");
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            fs::write(root.path().join(name), name.as_bytes()).expect("arquivo");
        }

        let config = config(root.path(), false);
        let mut first = options("");
        first.limit = 2;
        let page = list_directory(&config, "dados", &first).expect("primeira página");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["a.txt", "b.txt"]);
        let cursor = page.next_cursor.expect("cursor");

        fs::remove_file(root.path().join("b.txt")).expect("remove o último item");

        let mut second = options("");
        second.limit = 2;
        second.cursor = Some(cursor);
        let page = list_directory(&config, "dados", &second).expect("segunda página");
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(names, ["c.txt", "d.txt"]);
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn scan_limits_are_clear() {
        let root = tempdir().expect("raiz");
        for name in ["a", "b", "c"] {
            fs::write(root.path().join(name), b"x").expect("arquivo");
        }

        let config = config(root.path(), false);
        let entries = list_directory_with_limits(
            &config,
            "dados",
            &options(""),
            ScanLimits {
                max_entries: 2,
                time_limit: SCAN_TIME_LIMIT,
            },
        );
        assert!(matches!(entries, Err(BrowseError::TooManyEntries)));

        let timeout = list_directory_with_limits(
            &config,
            "dados",
            &options(""),
            ScanLimits {
                max_entries: 100,
                time_limit: Duration::ZERO,
            },
        );
        assert!(matches!(timeout, Err(BrowseError::TimeLimit)));
    }
}
