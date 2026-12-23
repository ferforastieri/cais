use std::{net::SocketAddr, time::Instant};

use axum::{
    Json,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState, auth, db,
    http::{cookies, error::ApiError},
    share,
};

#[derive(Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Credentials")
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Serialize)]
pub struct SetupStatus {
    pub needs_setup: bool,
}

#[derive(Debug, Serialize)]
pub struct CsrfResponse {
    pub csrf_token: String,
}

#[derive(Debug, Serialize)]
pub struct UserView {
    pub username: String,
    pub role: String,
}

#[derive(Debug, Serialize)]
pub struct SessionResponse {
    pub authenticated: bool,
    pub user: UserView,
}

/// Informa se o primeiro acesso ainda precisa criar o administrador.
pub async fn setup_status(State(state): State<AppState>) -> Result<Json<SetupStatus>, ApiError> {
    let connection = state.db();
    let users = auth::count_users(&connection).map_err(ApiError::database)?;

    Ok(Json(SetupStatus {
        needs_setup: users == 0,
    }))
}

/// Emite o token CSRF exigido pelas mutações.
///
/// Sem sessão, o token é anônimo e fica no cookie `cais_csrf`. Com sessão, o
/// token é ligado ao hash guardado na linha da sessão; se o cookie sumiu, o
/// token é rotacionado no servidor.
pub async fn csrf(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let ttl = state.config.session_ttl_seconds();
    let secure = cookies::request_is_secure(&headers, peer, &state.config);
    let existing = cookies::csrf_cookie(&headers);
    let session = auth::session_from_headers(&headers, &state)?;

    let mut rotation = None;
    let token = match session {
        Some(session) => match existing {
            Some(token)
                if auth::constant_time_eq(
                    auth::hash_token(&token).as_bytes(),
                    session.csrf_hash.as_bytes(),
                ) =>
            {
                token
            }
            _ => {
                let token = auth::random_token();
                rotation = Some((session.id, auth::hash_token(&token)));
                token
            }
        },
        None => existing.unwrap_or_else(auth::random_token),
    };

    if let Some((session_id, csrf_hash)) = rotation {
        let connection = state.db();
        auth::rotate_session_csrf(&connection, session_id, &csrf_hash)
            .map_err(ApiError::database)?;
    }

    let mut response = Json(CsrfResponse {
        csrf_token: token.clone(),
    })
    .into_response();
    let mut response_headers = HeaderMap::new();
    cookies::set_csrf_cookie(&mut response_headers, &token, ttl, secure);
    append_headers(&mut response, &response_headers);

    Ok(response)
}

/// Cria o primeiro administrador. Só funciona enquanto não existe usuário.
pub async fn setup(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    payload: Result<Json<Credentials>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(credentials) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let username = auth::validate_username(&credentials.username).map_err(ApiError::bad_request)?;
    auth::validate_password(&credentials.password).map_err(ApiError::bad_request)?;

    {
        let connection = state.db();
        let users = auth::count_users(&connection).map_err(ApiError::database)?;
        if users > 0 {
            return Err(ApiError::conflict("o administrador já foi criado"));
        }
    }

    let password_hash = hash_password_for(&state, credentials.password.clone()).await?;
    let now = auth::now_seconds();

    let (user, tokens) = {
        let connection = state.db();
        let inserted = auth::insert_first_admin(&connection, &username, &password_hash, now)
            .map_err(ApiError::database)?;

        if !inserted {
            return Err(ApiError::conflict("o administrador já foi criado"));
        }

        let user = auth::find_user(&connection, &username)
            .map_err(ApiError::database)?
            .ok_or_else(ApiError::internal)?;
        let tokens = auth::create_session(
            &connection,
            user.id,
            state.config.session_ttl_seconds(),
            now,
        )
        .map_err(ApiError::database)?;

        (user, tokens)
    };

    tracing::info!(usuario = %user.username, "administrador criado no primeiro acesso");

    Ok(authenticated_response(
        &state,
        &headers,
        peer,
        StatusCode::CREATED,
        &user,
        &tokens,
    ))
}

/// Autentica o administrador e abre uma sessão nova.
pub async fn login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    payload: Result<Json<Credentials>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(credentials) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let user = verify_credentials(
        &state,
        &headers,
        peer,
        &credentials.username,
        &credentials.password,
    )
    .await?;
    let now_seconds = auth::now_seconds();
    let tokens = {
        let connection = state.db();
        auth::create_session(
            &connection,
            user.id,
            state.config.session_ttl_seconds(),
            now_seconds,
        )
        .map_err(ApiError::database)?
    };

    tracing::info!(usuario = %user.username, "login efetuado");

    Ok(authenticated_response(
        &state,
        &headers,
        peer,
        StatusCode::OK,
        &user,
        &tokens,
    ))
}

