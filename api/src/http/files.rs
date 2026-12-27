use axum::{
    Json,
    extract::{Path, Query, State},
};
use serde::{Deserialize, Serialize};

use crate::{
    AppState,
    auth::AuthSession,
    filesystem::{
        self, BrowseError, DEFAULT_PAGE_SIZE, DirectoryPage, ListOptions, RecentPage, RootInfo,
        SortBy, SortOrder,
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

/// Query dos arquivos recentes.
#[derive(Debug, Deserialize)]
pub struct RecentQuery {
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

/// Cancela a varredura se o handler for descartado, por exemplo quando o
/// cliente cai antes da resposta.
pub struct CancelOnDrop(pub(crate) filesystem::ScanCancel);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Lista as raízes que a sessão pode navegar.
pub async fn roots(State(state): State<AppState>, _auth: AuthSession) -> Json<RootsResponse> {
    let config = state.runtime_config();
    Json(RootsResponse {
        roots: filesystem::roots(&config),
    })
}

/// Lista uma página de diretório dentro da raiz escolhida pelo nome.
pub async fn entries(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<EntriesQuery>,
    auth: AuthSession,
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
    // A vaga fica com a tarefa de blocking até ela terminar, inclusive quando o
    // handler é derrubado por desconexão do cliente.
    let slot = state
        .list_slot(auth.0.id)
        .ok_or_else(ApiError::listing_busy)?;
    let cancel = filesystem::ScanCancel::default();
    let worker_cancel = cancel.clone();
    let _cancel_on_drop = CancelOnDrop(cancel);
    let config = state.runtime_config();
    let page = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        filesystem::list_directory_cancellable(&config, &root, &options, &worker_cancel)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de listagem de diretório");
        ApiError::internal()
    })?
    .map_err(map_browse_error)?;

    Ok(Json(page))
}

/// Lista os arquivos modificados mais recentemente nas raízes, paginados.
pub async fn recent(
    State(state): State<AppState>,
    Query(query): Query<RecentQuery>,
    auth: AuthSession,
) -> Result<Json<RecentPage>, ApiError> {
    let limit = match query.limit.as_deref() {
        Some(raw) => raw.parse::<usize>().map_err(|_| {
            ApiError::bad_request("limit precisa ser um número inteiro entre 1 e 100")
        })?,
        None => 8,
    };
    if limit == 0 || limit > 100 {
        return Err(ApiError::bad_request(
            "limit precisa ser um número inteiro entre 1 e 100",
        ));
    }
    let cursor = query.cursor.filter(|value| !value.is_empty());

    let slot = state
        .list_slot(auth.0.id)
        .ok_or_else(ApiError::listing_busy)?;
    let cancel = filesystem::ScanCancel::default();
    let worker_cancel = cancel.clone();
    let _cancel_on_drop = CancelOnDrop(cancel);
    let config = state.runtime_config();
    let page = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        filesystem::recent_page(&config, limit, cursor.as_deref(), &worker_cancel)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de arquivos recentes");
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
        BrowseError::Cancelled => ApiError::listing_cancelled(),
        BrowseError::UnsupportedPlatform => {
            tracing::error!("plataforma sem suporte à checagem de descritor de diretório");
            ApiError::internal()
        }
    }
}
