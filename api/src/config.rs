use std::{
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};

/// Configuração mínima do processo, lida do ambiente.
#[derive(Debug, Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub data_dir: PathBuf,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let bind = env::var("CAIS_BIND")
            .unwrap_or_else(|_| "127.0.0.1:8787".to_string())
            .parse()
            .context("CAIS_BIND precisa ser um endereço no formato IP:porta")?;

        let data_dir = env::var_os("CAIS_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("storage"));

        Ok(Self { bind, data_dir })
    }

    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join("cais.sqlite3")
    }
}

/// Confere que o diretório de dados pode ser criado antes de abrir o SQLite.
pub fn ensure_data_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)
        .with_context(|| format!("não foi possível criar o diretório {}", path.display()))
}