/// Login de aparelho: troca usuário/senha por um token Bearer durável.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceLoginRequest {
    pub username: String,
    pub password: String,
    pub device_id: Option<String>,
    pub name: String,
    pub platform: String,
    pub push_token: Option<String>,
    pub app_version: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DeviceLoginResponse {
    pub token: String,
    pub device: share::DeviceView,
    pub user: UserView,
}

/// Autentica o usuário e registra/atualiza o aparelho, devolvendo o token
/// que o app e o serviço em segundo plano usam em `Authorization: Bearer`.
pub async fn device_login(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    payload: Result<Json<DeviceLoginRequest>, JsonRejection>,
) -> Result<Json<DeviceLoginResponse>, ApiError> {
    let Json(body) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let device_id = body
        .device_id
        .as_deref()
        .map(share::validate_device_id)
        .transpose()
        .map_err(ApiError::invalid_request)?;
    let name = share::validate_device_name(&body.name).map_err(ApiError::invalid_request)?;
    let platform = share::validate_platform(&body.platform).map_err(ApiError::invalid_request)?;
    let push_token = share::validate_push_token(body.push_token.as_deref())
        .map_err(ApiError::invalid_request)?;
    let app_version = share::validate_app_version(body.app_version.as_deref())
        .map_err(ApiError::invalid_request)?;

    let user = verify_credentials(&state, &headers, peer, &body.username, &body.password).await?;

    let now_ms = db::now_ms();
    let (token, device) = {
        let connection = state.db();
        share::login_device(
            &connection,
            user.id,
            share::DeviceLoginInput {
                device_id: device_id.as_deref(),
                name: &name,
                platform: &platform,
                app_version: app_version.as_deref(),
                push_token: push_token.as_deref(),
            },
            now_ms,
        )
        .map_err(ApiError::database)?
    };

    tracing::info!(usuario = %user.username, aparelho = %log_safe(&device.name), "login de aparelho efetuado");

    Ok(Json(DeviceLoginResponse {
        token,
        device: device.view(Some(&device.id), &user.username),
        user: UserView {
            username: user.username,
            role: user.role,
        },
    }))
}

/// Calcula Argon2id respeitando o teto global de hashes simultâneos.
pub(crate) async fn hash_password_for(
    state: &AppState,
    password: String,
) -> Result<String, ApiError> {
    let permit = state
        .argon2_permit()
        .ok_or_else(ApiError::too_many_attempts)?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        auth::hash_password(&password)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(|_| ApiError::internal())
}

/// Verifica credenciais com throttle por IP+conta e por IP, sem revelar se o
/// usuário existe. Usado pelo login web e pelo login de aparelho.
async fn verify_credentials(
    state: &AppState,
    headers: &HeaderMap,
    peer: SocketAddr,
    raw_username: &str,
    password: &str,
) -> Result<auth::User, ApiError> {
    let username = raw_username.trim().to_string();
    let account = username.to_ascii_lowercase();
    let ip = cookies::forwarded_client_ip(headers, peer, &state.config);
    // Chaves separadas: um IP atacante não bloqueia a conta para outros IPs.
    let pair_key = format!("{ip}|{account}");
    let ip_key = ip.to_string();
    let now = Instant::now();

    {
        let mut throttle = state.login_throttle();
        if throttle.is_pair_blocked(&pair_key, now) || throttle.is_ip_blocked(&ip_key, now) {
            return Err(ApiError::too_many_attempts());
        }
    }

    if username.is_empty() || username.len() > 64 || password.len() > auth::PASSWORD_MAX_BYTES {
        record_failed_login(state, &pair_key, &ip_key);
        return Err(ApiError::invalid_credentials());
    }

    let user = {
        let connection = state.db();
        auth::find_user(&connection, &username).map_err(ApiError::database)?
    };

    let verified = {
        let permit = state
            .argon2_permit()
            .ok_or_else(ApiError::too_many_attempts)?;
        let password = password.to_string();
        let candidate = user.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            auth::verify_login(&password, candidate.as_ref())
        })
        .await
        .map_err(|_| ApiError::internal())?
    };

    if !verified {
        record_failed_login(state, &pair_key, &ip_key);
        tracing::warn!(usuario = %log_safe(&username), "tentativa de login falhou");
        return Err(ApiError::invalid_credentials());
    }

    let user = user.ok_or_else(ApiError::invalid_credentials)?;

    {
        let mut throttle = state.login_throttle();
        throttle.clear(&pair_key);
    }

    Ok(user)
}

