//! Métricas mínimas em memória, sem stack externa.
//!
//! O processo guarda contadores de requisição, erro e latência por rota e
//! calcula o uso de disco na hora em que o endpoint protegido é lido. Nada de
//! nome de arquivo, query, cookie ou corpo entra aqui: a chave é a rota
//! casada pelo roteador.

use std::{
    collections::BTreeMap,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Serialize;

/// Abaixo disso o disco do `data_dir` entra em alerta.
pub const DISK_WARN_BYTES: u64 = 1024 * 1024 * 1024;
/// Abaixo disso o disco do `data_dir` está crítico.
pub const DISK_CRITICAL_BYTES: u64 = 256 * 1024 * 1024;

/// Limites superiores dos baldes de latência, em milissegundos. O último
/// valor é o acumulador de tudo o que passou do maior limite nomeado.
const BUCKETS_MS: [u64; 12] = [
    5,
    10,
    25,
    50,
    100,
    250,
    500,
    1_000,
    2_500,
    5_000,
    10_000,
    u64::MAX,
];

/// Alerta operacional simples, sem caminho absoluto.
#[derive(Debug, Clone, Serialize)]
pub struct Alert {
    pub code: &'static str,
    pub severity: &'static str,
    pub message: String,
}

/// Uso de disco de um diretório.
#[derive(Debug, Clone, Serialize)]
pub struct DiskUsage {
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_percent: f64,
    pub status: &'static str,
}

#[derive(Debug, Default, Clone)]
struct RouteMetric {
    count: u64,
    errors: u64,
    total_ms: u64,
    max_ms: u64,
}

#[derive(Debug, Default)]
struct Inner {
    requests: u64,
    status_2xx: u64,
    status_3xx: u64,
    status_4xx: u64,
    status_5xx: u64,
    latency_buckets: [u64; 12],
    latency_sum_ms: u64,
    latency_max_ms: u64,
    routes: BTreeMap<String, RouteMetric>,
}

/// Registro de métricas por instância do servidor.
///
/// Cada `AppState` tem o seu, para que testes não compartilhem contadores.
#[derive(Debug)]
pub struct Metrics {
    inner: Mutex<Inner>,
    started_at: Instant,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner::default()),
            started_at: Instant::now(),
        }
    }

    /// Conta uma requisição pelo caminho casado, status e duração.
    pub fn record_request(&self, route: &str, status: u16, elapsed: Duration) {
        let micros = elapsed.as_micros();
        let millis = u64::try_from(micros / 1_000).unwrap_or(u64::MAX);

        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        inner.requests = inner.requests.saturating_add(1);
        match status {
            200..=299 => inner.status_2xx = inner.status_2xx.saturating_add(1),
            300..=399 => inner.status_3xx = inner.status_3xx.saturating_add(1),
            400..=499 => inner.status_4xx = inner.status_4xx.saturating_add(1),
            500..=599 => inner.status_5xx = inner.status_5xx.saturating_add(1),
            _ => {}
        }

        inner.latency_sum_ms = inner.latency_sum_ms.saturating_add(millis);
        inner.latency_max_ms = inner.latency_max_ms.max(millis);
        for (index, bound) in BUCKETS_MS.iter().enumerate() {
            if millis <= *bound || *bound == u64::MAX {
                inner.latency_buckets[index] = inner.latency_buckets[index].saturating_add(1);
                break;
            }
        }

        let route = inner.routes.entry(route.to_string()).or_default();
        route.count = route.count.saturating_add(1);
        if status >= 500 {
            route.errors = route.errors.saturating_add(1);
        }
        route.total_ms = route.total_ms.saturating_add(millis);
        route.max_ms = route.max_ms.max(millis);
    }

    /// Uptime do processo em segundos.
    pub fn uptime_seconds(&self) -> u64 {
        self.started_at.elapsed().as_secs()
    }

    /// Cópia estável para montar a resposta JSON.
    pub fn snapshot(&self) -> MetricsSnapshot {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let mut cumulative = 0u64;
        let buckets = BUCKETS_MS
            .iter()
            .zip(inner.latency_buckets.iter())
            .map(|(bound, count)| {
                cumulative = cumulative.saturating_add(*count);
                BucketSnapshot {
                    le_ms: if *bound == u64::MAX {
                        inner.latency_max_ms
                    } else {
                        *bound
                    },
                    count: cumulative,
                }
            })
            .collect();

        let routes = inner
            .routes
            .iter()
            .map(|(route, metric)| RouteSnapshot {
                route: route.clone(),
                count: metric.count,
                errors: metric.errors,
                average_ms: if metric.count == 0 {
                    0.0
                } else {
                    round_one_decimal(metric.total_ms as f64 / metric.count as f64)
                },
                max_ms: metric.max_ms,
            })
            .collect();

        MetricsSnapshot {
            uptime_seconds: self.started_at.elapsed().as_secs(),
            requests_total: inner.requests,
            status_2xx: inner.status_2xx,
            status_3xx: inner.status_3xx,
            status_4xx: inner.status_4xx,
            status_5xx: inner.status_5xx,
            latency_sum_ms: inner.latency_sum_ms,
            latency_max_ms: inner.latency_max_ms,
            p50_ms: percentile(
                &inner.latency_buckets,
                inner.requests,
                0.50,
                inner.latency_max_ms,
            ),
            p95_ms: percentile(
                &inner.latency_buckets,
                inner.requests,
                0.95,
                inner.latency_max_ms,
            ),
            p99_ms: percentile(
                &inner.latency_buckets,
                inner.requests,
                0.99,
                inner.latency_max_ms,
            ),
            buckets,
            routes,
        }
    }
}

