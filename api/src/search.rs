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
/// Cursor opaco para "comece do início do escopo". Só aparece quando a página
/// para antes de qualquer entrada ser processada (por exemplo, cancelada); o
/// cliente o devolve igual.
const START_CURSOR: &str = "start";
/// Regras de `.gitignore` lidas por diretório.
const MAX_GITIGNORE_BYTES: u64 = 128 * 1024;
/// Regras de `.gitignore` aplicadas de um único arquivo.
const MAX_GITIGNORE_RULES: usize = 2_000;
/// Entradas de busca mantidas para cancelamento antes de recusar uma nova.
const MAX_SEARCH_TOKENS: usize = 1_024;
/// Entradas de busca por sessão, incluindo gerações já concluídas.
const MAX_SEARCH_TOKENS_PER_SESSION: usize = 64;
const SEARCH_TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
const BINARY_SAMPLE_BYTES: usize = 8192;
const SNIPPET_CHARS: usize = 240;
/// Passos entre checagens de prazo dentro de glob e `.gitignore`.
const BUDGET_CHECK_STEPS: u64 = 64;
/// Tamanho do bloco lido de cada arquivo na busca por conteúdo.
const CONTENT_CHUNK_BYTES: usize = 64 * 1024;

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
    pub cursor: Option<PathBuf>,
    /// Teto de bytes lidos por arquivo; `u64::MAX` usa o teto do config.
    pub max_file_bytes: u64,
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
            cursor: cursor
                .filter(|value| !value.is_empty())
                .map(|value| decode_cursor(&value))
                .transpose()?,
            max_file_bytes: u64::MAX,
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
    PageLimit,
    Stale,
    /// O prazo terminou antes de a travessia ler o diretório.
    TimeBeforeStart,
    NotFound,
    PermissionDenied,
    NotDirectory,
    MountPoint,
    UnsupportedPlatform,
    Internal,
}

/// Motivo do truncamento devolvido à interface. Os identificadores são
/// contrato estável: qualquer variante nova precisa entrar também na união
/// `reason` de `web/src/api.ts` (o teste de contrato cobre os dois lados).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TruncateReason {
    Tempo,
    Limite,
    Entradas,
    Profundidade,
    ArquivoGrande,
    Permissao,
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
    pub skipped_permissions: usize,
    pub skipped_hardlinks: usize,
    pub skipped_dir_entries: usize,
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
    active: bool,
    /// Páginas já pedidas nesta busca, incluindo continuações por cursor.
    pages: u64,
}

/// Resultado de abrir uma geração de busca.
pub enum BeginSearch {
    /// Geração aceita; o token para a tarefa.
    Started(Arc<AtomicBool>),
    /// A geração enviada é igual ou mais velha que a corrente.
    Stale,
    /// A busca já consumiu o orçamento de páginas; a continuação é recusada.
    PageLimit,
    /// O registro está cheio de buscas ativas; a nova deve ser recusada com 429.
    Busy,
}

impl SearchRegistry {
    /// Abre uma geração e cancela a anterior da mesma busca. `continuing`
    /// indica uma página seguinte por cursor e consome uma página do orçamento
    /// acumulado; uma primeira página sem cursor reinicia o orçamento.
    pub fn begin(
        &mut self,
        session_id: i64,
        search_id: &str,
        generation: u64,
        continuing: bool,
        max_pages: usize,
    ) -> BeginSearch {
        self.prune();
        let key = (session_id, search_id.to_string());
        let replacing_key = self.entries.contains_key(&key);
        let previous_pages = self.entries.get(&key).map_or(0, |entry| entry.pages);
        let pages = if continuing {
            previous_pages.saturating_add(1)
        } else {
            1
        };

        if let Some(previous) = self.entries.get_mut(&key) {
            if generation <= previous.generation {
                return BeginSearch::Stale;
            }
            if u64::try_from(max_pages).is_ok_and(|limit| pages > limit) {
                return BeginSearch::PageLimit;
            }
            previous.cancel.store(true, AtomicOrdering::SeqCst);
        }

        let session_entries = self
            .entries
            .keys()
            .filter(|(id, search)| {
                *id == session_id && !(replacing_key && search.as_str() == search_id)
            })
            .count();
        if session_entries >= MAX_SEARCH_TOKENS_PER_SESSION {
            self.prune_session(session_id);
            let session_entries = self
                .entries
                .keys()
                .filter(|(id, search)| {
                    *id == session_id && !(replacing_key && search.as_str() == search_id)
                })
                .count();
            if session_entries >= MAX_SEARCH_TOKENS_PER_SESSION {
                return BeginSearch::Busy;
            }
        }
        if self.entries.len() >= MAX_SEARCH_TOKENS && !replacing_key {
            self.prune_finished();
            if self.entries.len() >= MAX_SEARCH_TOKENS {
                return BeginSearch::Busy;
            }
        }

        let cancel = Arc::new(AtomicBool::new(false));
        self.entries.insert(
            key,
            SearchEntry {
                generation,
                cancel: cancel.clone(),
                updated: Instant::now(),
                active: true,
                pages,
            },
        );
        BeginSearch::Started(cancel)
    }

    /// Indica se a geração pedida substituiria uma busca ativa mais antiga.
    pub fn replaces(&self, session_id: i64, search_id: &str, generation: u64) -> bool {
        self.entries
            .get(&(session_id, search_id.to_string()))
            .is_some_and(|entry| entry.active && entry.generation < generation)
    }

