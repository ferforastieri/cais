//! Instalação assistida do harness e do MCP do Cais.
//!
//! O botão da interface não recebe comando, URL nem caminho: o servidor baixa
//! o OpenCode 1 oficial, guarda o binário em `data_dir`, inicia
//! `opencode serve` em loopback, cria um token MCP de escopo para a raiz
//! escolhida e escreve a configuração do harness. Tudo roda como o usuário do
//! serviço; nada aqui pede root.

use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    os::unix::{
        fs::{OpenOptionsExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::{
    AppState, chat,
    config::Config,
    db,
    mcp::{self, NewTokenRequest},
};

/// URL fixa do harness local.
pub const HARNESS_URL: &str = "http://127.0.0.1:4096";
/// Porta fixa do harness local.
pub const HARNESS_PORT: u16 = 4096;
const HARNESS_HOST: &str = "127.0.0.1";
const INSTALL_DIR: &str = ".opencode";
const BINARY_DIR: &str = ".opencode/bin";
const BINARY_NAME: &str = "opencode";
const LOG_FILE: &str = "opencode.log";
const PID_FILE: &str = "opencode.pid";
const TOKEN_DIR: &str = "mcp";
const TOKEN_FILE: &str = "agent.token";
const TOKEN_NAME: &str = "Agente Cais";
const MCP_SERVER_NAME: &str = "cais";
const NPM_LATEST: &str = "https://registry.npmjs.org/@opencode/cli/latest";
const NPM_PACKAGE_BASE: &str = "https://registry.npmjs.org/";
const MAX_METADATA_BYTES: u64 = 1024 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 360 * 1024 * 1024;
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const START_WAIT: Duration = Duration::from_secs(30);
const STOP_WAIT: Duration = Duration::from_secs(8);
const OFFLINE_WAIT: Duration = Duration::from_secs(5);
const AUTH_AGENT_TIMEOUT: Duration = Duration::from_secs(10);
const AUTH_AUTHORIZE_TIMEOUT: Duration = Duration::from_secs(45);
const AUTH_CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_AUTH_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PROVIDER_ID_CHARS: usize = 64;
const MAX_API_KEY_CHARS: usize = 8_192;
const MAX_AUTH_INPUTS: usize = 16;
const MAX_AUTH_VALUE_CHARS: usize = 2_048;

/// Erro de instalação ou de configuração do agente.
#[derive(Debug, Clone)]
pub struct AgentError {
    pub code: &'static str,
    pub message: String,
}

impl AgentError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new("agente_falhou", message)
    }

    fn busy() -> Self {
        Self::new("em_andamento", "já existe uma instalação em andamento")
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("parametros_invalidos", message)
    }
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// Operação que a interface pediu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobOperation {
    Harness,
    Mcp,
}

impl JobOperation {
    fn as_str(self) -> &'static str {
        match self {
            Self::Harness => "harness",
            Self::Mcp => "mcp",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum JobPhase {
    #[default]
    Idle,
    Working,
    Error,
}

impl JobPhase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Working => "working",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Default)]
struct JobState {
    phase: JobPhase,
    operation: Option<JobOperation>,
    message: Option<String>,
    updated_at_ms: i64,
}

/// Trabalho de instalação compartilhado pelo processo. Só um job por vez.
#[derive(Debug, Default)]
pub struct AgentManager {
    job: Mutex<JobState>,
    pending_oauth: Mutex<BTreeMap<String, String>>,
}

/// Retrato do job para a interface.
#[derive(Debug, Clone, Serialize)]
pub struct JobSnapshot {
    pub phase: String,
    pub operation: Option<String>,
    pub message: Option<String>,
    pub updated_at_ms: i64,
}

/// Estado da instalação e da configuração para a tela do agente.
#[derive(Debug, Clone, Serialize)]
pub struct AgentStatus {
    pub phase: String,
    pub operation: Option<String>,
    pub message: Option<String>,
    pub updated_at_ms: i64,
    pub harness_url: String,
    pub harness_installed: bool,
    pub harness_running: bool,
    pub configured: bool,
    pub mcp_installed: bool,
    pub mcp_configured: bool,
    pub authenticated: bool,
}

impl AgentManager {
    fn snapshot(&self) -> JobSnapshot {
        let job = self
            .job
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        JobSnapshot {
            phase: job.phase.as_str().to_string(),
            operation: job.operation.map(|item| item.as_str().to_string()),
            message: job.message.clone(),
            updated_at_ms: job.updated_at_ms,
        }
    }

    fn begin(&self, operation: JobOperation) -> Result<(), AgentError> {
        let mut job = self
            .job
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if job.phase == JobPhase::Working {
            return Err(AgentError::busy());
        }
        *job = JobState {
            phase: JobPhase::Working,
            operation: Some(operation),
            message: None,
            updated_at_ms: now_ms(),
        };
        Ok(())
    }

    fn finish(&self, result: Result<String, AgentError>) {
        let mut job = self
            .job
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        job.phase = match result {
            Ok(message) => {
                job.message = Some(message);
                JobPhase::Idle
            }
            Err(error) => {
                job.message = Some(error.message);
                JobPhase::Error
            }
        };
        job.operation = None;
        job.updated_at_ms = now_ms();
    }
}

/// Estado atual para a tela. `root` é opcional e só restringe a checagem do
/// MCP; a instalação do agente é do servidor, não de uma pasta selecionada.
pub fn status(state: &AppState, root: Option<&str>) -> AgentStatus {
    let job = state.agent.snapshot();
    let harness_installed = harness_binary(&state.config).is_some();
    let configured_url = configured_harness_url(state);
    let running_url = running_harness_url(state);
    let harness_running = running_url.is_some();
    let configured = running_url
        .as_deref()
        .is_some_and(|url| configured_url.as_deref() == Some(url));
    let mcp_configured = mcp_configured(&state.config);
    let mcp_installed = mcp_installed_for_root(state, root);
    let authenticated = harness_running && !harness_credentials(state).is_empty();

    AgentStatus {
        phase: job.phase,
        operation: job.operation,
        message: job.message,
        updated_at_ms: job.updated_at_ms,
        harness_url: running_url.unwrap_or_else(|| HARNESS_URL.to_string()),
        harness_installed,
        harness_running,
        configured,
        mcp_installed,
        mcp_configured,
        authenticated,
    }
}

