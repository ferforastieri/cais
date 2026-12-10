//! Servidor MCP de arquivos com token de capacidade.
//!
//! O mesmo despacho atende o transporte HTTP (Bearer) e o stdio local. Toda
//! ferramenta passa pelo serviço de filesystem existente, aplica o escopo do
//! token antes de tocar no disco e grava uma linha de auditoria no SQLite.
//! Conteúdo de arquivo nunca entra na auditoria.

use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{self, BufRead, Write},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::{
    auth,
    config::Config,
    db::{self, McpAuditRecord, McpTokenRecord},
    filesystem::{
        self, BrowseError, DEFAULT_TEXT_PAGE_LINES, DirectoryPage, Entry, FileError, ListOptions,
        MAX_TEXT_PAGE_BYTES, MAX_TEXT_PAGE_LINES, SortBy, SortOrder, TextWindow,
    },
    operations::{self, OpsError, OverwritePolicy, Transfer},
    search::{self, SearchError, SearchRequest},
};

/// Prefixo do token exibido uma única vez.
pub const TOKEN_PREFIX: &str = "cais_mcp_";
/// Teto de globs negados por token.
pub const MAX_DENIED_GLOBS: usize = 32;
/// Validade máxima de um token: um ano.
pub const MAX_TOKEN_HOURS: u32 = 8_760;
/// Taxa máxima por minuto.
pub const MAX_RATE_PER_MINUTE: u32 = 600;
/// Teto da auditoria devolvida à interface.
pub const MAX_AUDIT_LIMIT: usize = 500;

/// Operação de escopo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpOperation {
    Read,
    Write,
}

impl McpOperation {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "read" | "leitura" => Some(Self::Read),
            "write" | "escrita" => Some(Self::Write),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

/// Erro de validação ou de token da camada MCP.
#[derive(Debug, Clone)]
pub struct McpError {
    pub code: &'static str,
    pub message: String,
}

impl McpError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "parametros_invalidos",
            message: message.into(),
        }
    }
}

/// Resultado de uma chamada de ferramenta.
#[derive(Debug, Clone)]
pub struct ToolOutcome {
    pub payload: Value,
    pub is_error: bool,
    pub code: Option<&'static str>,
    pub audit_size: u64,
}

impl ToolOutcome {
    fn ok(payload: Value, audit_size: u64) -> Self {
        Self {
            payload,
            is_error: false,
            code: None,
            audit_size,
        }
    }

    fn err(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            payload: json!({ "error": { "code": code, "message": message.into() } }),
            is_error: true,
            code: Some(code),
            audit_size: 0,
        }
    }
}

/// Pedido de criação de token vindo da interface.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewTokenRequest {
    pub name: String,
    pub roots: Vec<String>,
    pub operations: Vec<String>,
    #[serde(default)]
    pub denied_globs: Vec<String>,
    pub expires_hours: u32,
    pub max_bytes: u64,
    pub rate_per_minute: u32,
}

/// Token recém-criado: o valor em claro só existe nesta resposta.
#[derive(Debug, Clone)]
pub struct CreatedToken {
    pub plaintext: String,
    pub record: McpTokenRecord,
}

/// Limitador de taxa em memória, por token e por IP.
#[derive(Debug, Default)]
pub struct McpRateLimiter {
    windows: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl McpRateLimiter {
    /// Verdadeiro quando a chave ainda cabe na janela de 60 segundos.
    pub fn allow(&self, key: &str, limit: usize) -> bool {
        if limit == 0 {
            return false;
        }

        let now = Instant::now();
        let mut windows = self
            .windows
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if windows.len() > 4_096 {
            windows.retain(|_, window| {
                window
                    .back()
                    .is_some_and(|last| now.duration_since(*last) < Duration::from_secs(60))
            });
        }

        let window = windows.entry(key.to_string()).or_default();
        while let Some(front) = window.front() {
            if now.duration_since(*front) >= Duration::from_secs(60) {
                window.pop_front();
            } else {
                break;
            }
        }

        if window.len() >= limit {
            return false;
        }
        window.push_back(now);
        true
    }
}

/// Limite de chamadas MCP simultâneas no processo.
pub const MCP_MAX_CONCURRENCY: usize = 4;
/// Limite de chamadas simultâneas por token.
pub const MCP_MAX_CONCURRENCY_PER_TOKEN: usize = 2;

#[derive(Debug, Default)]
pub struct McpConcurrency {
    state: Mutex<ConcurrencyState>,
}

#[derive(Debug, Default)]
struct ConcurrencyState {
    total: usize,
    per_token: HashMap<String, usize>,
}

/// Vaga devolvida ao fim da chamada, inclusive se o cliente cair.
pub struct McpPermit {
    concurrency: std::sync::Arc<McpConcurrency>,
    token_id: String,
}

impl McpConcurrency {
    pub fn try_acquire(self: &std::sync::Arc<Self>, token_id: &str) -> Option<McpPermit> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.total >= MCP_MAX_CONCURRENCY
            || state.per_token.get(token_id).copied().unwrap_or(0) >= MCP_MAX_CONCURRENCY_PER_TOKEN
        {
            return None;
        }
        state.total += 1;
        *state.per_token.entry(token_id.to_string()).or_insert(0) += 1;
        drop(state);
        Some(McpPermit {
            concurrency: self.clone(),
            token_id: token_id.to_string(),
        })
    }
}

impl Drop for McpPermit {
    fn drop(&mut self) {
        let mut state = self
            .concurrency
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.total = state.total.saturating_sub(1);
        if let Some(count) = state.per_token.get_mut(&self.token_id) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.per_token.remove(&self.token_id);
            }
        }
    }
}

/// Autentica o token pelo hash; recusa revogado e expirado.
pub fn authenticate(
    connection: &Connection,
    plaintext: &str,
    now_ms: i64,
) -> rusqlite::Result<Option<McpTokenRecord>> {
    let token_hash = auth::hash_token(plaintext);
    let Some(token) = db::find_mcp_token_by_hash(connection, &token_hash)? else {
        return Ok(None);
    };
    if !token_active(&token, now_ms) {
        return Ok(None);
    }
    db::touch_mcp_token(connection, &token.id, now_ms)?;
    Ok(Some(token))
}

/// Um token está ativo enquanto não foi revogado e não venceu.
pub fn token_active(token: &McpTokenRecord, now_ms: i64) -> bool {
    token.revoked_at_ms.is_none() && token.expires_at_ms > now_ms
}

