//! Gestão de usuários comuns pelo administrador.
//!
//! O primeiro acesso cria o administrador único. Aqui o administrador lista,
//! cria, exclui contas comuns e define a senha de cada uma. Não há exposição de
//! hash de senha; cada usuário pode ficar ativo em vários aparelhos.

use axum::{
    Json,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::{
    AppState, auth, db,
    http::{auth_routes::hash_password_for, error::ApiError},
    share,
};

#[derive(Debug, Serialize)]
pub struct UserDeviceView {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub last_seen_ms: i64,
}

#[derive(Debug, Serialize)]
pub struct ManagedUserView {
    pub id: i64,
    pub username: String,
    pub role: String,
    pub created_at_ms: i64,
    pub current: bool,
    pub devices: Vec<UserDeviceView>,
}

#[derive(Debug, Serialize)]
pub struct UsersResponse {
    pub users: Vec<ManagedUserView>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateUserRequest {
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub folders: Vec<super::grants::Folder>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangePasswordRequest {
    pub password: String,
}

fn user_view(
    connection: &rusqlite::Connection,
    user: &auth::User,
    current_user_id: i64,
) -> Result<ManagedUserView, ApiError> {
    let devices = share::list_devices(connection, user.id)
        .map_err(ApiError::database)?
        .into_iter()
        .map(|device| UserDeviceView {
            id: device.id,
            name: device.name,
            platform: device.platform,
            last_seen_ms: device.last_seen_ms,
        })
        .collect();
    Ok(ManagedUserView {
        id: user.id,
        username: user.username.clone(),
        role: user.role.clone(),
        created_at_ms: user.created_at.saturating_mul(1000),
        current: user.id == current_user_id,
        devices,
    })
}

/// Lista todos os usuários e os aparelhos ativos de cada um.
pub async fn list_users(
    State(state): State<AppState>,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<Json<UsersResponse>, ApiError> {
    auth::require_admin(&session)?;
    let connection = state.db();
    let users = auth::list_users(&connection).map_err(ApiError::database)?;
    let mut views = Vec::with_capacity(users.len());
    for user in &users {
        views.push(user_view(&connection, user, session.user_id)?);
    }
    Ok(Json(UsersResponse { users: views }))
}

/// Cria uma conta comum. Contas novas não administram pastas nem usuários.
pub async fn create_user(
    State(state): State<AppState>,
    auth::AuthSession(session): auth::AuthSession,
    payload: Result<Json<CreateUserRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ManagedUserView>), ApiError> {
    auth::require_admin(&session)?;
    let Json(body) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let username = auth::validate_username(&body.username).map_err(ApiError::invalid_request)?;
    auth::validate_password(&body.password).map_err(ApiError::invalid_request)?;

    {
        let connection = state.db();
        if auth::find_user(&connection, &username)
            .map_err(ApiError::database)?
            .is_some()
        {
            return Err(ApiError::conflict("já existe um usuário com esse nome"));
        }
    }

    let password_hash = hash_password_for(&state, body.password).await?;
    let now = auth::now_seconds();
    let config = state.runtime_config();
    let selected =
        tokio::task::spawn_blocking(move || super::grants::validate(&config, &body.folders))
            .await
            .map_err(|_| ApiError::internal())??;
    let mut db = state.db();
    let connection = db.transaction().map_err(ApiError::database)?;
    let created = auth::insert_user(&connection, &username, &password_hash, "user", now).map_err(
        |error| match error {
            rusqlite::Error::SqliteFailure(_, _) => {
                ApiError::conflict("já existe um usuário com esse nome")
            }
            other => ApiError::database(other),
        },
    )?;
    super::grants::save(&connection, created.id, &selected)?;
    connection.commit().map_err(ApiError::database)?;
    tracing::info!(usuario = %created.username, administrador = %session.username, "usuário comum criado");
    let view = user_view(&db, &created, session.user_id)?;
    Ok((StatusCode::CREATED, Json(view)))
}

/// Define uma nova senha para o usuário e derruba as outras sessões/aparelhos.
pub async fn change_password(
    State(state): State<AppState>,
    Path(user_id): Path<i64>,
    auth::AuthSession(session): auth::AuthSession,
    payload: Result<Json<ChangePasswordRequest>, JsonRejection>,
) -> Result<StatusCode, ApiError> {
    auth::require_admin(&session)?;
    let Json(body) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    auth::validate_password(&body.password).map_err(ApiError::invalid_request)?;

    {
        let connection = state.db();
        if auth::find_user_by_id(&connection, user_id)
            .map_err(ApiError::database)?
            .is_none()
        {
            return Err(ApiError::user_not_found());
        }
    }

    let password_hash = hash_password_for(&state, body.password).await?;
    let connection = state.db();
    let updated = auth::update_password_hash(&connection, user_id, &password_hash)
        .map_err(ApiError::database)?;
    if !updated {
        return Err(ApiError::user_not_found());
    }

    let changing_self = user_id == session.user_id;
    let keep_session = if changing_self && session.device_id.is_none() {
        Some(session.id)
    } else {
        None
    };
    auth::delete_user_sessions_except(&connection, user_id, keep_session)
        .map_err(ApiError::database)?;
    let keep_device = if changing_self {
        session.device_id.as_deref()
    } else {
        None
    };
    share::revoke_user_devices_except(&connection, user_id, keep_device, db::now_ms())
        .map_err(ApiError::database)?;

    tracing::info!(usuario_id = user_id, administrador = %session.username, "senha alterada");
    Ok(StatusCode::NO_CONTENT)
}

/// Exclui uma conta comum; o administrador não pode excluir a si mesmo.
pub async fn delete_user(
    State(state): State<AppState>,
    Path(user_id): Path<i64>,
    auth::AuthSession(session): auth::AuthSession,
) -> Result<StatusCode, ApiError> {
    auth::require_admin(&session)?;
    if user_id == session.user_id {
        return Err(ApiError::invalid_request(
            "você não pode excluir o próprio usuário",
        ));
    }
    let connection = state.db();
    let target: Option<String> = connection
        .query_row(
            "SELECT username FROM users WHERE id = ?1",
            [user_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(ApiError::database)?;
    let Some(username) = target else {
        return Err(ApiError::user_not_found());
    };
    let deleted = auth::delete_user(&connection, user_id).map_err(ApiError::database)?;
    if !deleted {
        return Err(ApiError::user_not_found());
    }
    tracing::info!(usuario = %username, administrador = %session.username, "usuário excluído");
    Ok(StatusCode::NO_CONTENT)
}