/// Marca o começo da instalação do harness e dispara o trabalho em background.
pub fn start_harness_install(state: &AppState) -> Result<JobSnapshot, AgentError> {
    state.agent.begin(JobOperation::Harness)?;
    let worker = state.clone();
    let finisher = state.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || run_harness_install(&worker)).await;
        let outcome = match result {
            Ok(result) => result,
            Err(_) => Err(AgentError::internal("a instalação foi interrompida")),
        };
        finisher.agent.finish(outcome);
    });
    Ok(state.agent.snapshot())
}

/// Marca o começo da instalação do MCP e dispara o trabalho em background.
pub fn start_mcp_install(state: &AppState, root: String) -> Result<JobSnapshot, AgentError> {
    if !state.roots_snapshot().iter().any(|item| item.name == root) {
        return Err(AgentError::invalid("a raiz informada não existe"));
    }
    state.agent.begin(JobOperation::Mcp)?;
    let worker = state.clone();
    let finisher = state.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || run_mcp_install(&worker, &root)).await;
        let outcome = match result {
            Ok(result) => result,
            Err(_) => Err(AgentError::internal("a instalação foi interrompida")),
        };
        finisher.agent.finish(outcome);
    });
    Ok(state.agent.snapshot())
}

/// Instala (se preciso), inicia e conecta o harness já com o MCP do Cais
/// integrado, usando todas as pastas permitidas na instalação do servidor.
pub fn run_harness_install(state: &AppState) -> Result<String, AgentError> {
    let runtime = state.runtime_config();
    let root_names: Vec<String> = runtime.roots.iter().map(|root| root.name.clone()).collect();
    if root_names.is_empty() {
        return Err(AgentError::invalid(
            "adicione pelo menos uma pasta permitida antes de iniciar o agente",
        ));
    }

    let binary = ensure_harness(&state.config)?;
    let executable = env::current_exe().map_err(|_| {
        AgentError::internal("não foi possível descobrir o caminho do binário do Cais")
    })?;
    let token_path = write_agent_token(state, &runtime, &root_names)?;
    write_mcp_config(&state.config, &executable, &token_path)?;

    if let Some(url) = running_harness_url(state)
        && (url != HARNESS_URL || !pid_is_opencode(&state.config))
    {
        save_configured(state, &url)?;
        return Ok(
            "O harness já estava rodando e foi conectado com o MCP do Cais configurado."
                .to_string(),
        );
    }
    if pid_is_opencode(&state.config) {
        stop_harness(&state.config)?;
        wait_offline(&state.config, OFFLINE_WAIT);
    }

    let mut child = spawn_harness(&state.config, &binary)?;
    if wait_health(&state.config, START_WAIT).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        let _ = remove_pid(&state.config);
        let detail = log_tail(&state.config, 4);
        return Err(AgentError::new(
            "harness_nao_iniciou",
            format!("o harness não respondeu em {HARNESS_URL}.{detail}"),
        ));
    }

    save_configured(state, HARNESS_URL)?;
    let version = version_of(&binary);
    Ok(match version {
        Some(version) => {
            format!("Harness {version} instalado e conectado com o MCP do Cais integrado.")
        }
        None => "Harness instalado e conectado com o MCP do Cais integrado.".to_string(),
    })
}

/// Cria o token escopado, escreve a configuração do harness e reinicia se o
/// processo tiver sido iniciado por nós.
pub fn run_mcp_install(state: &AppState, root: &str) -> Result<String, AgentError> {
    let runtime = state.runtime_config();
    if !runtime.roots.iter().any(|item| item.name == root) {
        return Err(AgentError::invalid("a raiz informada não existe"));
    }
    let Some(binary) = harness_binary(&state.config) else {
        return Err(AgentError::new(
            "harness_ausente",
            "instale o harness antes de configurar o MCP",
        ));
    };

    let token_path = write_agent_token(state, &runtime, &[root.to_string()])?;
    let executable = env::current_exe().map_err(|_| {
        AgentError::internal("não foi possível descobrir o caminho do binário do Cais")
    })?;
    write_mcp_config(&state.config, &executable, &token_path)?;

    let running = running_harness_url(state);
    let Some(running) = running else {
        return Ok("MCP instalado. O harness vai carregar a configuração ao abrir.".to_string());
    };
    if running != HARNESS_URL {
        return Ok("MCP instalado. Reinicie o harness para aplicar.".to_string());
    }

    if !pid_is_opencode(&state.config) {
        return Ok("MCP instalado. Reinicie o harness para aplicar.".to_string());
    }

    stop_harness(&state.config)?;
    wait_offline(&state.config, OFFLINE_WAIT);
    let _child = spawn_harness(&state.config, &binary)?;
    wait_health(&state.config, START_WAIT).map_err(|_| {
        AgentError::new(
            "harness_nao_iniciou",
            format!(
                "o MCP foi configurado, mas o harness não voltou em {HARNESS_URL}.{}",
                log_tail(&state.config, 4)
            ),
        )
    })?;

    Ok("MCP instalado e aplicado no harness.".to_string())
}

fn save_configured(state: &AppState, url: &str) -> Result<(), AgentError> {
    db::set_chat_settings(&state.db(), url, None, now_ms())
        .map_err(|_| AgentError::internal("não foi possível salvar a conexão do harness"))
}

fn configured_harness_url(state: &AppState) -> Option<String> {
    db::get_chat_settings(&state.db())
        .ok()
        .flatten()
        .map(|settings| settings.harness_url)
        .filter(|url| !url.is_empty())
}

/// URL que está respondendo agora: a configurada tem prioridade e a padrão
/// cobre o primeiro uso. A tela não pede URL; isso só mantém compatibilidade
/// com um harness já conectado em outra porta.
fn running_harness_url(state: &AppState) -> Option<String> {
    let password = chat::read_harness_password(&state.config);
    if let Some(url) = configured_harness_url(state)
        && chat::test_connection(&url, password.as_deref()).is_ok()
    {
        return Some(url);
    }
    chat::test_connection(HARNESS_URL, password.as_deref())
        .is_ok()
        .then(|| HARNESS_URL.to_string())
}

fn mcp_configured(config: &Config) -> bool {
    let path = harness_config_path(config);
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let Ok(value) = parse_jsonc(&raw) else {
        return false;
    };
    value.get("mcp").is_some_and(|mcp| {
        mcp.get("servers")
            .and_then(|servers| servers.get(MCP_SERVER_NAME))
            .or_else(|| mcp.get(MCP_SERVER_NAME))
            .is_some()
    })
}

