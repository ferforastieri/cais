//! Fundação da API do Cais.
//!
//! Este crate reúne o servidor HTTP, a configuração local, o SQLite, a
//! autenticação do administrador e o front embutido. Regras de produto do
//! navegador de arquivos entram nas issues correspondentes.

pub mod agent;
pub mod auth;
pub mod chat;
pub mod cli;
pub mod config;
pub mod db;
pub mod filesystem;
pub mod http;
pub mod mcp;
pub mod metrics;
pub mod operations;
pub mod search;
pub mod share;
pub mod update;

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::Instant,
};

use anyhow::Result;
use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderName, HeaderValue, header},
    routing::{get, post},
};
use rusqlite::Connection;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};
use tower_http::{compression::CompressionLayer, set_header::SetResponseHeaderLayer};

use crate::config::{Config, RootConfig};

/// Estado compartilhado por handlers, middleware e testes.
#[derive(Clone)]
pub struct AppState {
    pub(crate) config: Arc<Config>,
    /// Raízes ativas, persistidas no SQLite e editáveis pela tela de ajustes.
    pub(crate) roots: Arc<std::sync::RwLock<Vec<RootConfig>>>,
    pub(crate) db: Arc<Mutex<Connection>>,
    pub(crate) started_at: Instant,
    pub(crate) login_throttle: Arc<Mutex<auth::LoginThrottle>>,
    /// Estado do auto-update; produção usa o caminho root-only fixo.
    pub(crate) update_state_path: std::path::PathBuf,
    /// Banco em arquivo; `None` em testes com SQLite em memória.
    pub(crate) database_path: Option<std::path::PathBuf>,
    /// Instalação e configuração do harness do agente.
    pub(crate) agent: Arc<agent::AgentManager>,
    /// Limite de taxa em memória dos tokens MCP.
    pub(crate) mcp_rate: Arc<mcp::McpRateLimiter>,
    /// Chamadas MCP simultâneas, global e por token.
    pub(crate) mcp_concurrency: Arc<mcp::McpConcurrency>,
    /// Contadores de requisição, erro e latência desta instância.
    pub(crate) metrics: Arc<metrics::Metrics>,
    /// Turnos de chat vivos, por sessão local, com o cancelamento do turno.
    chat_turns: Arc<Mutex<HashMap<String, ChatTurnHandle>>>,
    /// Uploads de transferência em andamento, um escritor por id.
    pub(crate) share_locks: Arc<Mutex<std::collections::HashSet<String>>>,
    /// SSE de chat por sessão autenticada, para o logout derrubar.
    chat_streams: Arc<Mutex<HashMap<i64, broadcast::Sender<()>>>>,
    argon2: Arc<Semaphore>,
    sse: Arc<Mutex<SseRegistry>>,
    pub(crate) search: Arc<Mutex<search::SearchRegistry>>,
    search_slots: Arc<Mutex<SlotCounts>>,
    list_slots: Arc<Mutex<SlotCounts>>,
}

/// Contagem de tarefas pesadas em andamento, global e por sessão.
#[derive(Default)]
struct SlotCounts {
    total: usize,
    per_session: HashMap<i64, usize>,
}

/// Vaga devolvida ao sair, inclusive quando o cliente desconecta.
pub(crate) struct Slot {
    slots: Arc<Mutex<SlotCounts>>,
    session_id: i64,
}

/// Resultado de esperar uma vaga de substituição.
pub(crate) enum SearchSlotWait {
    Acquired(Slot),
    /// A própria geração foi substituída ou a busca foi parada enquanto esperava.
    Cancelled,
    /// O teto continuou ocupado até o prazo; a nova busca deve receber 429.
    TimedOut,
}

impl Slot {
    fn reserve(
        slots: Arc<Mutex<SlotCounts>>,
        session_id: i64,
        max_total: usize,
        max_session: usize,
    ) -> Option<Self> {
        let mut counts = slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        if counts.total >= max_total {
            return None;
        }

        let current = counts.per_session.get(&session_id).copied().unwrap_or(0);
        if current >= max_session {
            return None;
        }

        counts.total += 1;
        *counts.per_session.entry(session_id).or_insert(0) += 1;
        drop(counts);

        Some(Self { slots, session_id })
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        slots.total = slots.total.saturating_sub(1);

        let mut remove = false;
        if let Some(count) = slots.per_session.get_mut(&self.session_id) {
            *count = count.saturating_sub(1);
            remove = *count == 0;
        }
        if remove {
            slots.per_session.remove(&self.session_id);
        }
    }
}

/// Turno de chat vivo neste processo.
struct ChatTurnHandle {
    id: String,
    cancel: Arc<AtomicBool>,
}

