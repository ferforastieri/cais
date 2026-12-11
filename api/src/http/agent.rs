use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};

use crate::{AppState, agent, auth::AuthSession, http::error::ApiError};

#[derive(Debug, serde::Deserialize)]
pub struct StatusQuery {
    pub root: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpInstallBody {
    pub root: String,
}

pub async fn status(
    State(state): State<AppState>,
    Query(query): Query<StatusQuery>,
    _auth: AuthSession,
) -> Result<Json<agent::AgentStatus>, ApiError> {
    let root = query.root.filter(|value| !value.trim().is_empty());
    let worker = state.clone();
    let status = tokio::task::spawn_blocking(move || agent::status(&worker, root.as_deref()))
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(status))
}

pub async fn install_harness(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Result<(StatusCode, Json<agent::JobSnapshot>), ApiError> {
    let job = agent::start_harness_install(&state).map_err(map_error)?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}

pub async fn install_mcp(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<McpInstallBody>,
) -> Result<(StatusCode, Json<agent::JobSnapshot>), ApiError> {
    let root = body.root.trim().to_string();
    if root.is_empty() {
        return Err(ApiError::invalid_request("informe a raiz do projeto"));
    }
    let job = agent::start_mcp_install(&state, root).map_err(map_error)?;
    Ok((StatusCode::ACCEPTED, Json(job)))
}

fn map_error(error: agent::AgentError) -> ApiError {
    match error.code {
        "em_andamento" => ApiError::conflict("já existe uma instalação em andamento"),
        "parametros_invalidos" => ApiError::invalid_request(error.message),
        _ => ApiError::internal(),
    }
}