fn mcp_installed_for_root(state: &AppState, root: Option<&str>) -> bool {
    if !token_path(&state.config).is_file() {
        return false;
    }
    let Ok(tokens) = db::list_mcp_tokens(&state.db()) else {
        return false;
    };
    let now = db::now_ms();
    tokens.into_iter().any(|token| {
        mcp::token_active(&token, now)
            && token.name.starts_with(TOKEN_NAME)
            && root.is_none_or(|root| token.roots.iter().any(|item| item == root))
    })
}

/// Estado de login do harness, sem expor segredos.
#[derive(Debug, Clone, Serialize)]
pub struct AgentAuthState {
    pub authenticated: bool,
    pub credentials: Vec<String>,
    pub methods: Value,
}

/// URL e instruções de um login OAuth iniciado no harness.
#[derive(Debug, Clone, Serialize)]
pub struct OAuthAuthorization {
    pub url: String,
    pub method: String,
    pub instructions: String,
}

fn allowed_oauth_methods(provider: &str) -> &'static [(&'static str, &'static str)] {
    match provider {
        "opencode" => &[("device", "Entrar com OpenCode")],
        "openai" => &[("chatgpt-headless", "Entrar com ChatGPT")],
        _ => &[],
    }
}

fn with_auth(request: ureq::Request, password: Option<&str>) -> ureq::Request {
    match password {
        Some(password) => request.set("Authorization", &chat::basic_auth_header(password)),
        None => request,
    }
}

fn harness_password(state: &AppState) -> Option<String> {
    chat::read_harness_password(&state.config)
}

fn credentials_for(url: &str, password: Option<&str>) -> Vec<String> {
    let response = match with_auth(
        auth_agent(AUTH_AGENT_TIMEOUT).get(&format!("{url}/api/credential")),
        password,
    )
    .call()
    {
        Ok(response) => response,
        Err(_) => return Vec::new(),
    };
    let Ok(value) = limited_json_agent(response, MAX_AUTH_JSON_BYTES) else {
        return Vec::new();
    };
    let mut providers = Vec::new();
    if let Some(items) = value.get("data").and_then(Value::as_array) {
        for item in items {
            if item.get("active").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let Some(provider) = item.get("integrationID").and_then(Value::as_str) else {
                continue;
            };
            if chat::ALLOWED_PROVIDERS.contains(&provider)
                && !providers.iter().any(|p| p == provider)
            {
                providers.push(provider.to_string());
            }
        }
    }
    providers
}

fn harness_credentials(state: &AppState) -> Vec<String> {
    let Ok(url) = active_harness_url(state) else {
        return Vec::new();
    };
    let password = harness_password(state);
    credentials_for(&url, password.as_deref())
}

fn active_harness_url(state: &AppState) -> Result<String, AgentError> {
    let url = running_harness_url(state).unwrap_or_else(|| HARNESS_URL.to_string());
    crate::chat::normalize_harness_url(&url)
        .map_err(|_| AgentError::new("harness_fora", "a URL do agente configurada não é válida"))
}

fn auth_agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(timeout)
        .timeout_connect(Duration::from_secs(5))
        .redirects(0)
        .build()
}

fn limited_json_agent(response: ureq::Response, limit: u64) -> Result<Value, AgentError> {
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| AgentError::new("harness_resposta", "resposta ilegível do agente"))?;
    if bytes.len() as u64 > limit {
        return Err(AgentError::new(
            "harness_resposta",
            "a resposta do agente excedeu o limite",
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| AgentError::new("harness_resposta", "JSON inválido do agente"))
}

fn harness_error_message(response: ureq::Response) -> String {
    let status = response.status();
    let detail = limited_json_agent(response, 64 * 1024)
        .ok()
        .and_then(|value| {
            let message = value
                .pointer("/error/data/message")
                .or_else(|| value.pointer("/error/message"))
                .or_else(|| value.get("message"))
                .or_else(|| value.pointer("/data/message"))
                .and_then(Value::as_str)
                .or_else(|| value.get("error").and_then(Value::as_str));
            message.map(|text| bounded(text, 240))
        })
        .filter(|text| !text.is_empty());
    match detail {
        Some(detail) => format!("o agente recusou a operação (HTTP {status}): {detail}"),
        None => format!("o agente recusou a operação (HTTP {status})"),
    }
}

fn map_auth_transport(error: ureq::Error) -> AgentError {
    match error {
        ureq::Error::Status(_, response) => {
            let message = harness_error_message(response);
            let code = if message.contains("HTTP 400") {
                "auth_recusado"
            } else {
                "harness_auth"
            };
            AgentError::new(code, message)
        }
        ureq::Error::Transport(_) => AgentError::new(
            "harness_fora",
            "o agente não respondeu; verifique se ele está em execução",
        ),
    }
}

fn validate_provider_id(raw: &str) -> Result<String, AgentError> {
    let provider = raw.trim();
    if provider.is_empty()
        || provider.len() > MAX_PROVIDER_ID_CHARS
        || !provider
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err(AgentError::new(
            "parametros_invalidos",
            "o identificador do provedor é inválido",
        ));
    }
    if !chat::ALLOWED_PROVIDERS.contains(&provider) {
        return Err(AgentError::new(
            "parametros_invalidos",
            "este provedor não é suportado; use OpenCode, ChatGPT ou Claude",
        ));
    }
    Ok(provider.to_string())
}

fn validate_auth_inputs(
    inputs: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, Value>, AgentError> {
    if inputs.len() > MAX_AUTH_INPUTS {
        return Err(AgentError::new(
            "parametros_invalidos",
            "há campos demais no login do agente",
        ));
    }
    let mut output = BTreeMap::new();
    for (key, value) in inputs {
        if key.is_empty()
            || key.len() > 80
            || !key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            return Err(AgentError::new(
                "parametros_invalidos",
                "campo inválido no login do agente",
            ));
        }
        if value.chars().count() > MAX_AUTH_VALUE_CHARS {
            return Err(AgentError::new(
                "parametros_invalidos",
                "valor longo demais no login do agente",
            ));
        }
        output.insert(key.clone(), Value::String(value.clone()));
    }
    Ok(output)
}

fn oauth_method_for(
    provider: &str,
    method: u32,
) -> Result<(&'static str, &'static str), AgentError> {
    let index = method
        .checked_sub(1)
        .and_then(|value| usize::try_from(value).ok())
        .ok_or_else(|| AgentError::new("parametros_invalidos", "método de login inválido"))?;
    allowed_oauth_methods(provider)
        .get(index)
        .copied()
        .ok_or_else(|| AgentError::new("parametros_invalidos", "método de login inválido"))
}

