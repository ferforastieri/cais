//! Fundação da API do Cais.
//!
//! Este crate reúne o servidor HTTP, a configuração local e o acesso ao
//! SQLite. Nenhuma regra de negócio de navegador de arquivos entra aqui
//! antes da issue correspondente.

pub mod config;
pub mod db;

use axum::{Json, Router, routing::get};
use serde::Serialize;
use tower_http::{compression::CompressionLayer, trace::TraceLayer};

/// Resposta do endpoint de saúde usado pelo systemd, pelo proxy e pelo CI.
#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
}

/// Monta o roteador base. Rotas de produto entram em issues próprias.
pub fn router() -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/version", get(version))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn version() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: env!("CARGO_PKG_VERSION"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_returns_ok_and_json_status() {
        let response = router()
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .body(Body::empty())
                    .expect("request válida"),
            )
            .await
            .expect("resposta do roteador");

        assert_eq!(response.status(), StatusCode::OK);

        let body = response
            .into_body()
            .collect()
            .await
            .expect("corpo da resposta")
            .to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("JSON válido");

        assert_eq!(json["status"], "ok");
        assert_eq!(json["version"], env!("CARGO_PKG_VERSION"));
    }

    #[tokio::test]
    async fn unknown_route_is_not_found() {
        let response = router()
            .oneshot(
                Request::builder()
                    .uri("/api/nao-existe")
                    .body(Body::empty())
                    .expect("request válida"),
            )
            .await
            .expect("resposta do roteador");

        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}
