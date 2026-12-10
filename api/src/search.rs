//! Busca por nome e conteúdo dentro de uma raiz.
//!
//! A travessia é streaming, ordenada por componente de caminho e limitada por
//! tempo, resultados e profundidade. Nada da árvore é guardado inteiro: o
//! cursor é a última posição emitida, comparável em bytes mesmo para nomes que
//! não são UTF-8. Mount points nunca são atravessados e symlinks nunca são
//! seguidos na busca por conteúdo.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
    ffi::{OsStr, OsString},
    fs,
    io::Read,
    os::unix::{
        ffi::{OsStrExt, OsStringExt},
        fs::MetadataExt,
    },
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering as AtomicOrdering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};

use crate::{
    config::Config,
    filesystem::{self, BrowseError, EntryKind},
    operations::MountTable,
};

/// Resultados por página quando o cliente não informa `limit`.
pub const DEFAULT_SEARCH_LIMIT: usize = 50;
/// Maior página aceita.
pub const MAX_SEARCH_LIMIT: usize = 200;
/// Maior padrão aceito, em caracteres.
pub const MAX_QUERY_CHARS: usize = 200;
/// Maior identificador de busca aceito.
pub const MAX_SEARCH_ID_BYTES: usize = 64;
/// Maior cursor aceito em hexadecimal.
const MAX_CURSOR_BYTES: usize = 8192;
/// Regras de `.gitignore` lidas por diretório.
const MAX_GITIGNORE_BYTES: u64 = 128 * 1024;
/// Entradas de busca mantidas para cancelamento antes de podar as mais velhas.
const MAX_SEARCH_TOKENS: usize = 256;
const SEARCH_TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
const BINARY_SAMPLE_BYTES: usize = 8192;
const SNIPPET_CHARS: usize = 240;

/// Modo da busca.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    Name,
    Content,
}

impl SearchMode {
    fn parse(raw: Option<&str>) -> Result<Self, SearchError> {
        match raw.unwrap_or("name").trim().to_ascii_lowercase().as_str() {
            "name" | "nome" => Ok(Self::Name),
            "content" | "conteudo" | "conteúdo" => Ok(Self::Content),
            _ => Err(SearchError::InvalidMode),
        }
    }
}

/// Consulta já validada.
#[derive(Debug, Clone)]
pub struct SearchRequest {
    pub query: String,
    pub mode: SearchMode,
    pub base_path: String,
    pub limit: usize,
    pub cursor: Option<String>,
}

impl SearchRequest {
    pub fn parse(
        query: Option<String>,
        mode: Option<String>,
        base_path: Option<String>,
        limit: Option<String>,
        cursor: Option<String>,
    ) -> Result<Self, SearchError> {
        let query = query.unwrap_or_default().trim().to_string();
        if query.is_empty() || query.chars().count() > MAX_QUERY_CHARS {
            return Err(SearchError::InvalidQuery);
        }
        if query.chars().any(char::is_control) {
            return Err(SearchError::InvalidQuery);
        }

        let limit = match limit.as_deref() {
            Some(raw) => raw
                .parse::<usize>()
                .map_err(|_| SearchError::InvalidLimit)?,
            None => DEFAULT_SEARCH_LIMIT,
        };
        if !(1..=MAX_SEARCH_LIMIT).contains(&limit) {
            return Err(SearchError::InvalidLimit);
        }

        Ok(Self {
            query,
            mode: SearchMode::parse(mode.as_deref())?,
            base_path: base_path.unwrap_or_default(),
            limit,
            cursor: cursor.filter(|value| !value.is_empty()),
        })
    }
}

/// Falha de busca sem detalhe interno.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchError {
    InvalidQuery,
    InvalidMode,
    InvalidLimit,
    InvalidPath,
    InvalidCursor,
    InvalidSearchId,
    Stale,
    NotFound,
    PermissionDenied,
    NotDirectory,
    MountPoint,
    UnsupportedPlatform,
    Internal,
}

/// Motivo do truncamento devolvido à interface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TruncateReason {
    Tempo,
    Limite,
    Cancelada,
}

/// Estatísticas da travessia, úteis para explicar resultado truncado.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SearchStats {
    pub entries: usize,
    pub files_read: usize,
    pub skipped_binary: usize,
    pub files_capped: usize,
    pub skipped_ignored: usize,
    pub skipped_mounts: usize,
    pub skipped_symlinks: usize,
    pub skipped_depth: usize,
    pub skipped_errors: usize,
}