/// Lista os métodos de login dos três provedores suportados e quais já têm credencial.
pub fn auth_state(state: &AppState) -> Result<AgentAuthState, AgentError> {
    let url = active_harness_url(state)?;
    let password = harness_password(state);
    let mut methods = Map::new();
    for provider in chat::ALLOWED_PROVIDERS {
        let mut value = Value::Null;
        let mut last_error = None;
        for attempt in 0..8 {
            match with_auth(
                auth_agent(AUTH_AGENT_TIMEOUT).get(&format!("{url}/api/integration/{provider}")),
                password.as_deref(),
            )
            .call()
            {
                Ok(response) => match limited_json_agent(response, MAX_AUTH_JSON_BYTES) {
                    Ok(parsed) => {
                        value = parsed;
                        last_error = None;
                        break;
                    }
                    Err(error) => last_error = Some(error),
                },
                Err(_) => {
                    // O catálogo de integrações do v2 pode carregar logo após o /api/info.
                    if attempt < 7 {
                        thread::sleep(Duration::from_millis(250));
                        continue;
                    }
                    return Err(AgentError::new(
                        "harness_fora",
                        "o agente não respondeu; verifique se ele está em execução",
                    ));
                }
            }
        }
        if let Some(error) = last_error {
            return Err(error);
        }
        let integration = value.get("data").cloned().unwrap_or(Value::Null);
        let raw_methods = integration
            .get("methods")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut entries = Vec::new();
        if raw_methods
            .iter()
            .any(|method| method.get("type").and_then(Value::as_str) == Some("key"))
        {
            entries.push(json!({
                "type": "api",
                "label": "Chave de API",
                "prompts": [],
            }));
        }
        for (method_id, label) in allowed_oauth_methods(provider) {
            let available = raw_methods.iter().any(|method| {
                method.get("type").and_then(Value::as_str) == Some("oauth")
                    && method.get("id").and_then(Value::as_str) == Some(*method_id)
            }) || integration.get("id").and_then(Value::as_str) == Some(provider);
            if available {
                entries.push(json!({
                    "type": "oauth",
                    "label": label,
                    "prompts": [],
                }));
            }
        }
        methods.insert(provider.to_string(), Value::Array(entries));
    }
    let credentials = credentials_for(&url, password.as_deref());
    Ok(AgentAuthState {
        authenticated: !credentials.is_empty(),
        credentials,
        methods: Value::Object(methods),
    })
}

/// Salva uma chave de API no provedor escolhido e o torna o provedor padrão do chat.
pub fn set_api_key(
    state: &AppState,
    provider: &str,
    api_key: &str,
    metadata: &BTreeMap<String, String>,
) -> Result<(), AgentError> {
    let provider = validate_provider_id(provider)?;
    let key = api_key.trim();
    if key.is_empty() {
        return Err(AgentError::new(
            "parametros_invalidos",
            "informe a chave de API do provedor",
        ));
    }
    if key.chars().count() > MAX_API_KEY_CHARS {
        return Err(AgentError::new(
            "parametros_invalidos",
            "a chave de API é longa demais",
        ));
    }
    let inputs = validate_auth_inputs(metadata)?;
    let url = active_harness_url(state)?;
    let password = harness_password(state);
    let mut body = json!({ "key": key });
    if !inputs.is_empty() {
        body["answer"] = Value::Object(inputs.into_iter().collect());
    }
    with_auth(
        auth_agent(AUTH_AGENT_TIMEOUT)
            .post(&format!("{url}/api/integration/{provider}/connect/key")),
        password.as_deref(),
    )
    .send_json(body)
    .map_err(map_auth_transport)?;
    {
        let connection = state.db();
        let _ = db::update_chat_error(&connection, None, now_ms());
        let _ = db::set_agent_provider(&connection, &provider);
    }
    Ok(())
}

/// Inicia um fluxo OAuth no harness e devolve o link/instruções para o usuário.
pub fn start_oauth(
    state: &AppState,
    provider: &str,
    method: u32,
    inputs: &BTreeMap<String, String>,
) -> Result<Option<OAuthAuthorization>, AgentError> {
    let provider = validate_provider_id(provider)?;
    let (method_id, _) = oauth_method_for(&provider, method)?;
    let inputs = validate_auth_inputs(inputs)?;
    let url = active_harness_url(state)?;
    let password = harness_password(state);
    let mut body = json!({ "methodID": method_id });
    if !inputs.is_empty() {
        body["answer"] = Value::Object(inputs.into_iter().collect());
    }
    let response = with_auth(
        auth_agent(AUTH_AUTHORIZE_TIMEOUT)
            .post(&format!("{url}/api/integration/{provider}/connect/oauth")),
        password.as_deref(),
    )
    .send_json(body)
    .map_err(map_auth_transport)?;
    let value = limited_json_agent(response, MAX_AUTH_JSON_BYTES)?;
    let Some(data) = value.get("data") else {
        return Ok(None);
    };
    if data.is_null() {
        return Ok(None);
    }
    let attempt_id = data
        .get("attemptID")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| AgentError::new("harness_resposta", "o agente não iniciou o login OAuth"))?;
    let link = data
        .get("url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| value.starts_with("https://") || value.starts_with("http://"))
        .ok_or_else(|| {
            AgentError::new("harness_resposta", "o agente não devolveu um link de login")
        })?;
    let mode = data
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .to_string();
    let raw_instructions = data
        .get("instructions")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let instructions = if let Some(code) = raw_instructions.strip_prefix("Enter code:") {
        format!("Informe o código {} no site.", code.trim())
    } else {
        bounded(raw_instructions, 500)
    };
    state
        .agent
        .pending_oauth
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            format!("{provider}:{method}"),
            format!("{attempt_id}:{mode}"),
        );
    Ok(Some(OAuthAuthorization {
        url: link,
        method: mode,
        instructions,
    }))
}

