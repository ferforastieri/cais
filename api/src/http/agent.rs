use std::collections::BTreeMap;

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

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApiKeyBody {
    pub provider: String,
    pub api_key: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OAuthStartBody {
    pub provider: String,
    pub method: u32,
    #[serde(default)]
    pub inputs: BTreeMap<String, String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OAuthCallbackBody {
    pub provider: String,
    pub method: u32,
    pub code: Option<String>,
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

pub async fn auth(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Result<Json<agent::AgentAuthState>, ApiError> {
    let worker = state.clone();
    let result = tokio::task::spawn_blocking(move || agent::auth_state(&worker))
        .await
        .map_err(|_| ApiError::internal())?;
    Ok(Json(result.map_err(map_error)?))
}

pub async fn auth_api_key(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ApiKeyBody>,
) -> Result<StatusCode, ApiError> {
    let worker = state.clone();
    tokio::task::spawn_blocking(move || {
        agent::set_api_key(&worker, &body.provider, &body.api_key, &body.metadata)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(map_error)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn auth_oauth_authorize(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<OAuthStartBody>,
) -> Result<Json<Option<agent::OAuthAuthorization>>, ApiError> {
    let worker = state.clone();
    let result = tokio::task::spawn_blocking(move || {
        agent::start_oauth(&worker, &body.provider, body.method, &body.inputs)
    })
    .await
    .map_err(|_| ApiError::internal())?;
    Ok(Json(result.map_err(map_error)?))
}

pub async fn auth_oauth_callback(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<OAuthCallbackBody>,
) -> Result<StatusCode, ApiError> {
    let worker = state.clone();
    tokio::task::spawn_blocking(move || {
        agent::finish_oauth(&worker, &body.provider, body.method, body.code.as_deref())
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(map_error)?;
    Ok(StatusCode::NO_CONTENT)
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
        "parametros_invalidos" | "auth_recusado" | "aguardando_login" => {
            ApiError::invalid_request(error.message)
        }
        "harness_fora" | "harness_resposta" | "harness_auth" => ApiError::harness(error.message),
        _ => ApiError::internal(),
    }
}