/// Um trecho encontrado no conteúdo de um arquivo.
#[derive(Debug, Clone, Serialize)]
pub struct SearchMatch {
    pub line: usize,
    pub text: String,
}

/// Um arquivo ou pasta com os trechos encontrados.
#[derive(Debug, Clone, Serialize)]
pub struct SearchItem {
    pub path: String,
    pub name: String,
    pub display_name: String,
    pub unsafe_name: bool,
    pub kind: EntryKind,
    pub size: u64,
    pub modified_ms: Option<i64>,
    pub matches: Vec<SearchMatch>,
    pub matches_truncated: bool,
}

/// Página de resultados da busca.
#[derive(Debug, Clone, Serialize)]
pub struct SearchPage {
    pub root: String,
    pub mode: SearchMode,
    pub query: String,
    pub path: String,
    pub items: Vec<SearchItem>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
    pub reason: Option<TruncateReason>,
    pub cancelled: bool,
    pub elapsed_ms: u64,
    pub stats: SearchStats,
}

/// Token de cancelamento por (sessão, busca).
#[derive(Default)]
pub struct SearchRegistry {
    entries: HashMap<(i64, String), SearchEntry>,
}

struct SearchEntry {
    generation: u64,
    cancel: Arc<AtomicBool>,
    updated: Instant,
}

/// Resultado de abrir uma geração de busca.
pub enum BeginSearch {
    Started(Arc<AtomicBool>),
    Stale,
}

impl SearchRegistry {
    /// Abre uma geração e cancela a anterior da mesma busca.
    pub fn begin(&mut self, session_id: i64, search_id: &str, generation: u64) -> BeginSearch {
        self.prune();
        let key = (session_id, search_id.to_string());

        if let Some(previous) = self.entries.get(&key) {
            if generation <= previous.generation {
                return BeginSearch::Stale;
            }
            previous.cancel.store(true, AtomicOrdering::SeqCst);
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.entries.insert(
            key,
            SearchEntry {
                generation,
                cancel: cancel.clone(),
                updated: Instant::now(),
            },
        );
        BeginSearch::Started(cancel)
    }

    /// Para a geração corrente, se existir. Uma busca nova não é afetada.
    pub fn cancel(&mut self, session_id: i64, search_id: &str) {
        if let Some(entry) = self.entries.remove(&(session_id, search_id.to_string())) {
            entry.cancel.store(true, AtomicOrdering::SeqCst);
        }
    }

    fn prune(&mut self) {
        let now = Instant::now();
        self.entries
            .retain(|_, entry| now.duration_since(entry.updated) < SEARCH_TOKEN_TTL);

        if self.entries.len() >= MAX_SEARCH_TOKENS {
            let mut oldest = self
                .entries
                .iter()
                .map(|(key, entry)| (key.clone(), entry.updated))
                .collect::<Vec<_>>();
            oldest.sort_by_key(|(_, updated)| *updated);
            for (key, _) in oldest.into_iter().take(self.entries.len() / 4) {
                if let Some(entry) = self.entries.remove(&key) {
                    entry.cancel.store(true, AtomicOrdering::SeqCst);
                }
            }
        }
    }
}

/// Valida o identificador de busca vindo do cliente.
pub fn validate_search_id(raw: &str) -> Result<(), SearchError> {
    if raw.len() < 8
        || raw.len() > MAX_SEARCH_ID_BYTES
        || !raw
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(SearchError::InvalidSearchId);
    }
    Ok(())
}

