use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use serde::Deserialize;

use crate::{
    AppState,
    auth::AuthSession,
    http::error::ApiError,
    operations,
    search::{self, BeginSearch, SearchError, SearchPage, SearchRegistry, SearchRequest},
};

/// Query da busca. Valores são texto para devolver erro JSON estável.
#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub mode: Option<String>,
    pub path: Option<String>,
    pub limit: Option<String>,
    pub cursor: Option<String>,
    pub search_id: Option<String>,
    pub generation: Option<String>,
}

/// Fecha uma geração ao sair do handler. Se o cliente caiu antes da resposta,
/// o token é cancelado na hora; a tarefa de blocking vê a flag na próxima
/// checagem de orçamento. Só fecha a geração que este guard abriu.
struct SearchGuard {
    registry: std::sync::Arc<std::sync::Mutex<SearchRegistry>>,
    session_id: i64,
    search_id: String,
    generation: u64,
    completed: bool,
}

impl Drop for SearchGuard {
    fn drop(&mut self) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registry.finish(
            self.session_id,
            &self.search_id,
            self.generation,
            self.completed,
        );
    }
}

/// Quanto uma geração nova espera a vaga da geração que ela substituiu. A
/// busca antiga é cancelada antes da espera e devolve a vaga na checagem
/// seguinte; o prazo existe só para não prender o cliente se outro teto
/// (global ou de outra sessão) continuar ocupado.
const REPLACEMENT_SLOT_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Abre a geração no registro e devolve o token e o guard que a fecha.
fn begin_generation(
    state: &AppState,
    session_id: i64,
    search_id: &str,
    generation: u64,
    continuing: bool,
) -> Result<(std::sync::Arc<std::sync::atomic::AtomicBool>, SearchGuard), ApiError> {
    let cancel = {
        let mut registry = state
            .search
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match registry.begin(
            session_id,
            search_id,
            generation,
            continuing,
            state.config.search_max_pages,
        ) {
            BeginSearch::Started(cancel) => cancel,
            BeginSearch::Stale => return Err(ApiError::stale_search()),
            BeginSearch::PageLimit => return Err(ApiError::search_page_limit()),
            BeginSearch::Busy => return Err(ApiError::search_busy()),
        }
    };
    let guard = SearchGuard {
        registry: state.search.clone(),
        session_id,
        search_id: search_id.to_string(),
        generation,
        completed: false,
    };
    Ok((cancel, guard))
}

/// Página parcial de uma geração substituída enquanto esperava vaga. Não lê o
/// disco: só devolve o motivo de cancelamento para o cliente antigo descartar.
fn cancelled_page(root: &str, request: &SearchRequest) -> SearchPage {
    SearchPage {
        root: root.to_string(),
        mode: request.mode,
        query: request.query.clone(),
        path: request.base_path.clone(),
        items: Vec::new(),
        next_cursor: None,
        truncated: true,
        reason: Some(search::TruncateReason::Cancelada),
        cancelled: true,
        elapsed_ms: 0,
        stats: search::SearchStats::default(),
    }
}

