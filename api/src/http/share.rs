//! Rotas de aparelhos e transferências de arquivos entre aparelhos.

use std::{
    collections::HashSet,
    io,
    sync::{Arc, Mutex},
};

use axum::{
    Json,
    body::Body,
    extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use tokio::{
    fs::File as TokioFile,
    io::{AsyncReadExt, AsyncSeekExt, SeekFrom},
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

use crate::{
    AppState,
    auth::{self, AuthSession, Session},
    db,
    http::{error::ApiError, operations::UPLOAD_CHUNK_BYTES},
    share,
};

/// Bloco máximo aceito por PATCH/PUT de transferência, com folga de framing.
const SHARE_BODY_LIMIT: usize = UPLOAD_CHUNK_BYTES + 1024 * 1024;
/// Teto de itens devolvidos nas listagens de transferência.
const MAX_LIST_ITEMS: usize = 200;

/// Serializa escritores do mesmo blob dentro do processo.
struct ShareLease {
    locks: Arc<Mutex<HashSet<String>>>,
    id: String,
}

impl ShareLease {
    fn acquire(state: &AppState, id: &str) -> Result<Self, ApiError> {
        let mut locks = state
            .share_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !locks.insert(id.to_string()) {
            return Err(ApiError::upload_busy());
        }
        Ok(Self {
            locks: state.share_locks.clone(),
            id: id.to_string(),
        })
    }
}

impl Drop for ShareLease {
    fn drop(&mut self) {
        let mut locks = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.remove(&self.id);
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateTransferRequest {
    #[serde(default)]
    pub target_user_id: Option<i64>,
    #[serde(default)]
    pub target_device_id: Option<String>,
    pub file_name: String,
    pub size: u64,
    pub mime_type: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateDeviceRequest {
    pub name: Option<String>,
    pub push_token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListQuery {
    pub limit: Option<String>,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DevicesResponse {
    pub devices: Vec<share::DeviceView>,
}

#[derive(Debug, Serialize)]
pub struct TransfersResponse {
    pub transfers: Vec<share::TransferView>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct TransferResponse {
    pub transfer: share::TransferView,
}

#[derive(Debug, Serialize)]
pub struct TransferTargetsResponse {
    pub targets: Vec<share::TransferTargetView>,
}

fn require_device(session: &Session) -> Result<String, ApiError> {
    session
        .device_id
        .clone()
        .ok_or_else(|| ApiError::invalid_request("entre pelo app do Cais para usar aparelhos"))
}

fn parse_limit(raw: Option<&str>) -> Result<usize, ApiError> {
    match raw {
        None => Ok(100),
        Some(value) => value
            .parse::<usize>()
            .map(|limit| limit.clamp(1, MAX_LIST_ITEMS))
            .map_err(|_| ApiError::bad_request("limit precisa ser um número inteiro")),
    }
}

fn parse_cursor(raw: Option<&str>) -> Result<Option<(i64, String)>, ApiError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let Some((time, id)) = raw.split_once(':') else {
        return Err(ApiError::invalid_request("cursor inválido"));
    };
    let time = time
        .parse::<i64>()
        .ok()
        .filter(|time| *time >= 0)
        .ok_or_else(|| ApiError::invalid_request("cursor inválido"))?;
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err(ApiError::invalid_request("cursor inválido"));
    }
    Ok(Some((time, id.to_string())))
}

fn encode_cursor(record: &share::TransferRecord) -> String {
    format!("{}:{}", record.created_at_ms, record.id)
}

fn client_key(session: &Session) -> String {
    match session.device_id.as_deref() {
        Some(device_id) => format!("device:{device_id}"),
        None => format!("session:{}", session.id),
    }
}

fn load_transfer(state: &AppState, id: &str) -> Result<share::TransferRecord, ApiError> {
    let connection = state.db();
    share::get_transfer(&connection, id)
        .map_err(ApiError::database)?
        .ok_or_else(ApiError::path_not_found)
}

fn authorize_participant(
    record: &share::TransferRecord,
    session: &Session,
) -> Result<(), ApiError> {
    if record.account_linked() {
        if record.sender_user_id == Some(session.user_id)
            || record.target_user_id == Some(session.user_id)
        {
            return Ok(());
        }
    } else if let Some(device_id) = session.device_id.as_deref()
        && (record.sender_device_id == device_id || record.target_device_id == device_id)
    {
        return Ok(());
    }
    Err(ApiError::path_not_found())
}

fn require_sender(record: &share::TransferRecord, session: &Session) -> Result<(), ApiError> {
    if record.account_linked() {
        if record.sender_user_id == Some(session.user_id) {
            return Ok(());
        }
    } else if session.device_id.as_deref() == Some(record.sender_device_id.as_str()) {
        return Ok(());
    }
    Err(ApiError::path_not_found())
}

fn require_target(record: &share::TransferRecord, session: &Session) -> Result<(), ApiError> {
    if record.account_linked() {
        if record.target_user_id == Some(session.user_id) {
            return Ok(());
        }
    } else if session.device_id.as_deref() == Some(record.target_device_id.as_str()) {
        return Ok(());
    }
    Err(ApiError::path_not_found())
}

pub async fn list_devices(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<Json<DevicesResponse>, ApiError> {
    let connection = state.db();
    let devices = share::list_active_devices(&connection).map_err(ApiError::database)?;
    Ok(Json(DevicesResponse {
        devices: devices
            .iter()
            .map(|(device, username)| device.view(session.device_id.as_deref(), username))
            .collect(),
    }))
}

pub async fn current_device(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<Json<share::DeviceView>, ApiError> {
    let device_id = require_device(&session)?;
    let connection = state.db();
    let device = share::find_device(&connection, &device_id)
        .map_err(ApiError::database)?
        .filter(|device| device.user_id == session.user_id && device.revoked_at_ms.is_none())
        .ok_or_else(ApiError::unauthorized)?;
    Ok(Json(device.view(Some(&device.id), &session.username)))
}

pub async fn update_device(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
    payload: Result<Json<UpdateDeviceRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<share::DeviceView>, ApiError> {
    let device_id = require_device(&session)?;
    let Json(body) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let name = body
        .name
        .as_deref()
        .map(share::validate_device_name)
        .transpose()
        .map_err(ApiError::invalid_request)?;
    let push_token = match body.push_token.as_deref() {
        Some(raw) => {
            match share::validate_push_token(Some(raw)).map_err(ApiError::invalid_request)? {
                Some(token) => Some(token),
                None => Some(String::new()),
            }
        }
        None => None,
    };

    let connection = state.db();
    let updated = share::update_device(
        &connection,
        &device_id,
        name.as_deref(),
        push_token.as_deref(),
        db::now_ms(),
    )
    .map_err(ApiError::database)?
    .ok_or_else(ApiError::unauthorized)?;
    Ok(Json(updated.view(Some(&updated.id), &session.username)))
}

pub async fn revoke_device(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<StatusCode, ApiError> {
    let device_id = require_device(&session)?;
    let connection = state.db();
    share::revoke_device(&connection, &device_id, db::now_ms()).map_err(ApiError::database)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn create_transfer(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
    payload: Result<Json<CreateTransferRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<(StatusCode, Json<TransferResponse>), ApiError> {
    let Json(body) = payload.map_err(|_| ApiError::bad_request("corpo JSON inválido"))?;
    let sender_device_id = session
        .device_id
        .clone()
        .unwrap_or_else(|| format!("session-{}", session.id));
    let target_user_id = body.target_user_id;
    let target_device_id = body
        .target_device_id
        .as_deref()
        .map(share::validate_device_id)
        .transpose()
        .map_err(ApiError::invalid_request)?;
    match (&target_user_id, &target_device_id) {
        (Some(id), None) if *id > 0 => {}
        (None, Some(_)) => {}
        _ => {
            return Err(ApiError::invalid_request(
                "escolha uma conta ou aparelho como destino",
            ));
        }
    }
    if target_device_id.as_deref() == Some(sender_device_id.as_str()) {
        return Err(ApiError::invalid_request(
            "escolha outro aparelho como destino",
        ));
    }
    if body.size > state.config.max_upload_bytes {
        return Err(ApiError::too_large(
            state.config.max_upload_bytes,
            body.size,
        ));
    }

    let file_name = share::sanitize_file_name(&body.file_name);
    let mime_type = share::sanitize_mime(body.mime_type.as_deref());
    let transfer_id = Uuid::new_v4().to_string();
    let config = state.runtime_config();

    let record = {
        let connection = state.db();
        let (target_user_id, stored_target_device_id, target_username) =
            if let Some(target_user_id) = target_user_id {
                let target_user = auth::find_user_by_id(&connection, target_user_id)
                    .map_err(ApiError::database)?
                    .ok_or_else(|| ApiError::invalid_request("conta de destino não encontrada"))?;
                (target_user.id, String::new(), target_user.username)
            } else {
                let target_device_id = target_device_id
                    .as_deref()
                    .ok_or_else(|| ApiError::invalid_request("aparelho de destino inválido"))?;
                let target_device = share::find_device(&connection, target_device_id)
                    .map_err(ApiError::database)?
                    .filter(|device| device.revoked_at_ms.is_none())
                    .ok_or_else(|| {
                        ApiError::invalid_request("aparelho de destino não encontrado")
                    })?;
                let target_user = auth::find_user_by_id(&connection, target_device.user_id)
                    .map_err(ApiError::database)?
                    .ok_or_else(|| ApiError::invalid_request("conta de destino não encontrada"))?;
                (target_user.id, target_device.id, target_user.username)
            };

        if let Err(error) = share::create_blob(&config, &transfer_id) {
            tracing::error!(%error, "falha ao criar blob de transferência");
            return Err(ApiError::internal());
        }
        let record = share::create_transfer(
            &connection,
            share::NewTransfer {
                id: &transfer_id,
                sender_device_id: &sender_device_id,
                sender_user_id: session.user_id,
                sender_name: &session.username,
                target_device_id: &stored_target_device_id,
                target_user_id,
                target_name: &target_username,
                file_name: &file_name,
                mime_type: &mime_type,
                total_size: i64::try_from(body.size).unwrap_or(i64::MAX),
            },
            db::now_ms(),
            config.transfer_retention_seconds(),
        );
        match record {
            Ok(record) => record,
            Err(error) => {
                share::remove_blob(&config, &transfer_id);
                return Err(ApiError::database(error));
            }
        }
    };

    Ok((
        StatusCode::CREATED,
        Json(TransferResponse {
            transfer: record.view(session.user_id, session.device_id.as_deref()),
        }),
    ))
}

pub async fn list_transfer_targets(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
) -> Result<Json<TransferTargetsResponse>, ApiError> {
    let connection = state.db();
    let targets =
        share::list_transfer_targets(&connection, session.user_id).map_err(ApiError::database)?;
    Ok(Json(TransferTargetsResponse { targets }))
}

pub async fn list_transfers(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
    Query(query): Query<ListQuery>,
) -> Result<Json<TransfersResponse>, ApiError> {
    let limit = parse_limit(query.limit.as_deref())?;
    let cursor = parse_cursor(query.cursor.as_deref())?;
    let connection = state.db();
    let mut transfers = share::list_transfers(
        &connection,
        session.user_id,
        session.device_id.as_deref(),
        cursor.as_ref().map(|(time, id)| (*time, id.as_str())),
        limit + 1,
        db::now_ms(),
    )
    .map_err(ApiError::database)?;
    let has_more = transfers.len() > limit;
    if has_more {
        transfers.truncate(limit);
    }
    let next_cursor = if has_more {
        transfers.last().map(encode_cursor)
    } else {
        None
    };
    Ok(Json(TransfersResponse {
        transfers: transfers
            .iter()
            .map(|transfer| transfer.view(session.user_id, session.device_id.as_deref()))
            .collect(),
        next_cursor,
    }))
}

pub async fn inbox(
    State(state): State<AppState>,
    AuthSession(session): AuthSession,
    Query(query): Query<ListQuery>,
) -> Result<Json<TransfersResponse>, ApiError> {
    let limit = parse_limit(query.limit.as_deref())?;
    let connection = state.db();
    let transfers = share::list_inbox(
        &connection,
        session.user_id,
        session.device_id.as_deref(),
        &client_key(&session),
        db::now_ms(),
        limit,
    )
    .map_err(ApiError::database)?;
    Ok(Json(TransfersResponse {
        transfers: transfers
            .iter()
            .map(|transfer| transfer.view(session.user_id, session.device_id.as_deref()))
            .collect(),
        next_cursor: None,
    }))
}

pub async fn transfer_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Json<TransferResponse>, ApiError> {
    let record = load_transfer(&state, &id)?;
    authorize_participant(&record, &session)?;
    Ok(Json(TransferResponse {
        transfer: record.view(session.user_id, session.device_id.as_deref()),
    }))
}

pub async fn upload_chunk(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
    headers: HeaderMap,
    mut request: Request,
) -> Result<Json<TransferResponse>, ApiError> {
    let mut record = load_transfer(&state, &id)?;
    require_sender(&record, &session)?;
    let now_ms = db::now_ms();
    if record.expires_at_ms <= now_ms {
        return Err(ApiError::upload_expired());
    }
    if record.status != "uploading" {
        return Err(ApiError::conflict(
            "esta transferência não aceita mais dados",
        ));
    }
    let offset = headers
        .get("upload-offset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .ok_or_else(|| ApiError::bad_request("Upload-Offset é obrigatório"))?;

    let config = state.runtime_config();
    let total = u64::try_from(record.total_size).unwrap_or(0);
    let body = {
        DefaultBodyLimit::max(SHARE_BODY_LIMIT).apply(&mut request);
        Body::from_request(request, &state)
            .await
            .map_err(|_| ApiError::too_large(SHARE_BODY_LIMIT as u64, 0))?
    };

    let _lease = ShareLease::acquire(&state, &record.id)?;
    let (file, actual) = tokio::task::spawn_blocking({
        let config = config.clone();
        let id = record.id.clone();
        move || share::open_blob(&config, &id)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de abrir blob de transferência");
        ApiError::internal()
    })?
    .map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ApiError::upload_expired(),
        _ => ApiError::internal(),
    })?;

    if actual > total {
        return Err(ApiError::upload_changed());
    }

    if actual != u64::try_from(record.offset).unwrap_or(0) {
        let expires_at = now_ms.saturating_add(state.config.transfer_retention_seconds() * 1000);
        {
            let connection = state.db();
            share::update_transfer_offset(
                &connection,
                &record.id,
                i64::try_from(actual).unwrap_or(i64::MAX),
                now_ms,
                expires_at,
            )
            .map_err(ApiError::database)?;
        }
        record.offset = i64::try_from(actual).unwrap_or(i64::MAX);
        record.updated_at_ms = now_ms;
        record.expires_at_ms = expires_at;
    }

    let current = u64::try_from(record.offset).unwrap_or(0);
    if offset != current {
        return Err(ApiError::upload_offset(current));
    }
    if current >= total {
        return Err(ApiError::bad_request(
            "o arquivo já foi enviado por inteiro",
        ));
    }
    let remaining = total - current;

    let mut file = TokioFile::from_std(file);
    file.seek(SeekFrom::Start(current))
        .await
        .map_err(|_| ApiError::internal())?;

    let stream = body
        .into_data_stream()
        .map_err(|error| io::Error::other(error.to_string()));
    let reader = tokio_util::io::StreamReader::new(stream);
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
    let next_offset = current.saturating_add(copied);
    let expires_at = now_ms.saturating_add(state.config.transfer_retention_seconds() * 1000);
    {
        let connection = state.db();
        share::update_transfer_offset(
            &connection,
            &record.id,
            i64::try_from(next_offset).unwrap_or(i64::MAX),
            now_ms,
            expires_at,
        )
        .map_err(ApiError::database)?;
    }

    let record = load_transfer(&state, &id)?;
    Ok(Json(TransferResponse {
        transfer: record.view(session.user_id, session.device_id.as_deref()),
    }))
}

pub async fn complete_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Json<TransferResponse>, ApiError> {
    let record = load_transfer(&state, &id)?;
    require_sender(&record, &session)?;
    if record.status == "ready" || record.status == "received" {
        return Ok(Json(TransferResponse {
            transfer: record.view(session.user_id, session.device_id.as_deref()),
        }));
    }
    if record.status != "uploading" {
        return Err(ApiError::conflict(
            "esta transferência não pode ser concluída",
        ));
    }
    let now_ms = db::now_ms();
    if record.expires_at_ms <= now_ms {
        return Err(ApiError::upload_expired());
    }

    let config = state.runtime_config();
    let _lease = ShareLease::acquire(&state, &record.id)?;
    let total = u64::try_from(record.total_size).unwrap_or(0);
    let (stored, complete) = tokio::task::spawn_blocking({
        let config = config.clone();
        let id = record.id.clone();
        move || {
            let (file, length) = share::open_blob(&config, &id)?;
            if length != total {
                return Ok::<_, io::Error>((length, false));
            }
            file.sync_all()?;
            Ok((length, true))
        }
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de concluir transferência");
        ApiError::internal()
    })?
    .map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => ApiError::upload_expired(),
        _ => ApiError::internal(),
    })?;
    if !complete || stored != total {
        return Err(ApiError::upload_incomplete(stored));
    }

    {
        let connection = state.db();
        share::mark_transfer_ready(&connection, &record.id, now_ms).map_err(ApiError::database)?;
    }
    let updated = load_transfer(&state, &id)?;
    let targets = {
        let connection = state.db();
        share::notification_targets(&connection, &updated).map_err(ApiError::database)?
    };
    share::notify_transfer_ready(&config, &targets, &updated);

    Ok(Json(TransferResponse {
        transfer: updated.view(session.user_id, session.device_id.as_deref()),
    }))
}

pub async fn download_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Response, ApiError> {
    let record = load_transfer(&state, &id)?;
    require_target(&record, &session)?;
    if record.status != "ready" && record.status != "received" {
        return Err(ApiError::conflict(
            "este arquivo não está disponível para download",
        ));
    }
    if record.expires_at_ms <= db::now_ms() {
        return Err(ApiError::upload_expired());
    }
    let config = state.runtime_config();
    let path = share::blob_path(&config, &record.id).ok_or_else(ApiError::internal)?;
    let file = TokioFile::open(&path)
        .await
        .map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => ApiError::not_found(),
            _ => ApiError::internal(),
        })?;
    let stream = ReaderStream::new(file);
    let body = Body::from_stream(stream);
    let content_type = HeaderValue::from_str(&record.mime_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    let content_length = HeaderValue::from_str(&record.total_size.to_string())
        .unwrap_or_else(|_| HeaderValue::from_static("0"));
    let mut response = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, content_length)
        .header(
            header::CONTENT_DISPOSITION,
            content_disposition(&record.file_name),
        )
        .body(body)
        .map_err(|_| ApiError::internal())?;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn ack_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<Json<TransferResponse>, ApiError> {
    let record = load_transfer(&state, &id)?;
    require_target(&record, &session)?;
    let now_ms = db::now_ms();
    if record.expires_at_ms <= now_ms {
        return Err(ApiError::upload_expired());
    }
    if record.status != "ready" && record.status != "received" {
        return Err(ApiError::conflict(
            "esta transferência não pode ser confirmada",
        ));
    }
    {
        let connection = state.db();
        share::mark_transfer_received(&connection, &record.id, now_ms)
            .map_err(ApiError::database)?;
        share::record_transfer_receipt(&connection, &record.id, &client_key(&session), now_ms)
            .map_err(ApiError::database)?;
    }
    let updated = load_transfer(&state, &id)?;
    Ok(Json(TransferResponse {
        transfer: updated.view(session.user_id, session.device_id.as_deref()),
    }))
}

pub async fn cancel_transfer(
    State(state): State<AppState>,
    Path(id): Path<String>,
    AuthSession(session): AuthSession,
) -> Result<StatusCode, ApiError> {
    let record = load_transfer(&state, &id)?;
    authorize_participant(&record, &session)?;
    match record.status.as_str() {
        "canceled" => return Ok(StatusCode::NO_CONTENT),
        "uploading" | "ready" => {}
        "received" => {
            return Err(ApiError::conflict(
                "uma transferência já recebida não pode ser cancelada",
            ));
        }
        _ => {
            return Err(ApiError::conflict(
                "esta transferência não pode ser cancelada",
            ));
        }
    }
    {
        let connection = state.db();
        share::cancel_transfer(&connection, &record.id, db::now_ms())
            .map_err(ApiError::database)?;
    }
    let config = state.runtime_config();
    share::remove_blob(&config, &record.id);
    Ok(StatusCode::NO_CONTENT)
}

fn content_disposition(name: &str) -> HeaderValue {
    let safe: String = name
        .chars()
        .map(|character| {
            if (character.is_ascii_graphic() || character == ' ')
                && character != '"'
                && character != '\\'
            {
                character
            } else {
                '_'
            }
        })
        .take(200)
        .collect();
    let value = format!(
        "attachment; filename=\"{}\"",
        if safe.is_empty() { "arquivo" } else { &safe }
    );
    HeaderValue::from_str(&value).unwrap_or_else(|_| HeaderValue::from_static("attachment"))
}