/// Executa uma consulta. O chamador roda isto fora do worker async.
pub fn search(
    config: &Config,
    root_name: &str,
    request: &SearchRequest,
    cancel: &AtomicBool,
) -> Result<SearchPage, SearchError> {
    let resolved =
        filesystem::resolve_directory(config, root_name, &request.base_path).map_err(map_browse)?;
    let mounts = MountTable::load();
    if resolved.canonical != resolved.root_path && mounts.is_mount_point(&resolved.canonical) {
        return Err(SearchError::MountPoint);
    }

    let directory = filesystem::open_directory_handle(&resolved.root_path, &resolved.canonical)
        .map_err(map_browse)?;
    let base_dev = directory
        .file()
        .metadata()
        .map_err(|_| SearchError::Internal)?
        .dev();

    let cursor = match request.cursor.as_deref() {
        Some(raw) => Some(decode_cursor(raw)?),
        None => None,
    };

    let ignored_dirs = config
        .search_ignored_dirs
        .iter()
        .cloned()
        .collect::<HashSet<_>>();
    let data_dir = fs::canonicalize(&config.data_dir).ok();
    let base_rel = resolved
        .canonical
        .strip_prefix(&resolved.root_path)
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let started = Instant::now();

    let mut state = SearchState {
        root_path: &resolved.root_path,
        base_rel: base_rel.clone(),
        base_abs: resolved.canonical.clone(),
        mounts,
        data_dir,
        ignored_dirs,
        mode: request.mode,
        lower_query: request.query.to_lowercase(),
        matcher: GlobPattern::for_name(&request.query),
        cursor,
        limit: request.limit,
        max_results: config.search_max_results,
        max_depth: config.search_max_depth,
        max_file_bytes: config.search_max_file_bytes,
        max_matches: config.search_max_matches_per_file,
        deadline: started + Duration::from_millis(config.search_timeout_ms),
        cancel,
        base_dev,
        items: Vec::new(),
        stats: SearchStats::default(),
        last_emitted: None,
        stop: None,
        fatal: None,
        started,
    };

    let mut rules = Vec::new();
    if !base_rel.as_os_str().is_empty() {
        rules.extend(read_gitignore(
            &resolved.root_path,
            &resolved.root_path,
            Path::new(""),
        ));
        let mut ancestor = PathBuf::new();
        let components = base_rel.components().collect::<Vec<_>>();
        for component in components.iter().take(components.len().saturating_sub(1)) {
            ancestor.push(component);
            rules.extend(read_gitignore(
                &resolved.root_path,
                &resolved.root_path.join(&ancestor),
                &ancestor,
            ));
        }
    }
    state.walk(&directory, Path::new(""), 0, &mut rules);
    if let Some(error) = state.fatal {
        return Err(error);
    }

    let reason = match state.stop {
        Some(StopReason::Time) => Some(TruncateReason::Tempo),
        Some(StopReason::Results) => Some(TruncateReason::Limite),
        Some(StopReason::Cancelled) => Some(TruncateReason::Cancelada),
        Some(StopReason::Page) | None => None,
    };
    let truncated = matches!(
        state.stop,
        Some(StopReason::Time | StopReason::Results | StopReason::Cancelled)
    );
    let cancelled = matches!(state.stop, Some(StopReason::Cancelled));
    let next_cursor = if matches!(
        state.stop,
        Some(StopReason::Page | StopReason::Time | StopReason::Results)
    ) {
        state.last_emitted.as_ref().map(|path| encode_cursor(path))
    } else {
        None
    };

    Ok(SearchPage {
        root: resolved.root_name,
        mode: request.mode,
        query: request.query.clone(),
        path: resolved.relative,
        items: state.items,
        next_cursor,
        truncated,
        reason,
        cancelled,
        elapsed_ms: u64::try_from(state.started.elapsed().as_millis()).unwrap_or(u64::MAX),
        stats: state.stats,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopReason {
    Page,
    Results,
    Time,
    Cancelled,
}

struct SearchState<'a> {
    root_path: &'a Path,
    /// Caminho relativo da base da busca dentro da raiz.
    base_rel: PathBuf,
    /// Caminho canônico da base da busca.
    base_abs: PathBuf,
    mounts: MountTable,
    data_dir: Option<PathBuf>,
    ignored_dirs: HashSet<String>,
    mode: SearchMode,
    lower_query: String,
    matcher: Option<GlobPattern>,
    cursor: Option<PathBuf>,
    limit: usize,
    max_results: usize,
    max_depth: usize,
    max_file_bytes: u64,
    max_matches: usize,
    deadline: Instant,
    cancel: &'a AtomicBool,
    base_dev: u64,
    items: Vec<SearchItem>,
    stats: SearchStats,
    last_emitted: Option<PathBuf>,
    stop: Option<StopReason>,
    fatal: Option<SearchError>,
    started: Instant,
}

impl SearchState<'_> {
    fn walk(
        &mut self,
        directory: &filesystem::DirectoryHandle,
        rel_from_base: &Path,
        depth: usize,
        rules: &mut Vec<GitIgnoreRule>,
    ) {
        if self.stop.is_some() || self.fatal.is_some() {
            return;
        }

        let dir_root_rel = self.base_rel.join(rel_from_base);
        let dir_abs = self.base_abs.join(rel_from_base);
        let rule_count = rules.len();
        rules.extend(read_gitignore(self.root_path, &dir_abs, &dir_root_rel));

        let mut entries = match directory.read() {
            Ok(entries) => entries
                .filter_map(|entry| entry.ok())
                .filter_map(|entry| {
                    let name = entry.file_name();
                    let metadata = entry.metadata().ok()?;
                    Some((name, metadata))
                })
                .collect::<Vec<_>>(),
            Err(_) => {
                rules.truncate(rule_count);
                self.stats.skipped_errors += 1;
                return;
            }
        };
        entries.sort_by(|(left, _), (right, _)| left.as_bytes().cmp(right.as_bytes()));

        for (name, metadata) in entries {
            if !self.check_budget() {
                break;
            }
            self.search_delay();

            let is_dir = metadata.file_type().is_dir();
            let is_symlink = metadata.file_type().is_symlink();
            let child_from_base = rel_from_base.join(&name);
            let child_rel = dir_root_rel.join(&name);
            let child_abs = dir_abs.join(&name);
            let name_text = name.to_string_lossy();

            self.stats.entries += 1;

            if is_dir && self.ignored_dirs.contains(name_text.as_ref()) {
                self.stats.skipped_ignored += 1;
                continue;
            }
            if is_dir
                && self
                    .data_dir
                    .as_ref()
                    .is_some_and(|data_dir| child_abs.starts_with(data_dir))
            {
                self.stats.skipped_ignored += 1;
                continue;
            }
            if is_ignored(rules, &child_rel, &name, is_dir) {
                self.stats.skipped_ignored += 1;
                continue;
            }
            if metadata.dev() != self.base_dev || self.mounts.is_mount_point(&child_abs) {
                self.stats.skipped_mounts += 1;
                continue;
            }
            if is_symlink
                && !fs::canonicalize(&child_abs)
                    .is_ok_and(|target| target.starts_with(self.root_path))
            {
                // O nome de um symlink externo não vira resultado: a mesma
                // resolução da navegação devolveria 404 ao abrir.
                self.stats.skipped_symlinks += 1;
                continue;
            }

            let after_cursor = self
                .cursor
                .as_ref()
                .is_none_or(|cursor| compare_paths(&child_rel, cursor) == Ordering::Greater);

            if self.mode == SearchMode::Name
                && after_cursor
                && self.name_matches(&name_text, &child_rel)
            {
                self.push_item(
                    &name_text,
                    &name,
                    &metadata,
                    child_rel.clone(),
                    Vec::new(),
                    false,
                );
                if self.stop.is_some() {
                    break;
                }
            }

            if is_dir {
                if depth >= self.max_depth {
                    self.stats.skipped_depth += 1;
                    continue;
                }
                match filesystem::open_directory_handle(self.root_path, &child_abs) {
                    Ok(child) => self.walk(&child, &child_from_base, depth + 1, rules),
                    Err(BrowseError::UnsupportedPlatform) => {
                        self.fatal = Some(SearchError::UnsupportedPlatform);
                    }
                    Err(_) => self.stats.skipped_errors += 1,
                }
                if self.stop.is_some() || self.fatal.is_some() {
                    break;
                }
                continue;
            }

            if self.mode == SearchMode::Content
                && !is_symlink
                && metadata.is_file()
                && after_cursor
                && let Some((matches, matches_truncated)) =
                    self.content_matches(&child_abs, &metadata)
                && !matches.is_empty()
            {
                self.push_item(
                    &name_text,
                    &name,
                    &metadata,
                    child_rel,
                    matches,
                    matches_truncated,
                );
            }
        }

        rules.truncate(rule_count);
    }

    fn name_matches(&self, name: &str, relative: &Path) -> bool {
        let Some(matcher) = &self.matcher else {
            return name.to_lowercase().contains(&self.lower_query);
        };
        let target = if matcher.path_mode {
            filesystem::display_relative(relative)
        } else {
            name.to_string()
        };
        matcher.matches(&target)
    }

    fn content_matches(
        &mut self,
        path: &Path,
        metadata: &fs::Metadata,
    ) -> Option<(Vec<SearchMatch>, bool)> {
        if metadata.len() == 0 {
            return None;
        }

        let mut file = match filesystem::open_file(self.root_path, path) {
            Ok(file) => file,
            Err(_) => {
                self.stats.skipped_errors += 1;
                return None;
            }
        };
        let cap = self.max_file_bytes;
        let limit = metadata.len().min(cap);
        let mut bytes = Vec::with_capacity(usize::try_from(limit).unwrap_or(0));
        if file.by_ref().take(limit).read_to_end(&mut bytes).is_err() {
            self.stats.skipped_errors += 1;
            return None;
        }
        if metadata.len() > cap {
            self.stats.files_capped += 1;
        }
        self.stats.files_read += 1;

        let sample = &bytes[..bytes.len().min(BINARY_SAMPLE_BYTES)];
        let Some(text) = filesystem::decode_search_text(sample, &bytes) else {
            self.stats.skipped_binary += 1;
            return None;
        };

        let mut matches = Vec::new();
        let mut truncated = false;
        let mut checked = 0usize;

        for (index, line) in text.lines().enumerate() {
            checked += 1;
            if checked.is_multiple_of(256) && !self.check_budget() {
                return None;
            }
            if line.to_lowercase().contains(&self.lower_query) {
                if matches.len() >= self.max_matches {
                    truncated = true;
                    break;
                }
                matches.push(SearchMatch {
                    line: index + 1,
                    text: snippet(line, &self.lower_query),
                });
            }
        }

        if self.stop.is_some() {
            return None;
        }
        Some((matches, truncated))
    }

    fn push_item(
        &mut self,
        name: &str,
        raw_name: &OsStr,
        metadata: &fs::Metadata,
        relative: PathBuf,
        matches: Vec<SearchMatch>,
        matches_truncated: bool,
    ) {
        let valid_utf8 = std::str::from_utf8(raw_name.as_bytes()).is_ok();
        let (display_name, unsafe_name) = filesystem::display_name_for(name, valid_utf8);
        self.items.push(SearchItem {
            path: filesystem::display_relative(&relative),
            name: name.to_string(),
            display_name,
            unsafe_name,
            kind: filesystem::entry_kind(metadata),
            size: metadata.len(),
            modified_ms: filesystem::modified_ms(metadata),
            matches,
            matches_truncated,
        });
        self.last_emitted = Some(relative);
    }

    fn check_budget(&mut self) -> bool {
        if self.cancel.load(AtomicOrdering::Relaxed) {
            self.stop = Some(StopReason::Cancelled);
            return false;
        }
        if Instant::now() >= self.deadline {
            self.stop = Some(StopReason::Time);
            return false;
        }
        if self.items.len() >= self.limit {
            self.stop = Some(StopReason::Page);
            return false;
        }
        if self.items.len() >= self.max_results {
            self.stop = Some(StopReason::Results);
            return false;
        }
        true
    }

    #[cfg(test)]
    fn search_delay(&self) {
        let delay = TEST_SEARCH_DELAY_MS.load(AtomicOrdering::Relaxed);
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
    }

    #[cfg(not(test))]
    fn search_delay(&self) {}
}

/// Atraso artificial para provar cancelamento e orçamento sem depender de tempo
/// real de leitura. Só existe nos testes.
#[cfg(test)]
pub(crate) static TEST_SEARCH_DELAY_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[cfg(test)]
static TEST_SEARCH_DELAY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Serializa só os testes que controlam o atraso artificial.
#[cfg(test)]
pub(crate) async fn test_search_delay_lock() -> tokio::sync::MutexGuard<'static, ()> {
    TEST_SEARCH_DELAY_LOCK.lock().await
}

