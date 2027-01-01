pub mod assets;
pub mod auth_routes;
pub mod content;
pub mod cookies;
pub mod csrf;
pub mod error;
pub mod events;
pub mod files;
pub mod health;
pub mod metrics;
pub mod observability;
pub mod operations;
pub mod photos;
pub mod search;
pub mod settings;
pub mod share;
pub mod update;
pub mod users;

use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderValue, Method, Uri, header},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use tower_http::{cors::CorsLayer, set_header::SetResponseHeaderLayer};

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
            "/photos/backup/check",
            post(crate::catalog::backup::check).layer(DefaultBodyLimit::max(16384)),
        )
        .route(
            "/photos/backup",
            get(crate::catalog::backup::info)
                .post(crate::catalog::backup::chunk)
                .layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route("/photos/sources", get(crate::catalog::status))
        .route(
            "/photos/scan",
            post(crate::catalog::start).delete(crate::catalog::cancel),
        )
        .route("/photos/{id}/{kind}", get(crate::catalog::media))
        .route("/albums/{album}/days", put(photos::days))
        .route("/photos", get(photos::photos))
        .route("/albums", get(photos::list).post(photos::create))
        .route(
            "/albums/{album}/readers/{reader}",
            put(photos::grant).delete(photos::revoke),
        )
        .route(
            "/albums/{album}/photos",
            put(photos::add).get(photos::items),
        )
        .route("/users", get(users::list_users).post(users::create_user))
        .route("/users/{id}", delete(users::delete_user))
        .route("/users/{id}/password", put(users::change_password))
        .route("/share/targets", get(share::list_transfer_targets))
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
        .route("/storage", get(files::storage))
        .route(
            "/settings/roots",
            get(settings::list_roots).post(settings::add_root),
        )
        .route(
            "/settings/roots/{name}",
            put(settings::update_root).delete(settings::remove_root),
        )
        .route("/roots/{root}/entries", get(files::entries))
        .route("/roots/{root}/thumbnail", get(content::thumbnail))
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
        .route("/roots/{root}/extract", post(operations::extract_zip))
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
        .fallback(not_found)
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(state, csrf::guard))
        // A interface Windows é embarcada e autentica cada chamada com Bearer.
        .layer(
            CorsLayer::new()
                .allow_origin(HeaderValue::from_static("http://tauri.localhost"))
                .allow_methods([
                    Method::GET,
                    Method::HEAD,
                    Method::POST,
                    Method::PUT,
                    Method::PATCH,
                    Method::DELETE,
                ])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::RANGE,
                    header::IF_MATCH,
                    header::IF_NONE_MATCH,
                    axum::http::HeaderName::from_static("upload-offset"),
                    axum::http::HeaderName::from_static("cf-access-client-id"),
                    axum::http::HeaderName::from_static("cf-access-client-secret"),
                ])
                .expose_headers([
                    header::CONTENT_ENCODING,
                    header::CONTENT_RANGE,
                    header::ETAG,
                ]),
        )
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
