//! Rotas de operações de arquivo, lixeira e uploads retomáveis.

use std::{
    io,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json,
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
};
use futures_util::TryStreamExt;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio_util::io::StreamReader;
use uuid::Uuid;

use crate::{
    AppState,
    auth::AuthSession,
    config::Config,
    db,
    http::error::ApiError,
    operations::{
        self, EmptyTrashResult, EntryInfo, OpsError, OverwritePolicy, Transfer, TrashItem,
    },
};

/// Chunk máximo aceito por requisição de upload (4 MiB). O front usa o mesmo.
pub const UPLOAD_CHUNK_BYTES: usize = 4 * 1024 * 1024;
/// Validade do lease por upload; um lock abandonado libera sozinho.
pub const UPLOAD_LOCK_TTL_MS: i64 = 120_000;

/// Lease no SQLite que serializa PATCH e conclusão por upload.
struct UploadLease {
    db: Arc<Mutex<Connection>>,
    id: String,
    owner: String,
}

impl UploadLease {
    fn try_acquire(state: &AppState, id: &str) -> Result<Option<Self>, ApiError> {
        let owner = Uuid::new_v4().to_string();
        let now = db::now_ms();
        let acquired = {
            let connection = state.db();
            db::acquire_upload_lock(
                &connection,
                id,
                &owner,
                now,
                now.saturating_add(UPLOAD_LOCK_TTL_MS),
            )
            .map_err(ApiError::database)?
        };
        Ok(acquired.then(|| Self {
            db: state.db.clone(),
            id: id.to_string(),
            owner,
        }))
    }

    fn acquire(state: &AppState, id: &str) -> Result<Self, ApiError> {
        Self::try_acquire(state, id)?.ok_or_else(ApiError::upload_busy)
    }

    /// Espera o lease de um PATCH que acabou de responder. O cliente pode
    /// mandar `complete` antes de o Drop do outro handler devolver o lock.
    async fn acquire_wait(state: &AppState, id: &str, timeout: Duration) -> Result<Self, ApiError> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(lease) = Self::try_acquire(state, id)? {
                return Ok(lease);
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(ApiError::upload_busy());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl Drop for UploadLease {
    fn drop(&mut self) {
        let connection = self
            .db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(error) = db::release_upload_lock(&connection, &self.id, &self.owner) {
            tracing::error!(%error, id = %self.id, "falha ao liberar lease de upload");
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct MkdirRequest {
    pub path: String,
    pub on_conflict: String,
}

#[derive(Debug, Deserialize)]
pub struct RenameRequest {
    pub path: String,
    pub new_name: String,
    pub on_conflict: String,
}

#[derive(Debug, Deserialize)]
pub struct TransferRequest {
    pub path: String,
    pub target_root: String,
    pub target_path: String,
    pub on_conflict: String,
}

#[derive(Debug, Deserialize)]
pub struct ExtractRequest {
    pub path: String,
    pub on_conflict: String,
}

#[derive(Debug, Deserialize)]
pub struct DeleteQuery {
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct TrashQuery {
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RestoreRequest {
    pub on_conflict: String,
}

#[derive(Debug, Serialize)]
pub struct TrashResponse {
    pub items: Vec<TrashItem>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateUploadRequest {
    pub path: String,
    pub size: u64,
    pub on_conflict: String,
    pub mtime_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UploadStatus {
    pub upload_id: String,
    pub root: String,
    pub path: String,
    pub size: u64,
    pub offset: u64,
    pub expires_at_ms: i64,
}

pub async fn make_directory(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<MkdirRequest>,
) -> Result<Json<EntryInfo>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::create_directory(config, connection, &user, &root, &body.path, policy)
    })
    .await?;

    Ok(Json(result))
}

pub async fn rename(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<RenameRequest>,
) -> Result<Json<EntryInfo>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::rename_entry(
            config,
            connection,
            &user,
            &root,
            &body.path,
            &body.new_name,
            policy,
        )
    })
    .await?;

    Ok(Json(result))
}

pub async fn copy(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<TransferRequest>,
) -> Result<Json<EntryInfo>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::copy_entry(
            config,
            connection,
            &user,
            Transfer {
                source_root: &root,
                source_path: &body.path,
                target_root: &body.target_root,
                target_path: &body.target_path,
                policy,
            },
        )
    })
    .await?;

