pub mod agent;
pub mod assets;
pub mod auth_routes;
pub mod chat;
pub mod content;
pub mod cookies;
pub mod csrf;
pub mod error;
pub mod events;
pub mod files;
pub mod health;
pub mod mcp;
pub mod metrics;
pub mod observability;
pub mod operations;
pub mod search;
pub mod settings;
pub mod share;
pub mod update;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderValue, Method, Uri, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use tower_http::set_header::SetResponseHeaderLayer;

use crate::AppState;

/// Rotas sob `/api`. Toda mutação passa pelo guard CSRF.
pub fn api_router(state: AppState) -> Router<AppState> {
    Router::new()
        .route("/health", get(health::health))
        .route("/version", get(health::version))
        .route("/metrics", get(metrics::metrics))
        .route("/setup/status", get(auth_routes::setup_status))
        .route("/setup", post(auth_routes::setup))
        .route("/auth/csrf", get(auth_routes::csrf))
        .route("/auth/login", post(auth_routes::login))
        .route("/auth/logout", post(auth_routes::logout))
        .route("/auth/renew", post(auth_routes::renew))
        .route("/auth/session", get(auth_routes::session))
        .route("/auth/device-login", post(auth_routes::device_login))
        .route("/devices", get(share::list_devices))
        .route(
            "/devices/me",
            get(share::current_device)
                .patch(share::update_device)
                .delete(share::revoke_device),
        )
        .route(
            "/share/transfers",
            get(share::list_transfers).post(share::create_transfer),
        )
        .route("/share/transfers/inbox", get(share::inbox))
        .route(
            "/share/transfers/{id}",
            get(share::transfer_status)
                .put(share::upload_chunk)
                .delete(share::cancel_transfer),
        )
        .route(
            "/share/transfers/{id}/complete",
            post(share::complete_transfer),
        )
        .route(
            "/share/transfers/{id}/download",
            get(share::download_transfer),
        )
        .route("/share/transfers/{id}/ack", post(share::ack_transfer))
        .route("/roots", get(files::roots))
        .route(
            "/settings/roots",
            get(settings::list_roots).post(settings::add_root),
        )
        .route(
            "/settings/roots/{name}",
            put(settings::update_root).delete(settings::remove_root),
        )
        .route("/roots/{root}/entries", get(files::entries))
        .route("/roots/{root}/search", get(search::search))
        .route("/search/{search_id}", delete(search::cancel))
        .route("/roots/{root}/events", get(events::stream))
        .route("/roots/{root}/file", get(content::read).put(content::save))
        .route("/roots/{root}/raw", get(content::raw))
        .route(
            "/roots/{root}/directories",
            post(operations::make_directory),
        )
        .route("/roots/{root}/rename", post(operations::rename))
        .route("/roots/{root}/copy", post(operations::copy))
        .route("/roots/{root}/move", post(operations::move_entry))
        .route("/roots/{root}/delete", delete(operations::delete_entry))
        .route("/roots/{root}/uploads", post(operations::create_upload))
        .route(
            "/uploads/{id}",
            get(operations::upload_status)
                .patch(operations::upload_chunk)
                .delete(operations::abort_upload),
        )
        .route("/uploads/{id}/complete", post(operations::complete_upload))
        .route(
            "/trash",
            get(operations::trash_list).delete(operations::empty_trash),
        )
        .route("/trash/{id}/restore", post(operations::restore))
        .route("/update/status", get(update::status))
        .route("/agent/status", get(agent::status))
        .route("/agent/harness/install", post(agent::install_harness))
        .route("/agent/mcp/install", post(agent::install_mcp))
        .route("/agent/auth", get(agent::auth))
        .route("/agent/auth/api-key", post(agent::auth_api_key))
        .route(
            "/agent/auth/oauth/authorize",
            post(agent::auth_oauth_authorize),
        )
        .route(
            "/agent/auth/oauth/callback",
            post(agent::auth_oauth_callback),
        )
        .route("/chat/config", get(chat::get_config).put(chat::put_config))
        .route("/chat/model", get(chat::get_models).put(chat::put_model))
        .route("/chat/test", post(chat::test_config))
        .route(
            "/chat/session",
            get(chat::get_session).post(chat::create_session),
        )
        .route(
            "/chat/send",
            post(chat::send).layer(DefaultBodyLimit::max(18 * 1024 * 1024)),
        )
        .route("/chat/sessions/{id}/stop", post(chat::stop))
        .route(
            "/chat/sessions/{id}/permissions/{request_id}",
            post(chat::reply_permission),
        )
        .route("/chat/sessions/{id}", delete(chat::delete_session))
        .route("/mcp/tokens", get(mcp::list_tokens).post(mcp::create_token))
        .route("/mcp/tokens/{id}", delete(mcp::revoke_token))
        .route("/mcp/audit", get(mcp::list_audit))
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(state, csrf::guard))
        .layer(SetResponseHeaderLayer::if_not_present(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
}

async fn not_found() -> Response {
    error::ApiError::not_found().into_response()
}

/// Fallback do topo: rotas de API e `/health/` nunca viram HTML do SPA.
///
/// A checagem roda sobre o caminho decodificado e com barras normalizadas para
/// que `%2F`, `//api/` e `;parâmetro` não escapem do 404 de API.
pub async fn fallback(method: Method, uri: Uri) -> Response {
    if is_reserved_api_path(uri.path()) {
        return error::ApiError::not_found().into_response();
    }

    assets::serve(method, uri).await
}

fn is_reserved_api_path(path: &str) -> bool {
    let normalized = normalize_lookup_path(path);
    let first = normalized
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default();

    matches!(first, "api" | "health" | "mcp")
}

fn normalize_lookup_path(path: &str) -> String {
    let decoded = decode_percent(path);
    let mut normalized = String::with_capacity(decoded.len());
    let mut previous_slash = false;

    for character in decoded.chars() {
        if character == '/' {
            if !previous_slash {
                normalized.push('/');
            }
            previous_slash = true;
        } else {
            normalized.push(character);
            previous_slash = false;
        }
    }

    normalized
}

fn decode_percent(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
        {
            decoded.push(high * 16 + low);
            index += 3;
            continue;
        }

        decoded.push(bytes[index]);
        index += 1;
    }

    String::from_utf8_lossy(&decoded).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::is_reserved_api_path;

    #[test]
    fn reserved_paths_are_decoded_and_normalized() {
        for path in [
            "/api",
            "/api/",
            "/api/setup",
            "/api%2Fsetup",
            "/api;x",
            "//api/setup",
            "/%61pi/setup",
            "/health",
            "/health/",
            "/health%2F",
            "/mcp",
            "/mcp/",
            "/mcp%2Ftokens",
        ] {
            assert!(is_reserved_api_path(path), "{path} deveria ser reservado");
        }

        for path in ["/", "/apix", "/healthcheck", "/qualquer/rota"] {
            assert!(
                !is_reserved_api_path(path),
                "{path} deveria cair no fallback do SPA"
            );
        }
    }
}