    /// Marca o fim de uma geração. Uma busca interrompida pelo cliente é
    /// cancelada; uma que terminou apenas sai do conjunto ativo. Só fecha a
    /// própria geração: o guard de uma requisição antiga nunca pode cancelar
    /// a geração mais nova que a substituiu.
    pub fn finish(&mut self, session_id: i64, search_id: &str, generation: u64, completed: bool) {
        if let Some(entry) = self.entries.get_mut(&(session_id, search_id.to_string()))
            && entry.generation == generation
        {
            entry.active = false;
            entry.updated = Instant::now();
            if !completed {
                entry.cancel.store(true, AtomicOrdering::SeqCst);
            }
        }
    }

    /// Para a geração corrente, se existir. Uma busca nova não é afetada.
    pub fn cancel(&mut self, session_id: i64, search_id: &str) {
        if let Some(entry) = self.entries.remove(&(session_id, search_id.to_string())) {
            entry.cancel.store(true, AtomicOrdering::SeqCst);
        }
    }

    #[cfg(test)]
    pub fn token(&self, session_id: i64, search_id: &str) -> Option<Arc<AtomicBool>> {
        self.entries
            .get(&(session_id, search_id.to_string()))
            .map(|entry| entry.cancel.clone())
    }

    fn prune(&mut self) {
        let now = Instant::now();
        self.entries
            .retain(|_, entry| now.duration_since(entry.updated) < SEARCH_TOKEN_TTL);
        self.prune_finished();
    }

    /// Remove apenas gerações concluídas; busca ativa nunca é cancelada por
    /// pressão de capacidade, que vira 429 na nova consulta.
    fn prune_finished(&mut self) {
        let now = Instant::now();
        self.entries.retain(|_, entry| {
            entry.active || now.duration_since(entry.updated) < SEARCH_TOKEN_TTL
        });
        if self.entries.len() < MAX_SEARCH_TOKENS {
            return;
        }
        let mut finished = self
            .entries
            .iter()
            .filter(|(_, entry)| !entry.active)
            .map(|(key, entry)| (key.clone(), entry.updated))
            .collect::<Vec<_>>();
        finished.sort_by_key(|(_, updated)| *updated);
        for (key, _) in finished
            .into_iter()
            .take(self.entries.len().saturating_sub(MAX_SEARCH_TOKENS / 2))
        {
            self.entries.remove(&key);
        }
    }

