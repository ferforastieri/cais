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
    search::{self, BeginSearch, SearchError, SearchPage, SearchRequest},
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

    let cancel = {
        let mut registry = state
            .search
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match registry.begin(auth.0.id, &search_id, generation) {
            BeginSearch::Started(cancel) => cancel,
            BeginSearch::Stale => return Err(ApiError::stale_search()),
        }
    };

    let config = state.config.clone();
    let root_name = root.clone();
    let request_for_worker = request.clone();
    let page = tokio::task::spawn_blocking(move || {
        search::search(&config, &root_name, &request_for_worker, &cancel)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de busca");
        ApiError::internal()
    })?
    .map_err(map_search_error)?;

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
        SearchError::UnsupportedPlatform => {
            ApiError::unsupported("busca exige Linux com /proc montado")
        }
        SearchError::Internal => ApiError::internal(),
    }
}