/// Cópia serializável dos contadores.
#[derive(Debug, Serialize)]
pub struct MetricsSnapshot {
    pub uptime_seconds: u64,
    pub requests_total: u64,
    pub status_2xx: u64,
    pub status_3xx: u64,
    pub status_4xx: u64,
    pub status_5xx: u64,
    pub latency_sum_ms: u64,
    pub latency_max_ms: u64,
    pub p50_ms: u64,
    pub p95_ms: u64,
    pub p99_ms: u64,
    pub buckets: Vec<BucketSnapshot>,
    pub routes: Vec<RouteSnapshot>,
}

#[derive(Debug, Serialize)]
pub struct BucketSnapshot {
    pub le_ms: u64,
    pub count: u64,
}

#[derive(Debug, Serialize)]
pub struct RouteSnapshot {
    pub route: String,
    pub count: u64,
    pub errors: u64,
    pub average_ms: f64,
    pub max_ms: u64,
}

fn percentile(buckets: &[u64; 12], total: u64, ratio: f64, max_ms: u64) -> u64 {
    if total == 0 {
        return 0;
    }

    let target = (total as f64 * ratio).ceil() as u64;
    let mut cumulative = 0u64;
    for (index, count) in buckets.iter().enumerate() {
        cumulative = cumulative.saturating_add(*count);
        if cumulative >= target {
            return if BUCKETS_MS[index] == u64::MAX {
                max_ms
            } else {
                BUCKETS_MS[index]
            };
        }
    }

    max_ms
}

fn round_one_decimal(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Uso de disco via `statvfs`, sem seguir caminho simbólico extra.
#[cfg(unix)]
pub fn disk_usage(path: &Path) -> Option<DiskUsage> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let raw = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `raw` é um C string válido e `stats` é escrito pela chamada.
    let mut stats = unsafe { std::mem::zeroed::<libc::statvfs>() };
    // SAFETY: os ponteiros apontam para memória válida durante a chamada.
    let result = unsafe { libc::statvfs(raw.as_ptr(), &mut stats) };
    if result != 0 {
        return None;
    }

    let block = stats.f_frsize.max(1);
    let total = stats.f_blocks.saturating_mul(block);
    let free = stats.f_bavail.saturating_mul(block);
    if total == 0 {
        return None;
    }

    let used = total.saturating_sub(free);
    Some(DiskUsage {
        total_bytes: total,
        free_bytes: free,
        used_percent: round_one_decimal(used as f64 / total as f64 * 100.0),
        status: disk_status(free),
    })
}

#[cfg(not(unix))]
pub fn disk_usage(_path: &Path) -> Option<DiskUsage> {
    None
}

fn disk_status(free: u64) -> &'static str {
    if free < DISK_CRITICAL_BYTES {
        "critico"
    } else if free < DISK_WARN_BYTES {
        "baixo"
    } else {
        "ok"
    }
}