    Ok(Json(result))
}

pub async fn move_entry(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<TransferRequest>,
) -> Result<Json<EntryInfo>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::move_entry(
            config,
            connection,
            &user,
            Transfer {
                source_root: &root,
                source_path: &body.path,
                target_root: &body.target_root,
                target_path: &body.target_path,
                policy,
            },
        )
    })
    .await?;

    Ok(Json(result))
}

pub async fn extract_zip(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<ExtractRequest>,
) -> Result<Json<operations::ExtractZipResult>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::extract_zip(config, connection, &user, &root, &body.path, policy)
    })
    .await?;

    Ok(Json(result))
}

pub async fn delete_entry(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<DeleteQuery>,
    AuthSession(session): AuthSession,
) -> Result<Json<TrashItem>, ApiError> {
    let path = query
        .path
        .filter(|path| !path.is_empty())
        .ok_or_else(|| ApiError::bad_request("path é obrigatório"))?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::delete_entry(config, connection, &user, &root, &path)
    })
    .await?;

    Ok(Json(result))
}

pub async fn trash_list(
    State(state): State<AppState>,
    Query(query): Query<TrashQuery>,
    AuthSession(session): AuthSession,
) -> Result<Json<TrashResponse>, ApiError> {
    let limit = match query.limit.as_deref() {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| ApiError::bad_request("limit precisa ser um número inteiro"))?,
        None => 200,
    }
    .clamp(1, 500);

    let cursor = query
        .cursor
        .as_deref()
        .map(parse_trash_cursor)
        .transpose()?;

    let roots = serde_json::json!(
        state
            .files_for(&session)
            .await?
            .roots
            .into_iter()
            .map(|r| r.name)
            .collect::<Vec<_>>()
    )
    .to_string();
    let db = state.db.clone();
    let mut items = tokio::task::spawn_blocking(move || {
        let connection = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        db::list_trash_page(
            &connection,
            limit.saturating_add(1),
            cursor.as_ref().map(|(time, id)| (*time, id.as_str())),
            &roots,
        )
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de listagem da lixeira");
        ApiError::internal()
    })?
    .map_err(ApiError::database)?;

    let has_more = items.len() > limit;
    items.truncate(limit);
    let next_cursor = if has_more {
        items
            .last()
            .map(|item| format!("{}:{}", item.deleted_at_ms, item.id))
    } else {
        None
    };

    Ok(Json(TrashResponse {
        items: items.into_iter().map(TrashItem::from).collect(),
        next_cursor,
    }))
}

/// Cursor opaco da lixeira: data de remoção e id, sem expor caminho.
fn parse_trash_cursor(raw: &str) -> Result<(i64, String), ApiError> {
    let (time, id) = raw
        .split_once(':')
        .ok_or_else(|| ApiError::bad_request("cursor inválido"))?;
    let time = time
        .parse::<i64>()
        .map_err(|_| ApiError::bad_request("cursor inválido"))?;
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(ApiError::bad_request("cursor inválido"));
    }
    Ok((time, id.to_string()))
}

pub async fn restore(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<RestoreRequest>,
) -> Result<Json<EntryInfo>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::restore_trash(config, connection, &user, &id, policy)
    })
    .await?;

    Ok(Json(result))
}

