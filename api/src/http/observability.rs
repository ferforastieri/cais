//! Log de acesso e métricas por requisição.
//!
//! A rota registrada é a rota casada pelo axum, nunca o caminho cru: um nome
//! de arquivo, query ou token enviado pelo cliente não entra no log.

use std::time::Instant;

use axum::{
    extract::{MatchedPath, Request, State},
    http::{HeaderValue, StatusCode},
    middleware::Next,
    response::Response,
};

use crate::AppState;

/// Cabeçalho com o identificador curto da requisição.
pub const REQUEST_ID_HEADER: &str = "x-request-id";
/// Rota usada quando o roteador não casou nenhum padrão (404 do fallback).
const UNMATCHED_ROUTE: &str = "<sem-rota>";

/// Executa o handler, mede a duração e registra a requisição.
///
/// O request id volta no cabeçalho para correlacionar a resposta com a linha
/// de log, inclusive em erro 5xx.
pub async fn track(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let request_id = uuid::Uuid::new_v4().simple().to_string();
    let method = request.method().clone();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|matched| matched.as_str().to_string())
        .unwrap_or_else(|| UNMATCHED_ROUTE.to_string());
    let started = Instant::now();

    request
        .extensions_mut()
        .insert(RequestId(request_id.clone()));

    let mut response = next.run(request).await;
    let elapsed = started.elapsed();
    let status = response.status();

    state
        .metrics
        .record_request(&route, status.as_u16(), elapsed);

    if let Ok(value) = HeaderValue::from_str(&request_id) {
        response.headers_mut().insert(
            axum::http::HeaderName::from_static(REQUEST_ID_HEADER),
            value,
        );
    }

    log_request(&request_id, &method, &route, status, elapsed);

    response
}

/// Identificador da requisição disponível para handlers que quiserem citá-lo.
#[derive(Debug, Clone)]
pub struct RequestId(pub String);

fn log_request(
    request_id: &str,
    method: &axum::http::Method,
    route: &str,
    status: StatusCode,
    elapsed: std::time::Duration,
) {
    let duration_ms = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX);
    let healthy_probe =
        status.is_success() && matches!(route, "/health" | "/api/health" | "/api/version");

    if healthy_probe {
        tracing::debug!(
            request_id,
            metodo = %method,
            rota = route,
            status = status.as_u16(),
            duracao_ms = duration_ms,
            "requisição"
        );
    } else {
        tracing::info!(
            request_id,
            metodo = %method,
            rota = route,
            status = status.as_u16(),
            duracao_ms = duration_ms,
            "requisição"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_id_header_is_stable() {
        assert_eq!(REQUEST_ID_HEADER, "x-request-id");
    }

    #[test]
    fn unmatched_route_does_not_carry_the_request_path() {
        assert_eq!(UNMATCHED_ROUTE, "<sem-rota>");
        assert!(!UNMATCHED_ROUTE.contains('/'));
    }
}
