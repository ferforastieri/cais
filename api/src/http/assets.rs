use axum::{
    body::Body,
    http::{HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use rust_embed::RustEmbed;

/// Build da web embutido no binário.
///
/// O `build.rs` cria um placeholder quando `app/dist` ainda não existe, para
/// que `cargo test` funcione sem build circular. Em debug, o teste de assets
/// pula o index real quando vê o placeholder; em release, o `build.rs` recusa
/// subir com placeholder, então a garantia de front real continua no build.
/// O `npm run verify` gera o build real antes de compilar o Rust.
#[derive(RustEmbed)]
#[folder = "../app/dist"]
struct Assets;

/// Serve um arquivo estático ou o `index.html` para rotas do SPA.
pub async fn serve(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, HeaderValue::from_static("GET, HEAD"))],
            "método não suportado",
        )
            .into_response();
    }

    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    if let Some(asset) = Assets::get(path) {
        return asset_response(path, asset.data.into_owned(), &method);
    }

    // Um arquivo ausente não deve virar o HTML do SPA; isso confunde cache e
    // clientes que esperam JavaScript ou CSS.
    if path
        .rsplit('/')
        .next()
        .is_some_and(|name| name.contains('.'))
    {
        return (StatusCode::NOT_FOUND, "arquivo não encontrado").into_response();
    }

    match Assets::get("index.html") {
        Some(index) => {
            let mut response = asset_response("index.html", index.data.into_owned(), &method);
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            response
        }
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            "front não embutido; rode npm run build",
        )
            .into_response(),
    }
}

fn asset_response(path: &str, data: Vec<u8>, method: &Method) -> Response {
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    let cache = if path.starts_with("assets/") || path.starts_with("_expo/static/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(data)
    };

    let mut response = Response::new(body);
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime.as_ref())
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));

    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn serves_index_for_root_and_spa_routes() {
        let root = serve(Method::GET, Uri::from_static("/")).await;
        assert_eq!(root.status(), StatusCode::OK);
        assert_eq!(
            root.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html")
        );

        let spa = serve(Method::GET, Uri::from_static("/qualquer/rota")).await;
        assert_eq!(spa.status(), StatusCode::OK);
        let body = to_bytes(spa.into_body(), 1024 * 1024)
            .await
            .expect("corpo")
            .to_vec();
        let html = String::from_utf8_lossy(&body);
        if html.contains("Front não construído") {
            eprintln!(
                "assets: app/dist ainda é o placeholder do build.rs; teste do index do Expo pulado. Rode `npm run build` para validar o front real."
            );
            return;
        }

        assert!(html.contains("id=\"root\""), "index do Expo esperado");
    }

    #[tokio::test]
    async fn rejects_non_read_methods() {
        let response = serve(Method::POST, Uri::from_static("/")).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn missing_asset_is_not_spa_fallback() {
        let response = serve(Method::GET, Uri::from_static("/assets/nao-existe.js")).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
