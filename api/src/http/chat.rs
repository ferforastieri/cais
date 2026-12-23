use std::{
    convert::Infallible,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{
        IntoResponse, Sse,
        sse::{Event, KeepAlive},
    },
};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::{
    AppState,
    auth::AuthSession,
    chat::{self, ChatError},
    db::{self, ChatMessageRecord, ChatSessionRecord},
    http::error::ApiError,
};

const TURN_CHANNEL: usize = 64;
/// Mensagens devolvidas por padrão no histórico.
const HISTORY_DEFAULT: usize = 200;
/// Teto de mensagens por página de histórico.
const HISTORY_MAX: usize = 500;

#[derive(Debug, Serialize)]
pub struct ChatConfigView {
    pub harness_url: String,
    pub last_error: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Deserialize)]
pub struct ChatConfigBody {
    pub harness_url: String,
}

#[derive(Debug, Deserialize)]
pub struct ChatTestBody {
    pub harness_url: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ChatTestResponse {
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChatSessionQuery {
    pub root: String,
    pub path: Option<String>,
    pub limit: Option<String>,
    pub before_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChatSessionBody {
    pub root: String,
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChatFileBody {
    pub name: String,
    pub mime: String,
    pub data: String,
}

#[derive(Debug, Deserialize)]
pub struct ChatSendBody {
    pub root: String,
    pub path: Option<String>,
    pub text: String,
    #[serde(default)]
    pub files: Vec<ChatFileBody>,
}

#[derive(Debug, Deserialize)]
pub struct ChatModelRefBody {
    pub id: String,
    pub provider_id: String,
}

#[derive(Debug, Deserialize)]
pub struct ChatModelBody {
    pub model: Option<ChatModelRefBody>,
}

#[derive(Debug, Serialize)]
pub struct ChatModelView {
    pub id: String,
    pub provider_id: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
pub struct ChatModelsResponse {
    pub models: Vec<ChatModelView>,
    pub selected: Option<ChatModelView>,
}

#[derive(Debug, Deserialize)]
pub struct ChatPermissionBody {
    pub reply: String,
    pub message: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ChatSessionView {
    pub id: String,
    pub root: String,
    pub path: String,
    pub title: String,
    pub active: bool,
    pub last_seq: i64,
}

#[derive(Debug, Serialize)]
pub struct ChatSessionResponse {
    pub session: Option<ChatSessionView>,
    pub messages: Vec<ChatMessageRecord>,
    /// Ainda existem mensagens mais antigas que `messages[0]`.
    pub has_more: bool,
}

pub async fn get_models(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Result<Json<ChatModelsResponse>, ApiError> {
    let url = harness_url(&state)?;
    let password = chat::read_harness_password(&state.config);
    let selected_setting = db::get_chat_model(&state.db()).map_err(ApiError::database)?;
    let (models, selected) = tokio::task::spawn_blocking(move || {
        let models = chat::list_models(&url, password.as_deref())?;
        let selected = chat::parse_selected_model(selected_setting.as_deref()).and_then(|chosen| {
            models
                .iter()
                .find(|model| model.id == chosen.id && model.provider_id == chosen.provider_id)
                .cloned()
        });
        Ok::<_, ChatError>((models, selected))
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(|error| ApiError::harness(error.message))?;

    Ok(Json(ChatModelsResponse {
        models: models.into_iter().map(model_view).collect(),
        selected: selected.map(model_view),
    }))
}

pub async fn put_model(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatModelBody>,
) -> Result<StatusCode, ApiError> {
    let Some(model) = body.model else {
        let connection = state.db();
        db::set_chat_model(&connection, None).map_err(ApiError::database)?;
        return Ok(StatusCode::NO_CONTENT);
    };
    let url = harness_url(&state)?;
    let password = chat::read_harness_password(&state.config);
    let id = model.id.trim().to_string();
    let provider_id = model.provider_id.trim().to_string();
    let validated = tokio::task::spawn_blocking(move || {
        chat::validate_model_selection(&url, password.as_deref(), &id, &provider_id)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(|error| ApiError::invalid_request(error.message))?;
    let connection = state.db();
    db::set_chat_model(&connection, Some(&chat::selected_model_setting(&validated)))
        .map_err(ApiError::database)?;
    Ok(StatusCode::NO_CONTENT)
}

fn model_view(model: chat::ChatModel) -> ChatModelView {
    ChatModelView {
        id: model.id,
        provider_id: model.provider_id,
        name: model.name,
    }
}

pub async fn get_config(
    State(state): State<AppState>,
    _auth: AuthSession,
) -> Result<Json<ChatConfigView>, ApiError> {
    let connection = state.db();
    let settings = db::get_chat_settings(&connection).map_err(ApiError::database)?;
    Ok(Json(settings.map_or(
        ChatConfigView {
            harness_url: String::new(),
            last_error: None,
            updated_at_ms: 0,
        },
        |settings| ChatConfigView {
            harness_url: settings.harness_url,
            last_error: settings.last_error,
            updated_at_ms: settings.updated_at_ms,
        },
    )))
}

pub async fn put_config(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatConfigBody>,
) -> Result<Json<ChatConfigView>, ApiError> {
    let url = chat::normalize_harness_url(&body.harness_url)
        .map_err(|error| ApiError::invalid_request(error.message))?;
    let test_url = url.clone();
    let password = chat::read_harness_password(&state.config);
    let test =
        tokio::task::spawn_blocking(move || chat::test_connection(&test_url, password.as_deref()))
            .await
            .map_err(|_| ApiError::internal())?;
    let last_error = test.err().map(|error| error.message);
    let now = now_ms();

    let connection = state.db();
    db::set_chat_settings(&connection, &url, last_error.as_deref(), now)
        .map_err(ApiError::database)?;

    Ok(Json(ChatConfigView {
        harness_url: url,
        last_error,
        updated_at_ms: now,
    }))
}

pub async fn test_config(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatTestBody>,
) -> Result<Json<ChatTestResponse>, ApiError> {
    let url = match body.harness_url {
        Some(raw) => chat::normalize_harness_url(&raw)
            .map_err(|error| ApiError::invalid_request(error.message))?,
        None => {
            let connection = state.db();
            db::get_chat_settings(&connection)
                .map_err(ApiError::database)?
                .map(|settings| settings.harness_url)
                .filter(|url| !url.is_empty())
                .ok_or_else(|| ApiError::invalid_request("configure a URL do harness antes"))?
        }
    };

    let test_url = url.clone();
    let password = chat::read_harness_password(&state.config);
    let test =
        tokio::task::spawn_blocking(move || chat::test_connection(&test_url, password.as_deref()))
            .await
            .map_err(|_| ApiError::internal())?;
    let error = test.err().map(|error| error.message);

    let connection = state.db();
    if db::get_chat_settings(&connection)
        .map_err(ApiError::database)?
        .is_some_and(|settings| settings.harness_url == url)
    {
        let _ = db::update_chat_error(&connection, error.as_deref(), now_ms());
    }

    Ok(Json(ChatTestResponse {
        ok: error.is_none(),
        error,
    }))
}

pub async fn get_session(
    State(state): State<AppState>,
    Query(query): Query<ChatSessionQuery>,
    _auth: AuthSession,
) -> Result<Json<ChatSessionResponse>, ApiError> {
    let folder = chat::normalize_folder_path(&query.path.unwrap_or_default())
        .map_err(|error| ApiError::invalid_request(error.message))?;
    let limit = parse_history_limit(query.limit.as_deref())?;
    let before_id = parse_before_id(query.before_id.as_deref())?;
    let (session, messages, has_more) =
        read_chat_page(&state, &query.root, &folder, before_id, limit).await?;
    Ok(Json(ChatSessionResponse {
        session: session.map(session_view),
        messages,
        has_more,
    }))
}

pub async fn create_session(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatSessionBody>,
) -> Result<Json<ChatSessionResponse>, ApiError> {
    let folder = chat::normalize_folder_path(body.path.as_deref().unwrap_or(""))
        .map_err(|error| ApiError::invalid_request(error.message))?;
    let session = ensure_session(&state, &body.root, &folder).await?;
    let (_, messages, has_more) =
        read_chat_page(&state, &body.root, &folder, None, HISTORY_DEFAULT).await?;
    Ok(Json(ChatSessionResponse {
        session: Some(session_view(session)),
        messages,
        has_more,
    }))
}

/// Envia uma mensagem e devolve SSE com `delta`, `tool`, `permission`, `step`,
/// `error` e `done`. O histórico é persistido pelo thread do turno.
pub async fn send(
    State(state): State<AppState>,
    auth: AuthSession,
    Json(body): Json<ChatSendBody>,
) -> Result<axum::response::Response, ApiError> {
    let text = body.text.trim().to_string();
    if text.chars().count() > chat::MAX_PROMPT_CHARS || text.len() > chat::MAX_PROMPT_BYTES {
        return Err(ApiError::invalid_request(format!(
            "a mensagem precisa ter no máximo {} caracteres e {} KiB",
            chat::MAX_PROMPT_CHARS,
            chat::MAX_PROMPT_BYTES / 1024
        )));
    }
    if body.files.len() > chat::MAX_CHAT_IMAGES {
        return Err(ApiError::invalid_request(format!(
            "envie no máximo {} imagens por mensagem",
            chat::MAX_CHAT_IMAGES
        )));
    }
    let mut attachments = Vec::with_capacity(body.files.len());
    let mut total_bytes = 0usize;
    for file in &body.files {
        let attachment = chat::validate_attachment(&file.name, &file.mime, &file.data)
            .map_err(|error| ApiError::invalid_request(error.message))?;
        total_bytes = total_bytes.saturating_add(attachment.size);
        if total_bytes > chat::MAX_CHAT_ATTACHMENT_BYTES {
            return Err(ApiError::invalid_request(format!(
                "as imagens somam mais de {} MiB",
                chat::MAX_CHAT_ATTACHMENT_BYTES / (1024 * 1024)
            )));
        }
        attachments.push(attachment);
    }
    if text.is_empty() && attachments.is_empty() {
        return Err(ApiError::invalid_request(
            "escreva uma mensagem ou anexe pelo menos uma imagem",
        ));
    }

    let path = chat::normalize_folder_path(&body.path.unwrap_or_default())
        .map_err(|error| ApiError::invalid_request(error.message))?;
    let session = ensure_session(&state, &body.root, &path).await?;
    if session.active_turn {
        return Err(ApiError::conflict(
            "já existe um turno em andamento nesta conversa",
        ));
    }

    let url = harness_url(&state)?;
    let turn_id = uuid::Uuid::new_v4().simple().to_string();
    let attachment_meta: Vec<db::ChatAttachmentMeta> = attachments
        .iter()
        .map(|attachment| db::ChatAttachmentMeta {
            name: attachment.name.clone(),
            mime: attachment.mime.clone(),
            size: attachment.size,
        })
        .collect();
    let reserved = {
        let connection = state.db();
        db::begin_chat_turn_with_attachments(
            &connection,
            &session.id,
            &turn_id,
            &text,
            &attachment_meta,
            now_ms(),
        )
        .map_err(ApiError::database)?
    };
    if !reserved {
        return Err(ApiError::conflict(
            "já existe um turno em andamento nesta conversa",
        ));
    }

    let last_seq = session.last_seq;
    let harness_password = chat::read_harness_password(&state.config);
    let preferred_provider = db::get_agent_provider(&state.db()).ok().flatten();
    let selected_model = db::get_chat_model(&state.db()).ok().flatten();
    let cancel = state.register_chat_turn(&session.id, &turn_id);
    let (sender, receiver) = mpsc::channel::<serde_json::Value>(TURN_CHANNEL);
    let db_path = chat::database_path(&state.config);
    let local_id = session.id.clone();
    let harness_id = session.harness_session_id.clone();
    let turn_for_thread = turn_id.clone();
    let cleanup = state.clone();
    let cleanup_session = session.id.clone();
    let cleanup_turn = turn_id.clone();

    // A thread blocking lê o SSE; a tarefa async garante a limpeza do turno
    // mesmo quando o banco não abre e a thread não consegue liberar a reserva.
    tokio::spawn(async move {
        let joined = tokio::task::spawn_blocking(move || {
            chat::run_turn(
                db_path,
                url,
                harness_password,
                preferred_provider,
                selected_model,
                local_id,
                harness_id,
                last_seq,
                text,
                attachments,
                turn_for_thread,
                cancel,
                sender,
            );
        })
        .await;

        if cleanup.finish_chat_turn(&cleanup_session, &cleanup_turn) {
            let connection = cleanup.db();
            let _ = db::release_chat_turn(&connection, &cleanup_session, &cleanup_turn);
            let _ =
                db::prune_chat_messages(&connection, &cleanup_session, chat::MAX_STORED_MESSAGES);
        }
        if let Err(error) = joined {
            tracing::error!(%error, "falha na tarefa do turno de chat");
        }
    });

    let auth_id = auth.0.id;
    let (stream_guard, cancel) = state.chat_stream_slot(auth_id);
    let stream_state = state.clone();
    let stream = stream::unfold(
        (receiver, cancel, stream_guard),
        move |(mut receiver, mut cancel, stream_guard)| {
            let stream_state = stream_state.clone();
            async move {
                let mut check = tokio::time::interval(std::time::Duration::from_secs(30));
                loop {
                    tokio::select! {
                        value = receiver.recv() => {
                            return value.map(|value| {
                                let data = serde_json::to_string(&value)
                                    .unwrap_or_else(|_| "{}".to_string());
                                (
                                    Ok::<_, Infallible>(Event::default().data(data)),
                                    (receiver, cancel, stream_guard),
                                )
                            });
                        }
                        _ = cancel.recv() => return None,
                        _ = check.tick() => {
                            let state = stream_state.clone();
                            let active = tokio::task::spawn_blocking(move || {
                                state.session_is_active(auth_id)
                            })
                            .await
                            .unwrap_or(false);
                            if !active {
                                return None;
                            }
                        }
                    }
                }
            }
        },
    );

    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

pub async fn stop(
    State(state): State<AppState>,
    Path(id): Path<String>,
    _auth: AuthSession,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = local_session(&state, &id)?;

    // Para o turno local antes de falar com o harness: mesmo que o harness
    // esteja fora, a pasta não fica presa em 409.
    let canceled = state.cancel_chat_turn(&id);
    {
        let connection = state.db();
        match canceled {
            Some(turn_id) => {
                let _ = db::release_chat_turn(&connection, &id, &turn_id);
            }
            None => {
                let _ = db::clear_chat_turn(&connection, &id);
            }
        }
    }

    if let Ok(url) = harness_url(&state) {
        let harness_id = session.harness_session_id.clone();
        let password = chat::read_harness_password(&state.config);
        match tokio::task::spawn_blocking(move || {
            chat::interrupt(&url, password.as_deref(), &harness_id)
        })
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(erro = %error.message, "harness recusou a interrupção");
            }
            Err(error) => {
                tracing::warn!(%error, "falha ao interromper o harness");
            }
        }
    }

    Ok(axum::http::StatusCode::NO_CONTENT)
}

pub async fn reply_permission(
    State(state): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
    _auth: AuthSession,
    Json(body): Json<ChatPermissionBody>,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = local_session(&state, &id)?;
    let url = harness_url(&state)?;
    let harness_id = session.harness_session_id.clone();
    let reply = body.reply.clone();
    let reply_for_message = reply.clone();
    let request_for_message = request_id.clone();
    let message = body.message.clone();
    let password = chat::read_harness_password(&state.config);
    let result = tokio::task::spawn_blocking(move || {
        chat::reply_permission(
            &url,
            password.as_deref(),
            &harness_id,
            &request_id,
            &reply,
            message.as_deref(),
        )
    })
    .await
    .map_err(|_| ApiError::internal())?;
    result.map_err(|error| ApiError::harness(error.message))?;

    let connection = state.db();
    // Se a resposta chegou ao harness, o erro antigo de conexão está velho.
    let _ = db::update_chat_error(&connection, None, now_ms());
    let confirmation = serde_json::json!({
        "event": "permission_reply",
        "request_id": request_for_message,
        "reply": reply_for_message,
        "message": body.message,
    })
    .to_string();
    let _ = db::insert_chat_message(&connection, &session.id, "system", &confirmation, now_ms());
    let _ = db::prune_chat_messages(&connection, &session.id, chat::MAX_STORED_MESSAGES);
    Ok(axum::http::StatusCode::NO_CONTENT)
}

pub async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    _auth: AuthSession,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = local_session(&state, &id)?;
    let _ = state.cancel_chat_turn(&id);
    let url = db::get_chat_settings(&state.db())
        .map_err(ApiError::database)?
        .map(|settings| settings.harness_url)
        .filter(|url| !url.is_empty());
    if let Some(url) = url {
        let harness_id = session.harness_session_id.clone();
        let password = chat::read_harness_password(&state.config);
        std::thread::spawn(move || {
            chat::delete_harness_session(&url, password.as_deref(), &harness_id)
        });
    }
    let connection = state.db();
    db::delete_chat_session(&connection, &id).map_err(ApiError::database)?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

async fn ensure_session(
    state: &AppState,
    root: &str,
    path: &str,
) -> Result<ChatSessionRecord, ApiError> {
    let path = chat::normalize_folder_path(path)
        .map_err(|error| ApiError::invalid_request(error.message))?;
    let path = path.as_str();
    let existing = {
        let connection = state.db();
        db::get_chat_session(&connection, root, path).map_err(ApiError::database)?
    };
    if let Some(session) = existing {
        return Ok(session);
    }

    let url = harness_url(state)?;
    let password = chat::read_harness_password(&state.config);
    let preferred_provider = db::get_agent_provider(&state.db()).ok().flatten();
    let selected_model = db::get_chat_model(&state.db()).ok().flatten();
    let config = state.runtime_config();
    let root_name = root.to_string();
    let folder = path.to_string();
    let db_path = state.config.database_path();
    let created = tokio::task::spawn_blocking(move || -> Result<ChatSessionRecord, ChatError> {
        let directory = chat::folder_directory(&config, &root_name, &folder)?;
        let harness_session_id = chat::create_session(
            &url,
            password.as_deref(),
            &directory,
            preferred_provider.as_deref(),
            selected_model.as_deref(),
        )?;
        let now = now_ms();
        let record = ChatSessionRecord {
            id: uuid::Uuid::new_v4().to_string(),
            harness_session_id,
            root_name: root_name.clone(),
            folder_path: folder.clone(),
            title: if folder.is_empty() {
                root_name.clone()
            } else {
                format!("{root_name}/{folder}")
            },
            created_at_ms: now,
            updated_at_ms: now,
            last_seq: 0,
            active_turn: false,
            active_turn_id: None,
        };
        let connection = db::open(&db_path)
            .map_err(|_| ChatError::new("estado_invalido", "não foi possível abrir o banco"))?;
        let inserted = db::create_chat_session_if_absent(&connection, &record)
            .map_err(|_| ChatError::new("estado_invalido", "não foi possível salvar a sessão"))?;
        if !inserted {
            // Outra aba venceu a corrida. A sessão que esta requisição criou
            // no harness não pode ficar órfã.
            chat::delete_harness_session(&url, password.as_deref(), &record.harness_session_id);
            if let Some(existing) = db::get_chat_session(&connection, &root_name, &folder)
                .map_err(|_| ChatError::new("estado_invalido", "não foi possível ler a sessão"))?
            {
                return Ok(existing);
            }
            return Err(ChatError::new(
                "estado_invalido",
                "a sessão da pasta sumiu durante a criação",
            ));
        }
        Ok(record)
    })
    .await
    .map_err(|_| ApiError::internal())?;

    created.map_err(|error| ApiError::harness(error.message))
}

/// Lê sessão e página fora do lock global quando o banco é arquivo.
async fn read_chat_page(
    state: &AppState,
    root: &str,
    folder: &str,
    before_id: Option<i64>,
    limit: usize,
) -> Result<(Option<ChatSessionRecord>, Vec<ChatMessageRecord>, bool), ApiError> {
    if let Some(path) = state.database_path.clone() {
        let root = root.to_string();
        let folder = folder.to_string();
        return tokio::task::spawn_blocking(move || {
            let connection = db::open_reader(&path).map_err(ApiError::database)?;
            let session =
                db::get_chat_session(&connection, &root, &folder).map_err(ApiError::database)?;
            let Some(session) = session else {
                return Ok((None, Vec::new(), false));
            };
            let (messages, has_more) = message_page(&connection, &session.id, before_id, limit)
                .map_err(ApiError::database)?;
            Ok((Some(session), messages, has_more))
        })
        .await
        .map_err(|_| ApiError::internal())?;
    }

    let connection = state.db();
    let session = db::get_chat_session(&connection, root, folder).map_err(ApiError::database)?;
    let Some(session) = session else {
        return Ok((None, Vec::new(), false));
    };
    let (messages, has_more) =
        message_page(&connection, &session.id, before_id, limit).map_err(ApiError::database)?;
    Ok((Some(session), messages, has_more))
}

fn local_session(state: &AppState, id: &str) -> Result<ChatSessionRecord, ApiError> {
    db::get_chat_session_by_id(&state.db(), id)
        .map_err(ApiError::database)?
        .ok_or_else(ApiError::not_found)
}

fn harness_url(state: &AppState) -> Result<String, ApiError> {
    db::get_chat_settings(&state.db())
        .map_err(ApiError::database)?
        .map(|settings| settings.harness_url)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| ApiError::invalid_request("configure a URL do harness antes de conversar"))
}

fn session_view(session: ChatSessionRecord) -> ChatSessionView {
    ChatSessionView {
        id: session.id,
        root: session.root_name,
        path: session.folder_path,
        title: session.title,
        active: session.active_turn,
        last_seq: session.last_seq,
    }
}

fn parse_history_limit(raw: Option<&str>) -> Result<usize, ApiError> {
    match raw {
        None | Some("") => Ok(HISTORY_DEFAULT),
        Some(value) => {
            let limit = value
                .parse::<usize>()
                .map_err(|_| ApiError::invalid_request("limit precisa ser um número inteiro"))?;
            if !(1..=HISTORY_MAX).contains(&limit) {
                return Err(ApiError::invalid_request(format!(
                    "limit precisa ficar entre 1 e {HISTORY_MAX}"
                )));
            }
            Ok(limit)
        }
    }
}

fn parse_before_id(raw: Option<&str>) -> Result<Option<i64>, ApiError> {
    match raw {
        None | Some("") => Ok(None),
        Some(value) => value
            .parse::<i64>()
            .map(Some)
            .map_err(|_| ApiError::invalid_request("before_id precisa ser um número inteiro")),
    }
}

/// Busca `limit + 1` para saber se há página anterior sem uma segunda query.
fn message_page(
    connection: &rusqlite::Connection,
    session_id: &str,
    before_id: Option<i64>,
    limit: usize,
) -> rusqlite::Result<(Vec<ChatMessageRecord>, bool)> {
    let mut messages = db::list_chat_messages(connection, session_id, before_id, limit + 1)?;
    let has_more = messages.len() > limit;
    if has_more {
        messages.remove(0);
    }
    Ok((messages, has_more))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}