fn map_browse(error: BrowseError) -> SearchError {
    match error {
        BrowseError::InvalidPath | BrowseError::InvalidOptions => SearchError::InvalidPath,
        BrowseError::NotFound => SearchError::NotFound,
        BrowseError::PermissionDenied => SearchError::PermissionDenied,
        BrowseError::NotDirectory => SearchError::NotDirectory,
        BrowseError::UnsupportedPlatform => SearchError::UnsupportedPlatform,
        BrowseError::InvalidCursor => SearchError::InvalidCursor,
        BrowseError::TooManyEntries | BrowseError::TimeLimit | BrowseError::NotFile => {
            SearchError::Internal
        }
    }
}

fn encode_cursor(path: &Path) -> String {
    format!("v1:{}", hex_encode(path.as_os_str().as_bytes()))
}

fn decode_cursor(raw: &str) -> Result<PathBuf, SearchError> {
    let Some(encoded) = raw.strip_prefix("v1:") else {
        return Err(SearchError::InvalidCursor);
    };
    if encoded.is_empty() || encoded.len() > MAX_CURSOR_BYTES {
        return Err(SearchError::InvalidCursor);
    }
    let bytes = hex_decode(encoded).ok_or(SearchError::InvalidCursor)?;
    if bytes.is_empty() || bytes.contains(&0) {
        return Err(SearchError::InvalidCursor);
    }
    let path = PathBuf::from(OsString::from_vec(bytes));
    if path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(SearchError::InvalidCursor);
    }
    Ok(path)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(output, "{byte:02x}");
    }
    output
}

