use axum::{Json, extract::State};
use serde::Serialize;

use crate::{AppState, metrics};

/// Versão do binário capturada no build.
pub const BUILD_COMMIT: &str = env!("CAIS_GIT_COMMIT");

/// Resposta de saúde usada pelo systemd, pelo proxy e pelo CI.
#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    pub commit: &'static str,
    pub uptime_seconds: u64,
    /// Uso do disco de dados; `null` quando o sistema não informa.
    pub disk: Option<metrics::DiskUsage>,
    /// Alertas operacionais simples, como disco abaixo do mínimo.
    pub alerts: Vec<metrics::Alert>,
}

/// Resposta curta de versão para diagnóstico.
#[derive(Debug, Serialize)]
pub struct VersionResponse {
    pub version: &'static str,
    pub commit: &'static str,
}

/// Saúde pública: sem caminho, configuração ou segredo.
pub async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    let storage = metrics::disk_usage(&state.config.data_dir);
    let alerts = metrics::disk_alerts(storage.as_ref());

    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
        commit: BUILD_COMMIT,
        uptime_seconds: state.started_at.elapsed().as_secs(),
        disk: storage,
        alerts,
    })
}

/// Versão e commit, sem estado de runtime.
pub async fn version() -> Json<VersionResponse> {
    Json(VersionResponse {
        version: env!("CARGO_PKG_VERSION"),
        commit: BUILD_COMMIT,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_commit_is_not_empty() {
        assert!(!BUILD_COMMIT.trim().is_empty());
    }
}
