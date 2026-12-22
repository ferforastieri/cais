use axum::{
    extract::{Request, State},
    http::Method,
    middleware::Next,
    response::{IntoResponse, Response},
};

use crate::{
    AppState, auth,
    http::{cookies, error::ApiError},
};

/// Exige CSRF em toda mutação sob `/api`.
///
/// `POST /api/setup` e `POST /api/auth/login` são as únicas mutações sem
/// sessão; nelas vale o par cookie + cabeçalho emitido por `/api/auth/csrf`.
/// As demais exigem sessão válida e o token ligado ao hash da sessão.
pub async fn guard(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if request.method() == Method::GET
        || request.method() == Method::HEAD
        || request.method() == Method::OPTIONS
    {
        return next.run(request).await;
    }

    let path = request.uri().path().trim_end_matches('/');

    // Token de aparelho não é cookie ambiente; o navegador não o envia sozinho.
    if auth::bearer_token(request.headers()).is_some() {
        match auth::bearer_session_from_headers(request.headers(), &state) {
            Ok(Some(_)) => return next.run(request).await,
            Ok(None) => return ApiError::unauthorized().into_response(),
            Err(error) => return error.into_response(),
        }
    }

    // Login nativo troca usuário/senha por um token de aparelho; não usa cookie
    // de sessão e por isso não depende de CSRF.
    if matches!(path, "/api/auth/device-login" | "/auth/device-login") {
        return next.run(request).await;
    }

    let provided = request
        .headers()
        .get(cookies::CSRF_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    if matches!(
        path,
        "/api/setup" | "/setup" | "/api/auth/login" | "/auth/login"
    ) {
        let Some(provided) = provided else {
            return blocked();
        };
        let Some(cookie) = cookies::csrf_cookie(request.headers()) else {
            return blocked();
        };

        if auth::constant_time_eq(provided.as_bytes(), cookie.as_bytes()) {
            return next.run(request).await;
        }

        return blocked();
    }

    let Some(session_token) = cookies::session_cookie(request.headers()) else {
        return ApiError::unauthorized().into_response();
    };

    let session = {
        let connection = state.db();
        match auth::find_session(&connection, &session_token, auth::now_seconds()) {
            Ok(session) => session,
            Err(error) => return ApiError::database(error).into_response(),
        }
    };

    let Some(session) = session else {
        return ApiError::unauthorized().into_response();
    };

    let Some(provided) = provided else {
        return blocked();
    };

    if auth::constant_time_eq(
        auth::hash_token(&provided).as_bytes(),
        session.csrf_hash.as_bytes(),
    ) {
        next.run(request).await
    } else {
        blocked()
    }
}

fn blocked() -> Response {
    tracing::debug!("mutação bloqueada por CSRF ausente ou inválido");
    ApiError::forbidden_csrf().into_response()
}