/// Conclui um login OAuth; em métodos automáticos espera o usuário autorizar.
pub fn finish_oauth(
    state: &AppState,
    provider: &str,
    method: u32,
    code: Option<&str>,
) -> Result<(), AgentError> {
    let provider = validate_provider_id(provider)?;
    let code = code.map(str::trim).filter(|value| !value.is_empty());
    if code.is_some_and(|value| value.chars().count() > 4_096) {
        return Err(AgentError::new(
            "parametros_invalidos",
            "o código de autorização é longo demais",
        ));
    }
    let key = format!("{provider}:{method}");
    let pending = state
        .agent
        .pending_oauth
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&key)
        .cloned()
        .ok_or_else(|| {
            AgentError::new(
                "parametros_invalidos",
                "inicie o login do provedor novamente",
            )
        })?;
    let (attempt_id, mode) = pending
        .split_once(':')
        .ok_or_else(|| AgentError::new("parametros_invalidos", "tentativa de login inválida"))?;
    let url = active_harness_url(state)?;
    let password = harness_password(state);

    if let Some(code) = code {
        with_auth(
            auth_agent(AUTH_CALLBACK_TIMEOUT).post(&format!(
                "{url}/api/integration/{provider}/connect/oauth/{attempt_id}/complete"
            )),
            password.as_deref(),
        )
        .send_json(json!({ "code": code }))
        .map_err(map_auth_transport)?;
    }

    let deadline = Instant::now() + Duration::from_secs(if mode == "auto" { 20 } else { 5 });
    loop {
        let response = with_auth(
            auth_agent(AUTH_AGENT_TIMEOUT).get(&format!(
                "{url}/api/integration/{provider}/connect/oauth/{attempt_id}"
            )),
            password.as_deref(),
        )
        .call()
        .map_err(map_auth_transport)?;
        let value = limited_json_agent(response, MAX_AUTH_JSON_BYTES)?;
        let data = value.get("data").cloned().unwrap_or(Value::Null);
        let status = data
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match status {
            "complete" => break,
            "failed" => {
                state
                    .agent
                    .pending_oauth
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&key);
                let detail = data
                    .get("message")
                    .and_then(Value::as_str)
                    .map(|text| bounded(text, 240))
                    .unwrap_or_else(|| "o provedor recusou o login".to_string());
                return Err(AgentError::new("harness_auth", detail));
            }
            "expired" => {
                state
                    .agent
                    .pending_oauth
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&key);
                return Err(AgentError::new(
                    "auth_recusado",
                    "o login expirou; inicie novamente",
                ));
            }
            _ => {
                if Instant::now() >= deadline {
                    return Err(AgentError::new(
                        "aguardando_login",
                        "a autorização ainda não foi concluída; conclua no navegador e tente novamente",
                    ));
                }
                thread::sleep(Duration::from_millis(400));
            }
        }
    }

    state
        .agent
        .pending_oauth
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key);
    {
        let connection = state.db();
        let _ = db::update_chat_error(&connection, None, now_ms());
        let _ = db::set_agent_provider(&connection, &provider);
    }
    Ok(())
}

fn write_agent_token(
    state: &AppState,
    config: &Config,
    roots: &[String],
) -> Result<PathBuf, AgentError> {
    if roots.is_empty() {
        return Err(AgentError::invalid(
            "adicione pelo menos uma pasta permitida antes de iniciar o agente",
        ));
    }
    let now = db::now_ms();
    let connection = state.db();
    let tokens = db::list_mcp_tokens(&connection)
        .map_err(|_| AgentError::internal("falha ao ler tokens"))?;
    for token in tokens {
        if token.name.starts_with(TOKEN_NAME) && token.revoked_at_ms.is_none() {
            let _ = db::revoke_mcp_token(&connection, &token.id, now);
        }
    }

    let created = mcp::create_token(
        &connection,
        config,
        NewTokenRequest {
            name: TOKEN_NAME.to_string(),
            roots: roots.to_vec(),
            operations: vec!["read".to_string(), "write".to_string()],
            denied_globs: Vec::new(),
            expires_hours: mcp::MAX_TOKEN_HOURS,
            max_bytes: state.config.max_text_file_bytes.max(1024),
            rate_per_minute: 240,
        },
        now,
    )
    .map_err(|error| AgentError::new("token", error.message))?;
    drop(connection);

    let directory = data_dir(&state.config).join(TOKEN_DIR);
    ensure_private_directory(&directory)
        .map_err(|_| AgentError::internal("não foi possível criar a pasta do token"))?;
    let path = token_path(&state.config);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&path)
        .map_err(|_| AgentError::internal("não foi possível gravar o token do agente"))?;
    file.write_all(created.plaintext.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .map_err(|_| AgentError::internal("não foi possível gravar o token do agente"))?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
        .map_err(|_| AgentError::internal("não foi possível proteger o arquivo do token"))?;
    Ok(path)
}

fn write_mcp_config(
    config: &Config,
    executable: &Path,
    token_path: &Path,
) -> Result<PathBuf, AgentError> {
    let path = harness_config_path(config);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|_| AgentError::internal("não foi possível criar a pasta de configuração"))?;
    }
    let existing = fs::read_to_string(&path).ok();
    let command = vec![
        executable.to_string_lossy().to_string(),
        "mcp".to_string(),
        "--token-file".to_string(),
        token_path.to_string_lossy().to_string(),
    ];
    let merged = merge_mcp_config(existing.as_deref(), &command)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&path)
        .map_err(|_| AgentError::internal("não foi possível gravar a configuração do harness"))?;
    file.write_all(merged.as_bytes())
        .map_err(|_| AgentError::internal("não foi possível gravar a configuração do harness"))?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
        .map_err(|_| AgentError::internal("não foi possível proteger a configuração"))?;
    Ok(path)
}

fn merge_mcp_config(existing: Option<&str>, command: &[String]) -> Result<String, AgentError> {
    let mut root = match existing {
        Some(raw) if !raw.trim().is_empty() => parse_jsonc(raw)?,
        _ => json!({ "$schema": "https://opencode.ai/config.json" }),
    };
    let object = root.as_object_mut().ok_or_else(|| {
        AgentError::new("config_invalida", "a configuração do harness não é JSON")
    })?;
    object
        .entry("$schema")
        .or_insert_with(|| Value::String("https://opencode.ai/config.json".to_string()));

    let mut servers = Map::new();
    if let Some(mcp) = object.get("mcp") {
        let mcp = mcp
            .as_object()
            .ok_or_else(|| AgentError::new("config_invalida", "a seção mcp não é um objeto"))?;
        if let Some(existing) = mcp.get("servers").and_then(Value::as_object) {
            for (name, server) in existing {
                servers.insert(name.clone(), server.clone());
            }
        }
        // Converte a forma legada (mcp.<nome>) para mcp.servers.<nome>.
        for (name, server) in mcp {
            if name != "servers" && server.is_object() {
                servers.insert(name.clone(), server.clone());
            }
        }
    }
    servers.insert(
        MCP_SERVER_NAME.to_string(),
        json!({
            "type": "local",
            "command": command,
        }),
    );
    object.insert(
        "mcp".to_string(),
        json!({ "servers": Value::Object(servers) }),
    );

    let mut output = serde_json::to_string_pretty(&root)
        .map_err(|_| AgentError::internal("não foi possível montar a configuração"))?;
    output.push('\n');
    Ok(output)
}

