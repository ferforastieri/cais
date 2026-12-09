use std::{
    collections::HashSet,
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

/// Endereço padrão: só a máquina local enxerga a API.
pub const DEFAULT_BIND: &str = "127.0.0.1:8787";
/// Caminho de configuração usado em instalação por systemd.
pub const SYSTEM_CONFIG_FILE: &str = "/etc/cais/config.toml";
/// Alternativa local para desenvolvimento.
pub const LOCAL_CONFIG_FILE: &str = "cais.toml";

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
    /// Confia em `X-Forwarded-Proto`/`X-Forwarded-For` de um proxy local.
    pub trust_proxy: bool,
    /// Nível de log usado quando `RUST_LOG` não está definido.
    pub log_level: String,
    /// Formato dos logs.
    pub log_format: LogFormat,
    /// Raízes permitidas. Validadas e canonicalizadas na inicialização.
    pub roots: Vec<RootConfig>,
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
            log_level: "info".to_string(),
            log_format: LogFormat::Text,
            roots: Vec::new(),
        }
    }
}

impl Config {
    /// Carrega o arquivo configurado, aplica variáveis de ambiente e valida.
    pub fn load() -> Result<Self> {
        let mut config = match env::var_os("CAIS_CONFIG") {
            Some(path) => Self::from_file(Path::new(&path))?,
            None => {
                let system = Path::new(SYSTEM_CONFIG_FILE);
                let local = Path::new(LOCAL_CONFIG_FILE);

                if system.is_file() {
                    Self::from_file(system)?
                } else if local.is_file() {
                    Self::from_file(local)?
                } else {
                    Self::default()
                }
            }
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

        if self.log_level.trim().is_empty() {
            bail!("log_level não pode ser vazio");
        }

        if let Some(user) = &self.service_user
            && user.trim().is_empty()
        {
            bail!("service_user não pode ser vazio");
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

        Ok(self)
    }

    /// Caminho do banco dentro do diretório de dados.
    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join("cais.sqlite3")
    }

    /// Segundos de validade usados pela sessão e pelo cookie CSRF.
    pub fn session_ttl_seconds(&self) -> i64 {
        i64::from(self.session_ttl_hours) * 60 * 60
    }
}

/// Cria o diretório de dados sem expor o caminho absoluto em log ou erro.
pub fn ensure_data_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path).context("não foi possível criar o diretório de dados")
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

    #[test]
    fn defaults_are_safe() {
        let config = Config::default();

        assert_eq!(config.bind, SocketAddr::from(([127, 0, 0, 1], 8787)));
        assert_eq!(config.cookie_secure, CookieSecure::Auto);
        assert!(!config.trust_proxy);
        assert!(config.roots.is_empty());
        assert_eq!(config.session_ttl_seconds(), 86_400);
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
        assert_eq!(config.roots.len(), 1);
        assert!(config.roots[0].read_only);
    }

    #[test]
    fn validate_canonicalizes_roots() {
        let dir = tempdir().expect("diretório temporário");
        let mut config = Config::default();
        config.roots.push(RootConfig {
            name: "dados".to_string(),
            path: dir.path().join("."),
            read_only: false,
        });

        let config = config.validate().expect("raiz válida");
        assert!(config.roots[0].path.is_absolute());
        assert_eq!(config.roots[0].name, "dados");
    }

    #[test]
    fn validate_rejects_missing_root_and_duplicate_name() {
        let dir = tempdir().expect("diretório temporário");

        let mut missing = Config::default();
        missing.roots.push(RootConfig {
            name: "sumiu".to_string(),
            path: dir.path().join("nao-existe"),
            read_only: false,
        });
        assert!(missing.validate().is_err());

        let mut duplicate = Config::default();
        for name in ["dados", "DADOS"] {
            duplicate.roots.push(RootConfig {
                name: name.to_string(),
                path: dir.path().to_path_buf(),
                read_only: false,
            });
        }
        assert!(duplicate.validate().is_err());
    }

    #[test]
    fn validate_rejects_short_session_ttl() {
        let config = Config {
            session_ttl_hours: 0,
            ..Config::default()
        };
        assert!(config.validate().is_err());
    }
}