/// Cria um token novo e persiste só o hash.
pub fn create_token(
    connection: &Connection,
    config: &Config,
    request: NewTokenRequest,
    now_ms: i64,
) -> Result<CreatedToken, McpError> {
    let name = request.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
        return Err(McpError::invalid(
            "name precisa ter de 1 a 64 caracteres sem controle",
        ));
    }

    let mut roots = Vec::new();
    for root in request.roots {
        let root = root.trim().to_string();
        if !config.roots.iter().any(|item| item.name == root) {
            return Err(McpError::invalid(format!("raiz desconhecida: {root}")));
        }
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    if roots.is_empty() {
        return Err(McpError::invalid("o token precisa de pelo menos uma raiz"));
    }

    let mut operations = Vec::new();
    for raw in request.operations {
        let operation = McpOperation::parse(&raw)
            .ok_or_else(|| McpError::invalid(format!("operação desconhecida: {raw}")))?;
        if !operations.contains(&operation) {
            operations.push(operation);
        }
    }
    if operations.is_empty() {
        return Err(McpError::invalid("o token precisa de read e/ou write"));
    }

    let mut denied_globs = Vec::new();
    for raw in request.denied_globs {
        let pattern = raw.trim().to_string();
        validate_denied_glob(&pattern)?;
        if !denied_globs.contains(&pattern) {
            denied_globs.push(pattern);
        }
    }
    if denied_globs.len() > MAX_DENIED_GLOBS {
        return Err(McpError::invalid(format!(
            "no máximo {MAX_DENIED_GLOBS} globs negados"
        )));
    }

    if !(1..=MAX_TOKEN_HOURS).contains(&request.expires_hours) {
        return Err(McpError::invalid(format!(
            "expires_hours precisa ficar entre 1 e {MAX_TOKEN_HOURS}"
        )));
    }
    if !(1_024..=config.max_text_file_bytes).contains(&request.max_bytes) {
        return Err(McpError::invalid(format!(
            "max_bytes precisa ficar entre 1024 e {}",
            config.max_text_file_bytes
        )));
    }
    if !(1..=MAX_RATE_PER_MINUTE).contains(&request.rate_per_minute) {
        return Err(McpError::invalid(format!(
            "rate_per_minute precisa ficar entre 1 e {MAX_RATE_PER_MINUTE}"
        )));
    }

    let plaintext = format!("{TOKEN_PREFIX}{}", auth::random_token());
    let record = McpTokenRecord {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        token_hash: auth::hash_token(&plaintext),
        roots,
        operations: operations
            .iter()
            .map(|operation| operation.as_str().to_string())
            .collect(),
        denied_globs,
        max_bytes: request.max_bytes,
        rate_per_minute: request.rate_per_minute,
        created_at_ms: now_ms,
        expires_at_ms: now_ms.saturating_add(i64::from(request.expires_hours) * 60 * 60 * 1000),
        last_used_ms: None,
        revoked_at_ms: None,
    };

    db::insert_mcp_token(connection, &record)
        .map_err(|_| McpError::invalid("não foi possível criar o token"))?;

    Ok(CreatedToken { plaintext, record })
}

fn validate_denied_glob(pattern: &str) -> Result<(), McpError> {
    if pattern.is_empty() || pattern.chars().count() > 256 {
        return Err(McpError::invalid(
            "cada glob negado precisa ter de 1 a 256 caracteres",
        ));
    }
    if pattern
        .chars()
        .any(|character| character.is_control() || character == '\\')
    {
        return Err(McpError::invalid(
            "glob negado não pode ter controle nem barra invertida",
        ));
    }
    Ok(())
}

/// Casa um glob de caminho relativo. `*` não cruza `/`; `**` cruza.
pub fn glob_matches(pattern: &str, path: &str) -> bool {
    let pattern = pattern.trim().trim_start_matches('/');
    let path = path.trim().trim_start_matches('/');

    if !pattern.contains('/') {
        let name = path.rsplit('/').next().unwrap_or(path);
        if glob_chars(pattern, name) {
            return true;
        }
    }

    glob_chars(pattern, path)
}

fn glob_chars(pattern: &str, path: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let path: Vec<char> = path.chars().collect();
    glob_from(&pattern, &path)
}

fn glob_from(pattern: &[char], path: &[char]) -> bool {
    let Some((first, rest)) = pattern.split_first() else {
        return path.is_empty();
    };

    match first {
        '*' => {
            if rest.first() == Some(&'*') {
                let mut remainder = &rest[1..];
                if remainder.first() == Some(&'/') {
                    if glob_from(&remainder[1..], path) {
                        return true;
                    }
                    remainder = &remainder[1..];
                }
                for index in 0..=path.len() {
                    if glob_from(remainder, &path[index..]) {
                        return true;
                    }
                }
                false
            } else {
                for index in 0..=path.len() {
                    if path[..index].contains(&'/') {
                        break;
                    }
                    if glob_from(rest, &path[index..]) {
                        return true;
                    }
                }
                false
            }
        }
        '?' => path
            .split_first()
            .is_some_and(|(character, tail)| *character != '/' && glob_from(rest, tail)),
        character => path
            .split_first()
            .is_some_and(|(candidate, tail)| candidate == character && glob_from(rest, tail)),
    }
}

fn denied_path(token: &McpTokenRecord, path: &str) -> bool {
    let path = normalize_relative(path);
    if path.is_empty() {
        return token
            .denied_globs
            .iter()
            .any(|pattern| glob_matches(pattern, ""));
    }

    token.denied_globs.iter().any(|pattern| {
        let pattern = pattern.trim().trim_start_matches('/');
        // O próprio caminho e todos os ancestrais: negar `secrets` também
        // nega `secrets/chave.txt`, mesmo sem glob.
        let mut current = path.as_str();
        loop {
            if glob_matches(pattern, current) {
                return true;
            }
            if let Some((parent, _)) = current.rsplit_once('/') {
                current = parent;
            } else {
                break;
            }
        }
        // `secrets/*` precisa negar a entrada na pasta `secrets`, antes de
        // listar ou renomear o diretório que contém os filhos negados.
        pattern
            .strip_prefix(path.as_str())
            .is_some_and(|rest| rest.starts_with('/'))
    })
}

fn normalize_relative(path: &str) -> String {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

fn join_path(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_string()
    } else {
        format!("{base}/{name}")
    }
}

fn check_scope(
    token: &McpTokenRecord,
    root: &str,
    operation: McpOperation,
    path: &str,
) -> Result<(), ToolOutcome> {
    if !token.roots.iter().any(|allowed| allowed == root) {
        return Err(ToolOutcome::err(
            "raiz_negada",
            "o token não tem esta raiz no escopo",
        ));
    }
    if !token
        .operations
        .iter()
        .any(|allowed| allowed == operation.as_str())
    {
        return Err(ToolOutcome::err(
            "operacao_negada",
            "o token não tem esta operação no escopo",
        ));
    }
    if denied_path(token, path) {
        return Err(ToolOutcome::err(
            "caminho_negado",
            "o caminho casa com um glob negado do token",
        ));
    }
    Ok(())
}

fn check_scope_resolved(
    token: &McpTokenRecord,
    root: &str,
    operation: McpOperation,
    requested: &str,
    canonical_relative: &str,
) -> Result<(), ToolOutcome> {
    check_scope(token, root, operation, requested)?;
    if denied_path(token, canonical_relative) {
        return Err(ToolOutcome::err(
            "caminho_negado",
            "o caminho resolvido casa com um glob negado do token",
        ));
    }
    Ok(())
}