fn hex_decode(raw: &str) -> Option<Vec<u8>> {
    if !raw.len().is_multiple_of(2) {
        return None;
    }
    let mut output = Vec::with_capacity(raw.len() / 2);
    let bytes = raw.as_bytes();
    for pair in bytes.as_chunks::<2>().0 {
        let high = hex_value(pair[0])?;
        let low = hex_value(pair[1])?;
        output.push(high * 16 + low);
    }
    Some(output)
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Ordem estável da travessia: compara componente a componente em bytes.
/// Um diretório sempre vem antes dos próprios filhos.
fn compare_paths(left: &Path, right: &Path) -> Ordering {
    let mut left = left.components();
    let mut right = right.components();

    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(left), Some(right)) => {
                let order = left
                    .as_os_str()
                    .as_bytes()
                    .cmp(right.as_os_str().as_bytes());
                if order != Ordering::Equal {
                    return order;
                }
            }
        }
    }
}

fn snippet(line: &str, needle_lower: &str) -> String {
    let line = line.trim_end_matches('\r');
    let lower = line.to_lowercase();
    let position = lower.find(needle_lower).unwrap_or(0);
    let char_position = lower[..position].chars().count();
    let characters = line.chars().collect::<Vec<_>>();
    let start = char_position.saturating_sub(SNIPPET_CHARS / 3);
    let end = (start + SNIPPET_CHARS).min(characters.len());

    let mut output = String::new();
    if start > 0 {
        output.push('…');
    }
    output.extend(&characters[start..end]);
    if end < characters.len() {
        output.push('…');
    }
    filesystem::escape_display_text(&output)
}