pub async fn empty_trash(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<Json<EmptyTrashResult>, ApiError> {
    let user = session.username.clone();
    let result = blocking_ops(&state, &session, move |config, connection| {
        operations::empty_trash(config, connection, &user)
    })
    .await?;

    Ok(Json(result))
}

pub async fn create_upload(
    State(state): State<AppState>,
    Path(root): Path<String>,
    AuthSession(session): AuthSession,
    Json(body): Json<CreateUploadRequest>,
) -> Result<Json<UploadStatus>, ApiError> {
    let policy = parse_policy(&body.on_conflict)?;
    if body.size > state.config.max_upload_bytes {
        return Err(ApiError::too_large(
            state.config.max_upload_bytes,
            body.size,
        ));
    }

    let config = state.files_matching(&session, Some(root.clone())).await?;
    let db = state.db.clone();
    let user_id = session.user_id;
    let record = tokio::task::spawn_blocking(move || {
        let start =
            operations::prepare_upload_start(&config, &root, &body.path).map_err(map_ops_error)?;
        if start.exists && policy == OverwritePolicy::Refuse {
            return Err(ApiError::destination_conflict(start.relative));
        }
        let parent = start
            .path
            .parent()
            .ok_or_else(|| ApiError::bad_request("destino inválido"))?;
        operations::ensure_space(parent, body.size).map_err(map_ops_error)?;

        let id = Uuid::new_v4().to_string();
        let temp_name = format!(".cais-upload-{id}");
        let (temp_path, identity) = operations::create_upload_temp_in(
            &start.root.path,
            parent,
            std::ffi::OsStr::new(&temp_name),
        )
        .map_err(map_ops_error)?;

        // Sobrescrever um arquivo preserva o modo dele; um destino novo usa o
        // modo padrão do upload (umask) e nunca mantém bits especiais.
        let replaced_mode = if start.exists {
            use std::os::unix::fs::PermissionsExt;
            std::fs::symlink_metadata(&start.path)
                .ok()
                .filter(|metadata| metadata.is_file())
                .map(|metadata| i64::from(metadata.permissions().mode() & 0o777))
        } else {
            None
        };

        let now = db::now_ms();
        let record = db::UploadRecord {
            id: id.clone(),
            user_id,
            root_name: start.root.name.clone(),
            target_path: start.relative.clone(),
            temp_path: temp_path.to_string_lossy().into_owned(),
            total_size: i64::try_from(body.size).unwrap_or(i64::MAX),
            offset: 0,
            mode: replaced_mode.unwrap_or_else(|| i64::from(operations::upload_mode())),
            mtime_ms: body.mtime_ms,
            on_conflict: policy_name(policy).to_string(),
            created_at_ms: now,
            updated_at_ms: now,
            expires_at_ms: now.saturating_add(config.upload_temp_ttl_seconds() * 1000),
        };

        {
            let connection = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let persist = || {
                let tx = connection.unchecked_transaction()?;
                db::insert_upload(&tx, &record)?;
                tx.execute(
                    "UPDATE upload_cleanup SET base=?,identity=? WHERE id=?",
                    rusqlite::params![start.root.path.to_string_lossy(), identity, id],
                )?;
                tx.commit()
            };
            if let Err(error) = persist() {
                drop(connection);
                let _ = std::fs::remove_file(&temp_path);
                return Err(ApiError::database(error));
            }
        }

        Ok(status_from_record(&record))
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de criação de upload");
        ApiError::internal()
    })??;

    Ok(Json(record))
}

pub async fn upload_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Json<UploadStatus>, ApiError> {
    let (record, _) = load_upload(&state, &id, &session).await?;
    if record.expires_at_ms <= db::now_ms() {
        return Err(ApiError::upload_expired());
    }

    let record = reconcile_upload(&state, record).await?;
    Ok(Json(status_from_record(&record)))
}

pub async fn upload_chunk(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
    headers: HeaderMap,
    mut request: Request,
) -> Result<Json<UploadStatus>, ApiError> {
    let (record, config) = load_upload(&state, &id, &session).await?;
    if record.expires_at_ms <= db::now_ms() {
        return Err(ApiError::upload_expired());
    }

    let offset = headers
        .get("upload-offset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .ok_or_else(|| ApiError::bad_request("Upload-Offset é obrigatório"))?;

    let temp_path = PathBuf::from(&record.temp_path);
    let root_name = record.root_name.clone();
    let root = config
        .roots
        .iter()
        .find(|root| root.name == root_name)
        .cloned()
        .ok_or_else(ApiError::path_not_found)?;
    if root.read_only {
        return Err(ApiError::read_only_root());
    }
    let root_path = root.path;
    let parent = temp_path
        .parent()
        .ok_or(ApiError::internal())?
        .to_path_buf();
    let total = u64::try_from(record.total_size).unwrap_or(0);

    let limit = UPLOAD_CHUNK_BYTES.saturating_add(1024 * 1024);
    DefaultBodyLimit::max(limit).apply(&mut request);
    let body = Body::from_request(request, &state)
        .await
        .map_err(|_| ApiError::too_large(limit as u64, 0))?;

    // Lease curto no SQLite: se o processo dono sumir, outro PATCH assume
    // depois de `UPLOAD_LOCK_TTL_MS` sem ficar bloqueado para sempre.
    let _lease = UploadLease::acquire(&state, &record.id)?;

    // O lock é adquirido antes de reconciliar e gravar. Outra requisição do
    // mesmo upload recebe 409 em vez de escrever fora de ordem.
    let file = match tokio::task::spawn_blocking(move || {
        operations::open_upload_for_chunk(&root_path, &temp_path)
    })
    .await
    {
        Ok(Ok(file)) => file,
        Ok(Err(OpsError::NotFound)) => {
            let connection = state.db();
            let _ = db::delete_upload(&connection, &record.id);
            return Err(ApiError::upload_expired());
        }
        Ok(Err(error)) => return Err(map_ops_error(error)),
        Err(error) => {
            tracing::error!(%error, "falha ao abrir temporário de upload");
            return Err(ApiError::internal());
        }
    };

    let actual = file.metadata().map_err(|_| ApiError::internal())?.len();
    let mut record = record;
    let stored = u64::try_from(record.offset).unwrap_or(0);
    if actual <= total && actual != stored {
        let now = db::now_ms();
        let expires_at = now.saturating_add(state.config.upload_temp_ttl_seconds() * 1000);
        {
            let connection = state.db();
            db::update_upload_offset(
                &connection,
                &record.id,
                i64::try_from(actual).unwrap_or(i64::MAX),
                now,
                expires_at,
            )
            .map_err(ApiError::database)?;
        }
        record.offset = i64::try_from(actual).unwrap_or(i64::MAX);
        record.updated_at_ms = now;
        record.expires_at_ms = expires_at;
    }

    let current = u64::try_from(record.offset).unwrap_or(0);
    if offset != current {
        return Err(ApiError::upload_offset(current));
    }
    if current >= total {
        return Err(ApiError::bad_request("o upload já foi enviado por inteiro"));
    }
    let remaining = total - current;

    tokio::task::spawn_blocking(move || operations::ensure_space(&parent, remaining))
        .await
        .map_err(|error| {
            tracing::error!(%error, "falha na checagem de espaço do upload");
            ApiError::internal()
        })?
        .map_err(map_ops_error)?;

    let mut file = tokio::fs::File::from_std(file);

    let stream = body
        .into_data_stream()
        .map_err(|error| io::Error::other(error.to_string()));
    let reader = StreamReader::new(stream);
    let mut limited = reader.take(remaining);
    let copied = tokio::io::copy(&mut limited, &mut file)
        .await
        .map_err(|_| ApiError::bad_request("corpo do upload inválido"))?;

    let mut reader = limited.into_inner();
    let mut extra = [0u8; 1];
    let extra_read = reader
        .read(&mut extra)
        .await
        .map_err(|_| ApiError::bad_request("corpo do upload inválido"))?;
    if extra_read > 0 {
        file.set_len(current)
            .await
            .map_err(|_| ApiError::internal())?;
        return Err(ApiError::too_large(
            total,
            current.saturating_add(remaining + 1),
        ));
    }

    file.sync_data().await.map_err(|_| ApiError::internal())?;
    let new_offset = current.saturating_add(copied);
    let now = db::now_ms();
    let expires_at = now.saturating_add(state.config.upload_temp_ttl_seconds() * 1000);
    {
        let connection = state.db();
        db::update_upload_offset(
            &connection,
            &record.id,
            i64::try_from(new_offset).unwrap_or(i64::MAX),
            now,
            expires_at,
        )
        .map_err(ApiError::database)?;
    }

    let mut updated = record;
    updated.offset = i64::try_from(new_offset).unwrap_or(i64::MAX);
    updated.updated_at_ms = now;
    updated.expires_at_ms = expires_at;
    Ok(Json(status_from_record(&updated)))
}

pub async fn complete_upload(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Json<EntryInfo>, ApiError> {
    let (record, config) = load_upload(&state, &id, &session).await?;
    if record.expires_at_ms <= db::now_ms() {
        return Err(ApiError::upload_expired());
    }

    let db = state.db.clone();
    let user = session.username.clone();
    let _lease = UploadLease::acquire_wait(&state, &record.id, Duration::from_secs(10)).await?;
    let result = tokio::task::spawn_blocking(move || {
        let root = config
            .roots
            .iter()
            .find(|root| root.name == record.root_name)
            .cloned()
            .ok_or_else(ApiError::path_not_found)?;
        if root.read_only {
            return Err(ApiError::read_only_root());
        }

        let temp_path = PathBuf::from(&record.temp_path);
        // Um PATCH que acabou de responder pode ainda estar soltando o flock
        // do temporário por alguns milissegundos em máquinas carregadas.
        let flock_deadline = std::time::Instant::now() + Duration::from_secs(2);
        let file = loop {
            match operations::open_upload_for_chunk(&root.path, &temp_path) {
                Ok(file) => break file,
                Err(OpsError::UploadBusy) if std::time::Instant::now() < flock_deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(OpsError::NotFound) => return Err(ApiError::upload_expired()),
                Err(error) => return Err(map_ops_error(error)),
            }
        };
        let metadata = file.metadata().map_err(|_| ApiError::internal())?;
        if !metadata.is_file() {
            return Err(ApiError::internal());
        }
        let total = u64::try_from(record.total_size).unwrap_or(0);
        if metadata.len() != total {
            return Err(ApiError::upload_incomplete(metadata.len()));
        }

        file.sync_all().map_err(|_| ApiError::internal())?;

        let policy = parse_policy(&record.on_conflict)?;
        let replaced = if policy == OverwritePolicy::Overwrite {
            operations::capture_replaced_file(&config, &record.root_name, &record.target_path)
                .map_err(map_ops_error)?
        } else {
            None
        };
        if let Some(replaced) = &replaced {
            operations::prepare_replaced_file(&file, replaced).map_err(map_ops_error)?;
        }

        let connection = db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let prepared = operations::prepare_destination(
            &config,
            &connection,
            &user,
            &record.root_name,
            &record.target_path,
            policy,
        )
        .map_err(map_ops_error)?;

        // O temporário fica 0600 até o último instante, inclusive durante a
        // lixeira do destino substituído. O modo final entra antes do rename,
        // por fchmod no descritor já conferido.
        let mode = u32::try_from(record.mode).unwrap_or(0) & 0o777;
        operations::finalize_upload(
            &root,
            &temp_path,
            &prepared.path,
            &file,
            mode,
            record.mtime_ms,
            replaced.as_ref(),
        )
        .map_err(map_ops_error)?;
        if let Err(error) = db::delete_upload(&connection, &record.id) {
            tracing::error!(%error, id = %record.id, "upload concluído, mas a linha ficou no banco");
        }
        operations::audit(
            "upload",
            &user,
            &record.root_name,
            &prepared.relative,
            total,
            "ok",
        );

        operations::describe_entry(&prepared.relative, &prepared.path).map_err(map_ops_error)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de conclusão de upload");
        ApiError::internal()
    })??;

    Ok(Json(result))
}

pub async fn abort_upload(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<StatusCode, ApiError> {
    let (record, _) = load_upload(&state, &id, &session).await?;
    let temp = PathBuf::from(&record.temp_path);
    let db = state.db.clone();
    let record_id = record.id.clone();
    tokio::task::spawn_blocking(move || {
        match std::fs::remove_file(&temp) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                tracing::error!(%error, "falha ao apagar temporário de upload abortado");
                return Err(ApiError::internal());
            }
        }
        let connection = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        db::delete_upload(&connection, &record_id).map_err(ApiError::database)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de abortar upload");
        ApiError::internal()
    })??;

    Ok(StatusCode::NO_CONTENT)
}

fn parse_policy(raw: &str) -> Result<OverwritePolicy, ApiError> {
    OverwritePolicy::parse(raw).ok_or_else(ApiError::invalid_policy)
}

fn policy_name(policy: OverwritePolicy) -> &'static str {
    match policy {
        OverwritePolicy::Refuse => "refuse",
        OverwritePolicy::Rename => "rename",
        OverwritePolicy::Overwrite => "overwrite",
    }
}

fn status_from_record(record: &db::UploadRecord) -> UploadStatus {
    UploadStatus {
        upload_id: record.id.clone(),
        root: record.root_name.clone(),
        path: record.target_path.clone(),
        size: u64::try_from(record.total_size).unwrap_or(0),
        offset: u64::try_from(record.offset).unwrap_or(0),
        expires_at_ms: record.expires_at_ms,
    }
}

async fn load_upload(
    state: &AppState,
    id: &str,
    session: &crate::auth::Session,
) -> Result<(db::UploadRecord, Config), ApiError> {
    let record = db::get_upload(&state.db(), id)
        .map_err(ApiError::database)?
        .filter(|r| r.user_id == session.user_id)
        .ok_or_else(ApiError::path_not_found)?;
    let config = state
        .files_matching(session, Some(record.root_name.clone()))
        .await?;
    if !config.roots.iter().any(|r| {
        r.name == record.root_name && std::path::Path::new(&record.temp_path).starts_with(&r.path)
    }) {
        return Err(ApiError::path_not_found());
    }
    Ok((record, config))
}

async fn reconcile_upload(
    state: &AppState,
    mut record: db::UploadRecord,
) -> Result<db::UploadRecord, ApiError> {
    let temp = PathBuf::from(&record.temp_path);
    let metadata = match tokio::fs::symlink_metadata(&temp).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let connection = state.db();
            let _ = db::delete_upload(&connection, &record.id);
            return Err(ApiError::upload_expired());
        }
        Err(_) => return Err(ApiError::internal()),
    };
    if !metadata.is_file() {
        return Err(ApiError::internal());
    }

    let actual = metadata.len();
    let total = u64::try_from(record.total_size).unwrap_or(0);
    if actual <= total && actual != u64::try_from(record.offset).unwrap_or(0) {
        let now = db::now_ms();
        let expires_at = now.saturating_add(state.config.upload_temp_ttl_seconds() * 1000);
        let connection = state.db();
        db::update_upload_offset(
            &connection,
            &record.id,
            i64::try_from(actual).unwrap_or(i64::MAX),
            now,
            expires_at,
        )
        .map_err(ApiError::database)?;
        record.offset = i64::try_from(actual).unwrap_or(i64::MAX);
        record.updated_at_ms = now;
        record.expires_at_ms = expires_at;
    }

    Ok(record)
}

