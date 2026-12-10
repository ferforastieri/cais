use axum::{
    Json,
    extract::{Path, Query, State},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState,
    auth::AuthSession,
    filesystem::{
        self, BrowseError, DEFAULT_PAGE_SIZE, DirectoryPage, ListOptions, RootInfo, SortBy,
        SortOrder,
    },
    http::error::ApiError,
};

/// Resposta da lista de raízes, sem caminho absoluto.
#[derive(Debug, Serialize)]
pub struct RootsResponse {
    pub roots: Vec<RootInfo>,
}

/// Query da listagem. Valores são lidos como texto para manter erro JSON.
#[derive(Debug, Deserialize)]
pub struct EntriesQuery {
    pub path: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub ext: Option<String>,
}

/// Lista as raízes que a sessão pode navegar.
pub async fn roots(State(state): State<AppState>, _auth: AuthSession) -> Json<RootsResponse> {
    Json(RootsResponse {
        roots: filesystem::roots(&state.config),
    })
}

/// Lista uma página de diretório dentro da raiz escolhida pelo nome.
pub async fn entries(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<EntriesQuery>,
    _auth: AuthSession,
) -> Result<Json<DirectoryPage>, ApiError> {
    let limit = match query.limit.as_deref() {
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            ApiError::bad_request("limit precisa ser um número inteiro entre 1 e 500")
        })?,
        None => DEFAULT_PAGE_SIZE,
    };

    let sort = match query.sort.as_deref() {
        Some(raw) => SortBy::parse(raw)
            .ok_or_else(|| ApiError::bad_request("sort precisa ser name, size ou modified"))?,
        None => SortBy::Name,
    };

    let order = match query.order.as_deref() {
        Some(raw) => SortOrder::parse(raw)
            .ok_or_else(|| ApiError::bad_request("order precisa ser asc ou desc"))?,
        None => SortOrder::Asc,
    };

    let options = ListOptions {
        path: query.path.unwrap_or_default(),
        cursor: query.cursor.filter(|cursor| !cursor.is_empty()),
        limit,
        sort,
        order,
        extension: query.ext,
    };

    // A varredura lê diretório e metadados; ela não pode ocupar o worker async.
    let config = state.config.clone();
    let page =
        tokio::task::spawn_blocking(move || filesystem::list_directory(&config, &root, &options))
            .await
            .map_err(|error| {
                tracing::error!(%error, "falha na tarefa de listagem de diretório");
                ApiError::internal()
            })?
            .map_err(map_browse_error)?;

    Ok(Json(page))
}

pub(crate) fn map_browse_error(error: BrowseError) -> ApiError {
    match error {
        BrowseError::InvalidPath => ApiError::bad_request("caminho relativo inválido"),
        BrowseError::InvalidOptions => ApiError::bad_request("opções de listagem inválidas"),
        BrowseError::InvalidCursor => ApiError::bad_request("cursor inválido; recomece a listagem"),
        BrowseError::NotFound => ApiError::path_not_found(),
        BrowseError::PermissionDenied => ApiError::forbidden_path(),
        BrowseError::NotDirectory => ApiError::not_a_directory(),
        BrowseError::NotFile => ApiError::not_a_file(),
        BrowseError::TooManyEntries => ApiError::scan_limit(),
        BrowseError::TimeLimit => ApiError::scan_timeout(),
        BrowseError::UnsupportedPlatform => {
            tracing::error!("plataforma sem suporte à checagem de descritor de diretório");
            ApiError::internal()
        }
    }
}
