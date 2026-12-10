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
/// checagem de orçamento.
struct SearchGuard {
    registry: std::sync::Arc<std::sync::Mutex<SearchRegistry>>,
    session_id: i64,
    search_id: String,
    completed: bool,
}

impl Drop for SearchGuard {
    fn drop(&mut self) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registry.finish(self.session_id, &self.search_id, self.completed);
    }
}

/// Busca por nome ou conteúdo dentro de uma raiz.
pub async fn search(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<SearchQuery>,
    auth: AuthSession,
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

    let session_id = auth.0.id;
    let mut slot = state.search_slot(session_id, false);
    let mut guard = None;
    let mut cancel = None;

    if slot.is_none() {
        // A substituição da mesma busca pode ocupar a vaga que a geração
        // anterior ainda não devolveu; o teto global continua valendo.
        let replaces = state
            .search
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .replaces(session_id, &search_id, generation);
        if !replaces {
            return Err(ApiError::search_busy());
        }
    }

    if slot.is_none() {
        let token = {
            let mut registry = state
                .search
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match registry.begin(session_id, &search_id, generation) {
                BeginSearch::Started(token) => token,
                BeginSearch::Stale => return Err(ApiError::stale_search()),
                BeginSearch::Busy => return Err(ApiError::search_busy()),
            }
        };
        guard = Some(SearchGuard {
            registry: state.search.clone(),
            session_id,
            search_id: search_id.clone(),
            completed: false,
        });
        cancel = Some(token);
        slot = state.search_slot(session_id, true);
        if slot.is_none() {
            return Err(ApiError::search_busy());
        }
    }

    let slot = slot.expect("vaga de busca reservada");
    if cancel.is_none() {
        let token = {
            let mut registry = state
                .search
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match registry.begin(session_id, &search_id, generation) {
                BeginSearch::Started(token) => token,
                BeginSearch::Stale => return Err(ApiError::stale_search()),
                BeginSearch::Busy => return Err(ApiError::search_busy()),
            }
        };
        guard = Some(SearchGuard {
            registry: state.search.clone(),
            session_id,
            search_id: search_id.clone(),
            completed: false,
        });
        cancel = Some(token);
    }

    let cancel = cancel.expect("token de busca criado");
    let mut guard = guard.expect("guarda de busca criado");
    let config = state.config.clone();
    let root_name = root.clone();
    let request_for_worker = request.clone();
    let joined = tokio::task::spawn_blocking(move || {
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
    drop(slot);
    drop(guard);

    if page.mode == search::SearchMode::Content {
        let pattern = request.query.chars().take(80).collect::<String>();
        tracing::info!(
            usuario = %operations::log_field(&auth.0.username),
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
    auth: AuthSession,
) -> Result<StatusCode, ApiError> {
    search::validate_search_id(&search_id).map_err(map_search_error)?;
    state
        .search
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .cancel(auth.0.id, &search_id);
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
        SearchError::Stale => ApiError::stale_search(),
        SearchError::NotFound => ApiError::path_not_found(),
        SearchError::PermissionDenied => ApiError::forbidden_path(),
        SearchError::NotDirectory => ApiError::not_a_directory(),
        SearchError::MountPoint => ApiError::mount_point(),
        SearchError::DirectoryLimit => ApiError::search_dir_limit(),
        SearchError::UnsupportedPlatform => {
            ApiError::unsupported("busca exige Linux com /proc montado")
        }
        SearchError::Internal => ApiError::internal(),
    }
}