async fn blocking_ops<T, F>(
    state: &AppState,
    session: &crate::auth::Session,
    task: F,
) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&Config, &Connection) -> Result<T, OpsError> + Send + 'static,
{
    let config = state.files_for(session).await?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let connection = db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        task(&config, &connection)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de operação de arquivo");
        ApiError::internal()
    })?
    .map_err(map_ops_error)
}

fn map_ops_error(error: OpsError) -> ApiError {
    match error {
        OpsError::InvalidPath => ApiError::bad_request("caminho relativo inválido"),
        OpsError::InvalidName(reason) => ApiError::invalid_name(reason),
        OpsError::NotFound => ApiError::path_not_found(),
        OpsError::PermissionDenied => ApiError::forbidden_path(),
        OpsError::NotDirectory => ApiError::not_a_directory(),
        OpsError::RootReadOnly => ApiError::read_only_root(),
        OpsError::Conflict { existing } => ApiError::destination_conflict(existing),
        OpsError::MissingParent => ApiError::missing_parent(),
        OpsError::NoSpace {
            required,
            available,
        } => ApiError::no_space(required, available),
        OpsError::TooLarge { limit, size } => ApiError::too_large(limit, size),
        OpsError::InvalidPolicy => ApiError::invalid_policy(),
        OpsError::Unsupported(reason) => ApiError::unsupported(reason),
        OpsError::UploadBusy => ApiError::upload_busy(),
        OpsError::UploadTampered => ApiError::upload_changed(),
        OpsError::IntegrityCheck => ApiError::copy_integrity(),
        OpsError::CrossDevice => ApiError::internal(),
        OpsError::RemovalAborted => ApiError::removal_aborted(),
        OpsError::MetadataPreservation => ApiError::metadata_not_preserved(),
        OpsError::MountPoint => ApiError::mount_point(),
        OpsError::Internal => ApiError::internal(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;

    #[test]
    fn policies_are_explicit() {
        assert_eq!(parse_policy("refuse").unwrap(), OverwritePolicy::Refuse);
        assert_eq!(parse_policy("rename").unwrap(), OverwritePolicy::Rename);
        assert_eq!(
            parse_policy("overwrite").unwrap(),
            OverwritePolicy::Overwrite
        );
        assert!(parse_policy("default").is_err());
    }

    #[test]
    fn disk_full_maps_to_507_with_required_and_available() {
        let response = map_ops_error(OpsError::NoSpace {
            required: 10,
            available: 0,
        })
        .into_response();
        assert_eq!(response.status(), StatusCode::INSUFFICIENT_STORAGE);
    }
}
