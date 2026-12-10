//! Fundação da API do Cais.
//!
//! Este crate reúne o servidor HTTP, a configuração local, o SQLite, a
//! autenticação do administrador e o front embutido. Regras de produto do
//! navegador de arquivos entram nas issues correspondentes.

pub mod auth;
pub mod config;
pub mod db;
pub mod http;

use std::{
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
