use std::{
    collections::HashSet,
    env,
    net::{IpAddr, SocketAddr},
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

/// Endereço padrão: só a máquina local enxerga a API.
pub const DEFAULT_BIND: &str = "127.0.0.1:8787";
/// Caminho de configuração usado em instalação por systemd.
pub const SYSTEM_CONFIG_FILE: &str = "/etc/cais/config.toml";
/// Alternativa local para desenvolvimento.
pub const LOCAL_CONFIG_FILE: &str = "cais.toml";
/// Maior valor aceito para o limite de leitura e edição de texto (64 MiB).
pub const MAX_TEXT_FILE_BYTES_LIMIT: u64 = 64 * 1024 * 1024;
/// Retenção padrão da lixeira em dias.
pub const DEFAULT_TRASH_RETENTION_DAYS: u32 = 30;
/// Maior retenção aceita para a lixeira (10 anos).
pub const MAX_TRASH_RETENTION_DAYS: u32 = 3650;
/// TTL padrão dos temporários de upload em horas.
pub const DEFAULT_UPLOAD_TEMP_TTL_HOURS: u32 = 24;
/// Retenção padrão das transferências entre aparelhos, em horas.
pub const DEFAULT_TRANSFER_RETENTION_HOURS: u32 = 72;
/// Limite padrão de upload (10 GiB).
pub const DEFAULT_MAX_UPLOAD_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// Maior limite de upload aceito (1 TiB).
pub const MAX_UPLOAD_BYTES_LIMIT: u64 = 1024 * 1024 * 1024 * 1024;
/// Tempo padrão de uma consulta de busca.
pub const DEFAULT_SEARCH_TIMEOUT_MS: u64 = 1500;
/// Maior tempo aceito para uma consulta de busca.
pub const MAX_SEARCH_TIMEOUT_MS: u64 = 30_000;
/// Resultados padrão por consulta de busca.
pub const DEFAULT_SEARCH_MAX_RESULTS: usize = 500;
/// Teto de resultados por consulta de busca.
pub const MAX_SEARCH_MAX_RESULTS: usize = 5_000;
/// Profundidade padrão da travessia de busca.
pub const DEFAULT_SEARCH_MAX_DEPTH: usize = 32;
/// Profundidade máxima aceita na travessia de busca.
pub const MAX_SEARCH_MAX_DEPTH: usize = 128;
/// Bytes lidos de cada arquivo na busca por conteúdo (256 KiB).
pub const DEFAULT_SEARCH_MAX_FILE_BYTES: u64 = 256 * 1024;
/// Menor teto por arquivo aceito na busca por conteúdo.
pub const MIN_SEARCH_MAX_FILE_BYTES: u64 = 4 * 1024;
/// Maior teto por arquivo aceito na busca por conteúdo (8 MiB).
pub const MAX_SEARCH_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// Trechos devolvidos por arquivo na busca por conteúdo.
pub const DEFAULT_SEARCH_MATCHES_PER_FILE: usize = 20;
/// Maior número de trechos por arquivo.
pub const MAX_SEARCH_MATCHES_PER_FILE: usize = 200;
/// Buscas simultâneas no processo.
pub const DEFAULT_SEARCH_MAX_CONCURRENT: usize = 2;
/// Teto aceito de buscas simultâneas no processo.
pub const MAX_SEARCH_MAX_CONCURRENT: usize = 32;
/// Buscas simultâneas por sessão.
pub const DEFAULT_SEARCH_MAX_CONCURRENT_PER_SESSION: usize = 1;
/// Teto aceito de buscas simultâneas por sessão.
pub const MAX_SEARCH_MAX_CONCURRENT_PER_SESSION: usize = 16;
/// Entradas lidas de um único diretório durante a busca.
pub const DEFAULT_SEARCH_MAX_DIR_ENTRIES: usize = 50_000;
/// Menor teto aceito de entradas por diretório.
pub const MIN_SEARCH_MAX_DIR_ENTRIES: usize = 1_000;
/// Maior teto aceito de entradas por diretório.
pub const MAX_SEARCH_MAX_DIR_ENTRIES: usize = 1_000_000;
/// Páginas de uma mesma busca, contando a primeira e as continuações.
pub const DEFAULT_SEARCH_MAX_PAGES: usize = 100;
/// Maior orçamento de páginas aceito por busca.
pub const MAX_SEARCH_MAX_PAGES: usize = 10_000;
/// Listagens simultâneas no processo. Os dois painéis carregam juntos, então o
/// padrão abre espaço para duas sessões ao mesmo tempo.
pub const DEFAULT_LIST_MAX_CONCURRENT: usize = 4;
/// Teto aceito de listagens simultâneas no processo.
pub const MAX_LIST_MAX_CONCURRENT: usize = 32;
/// Listagens simultâneas por sessão; os dois painéis podem carregar juntos.
pub const DEFAULT_LIST_MAX_CONCURRENT_PER_SESSION: usize = 2;
/// Teto aceito de listagens simultâneas por sessão.
pub const MAX_LIST_MAX_CONCURRENT_PER_SESSION: usize = 16;

/// Pastas ignoradas por padrão em qualquer busca.
pub fn default_search_ignored_dirs() -> Vec<String> {
    [
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        "target",
        "dist",
        "coverage",
        ".cache",
        ".next",
        "__pycache__",
        ".venv",
        "venv",
    ]
    .map(str::to_string)
    .to_vec()
}

/// Política do atributo `Secure` nos cookies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CookieSecure {
    /// `Secure` quando a requisição chega por HTTPS (direto ou via proxy confiável).
    Auto,
    /// Sempre envia `Secure`. Exige HTTPS no navegador.
    Always,
    /// Nunca envia `Secure`. Só para desenvolvimento local.
    Never,
}

/// Formato dos logs do processo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogFormat {
    Text,
    Json,
}

/// Raiz de filesystem que o produto poderá expor em issues futuras.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RootConfig {
    pub name: String,
    pub path: PathBuf,
    #[serde(default)]
    pub read_only: bool,
    /// Permite atravessar mounts aninhados dentro desta raiz (padrão false).
    #[serde(default)]
    pub cross_mounts: bool,
}