fn parse_jsonc(raw: &str) -> Result<Value, AgentError> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    serde_json::from_str(&strip_jsonc(raw)).map_err(|_| {
        AgentError::new(
            "config_invalida",
            "a configuração existente do harness não é JSON válido",
        )
    })
}

/// Remove comentários e vírgulas finais de um JSONC, preservando strings.
fn strip_jsonc(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut without_comments = Vec::with_capacity(bytes.len());
    let mut index = 0;
    let mut in_string = false;
    let mut escaped = false;

    while index < bytes.len() {
        let byte = bytes[index];
        if in_string {
            without_comments.push(byte);
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if byte == b'"' {
            in_string = true;
            without_comments.push(byte);
            index += 1;
            continue;
        }
        if byte == b'/' && index + 1 < bytes.len() {
            if bytes[index + 1] == b'/' {
                index += 2;
                while index < bytes.len() && bytes[index] != b'\n' {
                    index += 1;
                }
                continue;
            }
            if bytes[index + 1] == b'*' {
                index += 2;
                while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/')
                {
                    index += 1;
                }
                index = (index + 2).min(bytes.len());
                continue;
            }
        }
        without_comments.push(byte);
        index += 1;
    }

    let mut output = Vec::with_capacity(without_comments.len());
    let mut index = 0;
    let mut in_string = false;
    let mut escaped = false;
    while index < without_comments.len() {
        let byte = without_comments[index];
        if in_string {
            output.push(byte);
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            index += 1;
            continue;
        }
        if byte == b'"' {
            in_string = true;
            output.push(byte);
            index += 1;
            continue;
        }
        if byte == b',' {
            let mut next = index + 1;
            while next < without_comments.len() && without_comments[next].is_ascii_whitespace() {
                next += 1;
            }
            if next < without_comments.len() && matches!(without_comments[next], b'}' | b']') {
                index += 1;
                continue;
            }
        }
        output.push(byte);
        index += 1;
    }

    String::from_utf8(output).unwrap_or_default()
}

fn ensure_harness(config: &Config) -> Result<PathBuf, AgentError> {
    if let Some(binary) = harness_binary(config)
        && version_of(&binary).is_some_and(|version| is_v2_version(&version))
    {
        return Ok(binary);
    }
    download_harness(config)?;
    harness_binary(config).ok_or_else(|| {
        AgentError::new(
            "harness_instalacao",
            "o harness foi baixado, mas o binário não foi encontrado",
        )
    })
}

fn harness_binary(config: &Config) -> Option<PathBuf> {
    let mut candidates = vec![data_dir(config).join(BINARY_DIR).join(BINARY_NAME)];
    if let Some(path) = env::var_os("PATH") {
        candidates.extend(env::split_paths(&path).map(|directory| directory.join(BINARY_NAME)));
    }
    candidates.push(PathBuf::from("/usr/local/bin/opencode"));
    candidates.push(PathBuf::from("/usr/bin/opencode"));
    candidates.into_iter().find(|path| is_executable(path))
}

fn is_executable(path: &Path) -> bool {
    path.is_file()
        && path
            .metadata()
            .map(|metadata| metadata.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
}

fn download_harness(config: &Config) -> Result<String, AgentError> {
    let version = latest_v2_version()?;
    let package = harness_package_name()?;
    let metadata_url = format!("{NPM_PACKAGE_BASE}{package}/{version}");
    let agent = download_agent(Duration::from_secs(30));
    let response = agent.get(&metadata_url).call().map_err(|_| {
        AgentError::new(
            "harness_rede",
            "não foi possível consultar o pacote do harness (rede)",
        )
    })?;
    let metadata = limited_json_agent(response, MAX_METADATA_BYTES)
        .map_err(|_| AgentError::new("harness_rede", "metadados do harness inválidos"))?;
    let tarball = metadata
        .pointer("/dist/tarball")
        .and_then(Value::as_str)
        .filter(|url| allowed_download_url(url))
        .ok_or_else(|| AgentError::new("harness_rede", "o pacote do harness não tem download"))?
        .to_string();

    let directory = data_dir(config).join(INSTALL_DIR);
    let temporary = directory.join(format!("tmp-{}-{}", std::process::id(), now_ms()));
    ensure_private_directory(&temporary)
        .map_err(|_| AgentError::internal("não foi possível criar a pasta de instalação"))?;

    let archive = temporary.join("opencode.tgz");
    download_file(&tarball, &archive)?;
    extract_archive(&archive, &temporary)?;

    let source = temporary.join("package").join("bin").join(BINARY_NAME);
    if !source.is_file() {
        let _ = fs::remove_dir_all(&temporary);
        return Err(AgentError::new(
            "harness_instalacao",
            "o pacote baixado não trouxe o binário do harness",
        ));
    }

    let binary_directory = data_dir(config).join(BINARY_DIR);
    ensure_private_directory(&binary_directory)
        .map_err(|_| AgentError::internal("não foi possível criar a pasta do binário"))?;
    let destination = binary_directory.join(BINARY_NAME);
    let _ = fs::remove_file(&destination);
    fs::rename(&source, &destination)
        .map_err(|_| AgentError::internal("não foi possível mover o binário do harness"))?;
    fs::set_permissions(&destination, fs::Permissions::from_mode(0o755))
        .map_err(|_| AgentError::internal("não foi possível liberar o binário do harness"))?;
    let _ = fs::remove_dir_all(&temporary);
    Ok(version)
}

fn latest_v2_version() -> Result<String, AgentError> {
    let agent = download_agent(Duration::from_secs(20));
    let response = agent.get(NPM_LATEST).call().map_err(|_| {
        AgentError::new(
            "harness_rede",
            "não foi possível consultar a versão do harness (rede)",
        )
    })?;
    let mut raw = String::new();
    response
        .into_reader()
        .take(MAX_METADATA_BYTES)
        .read_to_string(&mut raw)
        .map_err(|_| AgentError::new("harness_rede", "falha ao ler a versão do harness"))?;
    let value: Value = serde_json::from_str(&raw).map_err(|_| {
        AgentError::new(
            "harness_rede",
            "a resposta de versão do harness não é JSON válido",
        )
    })?;
    value
        .get("version")
        .and_then(Value::as_str)
        .filter(|version| is_v2_version(version))
        .map(str::to_string)
        .ok_or_else(|| {
            AgentError::new(
                "harness_rede",
                "nenhuma versão v2 compatível do harness foi encontrada",
            )
        })
}

fn is_v2_version(version: &str) -> bool {
    version.starts_with("2.")
        && version.len() <= 24
        && version
            .chars()
            .all(|value| value.is_ascii_digit() || value == '.')
        && version.split('.').count() == 3
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.parse::<u32>().is_ok())
}

fn harness_package_name() -> Result<String, AgentError> {
    if std::env::consts::OS != "linux" {
        return Err(AgentError::new(
            "harness_plataforma",
            "a instalação automática do harness só está disponível em Linux",
        ));
    }
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => {
            return Err(AgentError::new(
                "harness_plataforma",
                format!("arquitetura não suportada pelo harness: {other}"),
            ));
        }
    };
    let mut package = format!("@opencode/cli-linux-{architecture}");
    if architecture == "x64" && !cpu_has_avx2() {
        package.push_str("-baseline");
    }
    if Path::new("/etc/alpine-release").exists() {
        package.push_str("-musl");
    }
    Ok(package)
}

