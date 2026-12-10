use std::{
    net::{IpAddr, SocketAddr},
    time::Instant,
};

use axum::{
    Json,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState, auth,
    config::{self, Config},
    http::{cookies, error::ApiError},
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

    let password_hash = {
        let permit = state
            .argon2_permit()
            .ok_or_else(ApiError::too_many_attempts)?;
        let password = credentials.password.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            auth::hash_password(&password)
        })
        .await
        .map_err(|_| ApiError::internal())?
        .map_err(|_| ApiError::internal())?
    };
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
    let username = credentials.username.trim().to_string();
    let account = username.to_ascii_lowercase();
    let ip = client_ip(&headers, peer, &state.config);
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

    if username.is_empty()
        || username.len() > 64
        || credentials.password.len() > auth::PASSWORD_MAX_BYTES
    {
        record_failed_login(&state, &pair_key, &ip_key);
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
        let password = credentials.password.clone();
        let candidate = user.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            auth::verify_login(&password, candidate.as_ref())
        })
        .await
        .map_err(|_| ApiError::internal())?
    };

    if !verified {
        record_failed_login(&state, &pair_key, &ip_key);
        tracing::warn!(usuario = %log_safe(&username), "tentativa de login falhou");
        return Err(ApiError::invalid_credentials());
    }

    let user = user.ok_or_else(ApiError::invalid_credentials)?;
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

    {
        let mut throttle = state.login_throttle();
        throttle.clear(&pair_key);
    }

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

/// Encerra a sessão no servidor e limpa os cookies.
pub async fn logout(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Response, ApiError> {
    {
        let connection = state.db();
        auth::delete_session(&connection, session.id).map_err(ApiError::database)?;
    }

    tracing::info!(usuario = %session.username, "logout efetuado");

    let secure = cookies::request_is_secure(&headers, peer, &state.config);
    let mut response_headers = HeaderMap::new();
    cookies::clear_auth_cookies(&mut response_headers, secure);

    let mut response = StatusCode::NO_CONTENT.into_response();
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

/// IP do cliente: peer direto, ou o primeiro `X-Forwarded-For` quando o peer
/// está explicitamente em `trusted_proxies`.
fn client_ip(headers: &HeaderMap, peer: SocketAddr, config: &Config) -> IpAddr {
    if cookies::forwarded_headers_trusted(config, peer, headers)
        && let Some(address) = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
            .and_then(|value| value.trim().parse::<IpAddr>().ok())
    {
        return config::normalize_ip(address);
    }

    config::normalize_ip(peer.ip())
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
    use axum::http::HeaderValue;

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

    #[test]
    fn proxy_header_is_used_only_when_trusted() {
        let peer: SocketAddr = "192.0.2.1:5000".parse().expect("peer válido");
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("203.0.113.9, 10.0.0.1"),
        );

        let trusted = Config {
            trust_proxy: true,
            trusted_proxies: vec!["192.0.2.1/32".to_string()],
            ..Config::default()
        };
        let untrusted = Config {
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        };

        assert_eq!(
            client_ip(&headers, peer, &untrusted),
            "192.0.2.1".parse::<IpAddr>().expect("IP válido")
        );
        assert_eq!(
            client_ip(&headers, peer, &trusted),
            "203.0.113.9".parse::<IpAddr>().expect("IP válido")
        );
    }

    #[test]
    fn empty_trusted_proxies_ignores_forwarded_header() {
        let peer: SocketAddr = "192.0.2.1:5000".parse().expect("peer válido");
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));

        let config = Config {
            trust_proxy: true,
            trusted_proxies: Vec::new(),
            ..Config::default()
        };

        assert_eq!(
            client_ip(&headers, peer, &config),
            "192.0.2.1".parse::<IpAddr>().expect("IP válido")
        );
    }

    #[test]
    fn invalid_proxy_header_falls_back_to_peer() {
        let peer: SocketAddr = "192.0.2.1:5000".parse().expect("peer válido");
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("nao-e-um-ip"));

        let config = Config {
            trust_proxy: true,
            trusted_proxies: vec!["192.0.2.1/32".to_string()],
            ..Config::default()
        };

        assert_eq!(
            client_ip(&headers, peer, &config),
            "192.0.2.1".parse::<IpAddr>().expect("IP válido")
        );
    }

    #[test]
    fn ipv4_mapped_ipv6_is_normalized() {
        let peer: SocketAddr = "[::ffff:192.0.2.1]:5000".parse().expect("peer válido");

        assert_eq!(
            client_ip(&HeaderMap::new(), peer, &Config::default()),
            "192.0.2.1".parse::<IpAddr>().expect("IP válido")
        );
    }
}