/// Guarda um stream de chat até o cliente cair ou o logout encerrar.
pub(crate) struct ChatStreamSlot {
    registry: Arc<Mutex<HashMap<i64, broadcast::Sender<()>>>>,
    session_id: i64,
}

impl Drop for ChatStreamSlot {
    fn drop(&mut self) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if registry
            .get(&self.session_id)
            .is_some_and(|sender| sender.receiver_count() == 0)
        {
            registry.remove(&self.session_id);
        }
    }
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
        let _ = db::reset_active_chat_turns(&connection);
        let roots = db::initialize_roots(&connection, &config.roots).unwrap_or_else(|error| {
            tracing::warn!(%error, "não foi possível carregar as raízes persistidas");
            config.roots.clone()
        });

        Self {
            config: Arc::new(config),
            roots: Arc::new(std::sync::RwLock::new(roots)),
            db: Arc::new(Mutex::new(connection)),
            started_at: Instant::now(),
            login_throttle: Arc::new(Mutex::new(auth::LoginThrottle::default())),
            update_state_path: update::state_path(),
            database_path: None,
            agent: Arc::new(agent::AgentManager::default()),
            mcp_rate: Arc::new(mcp::McpRateLimiter::default()),
            mcp_concurrency: Arc::new(mcp::McpConcurrency::default()),
            metrics: Arc::new(metrics::Metrics::new()),
            chat_turns: Arc::new(Mutex::new(HashMap::new())),
            share_locks: Arc::new(Mutex::new(std::collections::HashSet::new())),
            chat_streams: Arc::new(Mutex::new(HashMap::new())),
            argon2: Arc::new(Semaphore::new(auth::ARGON2_MAX_CONCURRENT)),
            sse: Arc::new(Mutex::new(SseRegistry::default())),
            search: Arc::new(Mutex::new(search::SearchRegistry::default())),
            search_slots: Arc::new(Mutex::new(SlotCounts::default())),
            list_slots: Arc::new(Mutex::new(SlotCounts::default())),
        }
    }

    /// Abre o banco no diretório de dados configurado.
    pub fn from_config(config: Config) -> Result<Self> {
        config::ensure_data_dir(&config.data_dir)?;
        let database_path = config.database_path();
        let connection = db::open(&database_path)
            .map_err(|_| anyhow::anyhow!("não foi possível abrir o SQLite"))?;

        let mut state = Self::new(config, connection);
        state.database_path = Some(database_path);
        Ok(state)
    }

    pub(crate) fn db(&self) -> MutexGuard<'_, Connection> {
        self.db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Cópia das raízes ativas desta instância.
    pub(crate) fn roots_snapshot(&self) -> Vec<RootConfig> {
        self.roots
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Configuração fixa do processo com a lista de raízes atual.
    pub(crate) fn runtime_config(&self) -> Config {
        let mut config = (*self.config).clone();
        config.roots = self.roots_snapshot();
        config
    }

    /// Persiste e aplica uma nova lista de raízes.
    pub(crate) fn replace_roots(&self, roots: Vec<RootConfig>) -> rusqlite::Result<()> {
        let connection = self.db();
        db::save_roots(&connection, &roots)?;
        drop(connection);
        *self
            .roots
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = roots;
        Ok(())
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

    /// Reserva uma vaga de busca. Sem vaga, devolve `None` e o handler responde
    /// 429. Cada requisição segura a própria vaga até a tarefa terminar; uma
    /// geração nova que substitui a anterior espera a vaga ser devolvida em vez
    /// de abrir uma vaga extra acima do teto.
    pub(crate) fn search_slot(&self, session_id: i64) -> Option<Slot> {
        Slot::reserve(
            self.search_slots.clone(),
            session_id,
            self.config.search_max_concurrent,
            self.config.search_max_concurrent_per_session,
        )
    }

    /// Reserva uma vaga de listagem. Sem vaga, devolve `None` e o handler
    /// responde 429. A vaga acompanha a tarefa de blocking até o fim; um
    /// cliente que cai não a devolve antes de a tarefa parar.
    pub(crate) fn list_slot(&self, session_id: i64) -> Option<Slot> {
        Slot::reserve(
            self.list_slots.clone(),
            session_id,
            self.config.list_max_concurrent,
            self.config.list_max_concurrent_per_session,
        )
    }

    /// Espera uma vaga liberada pela geração que esta requisição substituiu.
    /// A espera para assim que o token da própria geração é cancelado, para
    /// uma geração antiga não segurar a fila depois de já ter sido trocada.
    pub(crate) async fn wait_search_slot(
        &self,
        session_id: i64,
        cancel: &std::sync::atomic::AtomicBool,
        timeout: std::time::Duration,
    ) -> SearchSlotWait {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(slot) = self.search_slot(session_id) {
                return SearchSlotWait::Acquired(slot);
            }
            if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                return SearchSlotWait::Cancelled;
            }
            if tokio::time::Instant::now() >= deadline {
                return SearchSlotWait::TimedOut;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }

    #[cfg(test)]
    pub(crate) fn active_search_slots(&self) -> usize {
        self.search_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .total
    }

    #[cfg(test)]
    pub(crate) fn active_list_slots(&self) -> usize {
        self.list_slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .total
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

    /// Assina o SSE de chat da sessão autenticada.
    pub(crate) fn chat_stream_slot(
        &self,
        session_id: i64,
    ) -> (ChatStreamSlot, broadcast::Receiver<()>) {
        let receiver = {
            let mut registry = self
                .chat_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            registry
                .entry(session_id)
                .or_insert_with(|| broadcast::channel(8).0)
                .subscribe()
        };
        (
            ChatStreamSlot {
                registry: self.chat_streams.clone(),
                session_id,
            },
            receiver,
        )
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

        let chat_sender = {
            let mut streams = self
                .chat_streams
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            streams.remove(&session_id)
        };
        if let Some(sender) = chat_sender {
            let _ = sender.send(());
        }
    }

    /// Registra o turno e devolve a flag que o thread de leitura observa.
    pub(crate) fn register_chat_turn(&self, session_id: &str, turn_id: &str) -> Arc<AtomicBool> {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut turns = self
            .chat_turns
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        turns.insert(
            session_id.to_string(),
            ChatTurnHandle {
                id: turn_id.to_string(),
                cancel: cancel.clone(),
            },
        );
        cancel
    }

    /// Cancela o turno da sessão e devolve o id, se ainda havia um.
    pub(crate) fn cancel_chat_turn(&self, session_id: &str) -> Option<String> {
        let handle = {
            let mut turns = self
                .chat_turns
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            turns.remove(session_id)
        };
        handle.map(|handle| {
            handle.cancel.store(true, Ordering::SeqCst);
            handle.id
        })
    }

    /// Remove o turno só quando ele ainda é o dono da sessão.
    pub(crate) fn finish_chat_turn(&self, session_id: &str, turn_id: &str) -> bool {
        let mut turns = self
            .chat_turns
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if turns
            .get(session_id)
            .is_some_and(|handle| handle.id == turn_id)
        {
            turns.remove(session_id);
            true
        } else {
            false
        }
    }

    /// Alertas de disco do `data_dir`, para o vigia do processo.
    pub fn disk_alerts(&self) -> Vec<metrics::Alert> {
        let usage = metrics::disk_usage(&self.config.data_dir);
        metrics::disk_alerts(usage.as_ref())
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
        let expired_sessions =
            auth::expired_session_ids(&connection, auth::now_seconds()).unwrap_or_default();
        let _ = auth::delete_expired_sessions(&connection, auth::now_seconds());
        let runtime = self.runtime_config();
        let (trash, bytes) = operations::purge_expired_trash(&runtime, &connection, now);
        let orphan_trash = operations::purge_orphan_trash(&runtime, &connection, now);
        let uploads = operations::purge_expired_uploads(&runtime, &connection, now);
        let orphan_uploads = operations::purge_orphan_uploads(&runtime, &connection, now);
        let before = now.saturating_sub(90 * 24 * 60 * 60 * 1000);
        let _ = db::prune_mcp_audit(&connection, before, 100_000);
        let _ = share::purge_expired_transfers(&connection, &runtime.data_dir, now);
        drop(connection);
        for session_id in expired_sessions {
            self.close_session_streams(session_id);
        }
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
    let mcp_body_limit = usize::try_from(state.config.max_text_file_bytes)
        .unwrap_or(64 * 1024 * 1024)
        .saturating_mul(2)
        .saturating_add(1024 * 1024)
        .min(128 * 1024 * 1024);

    Router::new()
        .route("/health", get(http::health::health))
        .route(
            "/mcp",
            post(http::mcp::endpoint).get(http::mcp::method_not_allowed),
        )
        .layer(DefaultBodyLimit::max(mcp_body_limit))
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
                 form-action 'self'; img-src 'self' data: blob:; \
                 media-src 'self' blob:; frame-src 'self' blob:; \
                 style-src 'self' 'unsafe-inline'; script-src 'self'; \
                 connect-src 'self' blob:",
            ),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            HeaderName::from_static("permissions-policy"),
            HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
        ))
        .layer(CompressionLayer::new())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            http::observability::track,
        ))
        .with_state(state)
}

#[cfg(test)]
mod tests;