fn cpu_has_avx2() -> bool {
    fs::read_to_string("/proc/cpuinfo")
        .map(|raw| raw.split_whitespace().any(|token| token == "avx2"))
        .unwrap_or(true)
}

fn download_file(url: &str, destination: &Path) -> Result<(), AgentError> {
    let agent = download_agent(Duration::from_secs(600));
    let response = agent
        .get(url)
        .call()
        .map_err(|_| AgentError::new("harness_rede", "não foi possível baixar o harness (rede)"))?;
    if response.status() != 200 {
        return Err(AgentError::new(
            "harness_rede",
            format!("o download do harness respondeu HTTP {}", response.status()),
        ));
    }
    if !allowed_download_url(response.get_url()) {
        return Err(AgentError::new(
            "harness_rede",
            "o download do harness foi redirecionado para um endereço não permitido",
        ));
    }

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(destination)
        .map_err(|_| AgentError::internal("não foi possível criar o arquivo do harness"))?;
    let copied = io::copy(
        &mut response.into_reader().take(MAX_DOWNLOAD_BYTES + 1),
        &mut file,
    )
    .map_err(|_| AgentError::new("harness_rede", "falha ao baixar o harness"))?;
    if copied > MAX_DOWNLOAD_BYTES {
        let _ = fs::remove_file(destination);
        return Err(AgentError::new(
            "harness_rede",
            "o pacote do harness é grande demais",
        ));
    }
    Ok(())
}

fn allowed_download_url(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    url.scheme() == "https"
        && matches!(
            url.host_str(),
            Some("github.com")
                | Some("release-assets.githubusercontent.com")
                | Some("objects.githubusercontent.com")
                | Some("registry.npmjs.org")
        )
}

fn download_agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(timeout)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(60))
        .timeout_write(Duration::from_secs(10))
        .redirects(5)
        .build()
}

fn extract_archive(archive: &Path, directory: &Path) -> Result<(), AgentError> {
    let output = Command::new("tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|_| {
            AgentError::new(
                "harness_instalacao",
                "o comando tar não está disponível para extrair o harness",
            )
        })?;
    if output.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&output.stderr);
    Err(AgentError::new(
        "harness_instalacao",
        format!(
            "não foi possível extrair o harness: {}",
            bounded(&detail, 200)
        ),
    ))
}

fn spawn_harness(config: &Config, binary: &Path) -> Result<Child, AgentError> {
    let directory = data_dir(config);
    let log_path = directory.join(LOG_FILE);
    if fs::metadata(&log_path)
        .map(|metadata| metadata.len() > MAX_LOG_BYTES)
        .unwrap_or(false)
    {
        let _ = fs::remove_file(&log_path);
    }
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(&log_path)
        .map_err(|_| AgentError::internal("não foi possível abrir o log do harness"))?;
    let log_error = log
        .try_clone()
        .map_err(|_| AgentError::internal("não foi possível abrir o log do harness"))?;

    let password = chat::ensure_harness_password(config)
        .map_err(|error| AgentError::new("harness_instalacao", error.message))?;
    let mut command = Command::new(binary);
    command
        .arg("serve")
        .arg("--hostname")
        .arg(HARNESS_HOST)
        .arg("--port")
        .arg(HARNESS_PORT.to_string())
        .current_dir(&directory)
        .env("HOME", &directory)
        .env("XDG_CONFIG_HOME", directory.join(".config"))
        .env("XDG_DATA_HOME", directory.join(".local/share"))
        .env("XDG_STATE_HOME", directory.join(".local/state"))
        .env("XDG_CACHE_HOME", directory.join(".cache"))
        .env("OPENCODE_SERVER_PASSWORD", password)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_error));
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let child = command.spawn().map_err(|_| {
        AgentError::new(
            "harness_nao_iniciou",
            "não foi possível iniciar o processo do harness",
        )
    })?;
    if let Err(error) = write_pid(config, child.id()) {
        let mut child = child;
        let _ = child.kill();
        return Err(error);
    }
    Ok(child)
}

fn wait_health(config: &Config, timeout: Duration) -> Result<(), AgentError> {
    let start = Instant::now();
    loop {
        let password = chat::read_harness_password(config);
        if chat::test_connection(HARNESS_URL, password.as_deref()).is_ok()
            && catalog_ready(HARNESS_URL, password.as_deref())
        {
            return Ok(());
        }
        if start.elapsed() >= timeout {
            return Err(AgentError::new(
                "harness_nao_iniciou",
                "o harness não respondeu a tempo",
            ));
        }
        thread::sleep(Duration::from_millis(400));
    }
}

fn catalog_ready(url: &str, password: Option<&str>) -> bool {
    match with_auth(
        auth_agent(AUTH_AGENT_TIMEOUT).get(&format!("{url}/api/integration/opencode")),
        password,
    )
    .call()
    {
        Ok(response) => response.status() == 200,
        Err(_) => false,
    }
}

fn wait_offline(config: &Config, timeout: Duration) {
    let start = Instant::now();
    while start.elapsed() < timeout {
        let password = chat::read_harness_password(config);
        if chat::test_connection(HARNESS_URL, password.as_deref()).is_err() {
            return;
        }
        thread::sleep(Duration::from_millis(150));
    }
}

