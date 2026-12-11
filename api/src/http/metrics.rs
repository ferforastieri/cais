//! Endpoint protegido de métricas operacionais.
//!
//! A resposta é pequena e estável: contadores, latência, disco e estado da
//! atualização. Nenhum caminho absoluto, query ou conteúdo de arquivo entra.

use axum::{Json, extract::State};
use serde_json::{Value, json};

use crate::{AppState, auth::AuthSession, http::error::ApiError, metrics, update};

/// `GET /api/metrics`, disponível só para a sessão do administrador.
pub async fn metrics(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<Json<Value>, ApiError> {
    if session.role != "admin" {
        return Err(ApiError::forbidden_path());
    }
    let snapshot = state.metrics.snapshot();
    let data_dir = metrics::disk_usage(&state.config.data_dir);
    let root_disks = state
        .config
        .roots
        .iter()
        .filter_map(|root| metrics::disk_usage(&root.path).map(|usage| (root.name.clone(), usage)))
        .collect::<std::collections::BTreeMap<_, _>>();

    let mut alerts = metrics::disk_alerts(data_dir.as_ref());
    for (name, usage) in &root_disks {
        alerts.extend(metrics::disk_alerts_for(name, Some(usage)));
    }

    let update_state = update::read_state(&state.update_state_path).unwrap_or_default();

    Ok(Json(json!({
        "uptime_seconds": snapshot.uptime_seconds,
        "requests": {
            "total": snapshot.requests_total,
            "status_2xx": snapshot.status_2xx,
            "status_3xx": snapshot.status_3xx,
            "status_4xx": snapshot.status_4xx,
            "status_5xx": snapshot.status_5xx,
        },
        "latency_ms": {
            "sum": snapshot.latency_sum_ms,
            "max": snapshot.latency_max_ms,
            "p50": snapshot.p50_ms,
            "p95": snapshot.p95_ms,
            "p99": snapshot.p99_ms,
            "buckets": snapshot.buckets,
        },
        "routes": snapshot.routes,
        "disk": {
            "data_dir": data_dir,
            "roots": root_disks,
        },
        "alerts": alerts,
        "update": {
            "last_status": update_state.last_status,
            "last_check_ms": update_state.last_check_ms,
            "last_attempt_ms": update_state.last_attempt_ms,
            "last_apply_ms": update_state.last_apply_ms,
            "current_version": update_state.current_version,
            "available_version": update_state.available_version,
            "last_error": update_state.last_error,
        },
    })))
}