    fn prune_session(&mut self, session_id: i64) {
        let now = Instant::now();
        let candidates = self
            .entries
            .iter()
            .filter(|((id, _), entry)| {
                *id == session_id
                    && (!entry.active || now.duration_since(entry.updated) >= SEARCH_TOKEN_TTL)
            })
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        for key in candidates {
            self.entries.remove(&key);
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
    let cross_mounts = config
        .roots
        .iter()
        .find(|root| root.name == root_name)
        .is_some_and(|root| root.cross_mounts);
    let mounts = MountTable::load();
    if !cross_mounts
        && resolved.canonical != resolved.root_path
        && mounts.is_mount_point(&resolved.canonical)
    {
        return Err(SearchError::MountPoint);
    }

    let directory = filesystem::open_directory_handle(&resolved.root_path, &resolved.canonical)
        .map_err(map_browse)?;
    let base_metadata = directory
        .file()
        .metadata()
        .map_err(|_| SearchError::Internal)?;
    let base_dev = base_metadata.dev();
    let base_mount_id =
        filesystem::descriptor_mount_id(directory.file()).map_err(|_| SearchError::Internal)?;

    let cursor = request.cursor.clone();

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
    let deadline = started + Duration::from_millis(config.search_timeout_ms);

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
        cursor: cursor.clone(),
        limit: request.limit,
        max_results: config.search_max_results,
        max_depth: config.search_max_depth,
        max_file_bytes: request.max_file_bytes.min(config.search_max_file_bytes),
        max_matches: config.search_max_matches_per_file,
        max_dir_entries: config.search_max_dir_entries,
        deadline,
        cancel,
        base_dev,
        base_mount_id,
        cross_mounts,
        items: Vec::new(),
        stats: SearchStats::default(),
        // A posição inicial do escopo é uma retomada válida: para a raiz vira
        // o cursor `start`; para uma subpasta, o próprio caminho da base.
        last_scanned: cursor.clone().or_else(|| Some(base_rel.clone())),
        stop: None,
        fatal: None,
        started,
        #[cfg(test)]
        test_expire_after_read: config.test_search_expire_after_read,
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
    if Instant::now() >= deadline {
        return Err(SearchError::TimeBeforeStart);
    }

    let mut budget = Budget::new(deadline, cancel);
    state.walk(&directory, Path::new(""), 0, &mut rules, &mut budget);
    if let Some(reason) = budget.exhausted
        && state.stop.is_none()
    {
        state.stop = Some(reason);
    }
    if let Some(error) = state.fatal {
        return Err(error);
    }

    let mut reason = match state.stop {
        Some(StopReason::Time) => Some(TruncateReason::Tempo),
        Some(StopReason::Results) => Some(TruncateReason::Limite),
        Some(StopReason::Entries) => Some(TruncateReason::Entradas),
        Some(StopReason::Cancelled) => Some(TruncateReason::Cancelada),
        Some(StopReason::Page) | None => None,
    };
    let mut truncated = matches!(
        state.stop,
        Some(StopReason::Time | StopReason::Results | StopReason::Entries | StopReason::Cancelled)
    );
    if !matches!(
        state.stop,
        Some(StopReason::Time | StopReason::Results | StopReason::Entries | StopReason::Cancelled)
    ) {
        if state.stats.skipped_permissions > 0 {
            reason = Some(TruncateReason::Permissao);
            truncated = true;
        } else if state.stats.skipped_depth > 0 {
            reason = Some(TruncateReason::Profundidade);
            truncated = true;
        } else if state.stats.files_capped > 0 {
            reason = Some(TruncateReason::ArquivoGrande);
            truncated = true;
        }
    }
    let cancelled = matches!(state.stop, Some(StopReason::Cancelled));
    let next_cursor = if matches!(
        state.stop,
        Some(
            StopReason::Page
                | StopReason::Time
                | StopReason::Results
                | StopReason::Entries
                | StopReason::Cancelled
        )
    ) {
        state.last_scanned.as_ref().map(|path| encode_cursor(path))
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
    Entries,
    Time,
    Cancelled,
}

/// Orçamento compartilhado pela travessia, pelo glob e pelo `.gitignore`.
///
/// O contador evita consultar o relógio em cada passo; a cada bloco de passos
/// o prazo e o token de cancelamento são conferidos de novo. Assim um único
/// padrão patológico não consegue furar o teto de tempo.
struct Budget<'a> {
    deadline: Instant,
    cancel: Option<&'a AtomicBool>,
    steps: u64,
    exhausted: Option<StopReason>,
}

impl<'a> Budget<'a> {
    fn new(deadline: Instant, cancel: &'a AtomicBool) -> Self {
        Self {
            deadline,
            cancel: Some(cancel),
            steps: 0,
            exhausted: None,
        }
    }

    #[cfg(test)]
    fn unbounded() -> Self {
        Self {
            deadline: Instant::now() + Duration::from_secs(3600),
            cancel: None,
            steps: 0,
            exhausted: None,
        }
    }

    fn tick(&mut self) -> bool {
        if self.exhausted.is_some() {
            return false;
        }
        self.steps = self.steps.saturating_add(1);
        if self.steps.is_multiple_of(BUDGET_CHECK_STEPS) {
            self.check_now()
        } else {
            true
        }
    }

    fn check_now(&mut self) -> bool {
        if self.exhausted.is_some() {
            return false;
        }
        if self
            .cancel
            .is_some_and(|cancel| cancel.load(AtomicOrdering::Relaxed))
        {
            self.exhausted = Some(StopReason::Cancelled);
            return false;
        }
        if Instant::now() >= self.deadline {
            self.exhausted = Some(StopReason::Time);
            return false;
        }
        true
    }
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
    max_dir_entries: usize,
    deadline: Instant,
    cancel: &'a AtomicBool,
    base_dev: u64,
    base_mount_id: Option<u64>,
    cross_mounts: bool,
    items: Vec<SearchItem>,
    stats: SearchStats,
    /// Último caminho varrido, mesmo sem resultado. É o cursor de retomada.
    last_scanned: Option<PathBuf>,
    stop: Option<StopReason>,
    fatal: Option<SearchError>,
    started: Instant,
    /// Só em testes: expira o prazo depois da leitura do diretório.
    #[cfg(test)]
    test_expire_after_read: bool,
}

struct DirItem {
    name: OsString,
    metadata: fs::Metadata,
}

impl PartialEq for DirItem {
    fn eq(&self, other: &Self) -> bool {
        self.name.as_bytes() == other.name.as_bytes()
    }
}

impl Eq for DirItem {}

impl PartialOrd for DirItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for DirItem {
    fn cmp(&self, other: &Self) -> Ordering {
        self.name.as_bytes().cmp(other.name.as_bytes())
    }
}

impl SearchState<'_> {
    /// Lê do diretório apenas o próximo lote de nomes, em ordem, depois do
    /// cursor. O diretório pode ser relido a cada página: o heap guarda no
    /// máximo `max_dir_entries` entradas, então uma pasta de 200 mil nomes não
    /// materializa a árvore inteira nem perde o alvo que está no fim.
    fn read_dir_batch(
        &mut self,
        directory: &filesystem::DirectoryHandle,
        dir_root_rel: &Path,
        budget: &mut Budget<'_>,
    ) -> Result<(Vec<DirItem>, bool), BrowseError> {
        if let Some(cursor) = &self.cursor
            && compare_paths(dir_root_rel, cursor) == Ordering::Less
            && !cursor.starts_with(dir_root_rel)
        {
            return Ok((Vec::new(), false));
        }

        let mut heap = std::collections::BinaryHeap::new();
        let mut more = false;
        let mut scanned = 0usize;
        let read = directory.read()?;

        for entry in read {
            scanned += 1;
            if scanned.is_multiple_of(1_024) && !budget.check_now() {
                self.absorb_budget(budget);
                return Ok((Vec::new(), false));
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    if error.kind() == std::io::ErrorKind::PermissionDenied {
                        self.stats.skipped_permissions += 1;
                    } else {
                        self.stats.skipped_errors += 1;
                    }
                    continue;
                }
            };
            let name = entry.file_name();
            let child_rel = dir_root_rel.join(&name);
            let include = match &self.cursor {
                None => true,
                Some(cursor) => {
                    compare_paths(&child_rel, cursor) == Ordering::Greater
                        || (entry.file_type().is_ok_and(|kind| kind.is_dir())
                            && cursor.starts_with(&child_rel))
                }
            };
            if !include {
                continue;
            }

            if heap.len() < self.max_dir_entries {
                match entry.metadata() {
                    Ok(metadata) => heap.push(DirItem { name, metadata }),
                    Err(error) => {
                        if error.kind() == std::io::ErrorKind::PermissionDenied {
                            self.stats.skipped_permissions += 1;
                        } else {
                            self.stats.skipped_errors += 1;
                        }
                    }
                }
                continue;
            }

            more = true;
            let replace = heap
                .peek()
                .is_some_and(|largest| name.as_bytes() < largest.name.as_bytes());
            if replace {
                match entry.metadata() {
                    Ok(metadata) => {
                        heap.pop();
                        heap.push(DirItem { name, metadata });
                    }
                    Err(error) => {
                        if error.kind() == std::io::ErrorKind::PermissionDenied {
                            self.stats.skipped_permissions += 1;
                        } else {
                            self.stats.skipped_errors += 1;
                        }
                    }
                }
            }
        }

        let mut entries = heap.into_vec();
        entries.sort_by(|left, right| left.name.as_bytes().cmp(right.name.as_bytes()));
        Ok((entries, more))
    }