/// Configuração do processo, carregada de TOML e sobrescrita pelo ambiente.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    /// Endereço de escuta, incluindo host e porta.
    pub bind: SocketAddr,
    /// Diretório de dados: SQLite e arquivos locais do servidor.
    pub data_dir: PathBuf,
    /// Usuário do sistema que deve rodar o processo.
    pub service_user: Option<String>,
    /// Política do atributo `Secure` dos cookies.
    pub cookie_secure: CookieSecure,
    /// Validade da sessão em horas.
    pub session_ttl_hours: u32,
    /// Confia em `X-Forwarded-Proto`/`X-Forwarded-For` apenas de `trusted_proxies`.
    pub trust_proxy: bool,
    /// Proxies reversos confiáveis em CIDR. Vazio nunca confia no cabeçalho.
    pub trusted_proxies: Vec<String>,
    /// Permite cookie sem `Secure` e auto sem proxy. Só para desenvolvimento.
    pub allow_insecure_cookies: bool,
    /// Permite rodar como root. Só para desenvolvimento.
    pub allow_root: bool,
    /// Permite raiz `/` ou raiz sobreposta ao `data_dir`. Só para desenvolvimento.
    pub allow_dangerous_roots: bool,
    /// Teto global de conexões SSE simultâneas no processo.
    pub sse_max_connections: usize,
    /// Limite de tamanho para leitura e gravação de texto (5 MiB por padrão).
    pub max_text_file_bytes: u64,
    /// Limite de tamanho de um upload, antes de qualquer escrita (10 GiB).
    pub max_upload_bytes: u64,
    /// Retenção dos itens da lixeira em dias.
    pub trash_retention_days: u32,
    /// Tempo de vida dos temporários de upload abandonados, em horas.
    pub upload_temp_ttl_hours: u32,
    /// Retenção das transferências entre aparelhos e seus blobs, em horas.
    pub transfer_retention_hours: u32,
    /// Envia notificações push do Expo quando um arquivo chega para outro aparelho.
    pub push_enabled: bool,
    /// Tempo máximo de uma consulta de busca, em milissegundos.
    pub search_timeout_ms: u64,
    /// Teto de resultados de uma consulta de busca.
    pub search_max_results: usize,
    /// Profundidade máxima da travessia de busca.
    pub search_max_depth: usize,
    /// Bytes lidos de cada arquivo na busca por conteúdo.
    pub search_max_file_bytes: u64,
    /// Trechos devolvidos por arquivo na busca por conteúdo.
    pub search_max_matches_per_file: usize,
    /// Buscas simultâneas no processo.
    pub search_max_concurrent: usize,
    /// Buscas simultâneas por sessão.
    pub search_max_concurrent_per_session: usize,
    /// Entradas lidas de um único diretório durante a travessia.
    pub search_max_dir_entries: usize,
    /// Páginas máximas de uma mesma busca, incluindo continuações por cursor.
    pub search_max_pages: usize,
    /// Só em testes: expira o prazo logo depois de ler o diretório, antes da
    /// primeira entrada, sem relógio.
    #[cfg(test)]
    #[serde(skip)]
    pub test_search_expire_after_read: bool,
    /// Listagens de diretório simultâneas no processo.
    pub list_max_concurrent: usize,
    /// Listagens de diretório simultâneas por sessão.
    pub list_max_concurrent_per_session: usize,
    /// Habilita a checagem agendada de atualização assinada.
    pub update_enabled: bool,
    /// URL do manifesto de release assinado.
    pub update_manifest_url: String,
    /// Compatibilidade: aceito e ignorado. O updater confere a cada tick.
    #[serde(default)]
    pub update_check_interval_hours: u32,
    /// Compatibilidade: aceito e ignorado. Não há janela de manutenção.
    #[serde(default)]
    pub update_maintenance_window: String,
    /// Nomes de pasta ignorados em toda busca.
    pub search_ignored_dirs: Vec<String>,
    /// Nível de log usado quando `RUST_LOG` não está definido.
    pub log_level: String,
    /// Formato dos logs.
    pub log_format: LogFormat,
    /// Raízes permitidas. Validadas e canonicalizadas na inicialização.
    pub roots: Vec<RootConfig>,
    pub photo_root: Option<PathBuf>,
    pub photo_sources: Vec<crate::catalog::Source>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: SocketAddr::from(([127, 0, 0, 1], 8787)),
            data_dir: PathBuf::from("storage"),
            service_user: None,
            cookie_secure: CookieSecure::Auto,
            session_ttl_hours: 24,
            trust_proxy: false,
            trusted_proxies: Vec::new(),
            allow_insecure_cookies: false,
            allow_root: false,
            allow_dangerous_roots: false,
            sse_max_connections: 64,
            max_text_file_bytes: 5 * 1024 * 1024,
            max_upload_bytes: DEFAULT_MAX_UPLOAD_BYTES,
            trash_retention_days: DEFAULT_TRASH_RETENTION_DAYS,
            upload_temp_ttl_hours: DEFAULT_UPLOAD_TEMP_TTL_HOURS,
            transfer_retention_hours: DEFAULT_TRANSFER_RETENTION_HOURS,
            push_enabled: true,
            search_timeout_ms: DEFAULT_SEARCH_TIMEOUT_MS,
            search_max_results: DEFAULT_SEARCH_MAX_RESULTS,
            search_max_depth: DEFAULT_SEARCH_MAX_DEPTH,
            search_max_file_bytes: DEFAULT_SEARCH_MAX_FILE_BYTES,
            search_max_matches_per_file: DEFAULT_SEARCH_MATCHES_PER_FILE,
            search_max_concurrent: DEFAULT_SEARCH_MAX_CONCURRENT,
            search_max_concurrent_per_session: DEFAULT_SEARCH_MAX_CONCURRENT_PER_SESSION,
            search_max_dir_entries: DEFAULT_SEARCH_MAX_DIR_ENTRIES,
            search_max_pages: DEFAULT_SEARCH_MAX_PAGES,
            #[cfg(test)]
            test_search_expire_after_read: false,
            list_max_concurrent: DEFAULT_LIST_MAX_CONCURRENT,
            list_max_concurrent_per_session: DEFAULT_LIST_MAX_CONCURRENT_PER_SESSION,
            update_enabled: true,
            update_manifest_url: crate::update::default_manifest_url(),
            update_check_interval_hours: 0,
            update_maintenance_window: String::new(),
            search_ignored_dirs: default_search_ignored_dirs(),
            log_level: "info".to_string(),
            log_format: LogFormat::Text,
            roots: Vec::new(),
            photo_root: None,
            photo_sources: Vec::new(),
        }
    }
}