/// Encerra a sessão no servidor e limpa os cookies.
pub async fn logout(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Response, ApiError> {
    if let Some(device_id) = session.device_id.as_deref() {
        let connection = state.db();
        share::revoke_device(&connection, device_id, db::now_ms()).map_err(ApiError::database)?;
        tracing::info!(usuario = %session.username, "logout de aparelho efetuado");
        return Ok(StatusCode::NO_CONTENT.into_response());
    }

    {
        let connection = state.db();
        auth::delete_session(&connection, session.id).map_err(ApiError::database)?;
    }
    state.close_session_streams(session.id);

    tracing::info!(usuario = %session.username, "logout efetuado");

    let secure = cookies::request_is_secure(&headers, peer, &state.config);
    let mut response_headers = HeaderMap::new();
    cookies::clear_auth_cookies(&mut response_headers, secure);

    let mut response = StatusCode::NO_CONTENT.into_response();
    append_headers(&mut response, &response_headers);

    Ok(response)
}

/// Renova a sessão autenticada (expiração deslizante) sem trocar o token.
///
/// Reemite os cookies com o novo prazo; sem isso o navegador descartaria o
/// cookie no TTL original mesmo com a sessão estendida no servidor.
pub async fn renew(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Response, ApiError> {
    let now = auth::now_seconds();
    let renewed = {
        let connection = state.db();
        auth::renew_session(
            &connection,
            session.id,
            session.created_at,
            now,
            state.config.session_ttl_seconds(),
        )
        .map_err(ApiError::database)?
    };
    let Some(expires_at) = renewed else {
        return Err(ApiError::unauthorized());
    };
    let max_age = (expires_at - now).max(1);
    let csrf_token = cookies::csrf_cookie(&headers).filter(|token| {
        auth::constant_time_eq(
            auth::hash_token(token).as_bytes(),
            session.csrf_hash.as_bytes(),
        )
    });
    let secure = cookies::request_is_secure(&headers, peer, &state.config);
    tracing::debug!(usuario = %session.username, "sessão renovada");

    let mut response = Json(SessionResponse {
        authenticated: true,
        user: UserView {
            username: session.username,
            role: session.role,
        },
    })
    .into_response();
    let mut response_headers = HeaderMap::new();
    if let Some(token) = cookies::session_cookie(&headers) {
        cookies::set_session_cookie(&mut response_headers, &token, max_age, secure);
    }
    if let Some(token) = csrf_token {
        cookies::set_csrf_cookie(&mut response_headers, &token, max_age, secure);
    }
    append_headers(&mut response, &response_headers);

    Ok(response)
}

/// Devolve o usuário autenticado. Sem sessão, responde 401.
pub async fn session(auth::AuthSession(session): auth::AuthSession) -> Json<SessionResponse> {
    Json(SessionResponse {
        authenticated: true,
        user: UserView {
            username: session.username,
            role: session.role,
        },
    })
}

fn record_failed_login(state: &AppState, pair_key: &str, ip_key: &str) {
    let now = Instant::now();
    let mut throttle = state.login_throttle();
    throttle.record_failure(pair_key, now);
    throttle.record_failure(ip_key, now);
}

/// Mantém o nome de usuário logável sem permitir quebra de linha ou controle.
fn log_safe(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_graphic() || *character == ' ')
        .take(64)
        .collect()
}

fn authenticated_response(
    state: &AppState,
    request_headers: &HeaderMap,
    peer: SocketAddr,
    status: StatusCode,
    user: &auth::User,
    tokens: &auth::SessionTokens,
) -> Response {
    let secure = cookies::request_is_secure(request_headers, peer, &state.config);
    let ttl = state.config.session_ttl_seconds();
    let mut response_headers = HeaderMap::new();
    cookies::set_session_cookie(&mut response_headers, &tokens.token, ttl, secure);
    cookies::set_csrf_cookie(&mut response_headers, &tokens.csrf_token, ttl, secure);

    let mut response = (
        status,
        Json(SessionResponse {
            authenticated: true,
            user: UserView {
                username: user.username.clone(),
                role: user.role.clone(),
            },
        }),
    )
        .into_response();
    append_headers(&mut response, &response_headers);

    response
}

fn append_headers(response: &mut Response, headers: &HeaderMap) {
    for (name, value) in headers {
        response.headers_mut().append(name.clone(), value.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_debug_redacts_password() {
        let credentials = Credentials {
            username: "admin".to_string(),
            password: "senha-que-nao-pode-vazar".to_string(),
        };

        let printed = format!("{credentials:?}");
        assert!(!printed.contains("senha-que-nao-pode-vazar"));
        assert!(printed.contains("[REDACTED]"));
    }
}