    fn walk(
        &mut self,
        directory: &filesystem::DirectoryHandle,
        rel_from_base: &Path,
        depth: usize,
        rules: &mut Vec<GitIgnoreRule>,
        budget: &mut Budget<'_>,
    ) {
        if self.stop.is_some() || self.fatal.is_some() {
            return;
        }
        self.absorb_budget(budget);
        if self.stop.is_some() {
            return;
        }

        let dir_root_rel = self.base_rel.join(rel_from_base);
        let dir_abs = self.base_abs.join(rel_from_base);
        let rule_count = rules.len();
        rules.extend(read_gitignore(self.root_path, &dir_abs, &dir_root_rel));

        let (entries, batch_more) = match self.read_dir_batch(directory, &dir_root_rel, budget) {
            Ok(batch) => batch,
            Err(BrowseError::PermissionDenied) => {
                rules.truncate(rule_count);
                self.stats.skipped_permissions += 1;
                return;
            }
            Err(BrowseError::UnsupportedPlatform) => {
                rules.truncate(rule_count);
                self.fatal = Some(SearchError::UnsupportedPlatform);
                return;
            }
            Err(_) => {
                rules.truncate(rule_count);
                self.stats.skipped_errors += 1;
                return;
            }
        };
        // Sem nenhuma entrada processada, um lote abortado pelo tempo não é
        // uma posição de retomada útil: a próxima página recomeçaria do mesmo
        // ponto e repetiria o estouro. Responde 422 em vez de página vazia.
        if entries.is_empty()
            && budget.exhausted == Some(StopReason::Time)
            && self.stats.entries == 0
        {
            self.fatal = Some(SearchError::TimeBeforeStart);
            rules.truncate(rule_count);
            return;
        }
        if self.stop.is_some() {
            rules.truncate(rule_count);
            return;
        }

        #[cfg(test)]
        if self.test_expire_after_read && !entries.is_empty() && self.stats.entries == 0 {
            self.deadline = Instant::now() - Duration::from_millis(1);
        }

        if batch_more {
            self.stats.skipped_dir_entries += 1;
            tracing::warn!(
                caminho = %filesystem::display_relative(&dir_root_rel),
                limite = self.max_dir_entries,
                "busca continuou o diretório no próximo cursor"
            );
        }

        for DirItem { name, metadata } in entries {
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

            if name_text.as_ref() == crate::operations::RESERVED_TRASH_DIR {
                self.stats.skipped_ignored += 1;
                self.advance_cursor(&child_rel);
                continue;
            }
            if is_dir && self.ignored_dirs.contains(name_text.as_ref()) {
                self.stats.skipped_ignored += 1;
                self.advance_cursor(&child_rel);
                continue;
            }
            if is_dir
                && self
                    .data_dir
                    .as_ref()
                    .is_some_and(|data_dir| child_abs.starts_with(data_dir))
            {
                self.stats.skipped_ignored += 1;
                self.advance_cursor(&child_rel);
                continue;
            }
            let ignored = is_ignored(rules, &child_rel, &name, is_dir, budget);
            if ignored {
                self.stats.skipped_ignored += 1;
                self.advance_cursor(&child_rel);
                self.absorb_budget(budget);
                if self.stop.is_some() {
                    break;
                }
                continue;
            }
            if !self.cross_mounts
                && (metadata.dev() != self.base_dev || self.mounts.is_mount_point(&child_abs))
            {
                self.stats.skipped_mounts += 1;
                self.advance_cursor(&child_rel);
                continue;
            }
            if is_symlink
                && !fs::canonicalize(&child_abs)
                    .is_ok_and(|target| target.starts_with(self.root_path))
            {
                // O nome de um symlink externo não vira resultado: a mesma
                // resolução da navegação devolveria 404 ao abrir.
                self.stats.skipped_symlinks += 1;
                self.advance_cursor(&child_rel);
                continue;
            }

            let after_cursor = self
                .cursor
                .as_ref()
                .is_none_or(|cursor| compare_paths(&child_rel, cursor) == Ordering::Greater);

            if self.mode == SearchMode::Name && after_cursor {
                let matched = self.name_matches(&name_text, &child_rel, budget);
                self.absorb_budget(budget);
                if self.stop.is_some() {
                    break;
                }
                if matched {
                    self.push_item(
                        &name_text,
                        &name,
                        &metadata,
                        child_rel.clone(),
                        Vec::new(),
                        false,
                    );
                    if self.stop.is_some() {
                        self.advance_cursor(&child_rel);
                        break;
                    }
                }
            }

            if is_dir {
                self.advance_cursor(&child_rel);
                if depth >= self.max_depth {
                    self.stats.skipped_depth += 1;
                    continue;
                }
                match filesystem::open_directory_handle(self.root_path, &child_abs) {
                    Ok(child) => {
                        if !self.cross_mounts {
                            let child_mount =
                                filesystem::descriptor_mount_id(child.file()).ok().flatten();
                            if self.base_mount_id.is_some() && child_mount != self.base_mount_id {
                                self.stats.skipped_mounts += 1;
                                continue;
                            }
                        }
                        self.walk(&child, &child_from_base, depth + 1, rules, budget)
                    }
                    Err(BrowseError::UnsupportedPlatform) => {
                        self.fatal = Some(SearchError::UnsupportedPlatform);
                    }
                    Err(BrowseError::PermissionDenied) => {
                        self.stats.skipped_permissions += 1;
                    }
                    Err(_) => self.stats.skipped_errors += 1,
                }
                if self.stop.is_some() || self.fatal.is_some() {
                    break;
                }
                continue;
            }

            if self.mode == SearchMode::Content && !is_symlink && metadata.is_file() && after_cursor
            {
                let matches = self.content_matches(&child_abs, &metadata, budget);
                if matches!(self.stop, Some(StopReason::Time | StopReason::Cancelled)) {
                    break;
                }
                if let Some((matches, matches_truncated)) = matches
                    && !matches.is_empty()
                {
                    self.push_item(
                        &name_text,
                        &name,
                        &metadata,
                        child_rel.clone(),
                        matches,
                        matches_truncated,
                    );
                }
            }
            self.advance_cursor(&child_rel);
            if self.stop.is_some() {
                break;
            }
        }

        if batch_more && self.stop.is_none() {
            self.stop = Some(StopReason::Entries);
        }

        rules.truncate(rule_count);
        self.absorb_budget(budget);
    }

