use std::time::Instant;

use axum::{
    Json,
    extract::{State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState, auth,
    http::{cookies, error::ApiError},
};

#[derive(Debug, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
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
pub async fn csrf(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    let ttl = state.config.session_ttl_seconds();
    let secure = cookies::request_is_secure(&headers, &state.config);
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

    let password_hash =
        auth::hash_password(&credentials.password).map_err(|_| ApiError::internal())?;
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
        StatusCode::CREATED,
        &user,
        &tokens,
    ))
}

/// Autentica o administrador e abre uma sessão nova.
pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<Credentials>, JsonRejection>,
) -> Result<Response, ApiError> {
    let Json(credentials) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let username = credentials.username.trim().to_string();
    let throttle_key = username.to_ascii_lowercase();
    let now = Instant::now();

    {
        let mut throttle = state.login_throttle();
        if throttle.is_blocked(&throttle_key, now) || throttle.is_globally_blocked(now) {
            return Err(ApiError::too_many_attempts());
        }
    }

    if username.is_empty()
        || username.len() > 64
        || credentials.password.len() > auth::PASSWORD_MAX_BYTES
    {
        record_failed_login(&state, &throttle_key);
        return Err(ApiError::invalid_credentials());
    }

    let user = {
        let connection = state.db();
        auth::find_user(&connection, &username).map_err(ApiError::database)?
    };

    if !auth::verify_login(&credentials.password, user.as_ref()) {
        record_failed_login(&state, &throttle_key);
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
        throttle.clear(&throttle_key);
    }

    tracing::info!(usuario = %user.username, "login efetuado");

    Ok(authenticated_response(
        &state,
        &headers,
        StatusCode::OK,
        &user,
        &tokens,
    ))
}

/// Encerra a sessão no servidor e limpa os cookies.
pub async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Response, ApiError> {
    {
        let connection = state.db();
        auth::delete_session(&connection, session.id).map_err(ApiError::database)?;
    }

    tracing::info!(usuario = %session.username, "logout efetuado");

    let secure = cookies::request_is_secure(&headers, &state.config);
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

fn record_failed_login(state: &AppState, key: &str) {
    let now = Instant::now();
    let mut throttle = state.login_throttle();
    throttle.record_failure(key, now);
    throttle.record_global_failure(now);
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
    status: StatusCode,
    user: &auth::User,
    tokens: &auth::SessionTokens,
) -> Response {
    let secure = cookies::request_is_secure(request_headers, &state.config);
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
