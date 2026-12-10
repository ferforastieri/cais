pub mod assets;
pub mod auth_routes;
pub mod cookies;
pub mod csrf;
pub mod error;
pub mod health;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderValue, Method, Uri, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use tower_http::set_header::SetResponseHeaderLayer;

use crate::AppState;

/// Rotas sob `/api`. Toda mutação passa pelo guard CSRF.
pub fn api_router(state: AppState) -> Router<AppState> {
    Router::new()
        .route("/health", get(health::health))
        .route("/version", get(health::version))
        .route("/setup/status", get(auth_routes::setup_status))
        .route("/setup", post(auth_routes::setup))
        .route("/auth/csrf", get(auth_routes::csrf))
        .route("/auth/login", post(auth_routes::login))
        .route("/auth/logout", post(auth_routes::logout))
        .route("/auth/session", get(auth_routes::session))
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(state, csrf::guard))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
}

async fn not_found() -> Response {
    error::ApiError::not_found().into_response()
}

/// Fallback do topo: rotas de API e `/health/` nunca viram HTML do SPA.
pub async fn fallback(method: Method, uri: Uri) -> Response {
    let path = uri.path();
    let normalized = path.trim_end_matches('/');

    if normalized == "/health" || normalized == "/api" || path.starts_with("/api/") {
        return error::ApiError::not_found().into_response();
    }

    assets::serve(method, uri).await
}