/// Alertas de disco para o `data_dir`, sem expor o caminho.
pub fn disk_alerts(usage: Option<&DiskUsage>) -> Vec<Alert> {
    disk_alerts_for("dados", usage)
}

/// Alertas de disco para um rótulo qualquer (nome de raiz ou `data_dir`).
pub fn disk_alerts_for(label: &str, usage: Option<&DiskUsage>) -> Vec<Alert> {
    let Some(usage) = usage else {
        return Vec::new();
    };

    match usage.status {
        "critico" => vec![Alert {
            code: "disco_critico",
            severity: "critico",
            message: format!(
                "o disco de {label} tem {:.1} GiB livres; abaixo do mínimo crítico de 0.25 GiB",
                usage.free_bytes as f64 / 1024.0 / 1024.0 / 1024.0
            ),
        }],
        "baixo" => vec![Alert {
            code: "disco_baixo",
            severity: "aviso",
            message: format!(
                "o disco de {label} tem {:.1} GiB livres; abaixo do mínimo de 1 GiB",
                usage.free_bytes as f64 / 1024.0 / 1024.0 / 1024.0
            ),
        }],
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_requests_status_and_routes() {
        let metrics = Metrics::new();
        metrics.record_request("/health", 200, Duration::from_millis(3));
        metrics.record_request("/api/roots/{root}/entries", 500, Duration::from_millis(120));
        metrics.record_request("/api/roots/{root}/entries", 200, Duration::from_millis(30));

        let snapshot = metrics.snapshot();
        assert_eq!(snapshot.requests_total, 3);
        assert_eq!(snapshot.status_2xx, 2);
        assert_eq!(snapshot.status_5xx, 1);
        assert_eq!(snapshot.latency_max_ms, 120);
        assert_eq!(snapshot.routes.len(), 2);

        let entries = snapshot
            .routes
            .iter()
            .find(|route| route.route == "/api/roots/{root}/entries")
            .expect("rota contada");
        assert_eq!(entries.count, 2);
        assert_eq!(entries.errors, 1);
        assert_eq!(entries.max_ms, 120);
        assert_eq!(entries.average_ms, 75.0);
    }

    #[test]
    fn percentiles_stay_inside_the_bucket_bounds() {
        let metrics = Metrics::new();
        for _ in 0..95 {
            metrics.record_request("/api/roots", 200, Duration::from_millis(4));
        }
        for _ in 0..4 {
            metrics.record_request("/api/roots", 200, Duration::from_millis(700));
        }
        metrics.record_request("/api/roots", 200, Duration::from_millis(9_000));

        let snapshot = metrics.snapshot();
        assert_eq!(snapshot.p50_ms, 5);
        assert_eq!(snapshot.p95_ms, 5);
        assert_eq!(snapshot.p99_ms, 1_000);
        assert_eq!(snapshot.latency_max_ms, 9_000);
    }

    #[test]
    fn disk_alerts_use_the_fixed_thresholds() {
        let critical = DiskUsage {
            total_bytes: 10 * 1024 * 1024 * 1024,
            free_bytes: DISK_CRITICAL_BYTES - 1,
            used_percent: 99.0,
            status: "critico",
        };
        let alerts = disk_alerts(Some(&critical));
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].code, "disco_critico");
        assert_eq!(alerts[0].severity, "critico");

        let low = DiskUsage {
            total_bytes: 10 * 1024 * 1024 * 1024,
            free_bytes: DISK_WARN_BYTES - 1,
            used_percent: 90.0,
            status: "baixo",
        };
        assert_eq!(disk_alerts(Some(&low))[0].code, "disco_baixo");

        let ok = DiskUsage {
            total_bytes: 10 * 1024 * 1024 * 1024,
            free_bytes: DISK_WARN_BYTES,
            used_percent: 50.0,
            status: "ok",
        };
        assert!(disk_alerts(Some(&ok)).is_empty());
        assert!(disk_alerts(None).is_empty());
    }

    #[test]
    fn disk_usage_reads_the_current_directory() {
        let usage = disk_usage(Path::new(".")).expect("statvfs do diretório atual");
        assert!(usage.total_bytes > 0);
        assert!(usage.used_percent <= 100.0);
    }
}
