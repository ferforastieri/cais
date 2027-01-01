use std::{fs, path::Path};

use axum::{
    Json,
    extract::{Path as AxumPath, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};

use crate::{AppState, auth, config::RootConfig, http::error::ApiError};

/// Raiz exposta na tela de ajustes, com o caminho absoluto somente para o
/// administrador autenticado.
#[derive(Debug, Serialize)]
pub struct RootSetting {
    pub name: String,
    pub path: String,
    pub read_only: bool,
    pub cross_mounts: bool,
}

#[derive(Debug, Serialize)]
pub struct RootsSettingsResponse {
    pub roots: Vec<RootSetting>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AddRootBody {
    pub name: Option<String>,
    pub path: String,
    /// Campo legado aceito por compatibilidade e ignorado: toda pasta tem
    /// permissão máxima.
    #[serde(default)]
    pub read_only: bool,
    /// Permite atravessar mounts aninhados dentro desta raiz.
    #[serde(default)]
    pub cross_mounts: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateRootBody {
    pub name: Option<String>,
    pub path: Option<String>,
    /// Campo legado aceito por compatibilidade e ignorado: toda pasta tem
    /// permissão máxima.
    pub read_only: Option<bool>,
    /// Permite atravessar mounts aninhados dentro desta raiz.
    pub cross_mounts: Option<bool>,
}

/// Lista as pastas permitidas com caminho absoluto.
pub async fn list_roots(
    State(state): State<AppState>,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Json<RootsSettingsResponse>, ApiError> {
    auth::require_admin(&session)?;
    Ok(Json(RootsSettingsResponse {
        roots: settings_from_roots(&state.roots_snapshot()),
    }))
}

/// Adiciona uma pasta permitida. O administrador pode escolher qualquer
/// diretório existente, inclusive `/`, sempre com permissão máxima.
pub async fn add_root(
    State(state): State<AppState>,
    auth::AuthSession(session): auth::AuthSession,
    Json(body): Json<AddRootBody>,
) -> Result<(StatusCode, Json<RootsSettingsResponse>), ApiError> {
    auth::require_admin(&session)?;
    let path = canonical_path(&body.path)?;
    let name = normalize_name(body.name.as_deref(), &path)?;
    let mut roots = state.roots_snapshot();
    ensure_name_free(&roots, &name, None)?;
    if crate::catalog::overlaps(&state.config, &path) {
        return Err(ApiError::forbidden_path());
    }
    ensure_path_free(&roots, &path, None)?;
    if path == Path::new("/") {
        tracing::warn!("raiz / adicionada pela tela de ajustes; acesso total ao filesystem");
    }
    if body.cross_mounts {
        tracing::warn!(
            raiz = %name,
            "raiz adicionada pela tela de ajustes pode atravessar mounts aninhados"
        );
    }
    roots.push(RootConfig {
        name,
        path,
        read_only: false,
        cross_mounts: body.cross_mounts,
    });
    state
        .replace_roots(roots.clone())
        .map_err(ApiError::database)?;
    Ok((
        StatusCode::CREATED,
        Json(RootsSettingsResponse {
            roots: settings_from_roots(&roots),
        }),
    ))
}

/// Edita nome, caminho ou permissão de escrita de uma pasta permitida.
pub async fn update_root(
    State(state): State<AppState>,
    AxumPath(root_name): AxumPath<String>,
    auth::AuthSession(session): auth::AuthSession,
    Json(body): Json<UpdateRootBody>,
) -> Result<Json<RootsSettingsResponse>, ApiError> {
    auth::require_admin(&session)?;
    let mut roots = state.roots_snapshot();
    let index = roots
        .iter()
        .position(|root| root.name == root_name)
        .ok_or_else(ApiError::path_not_found)?;
    let old_name = roots[index].name.clone();
    let path = match body.path {
        Some(raw) => canonical_path(&raw)?,
        None => roots[index].path.clone(),
    };
    let name = match body.name {
        Some(raw) => normalize_name(Some(&raw), &path)?,
        None => old_name.clone(),
    };
    ensure_name_free(&roots, &name, Some(&old_name))?;
    if crate::catalog::overlaps(&state.config, &path) {
        return Err(ApiError::forbidden_path());
    }
    ensure_path_free(&roots, &path, Some(index))?;
    if path == Path::new("/") && roots[index].path != Path::new("/") {
        tracing::warn!("raiz / configurada pela tela de ajustes; acesso total ao filesystem");
    }
    let cross_mounts = body.cross_mounts.unwrap_or(roots[index].cross_mounts);
    if cross_mounts {
        tracing::warn!(
            raiz = %name,
            "raiz configurada pela tela de ajustes pode atravessar mounts aninhados"
        );
    }
    roots[index] = RootConfig {
        name,
        path,
        read_only: false,
        cross_mounts,
    };
    state
        .replace_roots(roots.clone())
        .map_err(ApiError::database)?;
    Ok(Json(RootsSettingsResponse {
        roots: settings_from_roots(&roots),
    }))
}

/// Remove uma pasta da lista permitida. Os arquivos no disco não são tocados.
pub async fn remove_root(
    State(state): State<AppState>,
    AxumPath(root_name): AxumPath<String>,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<StatusCode, ApiError> {
    auth::require_admin(&session)?;
    let mut roots = state.roots_snapshot();
    let before = roots.len();
    roots.retain(|root| root.name != root_name);
    if roots.len() == before {
        return Err(ApiError::path_not_found());
    }
    state.replace_roots(roots).map_err(ApiError::database)?;
    Ok(StatusCode::NO_CONTENT)
}

fn settings_from_roots(roots: &[RootConfig]) -> Vec<RootSetting> {
    roots
        .iter()
        .map(|root| RootSetting {
            name: root.name.clone(),
            path: root.path.to_string_lossy().into_owned(),
            read_only: false,
            cross_mounts: root.cross_mounts,
        })
        .collect()
}

fn canonical_path(raw: &str) -> Result<std::path::PathBuf, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::invalid_request("informe o caminho da pasta"));
    }
    if trimmed.contains('\0') {
        return Err(ApiError::invalid_request("o caminho contém byte nulo"));
    }
    let canonical = fs::canonicalize(trimmed)
        .map_err(|_| ApiError::invalid_request("a pasta não existe ou não pode ser lida"))?;
    if !canonical.is_dir() {
        return Err(ApiError::invalid_request("o caminho precisa ser uma pasta"));
    }
    Ok(canonical)
}

fn normalize_name(raw: Option<&str>, path: &Path) -> Result<String, ApiError> {
    let requested = raw.map(str::trim).unwrap_or_default();
    let name = if requested.is_empty() {
        path.file_name()
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
            .unwrap_or("raiz")
            .to_string()
    } else {
        requested.to_string()
    };
    if name.chars().count() > 64 {
        return Err(ApiError::invalid_request(
            "o nome da pasta precisa ter no máximo 64 caracteres",
        ));
    }
    if name
        .chars()
        .any(|value| value.is_control() || value == '/' || value == '\\')
    {
        return Err(ApiError::invalid_request(
            "o nome da pasta não pode ter controle nem barras",
        ));
    }
    Ok(name)
}

fn ensure_name_free(
    roots: &[RootConfig],
    name: &str,
    ignore: Option<&str>,
) -> Result<(), ApiError> {
    let duplicate = roots
        .iter()
        .any(|root| Some(root.name.as_str()) != ignore && root.name.eq_ignore_ascii_case(name));
    if duplicate {
        return Err(ApiError::invalid_request(
            "já existe uma pasta permitida com este nome",
        ));
    }
    Ok(())
}

fn ensure_path_free(
    roots: &[RootConfig],
    path: &Path,
    ignore: Option<usize>,
) -> Result<(), ApiError> {
    let duplicate = roots
        .iter()
        .enumerate()
        .any(|(index, root)| Some(index) != ignore && root.path == path);
    if duplicate {
        return Err(ApiError::invalid_request(
            "esta pasta já está na lista de pastas permitidas",
        ));
    }
    Ok(())
}
