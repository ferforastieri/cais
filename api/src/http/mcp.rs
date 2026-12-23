use axum::{
    Json,
    body::Bytes,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    AppState,
    auth::AuthSession,
    db::{self, McpAuditRecord, McpTokenRecord},
    http::error::ApiError,
    mcp,
};

/// Resposta de token sem hash e sem valor em claro.
#[derive(Debug, Serialize)]
pub struct TokenView {
    pub id: String,
    pub name: String,
    pub roots: Vec<String>,
    pub operations: Vec<String>,
    pub denied_globs: Vec<String>,
    pub max_bytes: u64,
    pub rate_per_minute: u32,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub last_used_ms: Option<i64>,
    pub revoked_at_ms: Option<i64>,
    pub active: bool,
}

impl TokenView {
    fn from_record(record: McpTokenRecord, now_ms: i64) -> Self {
        let active = mcp::token_active(&record, now_ms);
        Self {
            id: record.id,
            name: record.name,
            roots: record.roots,
            operations: record.operations,
            denied_globs: record.denied_globs,
            max_bytes: record.max_bytes,
            rate_per_minute: record.rate_per_minute,
            created_at_ms: record.created_at_ms,
            expires_at_ms: record.expires_at_ms,
            last_used_ms: record.last_used_ms,
            revoked_at_ms: record.revoked_at_ms,
            active,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct TokensResponse {
    pub tokens: Vec<TokenView>,
}

#[derive(Debug, Serialize)]
pub struct CreatedTokenResponse {
    /// Valor em claro: só aparece nesta resposta.
    pub token: String,
    pub info: TokenView,
}

#[derive(Debug, Serialize)]
pub struct AuditResponse {
    pub items: Vec<McpAuditRecord>,
}

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub limit: Option<usize>,
}

/// POST /mcp: JSON-RPC do MCP com `Authorization: Bearer <token>`.
pub async fn endpoint(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(plaintext) = bearer_token(&headers) else {
        return unauthorized();
    };

    if !state.mcp_rate.allow(&format!("http-ip:{}", peer.ip()), 240) {
        return too_many_requests();
    }

    let token = {
        let connection = state.db();
        match mcp::authenticate(&connection, &plaintext, db::now_ms()) {
            Ok(Some(token)) => token,
            Ok(None) => return unauthorized(),
            Err(error) => return ApiError::database(error).into_response(),
        }
    };

    let Some(permit) = state.mcp_concurrency.try_acquire(&token.id) else {
        return too_many_requests();
    };

    let payload: Value = match serde_json::from_slice(&body) {
        Ok(payload) => payload,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": "JSON inválido" }
                })),
            )
                .into_response();
        }
    };

    let peer_ip = peer.ip().to_string();
    let config = state.runtime_config();
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if let Some(path) = state.database_path.clone() {
            let connection = db::open(&path).map_err(|_| ())?;
            return Ok(mcp::handle_rpc(
                &config,
                &connection,
                &token,
                &state.mcp_rate,
                "http",
                Some(&peer_ip),
                payload,
            ));
        }

        let connection = state.db();
        Ok(mcp::handle_rpc(
            &config,
            &connection,
            &token,
            &state.mcp_rate,
            "http",
            Some(&peer_ip),
            payload,
        ))
    })
    .await;

    match task {
        Ok(Ok(Some(response))) => {
            let mut response = Json(response).into_response();
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Ok(Ok(None)) => StatusCode::ACCEPTED.into_response(),
        Ok(Err(())) => ApiError::internal().into_response(),
        Err(error) => {
            tracing::error!(%error, "falha na tarefa MCP");
            ApiError::internal().into_response()
        }
    }
}

/// GET /mcp não abre SSE nesta versão; o cliente deve usar POST.
pub async fn method_not_allowed() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST")],
        Json(json!({ "error": "use POST para o transporte MCP" })),
    )
        .into_response()
}

pub async fn list_tokens(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Result<Json<TokensResponse>, ApiError> {
    let connection = state.db();
    let now = db::now_ms();
    let records = db::list_mcp_tokens(&connection).map_err(ApiError::database)?;
    Ok(Json(TokensResponse {
        tokens: records
            .into_iter()
            .map(|record| TokenView::from_record(record, now))
            .collect(),
    }))
}

pub async fn create_token(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<mcp::NewTokenRequest>,
) -> Result<(StatusCode, Json<CreatedTokenResponse>), ApiError> {
    let connection = state.db();
    let now = db::now_ms();
    let config = state.runtime_config();
    let created = mcp::create_token(&connection, &config, body, now)
        .map_err(|error| ApiError::invalid_request(error.message))?;

    Ok((
        StatusCode::CREATED,
        Json(CreatedTokenResponse {
            token: created.plaintext,
            info: TokenView::from_record(created.record, now),
        }),
    ))
}

pub async fn revoke_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
    _auth: AuthSession,
) -> Result<StatusCode, ApiError> {
    let connection = state.db();
    let revoked =
        db::revoke_mcp_token(&connection, &id, db::now_ms()).map_err(ApiError::database)?;
    if revoked {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

pub async fn list_audit(
    State(state): State<AppState>,
    Query(query): Query<AuditQuery>,
    _auth: AuthSession,
) -> Result<Json<AuditResponse>, ApiError> {
    let limit = query.limit.unwrap_or(50).clamp(1, mcp::MAX_AUDIT_LIMIT);
    let connection = state.db();
    let items = db::list_mcp_audit(&connection, limit).map_err(ApiError::database)?;
    Ok(Json(AuditResponse { items }))
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_string())
}

fn unauthorized() -> Response {
    let mut response = (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "error": "token MCP ausente, inválido, revogado ou expirado",
            "code": "nao_autenticado"
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    response
}

fn too_many_requests() -> Response {
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "error": "limite de requisições MCP por minuto excedido",
            "code": "taxa_excedida"
        })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    response
}
