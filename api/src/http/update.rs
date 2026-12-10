use axum::{Json, extract::State};
use serde::Serialize;

use crate::{AppState, auth::AuthSession, update};

/// Estado da atualização automática exposto à interface. O processo HTTP é
/// somente leitura: quem baixa, assina e troca o binário é o `cais update`
/// rodando como root pelo systemd.
#[derive(Debug, Serialize)]
pub struct UpdateStatusResponse {
    pub enabled: bool,
    pub interval_hours: u32,
    pub maintenance_window: String,
    pub current_version: &'static str,
    pub last_check_ms: i64,
    pub last_attempt_ms: i64,
    pub last_apply_ms: i64,
    pub last_error_ms: i64,
    pub last_status: String,
    pub available_version: Option<String>,
    pub last_error: Option<String>,
}

pub async fn status(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Json<UpdateStatusResponse> {
    let path = state.update_state_path.clone();
    let read = tokio::task::spawn_blocking(move || update::read_state(&path)).await;

    let (
        last_status,
        last_check_ms,
        last_attempt_ms,
        last_apply_ms,
        last_error_ms,
        available,
        error,
    ) = match read {
        Ok(Ok(value)) => (
            value.last_status,
            value.last_check_ms,
            value.last_attempt_ms,
            value.last_apply_ms,
            value.last_error_ms,
            value.available_version,
            value.last_error,
        ),
        _ => (
            "estado_invalido".to_string(),
            0,
            0,
            0,
            0,
            None,
            Some("não foi possível ler o estado da atualização".to_string()),
        ),
    };

    Json(UpdateStatusResponse {
        enabled: state.config.update_enabled,
        interval_hours: state.config.update_check_interval_hours,
        maintenance_window: state.config.update_maintenance_window.clone(),
        current_version: env!("CARGO_PKG_VERSION"),
        last_check_ms,
        last_attempt_ms,
        last_apply_ms,
        last_error_ms,
        last_status,
        available_version: available,
        last_error: error,
    })
}