fn stop_harness(config: &Config) -> Result<(), AgentError> {
    let path = pid_path(config);
    let Some(pid) = read_pid(&path) else {
        return Ok(());
    };
    if !pid_is_opencode_pid(pid) {
        let _ = fs::remove_file(path);
        return Ok(());
    }
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
    let start = Instant::now();
    while start.elapsed() < STOP_WAIT {
        if !pid_alive(pid) {
            let _ = fs::remove_file(path);
            return Ok(());
        }
        thread::sleep(Duration::from_millis(150));
    }
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
    let _ = fs::remove_file(path);
    Ok(())
}

fn pid_is_opencode(config: &Config) -> bool {
    read_pid(&pid_path(config)).is_some_and(pid_is_opencode_pid)
}

fn pid_is_opencode_pid(pid: u32) -> bool {
    fs::read(format!("/proc/{pid}/cmdline"))
        .map(|raw| {
            let first = raw.split(|byte| *byte == 0).next().unwrap_or_default();
            let first = String::from_utf8_lossy(first);
            first.contains("opencode")
        })
        .unwrap_or(false)
}

fn pid_alive(pid: u32) -> bool {
    let alive = unsafe { libc::kill(pid as i32, 0) == 0 };
    alive || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

fn version_of(binary: &Path) -> Option<String> {
    let mut child = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait().ok()? {
            Some(status) if status.success() => {
                let mut output = String::new();
                child
                    .stdout
                    .take()?
                    .take(128)
                    .read_to_string(&mut output)
                    .ok()?;
                let output = output.trim();
                if output.is_empty() {
                    return None;
                }
                let last = output.split_whitespace().last().unwrap_or(output);
                let cleaned = last.trim_start_matches('v');
                return (!cleaned.is_empty()).then(|| cleaned.to_string());
            }
            Some(_) => return None,
            None if start.elapsed() > Duration::from_secs(10) => {
                let _ = child.kill();
                return None;
            }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn log_tail(config: &Config, lines: usize) -> String {
    let Ok(raw) = fs::read_to_string(data_dir(config).join(LOG_FILE)) else {
        return String::new();
    };
    let tail: Vec<&str> = raw.lines().rev().take(lines).collect();
    if tail.is_empty() {
        return String::new();
    }
    let text = tail.into_iter().rev().collect::<Vec<_>>().join(" ");
    format!(" Últimas linhas: {}.", bounded(&text, 400))
}

fn bounded(raw: &str, limit: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= limit {
        return trimmed.to_string();
    }
    let mut output: String = trimmed.chars().take(limit).collect();
    output.push('…');
    output
}

fn token_path(config: &Config) -> PathBuf {
    data_dir(config).join(TOKEN_DIR).join(TOKEN_FILE)
}

fn pid_path(config: &Config) -> PathBuf {
    data_dir(config).join(PID_FILE)
}

fn read_pid(path: &Path) -> Option<u32> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

fn write_pid(config: &Config, pid: u32) -> Result<(), AgentError> {
    let path = pid_path(config);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| AgentError::internal("não foi possível gravar o pid do harness"))?;
    writeln!(file, "{pid}")
        .map_err(|_| AgentError::internal("não foi possível gravar o pid do harness"))
}

fn remove_pid(config: &Config) -> io::Result<()> {
    match fs::remove_file(pid_path(config)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn ensure_private_directory(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

fn data_dir(config: &Config) -> PathBuf {
    let path = &config.data_dir;
    if path.is_absolute() {
        return path.clone();
    }
    env::current_dir()
        .map(|directory| directory.join(path))
        .unwrap_or_else(|_| path.clone())
}

fn harness_config_path(config: &Config) -> PathBuf {
    let directory = data_dir(config).join(".config").join("opencode");
    let json = directory.join("opencode.json");
    if json.is_file() {
        return json;
    }
    let jsonc = directory.join("opencode.jsonc");
    if jsonc.is_file() {
        return jsonc;
    }
    json
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_jsonc_removes_comments_and_trailing_commas() {
        let raw = r#"{
            // comentário
            "url": "https://exemplo.test/a//b",
            "lista": [1, 2,],
            /* bloco */
            "texto": "vírgula, dentro",
        }"#;
        let stripped = strip_jsonc(raw);
        let value: Value = serde_json::from_str(&stripped).expect("JSON válido");
        assert_eq!(value["url"], "https://exemplo.test/a//b");
        assert_eq!(value["texto"], "vírgula, dentro");
        assert_eq!(value["lista"].as_array().map(Vec::len), Some(2));
    }

    #[test]
    fn merge_mcp_config_preserves_existing_keys_and_adds_server() {
        let existing = r#"{
            "$schema": "https://opencode.ai/config.json",
            "theme": "cais",
            "mcp": { "outro": { "type": "local", "command": ["/bin/true"], "enabled": true } }
        }"#;
        let command = vec!["/usr/local/bin/cais".to_string(), "mcp".to_string()];
        let merged = merge_mcp_config(Some(existing), &command).expect("config");
        let value: Value = serde_json::from_str(&merged).expect("JSON");
        assert_eq!(value["theme"], "cais");
        assert_eq!(value["mcp"]["servers"]["outro"]["command"][0], "/bin/true");
        assert_eq!(value["mcp"]["servers"]["cais"]["type"], "local");
        assert_eq!(value["mcp"]["servers"]["cais"]["command"], json!(command));
    }

    #[test]
    fn merge_mcp_config_starts_from_schema_when_file_is_absent() {
        let merged =
            merge_mcp_config(None, &["/bin/cais".to_string(), "mcp".to_string()]).expect("config");
        let value: Value = serde_json::from_str(&merged).expect("JSON");
        assert_eq!(value["$schema"], "https://opencode.ai/config.json");
        assert!(value["mcp"]["servers"]["cais"].is_object());
    }

    #[test]
    fn version_validation_accepts_only_v2() {
        assert!(is_v2_version("2.6.7"));
        assert!(!is_v2_version("1.19.6"));
        assert!(!is_v2_version("2.6"));
        assert!(!is_v2_version("2.6.7/../x"));
    }

    #[test]
    #[ignore = "baixa o harness pela rede"]
    fn downloads_harness_binary() {
        let directory = tempfile::tempdir().expect("temporário");
        let config = Config {
            data_dir: directory.path().to_path_buf(),
            ..Config::default()
        };
        let version = download_harness(&config).expect("download");
        let binary = config.data_dir.join(BINARY_DIR).join(BINARY_NAME);
        assert!(binary.is_file());
        assert_eq!(version_of(&binary).as_deref(), Some(version.as_str()));
    }
}