#[derive(Debug, Clone)]
struct GitIgnoreRule {
    base: PathBuf,
    glob: GlobPattern,
    negated: bool,
    directory_only: bool,
    anchored: bool,
    has_slash: bool,
}

impl GitIgnoreRule {
    fn matches(&self, relative: &Path, name: &OsStr, is_dir: bool) -> bool {
        if self.directory_only && !is_dir {
            return false;
        }
        let Ok(from_base) = relative.strip_prefix(&self.base) else {
            return false;
        };

        if self.has_slash {
            self.glob.matches(&filesystem::display_relative(from_base))
        } else if self.anchored {
            from_base
                .parent()
                .is_some_and(|parent| parent.as_os_str().is_empty())
                && self.glob.matches(&name.to_string_lossy())
        } else {
            self.glob.matches(&name.to_string_lossy())
        }
    }
}

fn read_gitignore(root: &Path, dir_abs: &Path, rel_dir: &Path) -> Vec<GitIgnoreRule> {
    let path = dir_abs.join(".gitignore");
    let Ok(metadata) = fs::symlink_metadata(&path) else {
        return Vec::new();
    };
    if !metadata.is_file() || metadata.len() > MAX_GITIGNORE_BYTES {
        return Vec::new();
    }
    let Ok(mut file) = filesystem::open_file(root, &path) else {
        return Vec::new();
    };
    let mut contents = String::new();
    if file.read_to_string(&mut contents).is_err() {
        return Vec::new();
    }

    contents
        .lines()
        .filter_map(|line| parse_gitignore_rule(rel_dir, line))
        .collect()
}

fn parse_gitignore_rule(base: &Path, line: &str) -> Option<GitIgnoreRule> {
    let line = line.trim_end();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }

    let (negated, mut pattern) = match line.strip_prefix('!') {
        Some(pattern) => (true, pattern),
        None => (false, line),
    };
    let directory_only = pattern.ends_with('/');
    pattern = pattern.trim_end_matches('/');
    if pattern.is_empty() {
        return None;
    }
    let anchored = pattern.starts_with('/');
    pattern = pattern.trim_start_matches('/');
    if pattern.is_empty() {
        return None;
    }
    let has_slash = pattern.contains('/');
    let glob = GlobPattern::compile(pattern, has_slash)?;

    Some(GitIgnoreRule {
        base: base.to_path_buf(),
        glob,
        negated,
        directory_only,
        anchored,
        has_slash,
    })
}

/// Aplicação das regras de `.gitignore`: a última que casa decide.
fn is_ignored(rules: &[GitIgnoreRule], relative: &Path, name: &OsStr, is_dir: bool) -> bool {
    let mut ignored = false;
    for rule in rules {
        if rule.matches(relative, name, is_dir) {
            ignored = !rule.negated;
        }
    }
    ignored
}