/// Despacha uma ferramenta MCP, aplica escopo e grava auditoria.
#[allow(clippy::too_many_arguments)]
pub fn call_tool(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    rate: &McpRateLimiter,
    origin: &str,
    peer_ip: Option<&str>,
    name: &str,
    arguments: Value,
) -> ToolOutcome {
    let started = Instant::now();
    let (audit_root, audit_path) = audit_fields(name, &arguments);

    let token_allowed = rate.allow(
        &format!("token:{}", token.id),
        token.rate_per_minute as usize,
    );
    let ip_allowed = peer_ip.is_none_or(|peer| {
        let limit = (token.rate_per_minute as usize)
            .saturating_mul(2)
            .clamp(60, 600);
        rate.allow(&format!("ip:{peer}"), limit)
    });

    let destructive = matches!(name, "fs_write" | "fs_mkdir" | "fs_move" | "fs_delete");
    let mut pending_audit = None;
    if destructive {
        // A linha entra antes da ação. Se o banco de auditoria não aceitar a
        // escrita, a operação destrutiva nem começa.
        match start_audit(connection, token, name, &audit_root, &audit_path, origin) {
            Ok(id) => pending_audit = Some(id),
            Err(error) => {
                tracing::warn!(%error, "auditoria MCP indisponível antes da ação");
                return ToolOutcome::err(
                    "auditoria_indisponivel",
                    "a auditoria não pôde ser gravada; a operação não foi executada",
                );
            }
        }
    }

    let outcome = if !token_allowed || !ip_allowed {
        ToolOutcome::err("taxa_excedida", "limite de chamadas por minuto excedido")
    } else {
        match name {
            "fs_list" => tool_list(config, token, arguments),
            "fs_stat" => tool_stat(config, token, arguments),
            "fs_read" => tool_read(config, token, arguments),
            "fs_search" => tool_search(config, token, arguments),
            "fs_write" => tool_write(config, token, arguments),
            "fs_mkdir" => tool_mkdir(config, connection, token, arguments),
            "fs_move" => tool_move(config, connection, token, arguments),
            "fs_delete" => tool_delete(config, connection, token, arguments),
            other => ToolOutcome::err("ferramenta_desconhecida", format!("ferramenta: {other}")),
        }
    };

    if let Some(id) = pending_audit {
        if let Err(error) = finish_audit(connection, id, &outcome, started) {
            tracing::warn!(%error, "não foi possível fechar auditoria MCP");
            return ToolOutcome::err(
                "auditoria_indisponivel",
                "a operação foi executada, mas o resultado não pôde ser auditado; verifique antes de repetir",
            );
        }
    } else {
        let _ = audit_call(
            connection,
            token,
            name,
            &audit_root,
            &audit_path,
            outcome.audit_size,
            &outcome,
            started,
            origin,
        );
    }

    outcome
}

fn audit_result(outcome: &ToolOutcome) -> (&'static str, Option<&'static str>) {
    match (outcome.is_error, outcome.code) {
        (false, _) => ("ok", None),
        (
            true,
            Some(code @ ("raiz_negada" | "operacao_negada" | "caminho_negado" | "taxa_excedida")),
        ) => ("negado", Some(code)),
        (true, code) => ("erro", code),
    }
}

fn start_audit(
    connection: &Connection,
    token: &McpTokenRecord,
    tool: &str,
    root: &str,
    path: &str,
    origin: &str,
) -> rusqlite::Result<i64> {
    let audit = McpAuditRecord {
        id: 0,
        token_id: token.id.clone(),
        token_name: token.name.clone(),
        tool: bounded(tool, 64),
        root_name: root.to_string(),
        path: path.to_string(),
        size_bytes: 0,
        result: "pendente".to_string(),
        error_code: None,
        duration_ms: 0,
        origin: origin.to_string(),
        created_at_ms: now_ms(),
    };
    db::insert_mcp_audit(connection, &audit)
}

fn finish_audit(
    connection: &Connection,
    id: i64,
    outcome: &ToolOutcome,
    started: Instant,
) -> rusqlite::Result<()> {
    let (result, code) = audit_result(outcome);
    db::finish_mcp_audit(
        connection,
        id,
        result,
        code,
        outcome.audit_size,
        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    )
}