/// Busca por nome ou conteúdo dentro de uma raiz.
pub async fn search(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<SearchQuery>,
    AuthSession(session): AuthSession,
) -> Result<Json<SearchPage>, ApiError> {
    let request = SearchRequest::parse(query.q, query.mode, query.path, query.limit, query.cursor)
        .map_err(map_search_error)?;

    let search_id = query
        .search_id
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::bad_request("search_id é obrigatório para cancelar a busca"))?;
    search::validate_search_id(&search_id).map_err(map_search_error)?;
    let generation = query
        .generation
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("generation é obrigatório"))?
        .parse::<u64>()
        .map_err(|_| ApiError::bad_request("generation precisa ser um número inteiro"))?;
    if generation == 0 {
        return Err(ApiError::bad_request(
            "generation precisa ser maior que zero",
        ));
    }

    let session_id = session.id;
    let continuing = request.cursor.is_some();
    let mut slot = state.search_slot(session_id);
    let mut started = None;
    if slot.is_none() {
        // Sem vaga livre: só uma geração mais nova da mesma busca pode
        // substituir a anterior. Ela abre a geração (cancelando a antiga) e
        // espera a vaga que a antiga devolve, sem criar vaga extra.
        let replaces = state
            .search
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .replaces(session_id, &search_id, generation);
        if replaces {
            let (cancel, guard) =
                begin_generation(&state, session_id, &search_id, generation, continuing)?;
            match state
                .wait_search_slot(session_id, &cancel, REPLACEMENT_SLOT_WAIT)
                .await
            {
                crate::SearchSlotWait::Acquired(acquired) => {
                    slot = Some(acquired);
                    started = Some((cancel, guard));
                }
                crate::SearchSlotWait::Cancelled => {
                    return Ok(Json(cancelled_page(&root, &request)));
                }
                crate::SearchSlotWait::TimedOut => return Err(ApiError::search_busy()),
            }
        } else {
            // A geração anterior pode ter devolvido a vaga entre a primeira
            // tentativa e a consulta ao registro; tenta uma vez mais antes
            // de recusar com 429.
            slot = state.search_slot(session_id);
            if slot.is_none() {
                return Err(ApiError::search_busy());
            }
        }
    }
    let slot = slot.expect("vaga de busca reservada");
    let (cancel, mut guard) = match started {
        Some(started) => started,
        None => begin_generation(&state, session_id, &search_id, generation, continuing)?,
    };

    let config = state.files_matching(&session, Some(root.clone())).await?;
    let root_name = root.clone();
    let request_for_worker = request.clone();
    // A vaga fica com a tarefa de blocking até ela terminar, inclusive quando
    // o handler é derrubado por desconexão do cliente.
    let joined = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        search::search(&config, &root_name, &request_for_worker, &cancel)
    })
    .await;
    guard.completed = true;
    let page = joined
        .map_err(|error| {
            tracing::error!(%error, "falha na tarefa de busca");
            ApiError::internal()
        })?
        .map_err(map_search_error)?;
    drop(guard);

    if page.mode == search::SearchMode::Content {
        let pattern = request.query.chars().take(80).collect::<String>();
        tracing::info!(
            usuario = %operations::log_field(&session.username),
            raiz = %operations::log_field(&root),
            padrao = %operations::log_field(&pattern),
            duracao_ms = page.elapsed_ms,
            resultados = page.items.len(),
            truncado = page.truncated,
            "busca por conteúdo"
        );
    }

    Ok(Json(page))
}

/// Para a busca corrente. A próxima consulta também cancela a anterior.
pub async fn cancel(
    State(state): State<AppState>,
    Path(search_id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<StatusCode, ApiError> {
    search::validate_search_id(&search_id).map_err(map_search_error)?;
    state
        .search
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .cancel(session.id, &search_id);
    Ok(StatusCode::NO_CONTENT)
}

fn map_search_error(error: SearchError) -> ApiError {
    match error {
        SearchError::InvalidQuery => ApiError::bad_request(
            "q precisa ter entre 1 e 200 caracteres, sem caracteres de controle",
        ),
        SearchError::InvalidMode => ApiError::bad_request("mode precisa ser name ou content"),
        SearchError::InvalidLimit => {
            ApiError::bad_request("limit precisa ser um número inteiro entre 1 e 200")
        }
        SearchError::InvalidPath => ApiError::bad_request("path relativo inválido"),
        SearchError::InvalidCursor => ApiError::bad_request("cursor inválido; recomece a busca"),
        SearchError::InvalidSearchId => ApiError::bad_request(
            "search_id precisa ter de 8 a 64 caracteres alfanuméricos, hífen ou sublinhado",
        ),
        SearchError::PageLimit => ApiError::search_page_limit(),
        SearchError::Stale => ApiError::stale_search(),
        SearchError::TimeBeforeStart => ApiError::search_not_started(),
        SearchError::NotFound => ApiError::path_not_found(),
        SearchError::PermissionDenied => ApiError::forbidden_path(),
        SearchError::NotDirectory => ApiError::not_a_directory(),
        SearchError::MountPoint => ApiError::mount_point(),
        SearchError::UnsupportedPlatform => {
            ApiError::unsupported("busca exige Linux com /proc montado")
        }
        SearchError::Internal => ApiError::internal(),
    }
}