#[derive(Debug, Clone)]
struct GlobPattern {
    tokens: Vec<GlobToken>,
    path_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GlobToken {
    Literal(char),
    AnyChar,
    Star,
    GlobStar,
    AnyDirs,
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

impl GlobPattern {
    /// Compila o padrão do cliente. `None` significa busca por substring:
    /// o usuário digitou um termo sem metacaractere de glob.
    fn for_name(pattern: &str) -> Option<Self> {
        if !pattern.contains(['*', '?', '[']) {
            return None;
        }
        Self::compile(pattern, pattern.contains('/'))
    }

    fn compile(pattern: &str, path_mode: bool) -> Option<Self> {
        if pattern.chars().count() > MAX_QUERY_CHARS {
            return None;
        }
        let lower = pattern.to_lowercase();
        let characters = lower.chars().collect::<Vec<_>>();
        let mut tokens = Vec::new();
        let mut index = 0;

        while index < characters.len() {
            match characters[index] {
                '\\' if index + 1 < characters.len() => {
                    tokens.push(GlobToken::Literal(characters[index + 1]));
                    index += 2;
                }
                '*' if characters.get(index + 1) == Some(&'*') => {
                    if characters.get(index + 2) == Some(&'/') {
                        tokens.push(GlobToken::AnyDirs);
                        index += 3;
                    } else {
                        tokens.push(GlobToken::GlobStar);
                        index += 2;
                    }
                }
                '*' => {
                    tokens.push(GlobToken::Star);
                    index += 1;
                }
                '?' => {
                    tokens.push(GlobToken::AnyChar);
                    index += 1;
                }
                '[' => match parse_class(&characters, index) {
                    Some((token, next)) => {
                        tokens.push(token);
                        index = next;
                    }
                    None => {
                        tokens.push(GlobToken::Literal('['));
                        index += 1;
                    }
                },
                character => {
                    tokens.push(GlobToken::Literal(character));
                    index += 1;
                }
            }
        }

        Some(Self { tokens, path_mode })
    }

    fn matches(&self, value: &str) -> bool {
        let value = value.to_lowercase();
        let characters = value.chars().collect::<Vec<_>>();
        let mut memo = HashMap::new();
        match_tokens(&self.tokens, &characters, 0, 0, self.path_mode, &mut memo)
    }
}

fn parse_class(characters: &[char], start: usize) -> Option<(GlobToken, usize)> {
    let mut index = start + 1;
    let negated = matches!(characters.get(index), Some('!' | '^'));
    if negated {
        index += 1;
    }
    let mut ranges = Vec::new();
    let mut first = true;

    while index < characters.len() {
        if characters[index] == ']' && !first {
            if ranges.is_empty() {
                return None;
            }
            return Some((GlobToken::Class { negated, ranges }, index + 1));
        }
        let start_char = characters[index];
        if characters.get(index + 1) == Some(&'-')
            && characters.get(index + 2).is_some_and(|value| *value != ']')
        {
            ranges.push((start_char, characters[index + 2]));
            index += 3;
        } else {
            ranges.push((start_char, start_char));
            index += 1;
        }
        first = false;
    }
    None
}

fn match_tokens(
    tokens: &[GlobToken],
    value: &[char],
    token_index: usize,
    value_index: usize,
    path_mode: bool,
    memo: &mut HashMap<(usize, usize), bool>,
) -> bool {
    if let Some(cached) = memo.get(&(token_index, value_index)) {
        return *cached;
    }
    let result = if token_index == tokens.len() {
        value_index == value.len()
    } else {
        match &tokens[token_index] {
            GlobToken::Literal(expected) => {
                value.get(value_index) == Some(expected)
                    && match_tokens(
                        tokens,
                        value,
                        token_index + 1,
                        value_index + 1,
                        path_mode,
                        memo,
                    )
            }
            GlobToken::AnyChar => {
                value
                    .get(value_index)
                    .is_some_and(|character| !path_mode || *character != '/')
                    && match_tokens(
                        tokens,
                        value,
                        token_index + 1,
                        value_index + 1,
                        path_mode,
                        memo,
                    )
            }
            GlobToken::Star => (value_index..=value.len())
                .take_while(|index| !path_mode || value.get(*index) != Some(&'/'))
                .any(|index| match_tokens(tokens, value, token_index + 1, index, path_mode, memo)),
            GlobToken::GlobStar => (value_index..=value.len())
                .any(|index| match_tokens(tokens, value, token_index + 1, index, path_mode, memo)),
            GlobToken::AnyDirs => {
                if match_tokens(tokens, value, token_index + 1, value_index, path_mode, memo) {
                    true
                } else {
                    let mut index = value_index;
                    let mut found = false;
                    while index < value.len() {
                        if value[index] == '/'
                            && match_tokens(
                                tokens,
                                value,
                                token_index + 1,
                                index + 1,
                                path_mode,
                                memo,
                            )
                        {
                            found = true;
                            break;
                        }
                        index += 1;
                    }
                    found
                }
            }
            GlobToken::Class { negated, ranges } => {
                value.get(value_index).is_some_and(|character| {
                    let inside = ranges
                        .iter()
                        .any(|(start, end)| start <= character && character <= end);
                    (inside != *negated)
                        && !(path_mode && *character == '/')
                        && match_tokens(
                            tokens,
                            value,
                            token_index + 1,
                            value_index + 1,
                            path_mode,
                            memo,
                        )
                })
            }
        }
    };
    memo.insert((token_index, value_index), result);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_glob_is_case_insensitive_and_bounded() {
        let pattern = GlobPattern::for_name("*.RS").expect("glob");
        assert!(pattern.matches("main.rs"));
        assert!(!pattern.matches("main.ts"));
        assert!(
            GlobPattern::for_name("relat?rio*")
                .expect("glob")
                .matches("relatorio-1")
        );

        let classes = GlobPattern::for_name("[abc]*.txt").expect("glob");
        assert!(classes.matches("b nota.txt"));
        assert!(!classes.matches("z nota.txt"));

        assert!(
            GlobPattern::for_name("*perigoso*")
                .expect("glob")
                .matches("arquivo perigoso"),
            "glob simples não pode exigir regex"
        );
    }

    #[test]
    fn gitignore_last_rule_wins_and_directory_only_applies_to_dirs() {
        let rules = vec![
            parse_gitignore_rule(Path::new(""), "*.log").expect("regra"),
            parse_gitignore_rule(Path::new(""), "!importante.log").expect("regra"),
            parse_gitignore_rule(Path::new(""), "build/").expect("regra"),
        ];

        assert!(!is_ignored(
            &rules,
            Path::new("importante.log"),
            OsStr::new("importante.log"),
            false
        ));
        assert!(is_ignored(
            &rules,
            Path::new("debug.log"),
            OsStr::new("debug.log"),
            false
        ));
        assert!(is_ignored(
            &rules,
            Path::new("build"),
            OsStr::new("build"),
            true
        ));
        assert!(!is_ignored(
            &rules,
            Path::new("build"),
            OsStr::new("build"),
            false
        ));
    }

    #[test]
    fn cursor_round_trip_keeps_non_utf8_names() {
        let path = PathBuf::from(OsString::from_vec(vec![b'a', 0xff, b'/', b'b']));
        let encoded = encode_cursor(&path);
        assert_eq!(decode_cursor(&encoded).expect("cursor"), path);
        assert!(decode_cursor("lixo").is_err());
        assert!(decode_cursor("v1:2f").is_err());
    }

    #[test]
    fn path_order_puts_directory_before_its_children() {
        assert_eq!(
            compare_paths(Path::new("a/b"), Path::new("a.txt")),
            Ordering::Less
        );
        assert_eq!(
            compare_paths(Path::new("a"), Path::new("a/b")),
            Ordering::Less
        );
        assert_eq!(
            compare_paths(Path::new("a/b"), Path::new("a/b")),
            Ordering::Equal
        );
    }

    #[test]
    fn search_registry_cancels_only_the_previous_generation() {
        let mut registry = SearchRegistry::default();
        let BeginSearch::Started(first) = registry.begin(1, "busca-abcdef", 1) else {
            panic!("primeira busca");
        };
        assert!(!first.load(AtomicOrdering::SeqCst));

        let BeginSearch::Started(second) = registry.begin(1, "busca-abcdef", 2) else {
            panic!("segunda busca");
        };
        assert!(
            first.load(AtomicOrdering::SeqCst),
            "a primeira precisa parar"
        );
        assert!(!second.load(AtomicOrdering::SeqCst));

        assert!(matches!(
            registry.begin(1, "busca-abcdef", 2),
            BeginSearch::Stale
        ));
        assert!(!second.load(AtomicOrdering::SeqCst));

        registry.cancel(1, "busca-abcdef");
        assert!(second.load(AtomicOrdering::SeqCst));
    }
}
