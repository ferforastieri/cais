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
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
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
    sse_slots: Arc<Mutex<HashMap<i64, usize>>>,
}

/// Máximo de conexões SSE simultâneas por sessão.
pub(crate) const SSE_MAX_CONNECTIONS_PER_SESSION: usize = 4;

/// Devolve a vaga SSE ao ser descartado, inclusive quando o cliente cai.
pub(crate) struct SseSlot {
    slots: Arc<Mutex<HashMap<i64, usize>>>,
    session_id: i64,
}

impl Drop for SseSlot {
    fn drop(&mut self) {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut remove = false;

        if let Some(count) = slots.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            remove = *count == 0;
        }

        if remove {
            slots.remove(&self.session_id);
        }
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
            sse_slots: Arc::new(Mutex::new(HashMap::new())),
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
    pub(crate) fn sse_slot(&self, session_id: i64) -> Option<SseSlot> {
        let mut slots = self
            .sse_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let count = slots.entry(session_id).or_insert(0);

        if *count >= SSE_MAX_CONNECTIONS_PER_SESSION {
            return None;
        }

        *count += 1;
        Some(SseSlot {
            slots: self.sse_slots.clone(),
            session_id,
        })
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