impl Config {
    /// Caminho que será lido por `load`, se existir. Serve para diagnóstico;
    /// não abre o arquivo.
    pub fn source_path() -> Option<PathBuf> {
        if let Some(path) = env::var_os("CAIS_CONFIG") {
            return Some(PathBuf::from(path));
        }

        let system = Path::new(SYSTEM_CONFIG_FILE);
        if system.is_file() {
            return Some(system.to_path_buf());
        }

        let local = Path::new(LOCAL_CONFIG_FILE);
        if local.is_file() {
            return Some(local.to_path_buf());
        }

        None
    }

    /// Carrega o arquivo configurado, aplica variáveis de ambiente e valida.
    pub fn load() -> Result<Self> {
        let mut config = match Self::source_path() {
            Some(path) => Self::from_file(&path)?,
            None => Self::default(),
        };

        config.apply_env()?;
        config.validate()
    }

    /// Lê um arquivo TOML sem aplicar ambiente nem validação de raiz.
    pub fn from_file(path: &Path) -> Result<Self> {
        let raw = std::fs::read_to_string(path)
            .context("não foi possível ler o arquivo de configuração")?;

        toml::from_str(&raw).context("arquivo de configuração inválido")
    }

    /// Aplica `CAIS_*` sobre o que veio do arquivo. O ambiente tem prioridade.
    pub fn apply_env(&mut self) -> Result<()> {
        if let Some(value) = env_value("CAIS_BIND") {
            self.bind = value
                .parse()
                .context("CAIS_BIND precisa ser um endereço no formato IP:porta")?;
        }

        if let Some(value) = env_value("CAIS_DATA_DIR") {
            self.data_dir = PathBuf::from(value);
        }

        if let Some(value) = env_value("CAIS_SERVICE_USER") {
            self.service_user = Some(value);
        }

        if let Some(value) = env_value("CAIS_COOKIE_SECURE") {
            self.cookie_secure = parse_cookie_secure(&value)?;
        }

        if let Some(value) = env_value("CAIS_SESSION_TTL_HOURS") {
            self.session_ttl_hours = value
                .parse()
                .context("CAIS_SESSION_TTL_HOURS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_bool("CAIS_TRUST_PROXY")? {
            self.trust_proxy = value;
        }

        if let Some(value) = env_value("CAIS_TRUSTED_PROXIES") {
            self.trusted_proxies = value
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect();
        }

        if let Some(value) = env_bool("CAIS_ALLOW_INSECURE_COOKIES")? {
            self.allow_insecure_cookies = value;
        }

        if let Some(value) = env_bool("CAIS_ALLOW_ROOT")? {
            self.allow_root = value;
        }

        if let Some(value) = env_bool("CAIS_ALLOW_DANGEROUS_ROOTS")? {
            self.allow_dangerous_roots = value;
        }

        if let Some(value) = env_value("CAIS_SSE_MAX_CONNECTIONS") {
            self.sse_max_connections = value
                .parse()
                .context("CAIS_SSE_MAX_CONNECTIONS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_MAX_TEXT_FILE_BYTES") {
            self.max_text_file_bytes = value
                .parse()
                .context("CAIS_MAX_TEXT_FILE_BYTES precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_MAX_UPLOAD_BYTES") {
            self.max_upload_bytes = value
                .parse()
                .context("CAIS_MAX_UPLOAD_BYTES precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_TRASH_RETENTION_DAYS") {
            self.trash_retention_days = value
                .parse()
                .context("CAIS_TRASH_RETENTION_DAYS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_UPLOAD_TEMP_TTL_HOURS") {
            self.upload_temp_ttl_hours = value
                .parse()
                .context("CAIS_UPLOAD_TEMP_TTL_HOURS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_TRANSFER_RETENTION_HOURS") {
            self.transfer_retention_hours = value
                .parse()
                .context("CAIS_TRANSFER_RETENTION_HOURS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_bool("CAIS_PUSH_ENABLED")? {
            self.push_enabled = value;
        }

        if let Some(value) = env_value("CAIS_SEARCH_TIMEOUT_MS") {
            self.search_timeout_ms = value
                .parse()
                .context("CAIS_SEARCH_TIMEOUT_MS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_RESULTS") {
            self.search_max_results = value
                .parse()
                .context("CAIS_SEARCH_MAX_RESULTS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_DEPTH") {
            self.search_max_depth = value
                .parse()
                .context("CAIS_SEARCH_MAX_DEPTH precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_FILE_BYTES") {
            self.search_max_file_bytes = value
                .parse()
                .context("CAIS_SEARCH_MAX_FILE_BYTES precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_MATCHES_PER_FILE") {
            self.search_max_matches_per_file = value
                .parse()
                .context("CAIS_SEARCH_MAX_MATCHES_PER_FILE precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_CONCURRENT") {
            self.search_max_concurrent = value
                .parse()
                .context("CAIS_SEARCH_MAX_CONCURRENT precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_CONCURRENT_PER_SESSION") {
            self.search_max_concurrent_per_session = value
                .parse()
                .context("CAIS_SEARCH_MAX_CONCURRENT_PER_SESSION precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_DIR_ENTRIES") {
            self.search_max_dir_entries = value
                .parse()
                .context("CAIS_SEARCH_MAX_DIR_ENTRIES precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_SEARCH_MAX_PAGES") {
            self.search_max_pages = value
                .parse()
                .context("CAIS_SEARCH_MAX_PAGES precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_LIST_MAX_CONCURRENT") {
            self.list_max_concurrent = value
                .parse()
                .context("CAIS_LIST_MAX_CONCURRENT precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_LIST_MAX_CONCURRENT_PER_SESSION") {
            self.list_max_concurrent_per_session = value
                .parse()
                .context("CAIS_LIST_MAX_CONCURRENT_PER_SESSION precisa ser um número inteiro")?;
        }

        if let Some(value) = env_bool("CAIS_UPDATE_ENABLED")? {
            self.update_enabled = value;
        }

        if let Some(value) = env_value("CAIS_UPDATE_MANIFEST_URL") {
            self.update_manifest_url = value;
        }

        if let Some(value) = env_value("CAIS_UPDATE_CHECK_INTERVAL_HOURS") {
            self.update_check_interval_hours = value
                .parse()
                .context("CAIS_UPDATE_CHECK_INTERVAL_HOURS precisa ser um número inteiro")?;
        }

        if let Some(value) = env_value("CAIS_UPDATE_MAINTENANCE_WINDOW") {
            self.update_maintenance_window = value;
        }

        if let Some(value) = env_value("CAIS_SEARCH_IGNORED_DIRS") {
            self.search_ignored_dirs = value
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect();
        }

        if let Some(value) = env_value("CAIS_LOG_LEVEL") {
            self.log_level = value;
        }

        if let Some(value) = env_value("CAIS_LOG_FORMAT") {
            self.log_format = parse_log_format(&value)?;
        }

        Ok(())
    }

    /// Valida limites e canonicaliza as raízes antes de qualquer acesso.
    pub fn validate(mut self) -> Result<Self> {
        if self.data_dir.as_os_str().is_empty() {
            bail!("data_dir precisa ser informado");
        }

        if !(1..=720).contains(&self.session_ttl_hours) {
            bail!("session_ttl_hours precisa ficar entre 1 e 720");
        }

        if !(1..=4096).contains(&self.sse_max_connections) {
            bail!("sse_max_connections precisa ficar entre 1 e 4096");
        }

        if !(1024..=MAX_TEXT_FILE_BYTES_LIMIT).contains(&self.max_text_file_bytes) {
            bail!(
                "max_text_file_bytes precisa ficar entre 1024 e {MAX_TEXT_FILE_BYTES_LIMIT} bytes"
            );
        }

        if !(1024 * 1024..=MAX_UPLOAD_BYTES_LIMIT).contains(&self.max_upload_bytes) {
            bail!("max_upload_bytes precisa ficar entre 1 MiB e {MAX_UPLOAD_BYTES_LIMIT} bytes");
        }

        if !(1..=MAX_TRASH_RETENTION_DAYS).contains(&self.trash_retention_days) {
            bail!("trash_retention_days precisa ficar entre 1 e {MAX_TRASH_RETENTION_DAYS}");
        }

        if !(1..=720).contains(&self.upload_temp_ttl_hours) {
            bail!("upload_temp_ttl_hours precisa ficar entre 1 e 720");
        }

        if !(1..=720).contains(&self.transfer_retention_hours) {
            bail!("transfer_retention_hours precisa ficar entre 1 e 720");
        }

        if !(50..=MAX_SEARCH_TIMEOUT_MS).contains(&self.search_timeout_ms) {
            bail!("search_timeout_ms precisa ficar entre 50 e {MAX_SEARCH_TIMEOUT_MS}");
        }

        if !(1..=MAX_SEARCH_MAX_RESULTS).contains(&self.search_max_results) {
            bail!("search_max_results precisa ficar entre 1 e {MAX_SEARCH_MAX_RESULTS}");
        }

        if !(1..=MAX_SEARCH_MAX_DEPTH).contains(&self.search_max_depth) {
            bail!("search_max_depth precisa ficar entre 1 e {MAX_SEARCH_MAX_DEPTH}");
        }

        if !(MIN_SEARCH_MAX_FILE_BYTES..=MAX_SEARCH_MAX_FILE_BYTES)
            .contains(&self.search_max_file_bytes)
        {
            bail!(
                "search_max_file_bytes precisa ficar entre {MIN_SEARCH_MAX_FILE_BYTES} e {MAX_SEARCH_MAX_FILE_BYTES} bytes"
            );
        }

        if !(1..=MAX_SEARCH_MATCHES_PER_FILE).contains(&self.search_max_matches_per_file) {
            bail!(
                "search_max_matches_per_file precisa ficar entre 1 e {MAX_SEARCH_MATCHES_PER_FILE}"
            );
        }

        if !(1..=MAX_SEARCH_MAX_CONCURRENT).contains(&self.search_max_concurrent) {
            bail!("search_max_concurrent precisa ficar entre 1 e {MAX_SEARCH_MAX_CONCURRENT}");
        }

        if !(1..=MAX_SEARCH_MAX_CONCURRENT_PER_SESSION)
            .contains(&self.search_max_concurrent_per_session)
        {
            bail!(
                "search_max_concurrent_per_session precisa ficar entre 1 e {MAX_SEARCH_MAX_CONCURRENT_PER_SESSION}"
            );
        }

        if !(MIN_SEARCH_MAX_DIR_ENTRIES..=MAX_SEARCH_MAX_DIR_ENTRIES)
            .contains(&self.search_max_dir_entries)
        {
            bail!(
                "search_max_dir_entries precisa ficar entre {MIN_SEARCH_MAX_DIR_ENTRIES} e {MAX_SEARCH_MAX_DIR_ENTRIES}"
            );
        }

        if !(1..=MAX_SEARCH_MAX_PAGES).contains(&self.search_max_pages) {
            bail!("search_max_pages precisa ficar entre 1 e {MAX_SEARCH_MAX_PAGES}");
        }

        if !(1..=MAX_LIST_MAX_CONCURRENT).contains(&self.list_max_concurrent) {
            bail!("list_max_concurrent precisa ficar entre 1 e {MAX_LIST_MAX_CONCURRENT}");
        }

        if !(1..=MAX_LIST_MAX_CONCURRENT_PER_SESSION)
            .contains(&self.list_max_concurrent_per_session)
        {
            bail!(
                "list_max_concurrent_per_session precisa ficar entre 1 e {MAX_LIST_MAX_CONCURRENT_PER_SESSION}"
            );
        }

        if self.update_enabled && !crate::update::allowed_update_url(&self.update_manifest_url) {
            bail!(
                "update_manifest_url precisa usar https (http só em loopback de teste) e não pode estar vazia"
            );
        }

        if self
            .search_ignored_dirs
            .iter()
            .any(|name| name.is_empty() || name.contains(['/', '\\', '\0']))
        {
            bail!("search_ignored_dirs aceita apenas nomes de pasta, sem separadores");
        }

        if self.log_level.trim().is_empty() {
            bail!("log_level não pode ser vazio");
        }

        if let Some(user) = &self.service_user
            && user.trim().is_empty()
        {
            bail!("service_user não pode ser vazio");
        }

        if self
            .service_user
            .as_deref()
            .is_some_and(|user| user.eq_ignore_ascii_case("root"))
            && !self.allow_root
        {
            bail!(
                "service_user não pode ser root; use um usuário dedicado ou allow_root = true explicitamente"
            );
        }

        if self.trust_proxy && self.trusted_proxies.is_empty() {
            bail!(
                "trust_proxy = true exige trusted_proxies com pelo menos um CIDR; sem proxy confiável, mantenha trust_proxy = false"
            );
        }

        for proxy in &self.trusted_proxies {
            Cidr::parse(proxy).with_context(|| format!("trusted_proxies inválido: {proxy}"))?;
        }

        if !self.allow_insecure_cookies {
            match self.cookie_secure {
                CookieSecure::Never => bail!(
                    "cookie_secure = never exige allow_insecure_cookies = true; use always ou auto com trust_proxy em produção"
                ),
                CookieSecure::Auto if !self.trust_proxy => bail!(
                    "cookie_secure = auto exige trust_proxy = true; use always ou allow_insecure_cookies = true em desenvolvimento"
                ),
                _ => {}
            }
        }

        let mut names = HashSet::new();
        let mut paths = HashSet::new();

        for root in &mut self.roots {
            let name = root.name.trim().to_string();
            if name.is_empty() {
                bail!("toda raiz precisa de um nome");
            }

            if !names.insert(name.to_ascii_lowercase()) {
                bail!("nome de raiz duplicado: {name}");
            }

            let canonical = std::fs::canonicalize(&root.path)
                .with_context(|| format!("raiz {name} não existe ou não pode ser lida"))?;

            if !canonical.is_dir() {
                bail!("raiz {name} não é um diretório");
            }

            if !paths.insert(canonical.clone()) {
                bail!("raiz {name} aponta para um diretório já configurado");
            }

            root.name = name;
            root.path = canonical;
        }

        crate::catalog::validate(&self)?;
        for (index, root) in self.roots.iter().enumerate() {
            for other in self.roots.iter().skip(index + 1) {
                if root.path.starts_with(&other.path) || other.path.starts_with(&root.path) {
                    bail!(
                        "raízes {} e {} se sobrepõem; configure caminhos disjuntos",
                        root.name,
                        other.name
                    );
                }
            }
        }

        for root in &self.roots {
            if let Some(reason) = self.dangerous_root_reason(root)
                && !self.allow_dangerous_roots
            {
                bail!(
                    "raiz {} é perigosa: {reason}; use uma raiz dedicada ou allow_dangerous_roots = true explicitamente",
                    root.name
                );
            }
        }

        Ok(self)
    }

    /// Motivo pelo qual uma raiz expõe demais, se for o caso.
    pub fn dangerous_root_reason(&self, root: &RootConfig) -> Option<&'static str> {
        if root.path == Path::new("/") {
            return Some("a raiz / expõe o filesystem inteiro");
        }

        let data_dir = absolute_data_dir(&self.data_dir);

        if root.path.starts_with(&data_dir) || data_dir.starts_with(&root.path) {
            return Some("a raiz se sobrepõe ao data_dir do aplicativo");
        }

        None
    }

    /// Loga aviso visível para cada raiz perigosa aceita pelo override.
    pub fn warn_dangerous_roots(&self) {
        for root in &self.roots {
            if let Some(reason) = self.dangerous_root_reason(root) {
                tracing::warn!(
                    raiz = %root.name,
                    motivo = reason,
                    "raiz perigosa aceita por allow_dangerous_roots = true; use apenas em desenvolvimento"
                );
            }
        }
    }

    /// Verdadeiro quando o peer direto está em `trusted_proxies` e o proxy é usado.
    ///
    /// Lista vazia é fail closed: o cabeçalho encaminhado nunca é aceito.
    pub fn is_trusted_proxy(&self, address: IpAddr) -> bool {
        if !self.trust_proxy {
            return false;
        }

        let address = normalize_ip(address);
        self.trusted_proxies.iter().any(|raw| {
            Cidr::parse(raw)
                .map(|cidr| cidr.contains(address))
                .unwrap_or(false)
        })
    }

    /// Caminho do banco dentro do diretório de dados.
    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join("cais.sqlite3")
    }

    /// Diretório físico da lixeira, sempre dentro do `data_dir`.
    pub fn trash_dir(&self) -> PathBuf {
        self.data_dir.join("trash")
    }

    /// Segundos de retenção dos itens da lixeira.
    pub fn trash_retention_seconds(&self) -> i64 {
        i64::from(self.trash_retention_days) * 24 * 60 * 60
    }

    /// Segundos de validade de um temporário de upload abandonado.
    pub fn upload_temp_ttl_seconds(&self) -> i64 {
        i64::from(self.upload_temp_ttl_hours) * 60 * 60
    }

    /// Diretório físico das transferências entre aparelhos.
    pub fn share_dir(&self) -> PathBuf {
        self.data_dir.join("share")
    }

    /// Segundos de retenção das transferências entre aparelhos.
    pub fn transfer_retention_seconds(&self) -> i64 {
        i64::from(self.transfer_retention_hours) * 60 * 60
    }

    /// Segundos de validade usados pela sessão e pelo cookie CSRF.
    pub fn session_ttl_seconds(&self) -> i64 {
        i64::from(self.session_ttl_hours) * 60 * 60
    }
}

/// Resolve o `data_dir` para comparação mesmo quando ele ainda não existe.
///
/// O diretório pode ser criado só depois da validação; nesse caso, partimos do
/// caminho absoluto e removemos `.`/`..` sem tocar no filesystem.
fn absolute_data_dir(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }

    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };

    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            other => normalized.push(other.as_os_str()),
        }
    }

    normalized
}

/// Cria o diretório de dados sem expor o caminho absoluto em log ou erro.
pub fn ensure_data_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path).context("não foi possível criar o diretório de dados")?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let trash = path.join("trash");
        std::fs::create_dir_all(&trash).context("não foi possível criar o diretório da lixeira")?;
        std::fs::set_permissions(&trash, std::fs::Permissions::from_mode(0o700))
            .context("não foi possível proteger o diretório da lixeira")?;
    }

    Ok(())
}

fn env_value(name: &str) -> Option<String> {
    env::var_os(name).map(|value| value.to_string_lossy().trim().to_string())
}

fn env_bool(name: &str) -> Result<Option<bool>> {
    let Some(value) = env_value(name) else {
        return Ok(None);
    };

    match value.to_ascii_lowercase().as_str() {
        "1" | "true" | "sim" => Ok(Some(true)),
        "0" | "false" | "nao" | "não" => Ok(Some(false)),
        _ => bail!("{name} precisa ser true ou false"),
    }
}

fn parse_cookie_secure(value: &str) -> Result<CookieSecure> {
    match value.trim().to_ascii_lowercase().as_str() {
        "auto" => Ok(CookieSecure::Auto),
        "always" | "true" | "1" => Ok(CookieSecure::Always),
        "never" | "false" | "0" => Ok(CookieSecure::Never),
        _ => bail!("CAIS_COOKIE_SECURE precisa ser auto, always ou never"),
    }
}

fn parse_log_format(value: &str) -> Result<LogFormat> {
    match value.trim().to_ascii_lowercase().as_str() {
        "text" => Ok(LogFormat::Text),
        "json" => Ok(LogFormat::Json),
        _ => bail!("CAIS_LOG_FORMAT precisa ser text ou json"),
    }
}

/// Rede CIDR mínima para a lista de proxies confiáveis.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl Cidr {
    fn parse(raw: &str) -> Result<Self> {
        let raw = raw.trim();
        let (address, prefix) = raw
            .split_once('/')
            .ok_or_else(|| anyhow::anyhow!("use o formato CIDR, por exemplo 127.0.0.1/32"))?;
        let network: IpAddr = address
            .parse()
            .with_context(|| format!("endereço inválido em {raw}"))?;
        let prefix: u8 = prefix
            .parse()
            .with_context(|| format!("prefixo inválido em {raw}"))?;
        let maximum = match network {
            IpAddr::V4(_) => 32,
            IpAddr::V6(_) => 128,
        };

        if prefix > maximum {
            bail!("prefixo {prefix} excede /{maximum} em {raw}");
        }

        Ok(Self { network, prefix })
    }

    fn contains(self, address: IpAddr) -> bool {
        match (self.network, address) {
            (IpAddr::V4(network), IpAddr::V4(address)) => {
                let mask = prefix_mask_v4(self.prefix);
                u32::from(network) & mask == u32::from(address) & mask
            }
            (IpAddr::V6(network), IpAddr::V6(address)) => {
                let mask = prefix_mask_v6(self.prefix);
                u128::from(network) & mask == u128::from(address) & mask
            }
            _ => false,
        }
    }
}

fn prefix_mask_v4(prefix: u8) -> u32 {
    if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    }
}

fn prefix_mask_v6(prefix: u8) -> u128 {
    if prefix == 0 {
        0
    } else {
        u128::MAX << (128 - prefix)
    }
}

/// Converte IPv4 mapeado em IPv6 para IPv4, para comparar peers de forma estável.
pub(crate) fn normalize_ip(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(value) => value
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(value)),
        other => other,
    }
}

/// Usuário efetivo do processo, quando o sistema permite descobrir.
pub fn current_username() -> Option<String> {
    let uid = effective_uid()?;
    let passwd = std::fs::read_to_string("/etc/passwd").ok()?;

    for line in passwd.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() >= 3 && fields[2].parse::<u32>().ok() == Some(uid) {
            return Some(fields[0].to_string());
        }
    }

    None
}

/// Verdadeiro quando o processo roda como root.
pub fn is_root() -> bool {
    effective_uid() == Some(0)
}

/// Recusa root sem override explícito. O parâmetro booleano é injetado para teste.
pub fn ensure_not_root(running_as_root: bool, allow_root: bool) -> Result<()> {
    if running_as_root && !allow_root {
        bail!(
            "o processo não pode rodar como root; use um usuário de serviço dedicado ou defina allow_root = true explicitamente"
        );
    }

    Ok(())
}

fn effective_uid() -> Option<u32> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;

    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest.split_whitespace().nth(1)?.parse().ok();
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn dev_config() -> Config {
        Config {
            cookie_secure: CookieSecure::Never,
            allow_insecure_cookies: true,
            ..Config::default()
        }
    }

    #[test]
    fn defaults_are_safe() {
        let config = Config::default();

        assert_eq!(config.bind, SocketAddr::from(([127, 0, 0, 1], 8787)));
        assert_eq!(config.cookie_secure, CookieSecure::Auto);
        assert!(!config.trust_proxy);
        assert!(config.trusted_proxies.is_empty());
        assert!(!config.allow_insecure_cookies);
        assert!(!config.allow_root);
        assert!(!config.allow_dangerous_roots);
        assert_eq!(config.sse_max_connections, 64);
        assert_eq!(config.max_text_file_bytes, 5 * 1024 * 1024);
        assert_eq!(config.search_timeout_ms, 1_500);
        assert_eq!(config.search_max_results, 500);
        assert_eq!(config.search_max_depth, 32);
        assert_eq!(config.search_max_file_bytes, 256 * 1024);
        assert_eq!(config.search_max_concurrent, 2);
        assert_eq!(config.search_max_concurrent_per_session, 1);
        assert_eq!(config.search_max_dir_entries, 50_000);
        assert_eq!(config.search_max_pages, 100);
        assert!(config.search_ignored_dirs.iter().any(|name| name == ".git"));
        assert!(config.update_enabled);
        assert_eq!(
            config.update_manifest_url,
            crate::update::default_manifest_url()
        );
        assert_eq!(config.update_check_interval_hours, 0);
        assert_eq!(config.update_maintenance_window, "");
        assert!(config.roots.is_empty());
        assert_eq!(config.session_ttl_seconds(), 86_400);
        assert!(
            config.validate().is_err(),
            "o padrão não pode subir sem opt-in de cookie inseguro"
        );
    }

    #[test]
    fn parses_toml_with_roots_and_limits() {
        let dir = tempdir().expect("diretório temporário");
        let toml = format!(
            r#"
bind = "127.0.0.1:9000"
data_dir = "{}"
service_user = "cais"
cookie_secure = "always"
session_ttl_hours = 12
trust_proxy = true
search_max_pages = 7
log_level = "debug"
log_format = "json"

[[roots]]
name = "dados"
path = "{}"
read_only = true
"#,
            dir.path().display(),
            dir.path().display()
        );

        let config: Config = toml::from_str(&toml).expect("TOML válido");
        assert_eq!(config.bind.port(), 9000);
        assert_eq!(config.cookie_secure, CookieSecure::Always);
        assert_eq!(config.log_format, LogFormat::Json);
        assert_eq!(config.search_max_pages, 7);
        assert_eq!(config.roots.len(), 1);
        assert!(config.roots[0].read_only);
        assert!(!config.roots[0].cross_mounts);
    }

    #[test]
    fn parses_cross_mounts_per_root_from_toml() {
        let dir = tempdir().expect("diretório temporário");
        let data = dir.path().join("dados");
        let proxmox = dir.path().join("proxmox");
        let outra = dir.path().join("outra");
        for path in [&data, &proxmox, &outra] {
            std::fs::create_dir_all(path).expect("pasta");
        }
        let toml = format!(
            r#"
data_dir = "{}"
cookie_secure = "never"
allow_insecure_cookies = true

[[roots]]
name = "proxmox"
path = "{}"
cross_mounts = true

[[roots]]
name = "outra"
path = "{}"
"#,
            data.display(),
            proxmox.display(),
            outra.display()
        );
        let config: Config = toml::from_str(&toml).expect("TOML válido");
        assert!(config.roots[0].cross_mounts);
        assert!(!config.roots[1].cross_mounts);
    }

    #[test]
    fn validate_canonicalizes_roots() {
        let dir = tempdir().expect("diretório temporário");
        let mut config = dev_config();
        config.roots.push(RootConfig {
            name: "dados".to_string(),
            path: dir.path().join("."),
            read_only: false,
            cross_mounts: false,
        });

        let config = config.validate().expect("raiz válida");
        assert!(config.roots[0].path.is_absolute());
        assert_eq!(config.roots[0].name, "dados");
    }

    #[test]
    fn validate_rejects_missing_root_and_duplicate_name() {
        let dir = tempdir().expect("diretório temporário");

        let mut missing = dev_config();
        missing.roots.push(RootConfig {
            name: "sumiu".to_string(),
            path: dir.path().join("nao-existe"),
            read_only: false,
            cross_mounts: false,
        });
        assert!(missing.validate().is_err());

        let mut duplicate = dev_config();
        for name in ["dados", "DADOS"] {
            duplicate.roots.push(RootConfig {
                name: name.to_string(),
                path: dir.path().to_path_buf(),
                read_only: false,
                cross_mounts: false,
            });
        }
        assert!(duplicate.validate().is_err());
    }

    #[test]
    fn validate_rejects_short_session_ttl() {
        let config = Config {
            session_ttl_hours: 0,
            ..dev_config()
        };
        assert!(config.validate().is_err());
    }

    #[test]
    fn validate_rejects_insecure_cookies_without_explicit_opt_in() {
        let auto_without_proxy = Config {
            cookie_secure: CookieSecure::Auto,
            trust_proxy: false,
            allow_insecure_cookies: false,
            ..Config::default()
        };
        assert!(auto_without_proxy.validate().is_err());

        let never_without_opt_in = Config {
            cookie_secure: CookieSecure::Never,
            allow_insecure_cookies: false,
            ..Config::default()
        };
        assert!(never_without_opt_in.validate().is_err());
    }

    #[test]
    fn validate_accepts_secure_cookie_policies_and_dev_opt_in() {
        let always = Config {
            cookie_secure: CookieSecure::Always,
            ..Config::default()
        };
        assert!(always.validate().is_ok());

        let auto_behind_proxy = Config {
            cookie_secure: CookieSecure::Auto,
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        };
        assert!(auto_behind_proxy.validate().is_ok());

        let auto_with_dev_opt_in = Config {
            cookie_secure: CookieSecure::Auto,
            trust_proxy: false,
            allow_insecure_cookies: true,
            ..Config::default()
        };
        assert!(auto_with_dev_opt_in.validate().is_ok());

        assert!(dev_config().validate().is_ok());
    }

    #[test]
    fn validate_requires_trusted_proxies_when_proxy_is_enabled() {
        let empty = Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            ..Config::default()
        };
        assert!(empty.validate().is_err());

        let invalid = Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/33".to_string()],
            ..Config::default()
        };
        assert!(invalid.validate().is_err());

        let not_cidr = Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            trusted_proxies: vec!["nao-e-cidr".to_string()],
            ..Config::default()
        };
        assert!(not_cidr.validate().is_err());
    }

    #[test]
    fn trusted_proxy_requires_peer_inside_the_cidr() {
        let config = Config {
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string(), "10.0.0.0/8".to_string()],
            ..Config::default()
        };

        assert!(config.is_trusted_proxy("127.0.0.1".parse().expect("IP válido")));
        assert!(config.is_trusted_proxy("10.4.5.6".parse().expect("IP válido")));
        assert!(!config.is_trusted_proxy("192.0.2.1".parse().expect("IP válido")));
        assert!(!config.is_trusted_proxy("198.51.100.7".parse().expect("IP válido")));

        let empty = Config {
            trust_proxy: true,
            ..Config::default()
        };
        assert!(!empty.is_trusted_proxy("127.0.0.1".parse().expect("IP válido")));

        let disabled = Config {
            trust_proxy: false,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        };
        assert!(!disabled.is_trusted_proxy("127.0.0.1".parse().expect("IP válido")));
    }

    #[test]
    fn trusted_proxy_matches_ipv4_mapped_peers() {
        let config = Config {
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        };

        assert!(config.is_trusted_proxy("::ffff:127.0.0.1".parse().expect("IP válido")));
    }

    #[test]
    fn validate_rejects_root_service_user_without_override() {
        let root_user = Config {
            service_user: Some("root".to_string()),
            ..dev_config()
        };
        assert!(root_user.validate().is_err());

        let allowed = Config {
            service_user: Some("ROOT".to_string()),
            allow_root: true,
            ..dev_config()
        };
        assert!(allowed.validate().is_ok());
    }

    #[test]
    fn validate_rejects_nested_roots_but_accepts_siblings() {
        let dir = tempdir().expect("diretório temporário");
        let parent = dir.path().join("dados");
        let child = parent.join("sub");
        let sibling = dir.path().join("outro");
        std::fs::create_dir_all(&child).expect("diretório filho");
        std::fs::create_dir_all(&sibling).expect("diretório irmão");

        let mut nested = dev_config();
        for (name, path) in [("dados", parent.clone()), ("sub", child)] {
            nested.roots.push(RootConfig {
                name: name.to_string(),
                path,
                read_only: false,
                cross_mounts: false,
            });
        }
        assert!(nested.validate().is_err());

        let mut siblings = dev_config();
        for (name, path) in [("dados", parent), ("outro", sibling)] {
            siblings.roots.push(RootConfig {
                name: name.to_string(),
                path,
                read_only: false,
                cross_mounts: false,
            });
        }
        assert!(siblings.validate().is_ok());
    }

    #[test]
    fn root_requires_explicit_override() {
        assert!(ensure_not_root(false, false).is_ok());
        assert!(ensure_not_root(true, false).is_err());
        assert!(ensure_not_root(true, true).is_ok());
    }

    #[test]
    fn validate_rejects_filesystem_root_and_data_dir_overlap() {
        let filesystem_root = Config {
            roots: vec![RootConfig {
                name: "tudo".to_string(),
                path: PathBuf::from("/"),
                read_only: true,
                cross_mounts: false,
            }],
            ..dev_config()
        };
        assert!(filesystem_root.validate().is_err());

        let dir = tempdir().expect("diretório temporário");
        let root = dir.path().join("dados");
        std::fs::create_dir_all(&root).expect("raiz");
        let data_inside_root = Config {
            data_dir: root.join("storage"),
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: root.clone(),
                read_only: false,
                cross_mounts: false,
            }],
            ..dev_config()
        };
        assert!(data_inside_root.validate().is_err());

        let root_inside_data = Config {
            data_dir: dir.path().to_path_buf(),
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: root,
                read_only: false,
                cross_mounts: false,
            }],
            ..dev_config()
        };
        assert!(root_inside_data.validate().is_err());
    }

    #[test]
    fn dangerous_root_override_is_accepted_and_reported() {
        let dir = tempdir().expect("diretório temporário");
        let root = dir.path().join("dados");
        std::fs::create_dir_all(&root).expect("raiz");
        let config = Config {
            data_dir: root.clone(),
            allow_dangerous_roots: true,
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: root,
                read_only: true,
                cross_mounts: false,
            }],
            ..dev_config()
        }
        .validate()
        .expect("override explícito aceito");

        let reason = config
            .dangerous_root_reason(&config.roots[0])
            .expect("sobreposição detectada");
        assert!(reason.contains("data_dir"));
        config.warn_dangerous_roots();
    }

    #[test]
    fn validate_rejects_invalid_sse_connection_cap() {
        for cap in [0, 4097] {
            let config = Config {
                sse_max_connections: cap,
                ..dev_config()
            };
            assert!(config.validate().is_err(), "teto {cap} deveria falhar");
        }
    }

    #[test]
    fn validate_rejects_invalid_text_file_limit() {
        for limit in [0, 1023, MAX_TEXT_FILE_BYTES_LIMIT + 1] {
            let config = Config {
                max_text_file_bytes: limit,
                ..dev_config()
            };
            assert!(config.validate().is_err(), "limite {limit} deveria falhar");
        }
    }

    #[test]
    fn validate_checks_update_settings() {
        let insecure_url = Config {
            update_manifest_url: "http://example.com/update.json".to_string(),
            ..dev_config()
        };
        assert!(insecure_url.validate().is_err());

        let disabled_with_no_url = Config {
            update_enabled: false,
            update_manifest_url: String::new(),
            ..dev_config()
        };
        assert!(disabled_with_no_url.validate().is_ok());

        let loopback_for_test = Config {
            update_manifest_url: "http://127.0.0.1:8080/update.json".to_string(),
            ..dev_config()
        };
        assert!(loopback_for_test.validate().is_ok());
    }
}
