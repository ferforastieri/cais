//! Fundação da API do Cais.
//!
//! Este crate reúne o servidor HTTP, a configuração local, o SQLite, a
//! autenticação do administrador e o front embutido. Regras de produto do
//! navegador de arquivos entram nas issues correspondentes.

pub mod auth;
pub mod config;
pub mod db;
pub mod filesystem;
pub mod http;
pub mod operations;
pub mod search;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, MutexGuard},
    time::Instant,
};

use anyhow::Result;
use axum::{
    Router,
    http::{HeaderName, HeaderValue, header},
    routing::get,
};
use rusqlite::Connection;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};
use tower_http::{
    compression::CompressionLayer, set_header::SetResponseHeaderLayer, trace::TraceLayer,
};

use crate::config::Config;

/// Estado compartilhado por handlers, middleware e testes.
#[derive(Clone)]
pub struct AppState {
    pub(crate) config: Arc<Config>,
    pub(crate) db: Arc<Mutex<Connection>>,
    pub(crate) started_at: Instant,
    pub(crate) login_throttle: Arc<Mutex<auth::LoginThrottle>>,
    argon2: Arc<Semaphore>,
    sse: Arc<Mutex<SseRegistry>>,
    pub(crate) search: Arc<Mutex<search::SearchRegistry>>,
}

/// Máximo de conexões SSE simultâneas por sessão.
pub(crate) const SSE_MAX_CONNECTIONS_PER_SESSION: usize = 4;

/// Contagem e canal de encerramento das conexões SSE de uma sessão.
struct SseSession {
    count: usize,
    cancel: broadcast::Sender<()>,
}

/// Registro global de conexões SSE, com teto por sessão e por processo.
#[derive(Default)]
struct SseRegistry {
    per_session: HashMap<i64, SseSession>,
    total: usize,
}

/// Devolve a vaga SSE ao ser descartado, inclusive quando o cliente cai.
pub(crate) struct SseSlot {
    registry: Arc<Mutex<SseRegistry>>,
    session_id: i64,
}

impl Drop for SseSlot {
    fn drop(&mut self) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut remove = false;

        if let Some(session) = registry.per_session.get_mut(&self.session_id) {
            session.count = session.count.saturating_sub(1);
            remove = session.count == 0;
        }

        if remove {
            registry.per_session.remove(&self.session_id);
        }

        registry.total = registry.total.saturating_sub(1);
    }
}

impl AppState {
    /// Monta o estado com uma conexão já aberta (usado por testes).
    pub fn new(config: Config, connection: Connection) -> Self {
        let _ = auth::delete_expired_sessions(&connection, auth::now_seconds());

        Self {
            config: Arc::new(config),
            db: Arc::new(Mutex::new(connection)),
            started_at: Instant::now(),
            login_throttle: Arc::new(Mutex::new(auth::LoginThrottle::default())),
            argon2: Arc::new(Semaphore::new(auth::ARGON2_MAX_CONCURRENT)),
            sse: Arc::new(Mutex::new(SseRegistry::default())),
            search: Arc::new(Mutex::new(search::SearchRegistry::default())),
        }
    }

    /// Abre o banco no diretório de dados configurado.
    pub fn from_config(config: Config) -> Result<Self> {
        config::ensure_data_dir(&config.data_dir)?;
        let connection = db::open(&config.database_path())
            .map_err(|_| anyhow::anyhow!("não foi possível abrir o SQLite"))?;

        Ok(Self::new(config, connection))
    }

    pub(crate) fn db(&self) -> MutexGuard<'_, Connection> {
        self.db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn login_throttle(&self) -> MutexGuard<'_, auth::LoginThrottle> {
        self.login_throttle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Permite no máximo `ARGON2_MAX_CONCURRENT` hashes por vez; sem vaga, 429.
    pub(crate) fn argon2_permit(&self) -> Option<OwnedSemaphorePermit> {
        self.argon2.clone().try_acquire_owned().ok()
    }

    /// Reserva uma conexão SSE para a sessão; o guard libera no drop.
    ///
    /// Devolve também o canal que o logout usa para derrubar os streams da
    /// sessão na hora. O teto global vale somando todas as sessões.
    pub(crate) fn sse_slot(&self, session_id: i64) -> Option<(SseSlot, broadcast::Receiver<()>)> {
        let mut registry = self
            .sse
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if registry.total >= self.config.sse_max_connections {
            return None;
        }

        let receiver = {
            let session = registry
                .per_session
                .entry(session_id)
                .or_insert_with(|| SseSession {
                    count: 0,
                    cancel: broadcast::channel(8).0,
                });

            if session.count >= SSE_MAX_CONNECTIONS_PER_SESSION {
                return None;
            }

            session.count += 1;
            session.cancel.subscribe()
        };
        registry.total += 1;

        Some((
            SseSlot {
                registry: self.sse.clone(),
                session_id,
            },
            receiver,
        ))
    }

    /// Derruba na hora todos os streams SSE de uma sessão, como no logout.
    pub(crate) fn close_session_streams(&self, session_id: i64) {
        let sender = {
            let mut registry = self
                .sse
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            registry
                .per_session
                .remove(&session_id)
                .map(|session| session.cancel)
        };

        if let Some(sender) = sender {
            let _ = sender.send(());
        }
    }

    /// Confere no SQLite se a sessão ainda existe e não expirou.
    pub(crate) fn session_is_active(&self, session_id: i64) -> bool {
        let connection = self.db();
        auth::session_is_active(&connection, session_id, auth::now_seconds()).unwrap_or(false)
    }

    /// Limpeza agendada da lixeira e dos temporários de upload vencidos.
    ///
    /// Devolve `(itens_removidos, bytes, uploads_removidos)`. Falhas são
    /// logadas por item dentro das funções de limpeza.
    pub fn cleanup_expired(&self) -> (usize, u64, usize) {
        let now = db::now_ms();
        let connection = self.db();
        let (trash, bytes) = operations::purge_expired_trash(&self.config, &connection, now);
        let orphan_trash = operations::purge_orphan_trash(&self.config, &connection, now);
        let uploads = operations::purge_expired_uploads(&self.config, &connection, now);
        let orphan_uploads = operations::purge_orphan_uploads(&self.config, &connection, now);
        (
            trash.saturating_add(orphan_trash),
            bytes,
            uploads.saturating_add(orphan_uploads),
        )
    }
}

/// Monta o roteador completo: API, saúde e front embutido com fallback de SPA.
pub fn router(state: AppState) -> Router {
    let api = http::api_router(state.clone());

    Router::new()
        .route("/health", get(http::health::health))
        .nest("/api", api)
        .fallback(http::fallback)
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_FRAME_OPTIONS,
            HeaderValue::from_static("DENY"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("same-origin"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; \
                 form-action 'self'; img-src 'self' data:; style-src 'self'; \
                 script-src 'self'; connect-src 'self'",
            ),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("permissions-policy"),
            HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
        ))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

#[cfg(test)]
mod tests;