fn audit_fields(tool: &str, arguments: &Value) -> (String, String) {
    let root_key = if tool == "fs_move" {
        "from_root"
    } else {
        "root"
    };
    let path_key = if tool == "fs_move" {
        "from_path"
    } else {
        "path"
    };
    let root = arguments
        .get(root_key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
        .take(128)
        .collect();
    let mut path: String = arguments
        .get(path_key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
        .take(1_024)
        .collect();
    if tool == "fs_move" {
        let target_root = arguments
            .get("to_root")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(128)
            .collect::<String>();
        let target_path = arguments
            .get("to_path")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(1_024)
            .collect::<String>();
        path = format!("{path} -> {target_root}:{target_path}");
    }
    (root, bounded(&path, 1_024))
}

fn bounded(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

#[allow(clippy::too_many_arguments)]
fn audit_call(
    connection: &Connection,
    token: &McpTokenRecord,
    tool: &str,
    root: &str,
    path: &str,
    size: u64,
    outcome: &ToolOutcome,
    started: Instant,
    origin: &str,
) -> bool {
    let result = match (outcome.is_error, outcome.code) {
        (false, _) => "ok",
        (true, Some("raiz_negada" | "operacao_negada" | "caminho_negado" | "taxa_excedida")) => {
            "negado"
        }
        (true, _) => "erro",
    };
    let audit = McpAuditRecord {
        id: 0,
        token_id: token.id.clone(),
        token_name: token.name.clone(),
        tool: bounded(tool, 64),
        root_name: root.to_string(),
        path: path.to_string(),
        size_bytes: size,
        result: result.to_string(),
        error_code: outcome.code.map(str::to_string),
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        origin: origin.to_string(),
        created_at_ms: now_ms(),
    };

    if let Err(error) = db::insert_mcp_audit(connection, &audit) {
        tracing::warn!(%error, "não foi possível gravar auditoria MCP");
        return false;
    }
    true
}

struct ResolvedEntry {
    canonical_relative: String,
    canonical: std::path::PathBuf,
    is_dir: bool,
}

fn resolve_entry(config: &Config, root: &str, path: &str) -> Result<ResolvedEntry, ToolOutcome> {
    match filesystem::resolve_file(config, root, path) {
        Ok(file) => Ok(ResolvedEntry {
            canonical_relative: file.canonical_relative,
            canonical: file.canonical,
            is_dir: false,
        }),
        Err(FileError::NotFile) => match filesystem::resolve_directory(config, root, path) {
            Ok(directory) => Ok(ResolvedEntry {
                canonical_relative: directory.canonical_relative,
                canonical: directory.canonical,
                is_dir: true,
            }),
            Err(error) => Err(map_browse(error)),
        },
        Err(error) => Err(map_file(error)),
    }
}

/// Um hardlink pode apontar para um inode fora da raiz. O caminho canônico
/// não revela isso; recusar `nlink > 1` fecha a leitura e a escrita por link.
fn reject_hardlink(path: &Path) -> Option<ToolOutcome> {
    let metadata = fs::metadata(path).ok()?;
    (metadata.nlink() > 1).then(|| {
        ToolOutcome::err(
            "hardlink_nao_suportado",
            "o arquivo tem mais de um hardlink; leia ou grave pela cópia dentro da raiz",
        )
    })
}

fn split_parent(path: &str) -> Result<(&str, &str), ToolOutcome> {
    let (parent, name) = path
        .rsplit_once('/')
        .map_or(("", path), |(parent, name)| (parent, name));
    if name.is_empty() || name == "." || name == ".." {
        return Err(ToolOutcome::err(
            "caminho_invalido",
            "o caminho precisa terminar em um nome de arquivo ou pasta",
        ));
    }
    Ok((parent, name))
}

/// Varre a subárvore de um diretório sem seguir symlink. Qualquer caminho
/// negado bloqueia a operação inteira; estourar o teto falha fechado.
fn subtree_has_denied(
    token: &McpTokenRecord,
    config: &Config,
    root: &str,
    canonical: &Path,
) -> bool {
    let Some(root_config) = config.roots.iter().find(|item| item.name == root) else {
        return true;
    };
    let mut entries = 0usize;
    subtree_scan(token, canonical, &root_config.path, &mut entries, 0)
}

fn subtree_scan(
    token: &McpTokenRecord,
    directory: &Path,
    root: &Path,
    entries: &mut usize,
    depth: usize,
) -> bool {
    if depth > 32 {
        return true;
    }
    let Ok(reader) = fs::read_dir(directory) else {
        return true;
    };
    for entry in reader.flatten() {
        *entries = entries.saturating_add(1);
        if *entries > 10_000 {
            return true;
        }
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        if denied_path(token, &relative) {
            return true;
        }
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            return true;
        };
        if metadata.is_dir()
            && !metadata.file_type().is_symlink()
            && subtree_scan(token, &path, root, entries, depth + 1)
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    root: String,
    #[serde(default)]
    path: String,
    cursor: Option<String>,
    limit: Option<usize>,
    ext: Option<String>,
    sort: Option<String>,
    order: Option<String>,
}

fn tool_list(config: &Config, token: &McpTokenRecord, arguments: Value) -> ToolOutcome {
    let args: ListArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Read, &args.path) {
        return outcome;
    }
    let resolved = match filesystem::resolve_directory(config, &args.root, &args.path) {
        Ok(resolved) => resolved,
        Err(error) => return map_browse(error),
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Read,
        &args.path,
        &resolved.canonical_relative,
    ) {
        return outcome;
    }

    let sort = match args.sort.as_deref() {
        None => SortBy::Name,
        Some(raw) => match SortBy::parse(raw) {
            Some(sort) => sort,
            None => {
                return ToolOutcome::err(
                    "parametros_invalidos",
                    "sort precisa ser name, size ou modified",
                );
            }
        },
    };
    let order = match args.order.as_deref() {
        None => SortOrder::Asc,
        Some(raw) => match SortOrder::parse(raw) {
            Some(order) => order,
            None => {
                return ToolOutcome::err("parametros_invalidos", "order precisa ser asc ou desc");
            }
        },
    };
    let limit = args.limit.unwrap_or(100);
    let options = ListOptions {
        path: args.path.clone(),
        cursor: args.cursor,
        limit,
        sort,
        order,
        extension: args.ext,
    };

    match filesystem::list_directory(config, &args.root, &options) {
        Ok(page) => ToolOutcome::ok(list_payload(token, page, &resolved.canonical_relative), 0),
        Err(error) => map_browse(error),
    }
}

fn list_payload(token: &McpTokenRecord, page: DirectoryPage, canonical_base: &str) -> Value {
    let entries: Vec<Value> = page
        .entries
        .iter()
        .filter(|entry| !denied_path(token, &join_path(canonical_base, &entry.name)))
        .map(entry_value)
        .collect();
    let has_more = page.next_cursor.is_some();

    json!({
        "root": page.root,
        "path": page.path,
        "entries": entries,
        "next_cursor": page.next_cursor,
        "has_more": has_more,
    })
}

fn entry_value(entry: &Entry) -> Value {
    json!({
        "name": entry.name,
        "display_name": entry.display_name,
        "unsafe_name": entry.unsafe_name,
        "kind": entry.kind,
        "size": entry.size,
        "modified_ms": entry.modified_ms,
        "hidden": entry.hidden,
    })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StatArgs {
    root: String,
    path: String,
}

fn tool_stat(config: &Config, token: &McpTokenRecord, arguments: Value) -> ToolOutcome {
    let args: StatArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Read, &args.path) {
        return outcome;
    }

    match filesystem::resolve_file(config, &args.root, &args.path) {
        Ok(file) => {
            if let Err(outcome) = check_scope_resolved(
                token,
                &args.root,
                McpOperation::Read,
                &args.path,
                &file.canonical_relative,
            ) {
                return outcome;
            }
            if let Some(outcome) = reject_hardlink(&file.canonical) {
                return outcome;
            }
            let metadata = fs::metadata(&file.canonical).ok();
            ToolOutcome::ok(
                json!({
                    "root": file.root_name,
                    "path": file.relative,
                    "name": basename(&file.relative),
                    "kind": "file",
                    "size": file.size,
                    "modified_ms": metadata.as_ref().and_then(modified_ms),
                    "read_only": file.read_only,
                    "has_more": false,
                }),
                0,
            )
        }
        Err(FileError::NotFile) => {
            match filesystem::resolve_directory(config, &args.root, &args.path) {
                Ok(directory) => {
                    if let Err(outcome) = check_scope_resolved(
                        token,
                        &args.root,
                        McpOperation::Read,
                        &args.path,
                        &directory.canonical_relative,
                    ) {
                        return outcome;
                    }
                    let metadata = fs::metadata(&directory.canonical).ok();
                    ToolOutcome::ok(
                        json!({
                            "root": directory.root_name,
                            "path": directory.relative,
                            "name": basename(&directory.relative),
                            "kind": "directory",
                            "size": 0,
                            "modified_ms": metadata.as_ref().and_then(modified_ms),
                            "read_only": directory.read_only,
                            "has_more": false,
                        }),
                        0,
                    )
                }
                Err(error) => map_browse(error),
            }
        }
        Err(error) => map_file(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    root: String,
    path: String,
    start_line: Option<usize>,
    max_lines: Option<usize>,
    full: Option<bool>,
}

fn tool_read(config: &Config, token: &McpTokenRecord, arguments: Value) -> ToolOutcome {
    let args: ReadArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Read, &args.path) {
        return outcome;
    }
    let resolved = match filesystem::resolve_file(config, &args.root, &args.path) {
        Ok(resolved) => resolved,
        Err(error) => return map_file(error),
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Read,
        &args.path,
        &resolved.canonical_relative,
    ) {
        return outcome;
    }
    if let Some(outcome) = reject_hardlink(&resolved.canonical) {
        return outcome;
    }

    let full = args.full.unwrap_or(false);
    let max_bytes = usize::try_from(config.max_text_file_bytes.min(token.max_bytes))
        .unwrap_or(MAX_TEXT_PAGE_BYTES);
    let window = TextWindow {
        start_line: args.start_line.unwrap_or(1).max(1),
        max_lines: args
            .max_lines
            .unwrap_or(if full {
                MAX_TEXT_PAGE_LINES
            } else {
                DEFAULT_TEXT_PAGE_LINES
            })
            .clamp(1, MAX_TEXT_PAGE_LINES),
        max_bytes: if full {
            max_bytes
        } else {
            max_bytes.min(MAX_TEXT_PAGE_BYTES)
        },
        full,
    };

    match filesystem::read_text_file(config, &args.root, &args.path, window, token.max_bytes) {
        Ok(content) => {
            let has_more = content.truncated;
            let audit_size = content.size;
            ToolOutcome::ok(
                json!({
                    "path": content.path,
                    "size": content.size,
                    "hash": content.hash,
                    "encoding": content.encoding,
                    "binary": content.binary,
                    "editable": content.editable,
                    "read_only": content.read_only,
                    "mime": content.mime,
                    "content": content.content,
                    "start_line": content.start_line,
                    "end_line": content.end_line,
                    "total_lines": content.total_lines,
                    "truncated": content.truncated,
                    "has_more": has_more,
                    "warnings": content.warnings,
                }),
                audit_size,
            )
        }
        Err(error) => map_file(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    root: String,
    query: String,
    mode: Option<String>,
    #[serde(default)]
    path: String,
    limit: Option<usize>,
    cursor: Option<String>,
}

fn tool_search(config: &Config, token: &McpTokenRecord, arguments: Value) -> ToolOutcome {
    let args: SearchArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Read, &args.path) {
        return outcome;
    }
    let resolved = match filesystem::resolve_directory(config, &args.root, &args.path) {
        Ok(resolved) => resolved,
        Err(error) => return map_browse(error),
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Read,
        &args.path,
        &resolved.canonical_relative,
    ) {
        return outcome;
    }

    let mode = match args
        .mode
        .as_deref()
        .map(|raw| raw.trim().to_ascii_lowercase())
        .as_deref()
    {
        None | Some("name" | "nome") => Some("name".to_string()),
        Some("content" | "conteudo" | "conteúdo") => Some("content".to_string()),
        Some(_) => {
            return ToolOutcome::err("parametros_invalidos", "mode precisa ser name ou content");
        }
    };
    let limit = args.limit.unwrap_or(50).clamp(1, 200);
    let mut request = match SearchRequest::parse(
        Some(args.query),
        mode,
        Some(args.path),
        Some(limit.to_string()),
        args.cursor,
    ) {
        Ok(request) => request,
        Err(error) => return map_search(error),
    };
    request.max_file_bytes = request.max_file_bytes.min(token.max_bytes);

    let cancel = std::sync::atomic::AtomicBool::new(false);
    match search::search(config, &args.root, &request, &cancel) {
        Ok(page) => {
            let items: Vec<Value> = page
                .items
                .iter()
                .filter(|item| !denied_path(token, &item.path))
                .map(|item| {
                    json!({
                        "path": item.path,
                        "name": item.name,
                        "display_name": item.display_name,
                        "unsafe_name": item.unsafe_name,
                        "kind": item.kind,
                        "size": item.size,
                        "modified_ms": item.modified_ms,
                        "matches": item.matches,
                        "matches_truncated": item.matches_truncated,
                    })
                })
                .collect();
            let has_more = page.next_cursor.is_some();
            ToolOutcome::ok(
                json!({
                    "root": page.root,
                    "query": page.query,
                    "mode": page.mode,
                    "path": page.path,
                    "items": items,
                    "next_cursor": page.next_cursor,
                    "has_more": has_more,
                    "truncated": page.truncated,
                    "reason": page.reason,
                    "elapsed_ms": page.elapsed_ms,
                }),
                0,
            )
        }
        Err(error) => map_search(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteArgs {
    root: String,
    path: String,
    content: String,
    if_match: String,
}

fn tool_write(config: &Config, token: &McpTokenRecord, arguments: Value) -> ToolOutcome {
    let args: WriteArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Write, &args.path) {
        return outcome;
    }
    let resolved = match filesystem::resolve_file(config, &args.root, &args.path) {
        Ok(resolved) => resolved,
        Err(error) => return map_file(error),
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Write,
        &args.path,
        &resolved.canonical_relative,
    ) {
        return outcome;
    }
    if let Some(outcome) = reject_hardlink(&resolved.canonical) {
        return outcome;
    }
    if args.if_match.trim().is_empty() || !args.if_match.starts_with("sha256:") {
        return ToolOutcome::err(
            "if_match_obrigatorio",
            "if_match precisa ser o hash sha256 de uma leitura completa",
        );
    }

    let limit = config.max_text_file_bytes.min(token.max_bytes);
    if args.content.len() as u64 > limit {
        return ToolOutcome::err(
            "muito_grande",
            format!("o conteúdo excede o limite de {limit} bytes"),
        );
    }

    match filesystem::save_text_file(
        config,
        &args.root,
        &args.path,
        &args.if_match,
        &args.content,
        filesystem::SaveOptions {
            size_limit: limit,
            allow_non_utf8: false,
            allow_partial: false,
        },
    ) {
        Ok(saved) => ToolOutcome::ok(
            json!({
                "path": saved.path,
                "size": saved.size,
                "hash": saved.hash,
                "total_lines": saved.total_lines,
                "modified_ms": saved.modified_ms,
                "has_more": false,
            }),
            saved.size,
        ),
        Err(error) => map_file(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MkdirArgs {
    root: String,
    path: String,
}

fn tool_mkdir(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    arguments: Value,
) -> ToolOutcome {
    let args: MkdirArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Write, &args.path) {
        return outcome;
    }
    let (parent, name) = match split_parent(&args.path) {
        Ok(value) => value,
        Err(outcome) => return outcome,
    };
    let resolved_parent = match filesystem::resolve_directory(config, &args.root, parent) {
        Ok(resolved) => resolved,
        Err(error) => return map_browse(error),
    };
    let target_relative = join_path(&resolved_parent.canonical_relative, name);
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Write,
        &args.path,
        &target_relative,
    ) {
        return outcome;
    }

    match operations::create_directory(
        config,
        connection,
        &actor(token),
        &args.root,
        &args.path,
        OverwritePolicy::Refuse,
    ) {
        Ok(entry) => ToolOutcome::ok(
            json!({
                "path": entry.path,
                "name": entry.name,
                "kind": entry.kind,
                "size": entry.size,
                "modified_ms": entry.modified_ms,
                "has_more": false,
            }),
            0,
        ),
        Err(error) => map_ops(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveArgs {
    from_root: String,
    from_path: String,
    to_root: String,
    to_path: String,
    on_conflict: Option<String>,
}

fn tool_move(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    arguments: Value,
) -> ToolOutcome {
    let args: MoveArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.from_root, McpOperation::Write, &args.from_path)
    {
        return outcome;
    }
    if let Err(outcome) = check_scope(token, &args.to_root, McpOperation::Write, &args.to_path) {
        return outcome;
    }
    let source = match resolve_entry(config, &args.from_root, &args.from_path) {
        Ok(source) => source,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.from_root,
        McpOperation::Write,
        &args.from_path,
        &source.canonical_relative,
    ) {
        return outcome;
    }
    if source.is_dir && subtree_has_denied(token, config, &args.from_root, &source.canonical) {
        return ToolOutcome::err(
            "caminho_negado",
            "a subárvore da origem contém um caminho negado",
        );
    }

    let (target_parent, target_name) = match split_parent(&args.to_path) {
        Ok(value) => value,
        Err(outcome) => return outcome,
    };
    let resolved_parent = match filesystem::resolve_directory(config, &args.to_root, target_parent)
    {
        Ok(resolved) => resolved,
        Err(error) => return map_browse(error),
    };
    let target_relative = join_path(&resolved_parent.canonical_relative, target_name);
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.to_root,
        McpOperation::Write,
        &args.to_path,
        &target_relative,
    ) {
        return outcome;
    }
    if let Ok(target) = resolve_entry(config, &args.to_root, &args.to_path) {
        if let Err(outcome) = check_scope_resolved(
            token,
            &args.to_root,
            McpOperation::Write,
            &args.to_path,
            &target.canonical_relative,
        ) {
            return outcome;
        }
        if target.is_dir && subtree_has_denied(token, config, &args.to_root, &target.canonical) {
            return ToolOutcome::err(
                "caminho_negado",
                "a subárvore do destino contém um caminho negado",
            );
        }
    }

    let policy = match args.on_conflict.as_deref() {
        None => OverwritePolicy::Refuse,
        Some(raw) => match OverwritePolicy::parse(raw) {
            Some(policy) => policy,
            None => return ToolOutcome::err("parametros_invalidos", "on_conflict inválido"),
        },
    };

    match operations::move_entry(
        config,
        connection,
        &actor(token),
        Transfer {
            source_root: &args.from_root,
            source_path: &args.from_path,
            target_root: &args.to_root,
            target_path: &args.to_path,
            policy,
        },
    ) {
        Ok(entry) => ToolOutcome::ok(
            json!({
                "path": entry.path,
                "name": entry.name,
                "kind": entry.kind,
                "size": entry.size,
                "modified_ms": entry.modified_ms,
                "has_more": false,
            }),
            entry.size,
        ),
        Err(error) => map_ops(error),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteArgs {
    root: String,
    path: String,
}

fn tool_delete(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    arguments: Value,
) -> ToolOutcome {
    let args: DeleteArgs = match parse_args(arguments) {
        Ok(args) => args,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope(token, &args.root, McpOperation::Write, &args.path) {
        return outcome;
    }
    let source = match resolve_entry(config, &args.root, &args.path) {
        Ok(source) => source,
        Err(outcome) => return outcome,
    };
    if let Err(outcome) = check_scope_resolved(
        token,
        &args.root,
        McpOperation::Write,
        &args.path,
        &source.canonical_relative,
    ) {
        return outcome;
    }
    if source.is_dir && subtree_has_denied(token, config, &args.root, &source.canonical) {
        return ToolOutcome::err("caminho_negado", "a subárvore contém um caminho negado");
    }

    match operations::delete_entry(config, connection, &actor(token), &args.root, &args.path) {
        Ok(item) => {
            let size = item.size;
            let mut payload = serde_json::to_value(&item).unwrap_or_else(|_| json!({}));
            if let Some(object) = payload.as_object_mut() {
                object.insert("has_more".to_string(), Value::Bool(false));
            }
            ToolOutcome::ok(payload, size)
        }
        Err(error) => map_ops(error),
    }
}

fn parse_args<T: DeserializeOwned>(arguments: Value) -> Result<T, ToolOutcome> {
    serde_json::from_value(arguments)
        .map_err(|error| ToolOutcome::err("parametros_invalidos", error.to_string()))
}

fn basename(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_string()
}

fn actor(token: &McpTokenRecord) -> String {
    format!("mcp:{}", token.name)
}

fn modified_ms(metadata: &fs::Metadata) -> Option<i64> {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
}

fn map_browse(error: BrowseError) -> ToolOutcome {
    match error {
        BrowseError::InvalidPath => ToolOutcome::err("caminho_invalido", "caminho inválido"),
        BrowseError::InvalidOptions | BrowseError::InvalidCursor => ToolOutcome::err(
            "parametros_invalidos",
            "cursor, limite ou ordenação inválidos",
        ),
        BrowseError::NotFound => ToolOutcome::err("nao_encontrado", "caminho não encontrado"),
        BrowseError::PermissionDenied => ToolOutcome::err("negado", "permissão negada"),
        BrowseError::NotDirectory => {
            ToolOutcome::err("nao_e_diretorio", "o caminho não é diretório")
        }
        BrowseError::TooManyEntries | BrowseError::TimeLimit => {
            ToolOutcome::err("limite", "a listagem passou do limite de entradas ou tempo")
        }
        BrowseError::Cancelled => ToolOutcome::err("cancelado", "a operação foi cancelada"),
        BrowseError::NotFile => ToolOutcome::err("nao_e_arquivo", "o caminho não é arquivo"),
        BrowseError::UnsupportedPlatform => {
            ToolOutcome::err("erro_interno", "plataforma sem suporte à checagem segura")
        }
    }
}

fn map_file(error: FileError) -> ToolOutcome {
    match error {
        FileError::Browse(error) => map_browse(error),
        FileError::NotFile => ToolOutcome::err("nao_e_arquivo", "o caminho não é arquivo"),
        FileError::TooLarge { limit, size } => ToolOutcome::err(
            "muito_grande",
            format!("o tamanho {size} excede o limite {limit}"),
        ),
        FileError::ReadOnly => ToolOutcome::err("raiz_somente_leitura", "a raiz é somente leitura"),
        FileError::NotEditable { reason } => ToolOutcome::err("arquivo_nao_editavel", reason),
        FileError::TooManyLines { limit } => ToolOutcome::err(
            "muitas_linhas",
            format!("o arquivo passa de {limit} linhas"),
        ),
        FileError::Conflict { .. } => ToolOutcome::err(
            "conflito_de_conteudo",
            "o arquivo mudou desde a leitura; leia de novo e use o hash atual",
        ),
        FileError::PartialSave { .. } => ToolOutcome::err(
            "conteudo_parcial",
            "o conteúdo enviado é um trecho; envie o arquivo inteiro",
        ),
        FileError::Internal => ToolOutcome::err("erro_interno", "falha interna de arquivo"),
    }
}

fn map_ops(error: OpsError) -> ToolOutcome {
    match error {
        OpsError::InvalidPath | OpsError::InvalidName(_) => {
            ToolOutcome::err("caminho_invalido", "caminho ou nome inválido")
        }
        OpsError::NotFound => ToolOutcome::err("nao_encontrado", "caminho não encontrado"),
        OpsError::PermissionDenied => ToolOutcome::err("negado", "permissão negada"),
        OpsError::NotDirectory => ToolOutcome::err("nao_e_diretorio", "o caminho não é diretório"),
        OpsError::RootReadOnly => {
            ToolOutcome::err("raiz_somente_leitura", "a raiz é somente leitura")
        }
        OpsError::Conflict { existing } => {
            ToolOutcome::err("conflito_destino", format!("destino ocupado: {existing}"))
        }
        OpsError::MissingParent => {
            ToolOutcome::err("pasta_ausente", "a pasta de origem não existe mais")
        }
        OpsError::NoSpace {
            required,
            available,
        } => ToolOutcome::err(
            "espaco_insuficiente",
            format!("precisa de {required} bytes e há {available}"),
        ),
        OpsError::TooLarge { limit, size } => ToolOutcome::err(
            "muito_grande",
            format!("o tamanho {size} excede o limite {limit}"),
        ),
        OpsError::InvalidPolicy => {
            ToolOutcome::err("parametros_invalidos", "política de conflito inválida")
        }
        OpsError::Unsupported(reason) => {
            ToolOutcome::err("nao_suportado", format!("operação não suportada: {reason}"))
        }
        OpsError::UploadBusy => {
            ToolOutcome::err("upload_em_andamento", "outro envio está em andamento")
        }
        OpsError::UploadTampered => {
            ToolOutcome::err("upload_alterado", "o temporário do upload mudou")
        }
        OpsError::IntegrityCheck => {
            ToolOutcome::err("copia_incompleta", "a cópia não pôde ser confirmada")
        }
        OpsError::CrossDevice => {
            ToolOutcome::err("dispositivo_cruzado", "a operação cruzou dispositivos")
        }
        OpsError::RemovalAborted => {
            ToolOutcome::err("remocao_abortada", "a árvore mudou durante a remoção")
        }
        OpsError::MetadataPreservation => {
            ToolOutcome::err("metadados_nao_preservados", "metadados não preservados")
        }
        OpsError::MountPoint => {
            ToolOutcome::err("ponto_de_montagem", "a operação atravessaria um mount")
        }
        OpsError::Internal => ToolOutcome::err("erro_interno", "falha interna de operação"),
    }
}

fn map_search(error: SearchError) -> ToolOutcome {
    match error {
        SearchError::InvalidQuery
        | SearchError::InvalidMode
        | SearchError::InvalidLimit
        | SearchError::InvalidSearchId => {
            ToolOutcome::err("parametros_invalidos", "consulta, modo ou limite inválidos")
        }
        SearchError::InvalidPath => ToolOutcome::err("caminho_invalido", "caminho inválido"),
        SearchError::InvalidCursor => ToolOutcome::err("cursor_invalido", "cursor inválido"),
        SearchError::PageLimit => {
            ToolOutcome::err("limite_de_paginas", "a busca passou do limite de páginas")
        }
        SearchError::Stale => ToolOutcome::err("busca_antiga", "uma busca mais nova começou"),
        SearchError::TimeBeforeStart => ToolOutcome::err(
            "tempo_esgotado",
            "o tempo da busca terminou antes de começar",
        ),
        SearchError::NotFound => ToolOutcome::err("nao_encontrado", "caminho não encontrado"),
        SearchError::PermissionDenied => ToolOutcome::err("negado", "permissão negada"),
        SearchError::NotDirectory => {
            ToolOutcome::err("nao_e_diretorio", "o caminho não é diretório")
        }
        SearchError::MountPoint => {
            ToolOutcome::err("ponto_de_montagem", "a busca atravessaria um mount")
        }
        SearchError::UnsupportedPlatform | SearchError::Internal => {
            ToolOutcome::err("erro_interno", "falha interna de busca")
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

/// Definições estáveis das oito ferramentas.
pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "fs_list",
            "description": "Lista um diretório com paginação por cursor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string", "description": "Nome da raiz configurada." },
                    "path": { "type": "string", "description": "Caminho relativo; vazio é a raiz." },
                    "cursor": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500 },
                    "ext": { "type": "string", "description": "Filtro de extensão." },
                    "sort": { "type": "string", "enum": ["name", "size", "modified"] },
                    "order": { "type": "string", "enum": ["asc", "desc"] }
                },
                "required": ["root"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_stat",
            "description": "Mostra metadados de um arquivo ou diretório.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "path": { "type": "string" }
                },
                "required": ["root", "path"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_read",
            "description": "Lê texto por faixa; binário volta só com metadados, sem conteúdo.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "path": { "type": "string" },
                    "start_line": { "type": "integer", "minimum": 1 },
                    "max_lines": { "type": "integer", "minimum": 1, "maximum": 200000 },
                    "full": { "type": "boolean", "description": "Leitura completa devolve o hash para o if_match do fs_write." }
                },
                "required": ["root", "path"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_search",
            "description": "Busca por nome ou conteúdo dentro de uma raiz.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "query": { "type": "string" },
                    "mode": { "type": "string", "enum": ["name", "content"] },
                    "path": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "cursor": { "type": "string" }
                },
                "required": ["root", "query"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_write",
            "description": "Grava texto inteiro em arquivo existente; if_match é o hash de uma leitura completa.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "if_match": { "type": "string", "description": "Hash sha256:... da leitura completa." }
                },
                "required": ["root", "path", "content", "if_match"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_mkdir",
            "description": "Cria uma pasta; nunca sobrescreve destino existente.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "path": { "type": "string" }
                },
                "required": ["root", "path"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_move",
            "description": "Move ou renomeia; conflito é recusado por padrão.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "from_root": { "type": "string" },
                    "from_path": { "type": "string" },
                    "to_root": { "type": "string" },
                    "to_path": { "type": "string" },
                    "on_conflict": { "type": "string", "enum": ["refuse", "rename", "overwrite"] }
                },
                "required": ["from_root", "from_path", "to_root", "to_path"],
                "additionalProperties": false
            }
        },
        {
            "name": "fs_delete",
            "description": "Move para a lixeira; nunca apaga direto.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "root": { "type": "string" },
                    "path": { "type": "string" }
                },
                "required": ["root", "path"],
                "additionalProperties": false
            }
        }
    ])
}

/// Processa uma mensagem JSON-RPC. Devolve `None` para notificação.
pub fn handle_rpc(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    rate: &McpRateLimiter,
    origin: &str,
    peer_ip: Option<&str>,
    request: Value,
) -> Option<Value> {
    if let Some(batch) = request.as_array() {
        let responses: Vec<Value> = batch
            .iter()
            .filter_map(|item| {
                handle_single(
                    config,
                    connection,
                    token,
                    rate,
                    origin,
                    peer_ip,
                    item.clone(),
                )
            })
            .collect();
        return if responses.is_empty() {
            None
        } else {
            Some(Value::Array(responses))
        };
    }

    handle_single(config, connection, token, rate, origin, peer_ip, request)
}

fn handle_single(
    config: &Config,
    connection: &Connection,
    token: &McpTokenRecord,
    rate: &McpRateLimiter,
    origin: &str,
    peer_ip: Option<&str>,
    request: Value,
) -> Option<Value> {
    let id = request.get("id").cloned();
    let notification = id.is_none();
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if notification {
        return None;
    }
    let id = id.unwrap_or(Value::Null);

    let result = match method {
        "initialize" => json!({
            "protocolVersion": request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-06-18"),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "cais", "version": env!("CARGO_PKG_VERSION") },
            "instructions": "Ferramentas de arquivo com escopo por token e lixeira obrigatória."
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_definitions() }),
        "tools/call" => {
            let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(rpc_error(id, -32602, "tools/call exige name"));
            };
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let outcome = call_tool(
                config, connection, token, rate, origin, peer_ip, name, arguments,
            );
            let text = serde_json::to_string(&outcome.payload)
                .unwrap_or_else(|_| "{\"error\":{\"code\":\"erro_interno\"}}".to_string());
            json!({
                "content": [{ "type": "text", "text": text }],
                "structuredContent": outcome.payload,
                "isError": outcome.is_error,
            })
        }
        other => {
            return Some(rpc_error(
                id,
                -32601,
                format!("método não encontrado: {other}"),
            ));
        }
    };

    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

/// Loop stdio: uma mensagem JSON-RPC por linha, resposta por linha.
pub fn run_stdio(config: Config, connection: Connection, mut token: McpTokenRecord) -> Result<()> {
    let rate = McpRateLimiter::default();
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();

    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }

        let request: Value = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(_) => {
                serde_json::to_writer(
                    &mut stdout,
                    &rpc_error(Value::Null, -32700, "JSON inválido"),
                )?;
                stdout.write_all(b"\n")?;
                stdout.flush()?;
                continue;
            }
        };

        // Revogação e expiração valem a cada mensagem: o processo stdio não
        // pode continuar com uma credencial que o admin já revogou.
        let current = match db::get_mcp_token_by_id(&connection, &token.id) {
            Ok(Some(current)) if token_active(&current, now_ms()) => current,
            _ => {
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                serde_json::to_writer(
                    &mut stdout,
                    &rpc_error(id, -32001, "nao_autenticado: token revogado ou expirado"),
                )?;
                stdout.write_all(b"\n")?;
                stdout.flush()?;
                break;
            }
        };
        let now = now_ms();
        let _ = db::touch_mcp_token(&connection, &current.id, now);
        token = current;

        // Vários processos `cais mcp` compartilham o mesmo token; a janela no
        // SQLite vale para todos, não só para o limiter em memória.
        if request.get("method").and_then(Value::as_str) == Some("tools/call") {
            let recent =
                db::count_mcp_audit_since(&connection, &token.id, now - 60_000).unwrap_or(0);
            if recent >= u64::from(token.rate_per_minute) {
                let id = request.get("id").cloned().unwrap_or(Value::Null);
                serde_json::to_writer(
                    &mut stdout,
                    &rpc_error(id, -32002, "taxa_excedida: limite por minuto excedido"),
                )?;
                stdout.write_all(b"\n")?;
                stdout.flush()?;
                continue;
            }
        }

        if let Some(response) =
            handle_rpc(&config, &connection, &token, &rate, "stdio", None, request)
        {
            serde_json::to_writer(&mut stdout, &response)?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(roots: &[&str], operations: &[&str], globs: &[&str], rate: u32) -> McpTokenRecord {
        McpTokenRecord {
            id: "tok".to_string(),
            name: "teste".to_string(),
            token_hash: "hash".to_string(),
            roots: roots.iter().map(|value| value.to_string()).collect(),
            operations: operations.iter().map(|value| value.to_string()).collect(),
            denied_globs: globs.iter().map(|value| value.to_string()).collect(),
            max_bytes: 4096,
            rate_per_minute: rate,
            created_at_ms: 1,
            expires_at_ms: i64::MAX,
            last_used_ms: None,
            revoked_at_ms: None,
        }
    }

    fn test_config(root: &Path, data: &Path) -> Config {
        Config {
            data_dir: data.to_path_buf(),
            roots: vec![crate::config::RootConfig {
                name: "dados".to_string(),
                path: fs::canonicalize(root).expect("raiz canônica"),
                read_only: false,
            }],
            ..Config::default()
        }
    }

    #[test]
    fn missing_and_existing_paths_look_the_same_without_the_operation() {
        let root = tempfile::tempdir().expect("raiz");
        let data = tempfile::tempdir().expect("dados");
        fs::write(root.path().join("existe.txt"), "conteúdo").expect("arquivo");
        let config = test_config(root.path(), data.path());
        let connection = db::open_in_memory().expect("banco");
        let token = record(&["dados"], &["write"], &[], 600);

        for path in ["existe.txt", "nao-existe.txt"] {
            let outcome = call_tool(
                &config,
                &connection,
                &token,
                &McpRateLimiter::default(),
                "http",
                None,
                "fs_read",
                json!({ "root": "dados", "path": path }),
            );
            assert_eq!(outcome.code, Some("operacao_negada"), "{path}");
        }
    }

    #[test]
    fn hardlink_fora_da_raiz_nao_e_lido() {
        let root = tempfile::tempdir().expect("raiz");
        let outside = tempfile::tempdir().expect("fora");
        let data = tempfile::tempdir().expect("dados");
        let target = outside.path().join("segredo.txt");
        fs::write(&target, "FORA-DA-RAIZ").expect("alvo");
        fs::hard_link(&target, root.path().join("link.txt")).expect("hardlink");
        let config = test_config(root.path(), data.path());
        let connection = db::open_in_memory().expect("banco");
        let token = record(&["dados"], &["read"], &[], 600);

        let outcome = call_tool(
            &config,
            &connection,
            &token,
            &McpRateLimiter::default(),
            "http",
            None,
            "fs_read",
            json!({ "root": "dados", "path": "link.txt" }),
        );
        assert_eq!(outcome.code, Some("hardlink_nao_suportado"));
        assert!(
            !serde_json::to_string(&outcome.payload)
                .unwrap_or_default()
                .contains("FORA-DA-RAIZ")
        );
    }

    #[test]
    fn auditoria_falha_antes_da_acao_destrutiva() {
        let root = tempfile::tempdir().expect("raiz");
        let data = tempfile::tempdir().expect("dados");
        crate::config::ensure_data_dir(data.path()).expect("data_dir");
        fs::write(root.path().join("nota.txt"), "não apague").expect("nota");
        let config = test_config(root.path(), data.path());
        let connection = db::open_in_memory().expect("banco");
        connection
            .execute_batch("DROP TABLE mcp_audit;")
            .expect("derruba auditoria");
        let token = record(&["dados"], &["write"], &[], 600);

        let outcome = call_tool(
            &config,
            &connection,
            &token,
            &McpRateLimiter::default(),
            "http",
            None,
            "fs_delete",
            json!({ "root": "dados", "path": "nota.txt" }),
        );
        assert_eq!(outcome.code, Some("auditoria_indisponivel"));
        assert!(
            root.path().join("nota.txt").is_file(),
            "o arquivo não pode sair sem auditoria"
        );
    }

    #[test]
    fn glob_matcher_handles_star_double_star_and_basename() {
        assert!(glob_matches("*.env", ".env"));
        assert!(glob_matches("*.env", "pasta/.env"));
        assert!(glob_matches("**/.env", "pasta/.env"));
        assert!(glob_matches("segredos/**", "segredos/chave.txt"));
        assert!(glob_matches("**/*.key", "a/b/c.key"));
        assert!(!glob_matches("segredos/*", "segredos/sub/chave"));
        assert!(glob_matches("a/?/c", "a/b/c"));
    }

    #[test]
    fn scope_rejects_other_root_operation_and_denied_path() {
        let token = record(&["dados"], &["read"], &["**/.env"], 60);
        assert!(check_scope(&token, "dados", McpOperation::Read, "nota.txt").is_ok());
        assert_eq!(
            check_scope(&token, "outro", McpOperation::Read, "nota.txt")
                .unwrap_err()
                .code,
            Some("raiz_negada")
        );
        assert_eq!(
            check_scope(&token, "dados", McpOperation::Write, "nota.txt")
                .unwrap_err()
                .code,
            Some("operacao_negada")
        );
        assert_eq!(
            check_scope(&token, "dados", McpOperation::Read, "pasta/.env")
                .unwrap_err()
                .code,
            Some("caminho_negado")
        );
    }

    #[test]
    fn concurrency_is_limited_per_token_and_globally() {
        let limiter = std::sync::Arc::new(McpConcurrency::default());
        let first = limiter.try_acquire("a").expect("primeira");
        let second = limiter.try_acquire("a").expect("segunda");
        assert!(limiter.try_acquire("a").is_none());
        let other = limiter.try_acquire("b").expect("outro token");
        let last = limiter.try_acquire("c").expect("global");
        assert!(limiter.try_acquire("d").is_none(), "teto global");
        drop(first);
        drop(second);
        drop(other);
        drop(last);
        assert!(limiter.try_acquire("a").is_some());
    }

    #[test]
    fn rate_limiter_uses_a_one_minute_window() {
        let limiter = McpRateLimiter::default();
        assert!(limiter.allow("token", 2));
        assert!(limiter.allow("token", 2));
        assert!(!limiter.allow("token", 2));
        assert!(limiter.allow("outro", 2));
    }

    #[test]
    fn audit_fields_never_include_content() {
        let (root, path) = audit_fields(
            "fs_write",
            &json!({ "root": "dados", "path": "a.txt", "content": "segredo" }),
        );
        assert_eq!(root, "dados");
        assert_eq!(path, "a.txt");
    }

    #[test]
    fn audit_fields_are_bounded() {
        let huge = "x".repeat(1_000_000);
        let (root, path) = audit_fields(
            "fs_move",
            &json!({
                "from_root": huge,
                "from_path": huge,
                "to_root": huge,
                "to_path": huge
            }),
        );
        assert!(root.chars().count() <= 128);
        assert!(path.chars().count() <= 1_024);
        assert!(bounded(&huge, 64).chars().count() <= 64);
    }

    #[test]
    fn tool_definitions_list_the_eight_tools() {
        let tools = tool_definitions();
        let names: Vec<&str> = tools
            .as_array()
            .expect("array")
            .iter()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(
            names,
            vec![
                "fs_list",
                "fs_stat",
                "fs_read",
                "fs_search",
                "fs_write",
                "fs_mkdir",
                "fs_move",
                "fs_delete"
            ]
        );
    }

    #[test]
    fn tool_errors_are_typed_and_do_not_leak_content() {
        let outcome = ToolOutcome::err("caminho_negado", "negado");
        assert!(outcome.is_error);
        assert_eq!(outcome.code, Some("caminho_negado"));
        assert!(!outcome.payload.to_string().contains("conteudo"));
    }
}