    fn advance_cursor(&mut self, path: &Path) {
        if self
            .last_scanned
            .as_ref()
            .is_none_or(|current| compare_paths(path, current) == Ordering::Greater)
        {
            self.last_scanned = Some(path.to_path_buf());
        }
    }

    fn absorb_budget(&mut self, budget: &Budget<'_>) {
        if self.stop.is_none()
            && let Some(reason) = budget.exhausted
        {
            self.stop = Some(reason);
        }
    }

    fn name_matches(&self, name: &str, relative: &Path, budget: &mut Budget<'_>) -> bool {
        let Some(matcher) = &self.matcher else {
            return name.to_lowercase().contains(&self.lower_query);
        };
        let target = if matcher.path_mode {
            filesystem::display_relative(relative)
        } else {
            name.to_string()
        };
        matcher.matches_with_budget(&target, budget)
    }

    fn content_matches(
        &mut self,
        path: &Path,
        metadata: &fs::Metadata,
        budget: &mut Budget<'_>,
    ) -> Option<(Vec<SearchMatch>, bool)> {
        if metadata.len() == 0 {
            return None;
        }
        if metadata.nlink() > 1 {
            // Um hardlink pode apontar para inode fora da raiz e a checagem por
            // caminho não distingue. Na dúvida, o conteúdo não é lido.
            self.stats.skipped_hardlinks += 1;
            return None;
        }

        let mut file = match filesystem::open_file_nonblock(self.root_path, path) {
            Ok(file) => file,
            Err(BrowseError::PermissionDenied) => {
                self.stats.skipped_permissions += 1;
                return None;
            }
            Err(BrowseError::UnsupportedPlatform) => {
                self.fatal = Some(SearchError::UnsupportedPlatform);
                return None;
            }
            Err(_) => {
                self.stats.skipped_errors += 1;
                return None;
            }
        };
        if !self.cross_mounts {
            let file_mount = filesystem::descriptor_mount_id(&file).ok().flatten();
            if self.base_mount_id.is_some() && file_mount != self.base_mount_id {
                self.stats.skipped_mounts += 1;
                return None;
            }
        }
        let opened_metadata = match file.metadata() {
            Ok(metadata) => metadata,
            Err(_) => {
                self.stats.skipped_errors += 1;
                return None;
            }
        };
        if opened_metadata.nlink() > 1 {
            self.stats.skipped_hardlinks += 1;
            return None;
        }

        let cap = self.max_file_bytes;
        let mut remaining = metadata.len().min(cap);
        let mut bytes =
            Vec::with_capacity(usize::try_from(remaining.min(1024 * 1024)).unwrap_or(0));
        let mut chunk = [0u8; CONTENT_CHUNK_BYTES];

        while remaining > 0 {
            if !budget.check_now() {
                self.absorb_budget(budget);
                return None;
            }
            let want = usize::try_from(remaining.min(CONTENT_CHUNK_BYTES as u64)).unwrap_or(0);
            match file.read(&mut chunk[..want]) {
                Ok(0) => break,
                Ok(read) => {
                    bytes.extend_from_slice(&chunk[..read]);
                    remaining = remaining.saturating_sub(read as u64);
                }
                Err(_) => {
                    self.stats.skipped_errors += 1;
                    return None;
                }
            }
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
            if checked.is_multiple_of(64) && !budget.check_now() {
                self.absorb_budget(budget);
                return None;
            }
            if let Some(text) = snippet_for_line(line, &self.lower_query, budget) {
                if matches.len() >= self.max_matches {
                    truncated = true;
                    break;
                }
                matches.push(SearchMatch {
                    line: index + 1,
                    text,
                });
            }
            if budget.exhausted.is_some() {
                self.absorb_budget(budget);
                return None;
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
    }

    fn check_budget(&mut self) -> bool {
        if self.cancel.load(AtomicOrdering::Relaxed) {
            self.stop = Some(StopReason::Cancelled);
            return false;
        }
        // Mesmo com o prazo estourado, a primeira entrada sempre é processada:
        // o cursor avança e a página seguinte não recomeça no mesmo ponto.
        if self.stats.entries > 0 && Instant::now() >= self.deadline {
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
        BrowseError::Cancelled => SearchError::Internal,
    }
}

fn encode_cursor(path: &Path) -> String {
    if path.as_os_str().is_empty() {
        return START_CURSOR.to_string();
    }
    format!("v1:{}", hex_encode(path.as_os_str().as_bytes()))
}

fn decode_cursor(raw: &str) -> Result<PathBuf, SearchError> {
    if raw == START_CURSOR {
        return Ok(PathBuf::new());
    }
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
    let characters = line.chars().collect::<Vec<_>>();
    if characters.is_empty() {
        return String::new();
    }

    // `to_lowercase` pode expandir um caractere (İ vira i + ponto combinante).
    // O mapa leva cada caractere minúsculo de volta ao índice do original, de
    // modo que o corte nunca usa um índice do texto expandido na string real.
    let mut lower = String::with_capacity(line.len());
    let mut map = Vec::with_capacity(characters.len());
    for (original, character) in characters.iter().enumerate() {
        for lowered in character.to_lowercase() {
            lower.push(lowered);
            map.push(original);
        }
    }
    let position = lower.find(needle_lower).unwrap_or(0);
    let lower_char_position = lower[..position].chars().count();
    let char_position = map.get(lower_char_position).copied().unwrap_or(0);

    let start = char_position
        .saturating_sub(SNIPPET_CHARS / 3)
        .min(characters.len());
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

/// Procura o termo na linha sem materializar uma linha gigante inteira em
/// minúsculas. Linhas normais são uma janela só; linhas acima do limite são
/// varridas em blocos com sobreposição, checando o orçamento a cada bloco.
fn snippet_for_line(line: &str, needle_lower: &str, budget: &mut Budget<'_>) -> Option<String> {
    const WINDOW_BYTES: usize = 64 * 1024;

    if line.len() <= WINDOW_BYTES {
        if line.to_lowercase().contains(needle_lower) {
            return Some(snippet(line, needle_lower));
        }
        return None;
    }

    let mut start = 0usize;
    while start < line.len() {
        if !budget.check_now() {
            return None;
        }
        let mut end = (start + WINDOW_BYTES).min(line.len());
        while end < line.len() && !line.is_char_boundary(end) {
            end += 1;
        }
        if !line.is_char_boundary(start) {
            start += 1;
            continue;
        }
        let window = &line[start..end];
        if window.to_lowercase().contains(needle_lower) {
            return Some(snippet(window, needle_lower));
        }
        if end == line.len() {
            break;
        }

        let overlap = needle_lower.len().max(4).min(end - start);
        let mut next = end - overlap;
        while next > start && !line.is_char_boundary(next) {
            next -= 1;
        }
        start = if next > start { next } else { end };
    }
    None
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
    fn matches(
        &self,
        relative: &Path,
        name: &OsStr,
        is_dir: bool,
        budget: &mut Budget<'_>,
    ) -> bool {
        if self.directory_only && !is_dir {
            return false;
        }
        let Ok(from_base) = relative.strip_prefix(&self.base) else {
            return false;
        };

        if self.has_slash {
            self.glob
                .matches_with_budget(&filesystem::display_relative(from_base), budget)
        } else if self.anchored {
            from_base
                .parent()
                .is_some_and(|parent| parent.as_os_str().is_empty())
                && self
                    .glob
                    .matches_with_budget(&name.to_string_lossy(), budget)
        } else {
            self.glob
                .matches_with_budget(&name.to_string_lossy(), budget)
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

    let mut rules = contents
        .lines()
        .filter_map(|line| parse_gitignore_rule(rel_dir, line))
        .collect::<Vec<_>>();
    if rules.len() > MAX_GITIGNORE_RULES {
        tracing::warn!(
            caminho = %filesystem::display_relative(rel_dir),
            regras = rules.len(),
            limite = MAX_GITIGNORE_RULES,
            "busca truncou as regras do .gitignore"
        );
        rules.truncate(MAX_GITIGNORE_RULES);
    }
    rules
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
fn is_ignored(
    rules: &[GitIgnoreRule],
    relative: &Path,
    name: &OsStr,
    is_dir: bool,
    budget: &mut Budget<'_>,
) -> bool {
    // A varredura de trás para frente para na primeira regra que casa, que é
    // exatamente a última na ordem do arquivo. Isso evita percorrer milhares
    // de regras para cada entrada quando a regra decisiva está no fim.
    for rule in rules.iter().rev() {
        if !budget.tick() {
            return false;
        }
        if rule.matches(relative, name, is_dir, budget) {
            return !rule.negated;
        }
    }
    false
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

    #[cfg(test)]
    fn matches(&self, value: &str) -> bool {
        let mut budget = Budget::unbounded();
        self.matches_with_budget(value, &mut budget)
    }

    fn matches_with_budget(&self, value: &str, budget: &mut Budget<'_>) -> bool {
        let value = value.to_lowercase();
        let characters = value.chars().collect::<Vec<_>>();
        let mut memo = HashMap::new();
        match_tokens(
            &self.tokens,
            &characters,
            0,
            0,
            self.path_mode,
            &mut memo,
            budget,
        )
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
    budget: &mut Budget<'_>,
) -> bool {
    if !budget.tick() {
        return false;
    }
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
                        budget,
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
                        budget,
                    )
            }
            GlobToken::Star => (value_index..=value.len())
                .take_while(|index| !path_mode || value.get(*index) != Some(&'/'))
                .any(|index| {
                    budget.tick()
                        && match_tokens(
                            tokens,
                            value,
                            token_index + 1,
                            index,
                            path_mode,
                            memo,
                            budget,
                        )
                }),
            GlobToken::GlobStar => (value_index..=value.len()).any(|index| {
                budget.tick()
                    && match_tokens(
                        tokens,
                        value,
                        token_index + 1,
                        index,
                        path_mode,
                        memo,
                        budget,
                    )
            }),
            GlobToken::AnyDirs => {
                if match_tokens(
                    tokens,
                    value,
                    token_index + 1,
                    value_index,
                    path_mode,
                    memo,
                    budget,
                ) {
                    true
                } else {
                    let mut index = value_index;
                    let mut found = false;
                    while index < value.len() {
                        if !budget.tick() {
                            break;
                        }
                        if value[index] == '/'
                            && match_tokens(
                                tokens,
                                value,
                                token_index + 1,
                                index + 1,
                                path_mode,
                                memo,
                                budget,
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
                            budget,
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
        let mut budget = Budget::unbounded();

        assert!(!is_ignored(
            &rules,
            Path::new("importante.log"),
            OsStr::new("importante.log"),
            false,
            &mut budget,
        ));
        assert!(is_ignored(
            &rules,
            Path::new("debug.log"),
            OsStr::new("debug.log"),
            false,
            &mut budget,
        ));
        assert!(is_ignored(
            &rules,
            Path::new("build"),
            OsStr::new("build"),
            true,
            &mut budget,
        ));
        assert!(!is_ignored(
            &rules,
            Path::new("build"),
            OsStr::new("build"),
            false,
            &mut budget,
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
        let BeginSearch::Started(first) = registry.begin(1, "busca-abcdef", 1, false, 100) else {
            panic!("primeira busca");
        };
        assert!(!first.load(AtomicOrdering::SeqCst));

        let BeginSearch::Started(second) = registry.begin(1, "busca-abcdef", 2, false, 100) else {
            panic!("segunda busca");
        };
        assert!(
            first.load(AtomicOrdering::SeqCst),
            "a primeira precisa parar"
        );
        assert!(!second.load(AtomicOrdering::SeqCst));

        assert!(matches!(
            registry.begin(1, "busca-abcdef", 2, false, 100),
            BeginSearch::Stale
        ));
        assert!(!second.load(AtomicOrdering::SeqCst));

        registry.cancel(1, "busca-abcdef");
        assert!(second.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn search_registry_never_cancels_other_sessions_under_pressure() {
        let mut registry = SearchRegistry::default();
        let mut first_token = None;
        for index in 0..MAX_SEARCH_TOKENS_PER_SESSION {
            let id = format!("busca-sessao-um-{index:03}");
            let BeginSearch::Started(token) = registry.begin(1, &id, 1, false, 100) else {
                panic!("entrada {index} recusada cedo demais");
            };
            first_token.get_or_insert(token);
        }
        assert!(matches!(
            registry.begin(1, "busca-sessao-um-cheia", 1, false, 100),
            BeginSearch::Busy
        ));

        let BeginSearch::Started(other) = registry.begin(2, "busca-sessao-dois", 1, false, 100)
        else {
            panic!("a outra sessão precisa continuar");
        };
        assert!(!other.load(AtomicOrdering::SeqCst));
        assert!(
            !first_token
                .expect("primeiro token")
                .load(AtomicOrdering::SeqCst),
            "pressão de uma sessão não pode cancelar a busca antiga"
        );

        registry.finish(1, "busca-sessao-um-000", 1, true);
        assert!(matches!(
            registry.begin(1, "busca-sessao-um-depois", 1, false, 100),
            BeginSearch::Started(_)
        ));
    }

    #[test]
    fn search_registry_counts_pages_per_search_and_resets_on_first_page() {
        let mut registry = SearchRegistry::default();
        let BeginSearch::Started(_) = registry.begin(1, "busca-paginas", 1, false, 3) else {
            panic!("primeira página");
        };
        assert!(matches!(
            registry.begin(1, "busca-paginas", 2, true, 3),
            BeginSearch::Started(_)
        ));
        assert!(matches!(
            registry.begin(1, "busca-paginas", 3, true, 3),
            BeginSearch::Started(_)
        ));
        assert!(matches!(
            registry.begin(1, "busca-paginas", 4, true, 3),
            BeginSearch::PageLimit
        ));
        assert!(
            !registry
                .token(1, "busca-paginas")
                .expect("token da página 3")
                .load(AtomicOrdering::SeqCst),
            "recusar a página 4 não pode cancelar a página 3"
        );
        assert!(matches!(
            registry.begin(1, "busca-paginas", 5, false, 3),
            BeginSearch::Started(_)
        ));
    }

    #[test]
    fn search_registry_finish_only_closes_its_own_generation() {
        let mut registry = SearchRegistry::default();
        let BeginSearch::Started(first) = registry.begin(1, "busca-abcdef", 1, false, 100) else {
            panic!("primeira busca");
        };
        let BeginSearch::Started(second) = registry.begin(1, "busca-abcdef", 2, false, 100) else {
            panic!("segunda busca");
        };
        assert!(first.load(AtomicOrdering::SeqCst));

        // O guard da geração 1 sai depois de a geração 2 já ter começado.
        registry.finish(1, "busca-abcdef", 1, false);
        assert!(
            !second.load(AtomicOrdering::SeqCst),
            "fechar a geração antiga não pode cancelar a nova"
        );
        assert!(registry.replaces(1, "busca-abcdef", 3));

        registry.finish(1, "busca-abcdef", 2, false);
        assert!(second.load(AtomicOrdering::SeqCst));
    }

    #[test]
    fn truncate_reason_contract_matches_the_interface() {
        let reasons = [
            (TruncateReason::Tempo, "tempo"),
            (TruncateReason::Limite, "limite"),
            (TruncateReason::Entradas, "entradas"),
            (TruncateReason::Profundidade, "profundidade"),
            (TruncateReason::ArquivoGrande, "arquivo_grande"),
            (TruncateReason::Permissao, "permissao"),
            (TruncateReason::Cancelada, "cancelada"),
        ];
        for (reason, expected) in reasons {
            assert_eq!(
                serde_json::to_value(reason).expect("motivo serializa"),
                expected
            );
        }

        let interface = include_str!("../../app/src/api.ts");
        let start = interface
            .find("export const TRUNCATE_REASONS = [")
            .expect("lista de motivos na interface");
        let end = interface[start..]
            .find("] as const")
            .expect("fim da lista de motivos")
            + start;
        let declared = interface[start..end]
            .split('\'')
            .skip(1)
            .step_by(2)
            .collect::<Vec<_>>();
        let expected = reasons.iter().map(|(_, value)| *value).collect::<Vec<_>>();
        assert_eq!(
            declared, expected,
            "motivos do servidor e da interface divergiram"
        );
    }

    #[test]
    fn snippet_handles_lowercase_expansion_and_multibyte_lines() {
        let mut line = "İ".repeat(500);
        line.push_str("segredo no fim");
        let text = snippet(&line, "segredo");
        assert!(text.contains("segredo no fim"), "{text}");
        assert!(text.chars().count() <= SNIPPET_CHARS + 2);

        let composed = format!("👨‍👩‍👧‍👦{}segredo", "e\u{301}".repeat(300));
        assert!(snippet(&composed, "segredo").contains("segredo"));

        let accented = format!("{}segredo", "á".repeat(400));
        assert!(snippet(&accented, "segredo").contains("segredo"));

        let multibyte = "日本語".repeat(200);
        let text = snippet(&multibyte, "x");
        assert!(text.ends_with('…'));
        assert!(text.chars().count() <= SNIPPET_CHARS + 2);
        assert_eq!(snippet("", "x"), "");

        let boundary = format!("{}segredo", "a".repeat(SNIPPET_CHARS));
        let text = snippet(&boundary, "segredo");
        assert!(text.contains("segredo"), "{text}");
        assert!(text.chars().count() <= SNIPPET_CHARS + 2);
    }

    #[test]
    fn long_line_search_stops_at_the_budget() {
        let cancel = AtomicBool::new(false);
        let line = format!("{}segredo", "İ".repeat(200_000));
        let mut budget = Budget::unbounded();
        let found = snippet_for_line(&line, "segredo", &mut budget);
        assert!(found.is_some_and(|text| text.contains("segredo")));

        let mut expired = Budget::new(Instant::now() - Duration::from_millis(1), &cancel);
        assert!(snippet_for_line(&line, "segredo", &mut expired).is_none());
        assert_eq!(expired.exhausted, Some(StopReason::Time));
    }

    #[test]
    fn pathological_glob_stops_on_the_deadline() {
        let cancel = AtomicBool::new(false);
        let pattern = GlobPattern::for_name(&format!("{}!/", "**".repeat(98))).expect("glob");
        let path = (0..8)
            .map(|_| "a".repeat(250))
            .collect::<Vec<_>>()
            .join("/");
        let mut budget = Budget::new(Instant::now() + Duration::from_millis(40), &cancel);
        let started = Instant::now();
        let matched = pattern.matches_with_budget(&path, &mut budget);
        assert!(!matched);
        assert_eq!(budget.exhausted, Some(StopReason::Time));
        assert!(
            started.elapsed() < Duration::from_millis(1000),
            "o glob passou de um segundo: {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn gitignore_rule_count_is_bounded() {
        let directory = tempfile::tempdir().expect("diretório");
        let mut contents = String::new();
        for _ in 0..13_000 {
            contents.push_str("*\n");
        }
        fs::write(directory.path().join(".gitignore"), contents).expect("gitignore");
        let rules = read_gitignore(Path::new("/"), directory.path(), Path::new(""));
        assert_eq!(rules.len(), MAX_GITIGNORE_RULES);
    }

    #[test]
    fn display_name_normalizes_nfc_and_marks_the_raw_difference() {
        let (display, unsafe_name) = filesystem::display_name_for("e\u{301}.txt", true);
        assert_eq!(display, "é.txt");
        assert!(unsafe_name);

        let (display, unsafe_name) = filesystem::display_name_for("é.txt", true);
        assert_eq!(display, "é.txt");
        assert!(!unsafe_name);
    }
}
