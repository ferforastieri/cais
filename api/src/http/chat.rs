use std::{
    convert::Infallible,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    Json,
    extract::{Path, Query, State},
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
}

#[derive(Debug, Deserialize)]
pub struct ChatSessionBody {
    pub root: String,
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChatSendBody {
    pub root: String,
    pub path: Option<String>,
    pub text: String,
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
    pub messages: Vec<ChatMessageRecord>,
}

#[derive(Debug, Serialize)]
pub struct ChatSessionResponse {
    pub session: Option<ChatSessionView>,
    pub messages: Vec<ChatMessageRecord>,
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
    let test = tokio::task::spawn_blocking(move || chat::test_connection(&test_url))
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
    let test = tokio::task::spawn_blocking(move || chat::test_connection(&test_url))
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
    let folder = query.path.unwrap_or_default();
    let connection = state.db();
    let session =
        db::get_chat_session(&connection, &query.root, &folder).map_err(ApiError::database)?;
    let Some(session) = session else {
        return Ok(Json(ChatSessionResponse {
            session: None,
            messages: Vec::new(),
        }));
    };
    let messages = db::list_chat_messages(&connection, &session.id).map_err(ApiError::database)?;
    Ok(Json(ChatSessionResponse {
        session: Some(session_view(session, messages.clone())),
        messages,
    }))
}

pub async fn create_session(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatSessionBody>,
) -> Result<Json<ChatSessionResponse>, ApiError> {
    let session = ensure_session(&state, &body.root, body.path.as_deref().unwrap_or("")).await?;
    let connection = state.db();
    let messages = db::list_chat_messages(&connection, &session.id).map_err(ApiError::database)?;
    Ok(Json(ChatSessionResponse {
        session: Some(session_view(session, messages.clone())),
        messages,
    }))
}

/// Envia uma mensagem e devolve SSE com `delta`, `tool`, `permission`, `step`,
/// `error` e `done`. O histórico é persistido pelo thread do turno.
pub async fn send(
    State(state): State<AppState>,
    _auth: AuthSession,
    Json(body): Json<ChatSendBody>,
) -> Result<axum::response::Response, ApiError> {
    let text = body.text.trim().to_string();
    if text.is_empty() || text.chars().count() > chat::MAX_PROMPT_CHARS {
        return Err(ApiError::invalid_request(format!(
            "a mensagem precisa ter de 1 a {} caracteres",
            chat::MAX_PROMPT_CHARS
        )));
    }

    let path = body.path.unwrap_or_default();
    let session = ensure_session(&state, &body.root, &path).await?;
    if session.active_turn {
        return Err(ApiError::conflict(
            "já existe um turno em andamento nesta conversa",
        ));
    }

    let url = harness_url(&state)?;
    let connection = state.db();
    db::insert_chat_message(&connection, &session.id, "user", &text, now_ms())
        .map_err(ApiError::database)?;
    db::set_chat_active(&connection, &session.id, true).map_err(ApiError::database)?;
    let last_seq = session.last_seq;
    drop(connection);

    let (sender, receiver) = mpsc::channel::<serde_json::Value>(TURN_CHANNEL);
    let db_path = chat::database_path(&state.config);
    let local_id = session.id.clone();
    let harness_id = session.harness_session_id.clone();
    let spawned = std::thread::Builder::new()
        .name("cais-chat-turn".to_string())
        .spawn(move || {
            chat::run_turn(db_path, url, local_id, harness_id, last_seq, text, sender);
        });

    if spawned.is_err() {
        let connection = state.db();
        let _ = db::set_chat_active(&connection, &session.id, false);
        return Err(ApiError::internal());
    }

    let stream = stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|value| {
            let data = serde_json::to_string(&value).unwrap_or_else(|_| "{}".to_string());
            (Ok::<_, Infallible>(Event::default().data(data)), receiver)
        })
    });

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
    let url = harness_url(&state)?;
    let harness_id = session.harness_session_id.clone();
    let result = tokio::task::spawn_blocking(move || chat::interrupt(&url, &harness_id))
        .await
        .map_err(|_| ApiError::internal())?;
    result.map_err(|error| ApiError::harness(error.message))?;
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
    let message = body.message.clone();
    let result = tokio::task::spawn_blocking(move || {
        chat::reply_permission(&url, &harness_id, &request_id, &reply, message.as_deref())
    })
    .await
    .map_err(|_| ApiError::internal())?;
    result.map_err(|error| ApiError::harness(error.message))?;

    let connection = state.db();
    let _ = db::insert_chat_message(
        &connection,
        &session.id,
        "system",
        &format!("permissão respondida: {reply_for_message}"),
        now_ms(),
    );
    Ok(axum::http::StatusCode::NO_CONTENT)
}

pub async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    _auth: AuthSession,
) -> Result<axum::http::StatusCode, ApiError> {
    let session = local_session(&state, &id)?;
    let url = db::get_chat_settings(&state.db())
        .map_err(ApiError::database)?
        .map(|settings| settings.harness_url)
        .filter(|url| !url.is_empty());
    if let Some(url) = url {
        let harness_id = session.harness_session_id.clone();
        std::thread::spawn(move || chat::delete_harness_session(&url, &harness_id));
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
    let existing = {
        let connection = state.db();
        db::get_chat_session(&connection, root, path).map_err(ApiError::database)?
    };
    if let Some(session) = existing {
        return Ok(session);
    }

    let url = harness_url(state)?;
    let config = state.config.clone();
    let root_name = root.to_string();
    let folder = path.to_string();
    let db_path = state.config.database_path();
    let created = tokio::task::spawn_blocking(move || -> Result<ChatSessionRecord, ChatError> {
        let directory = chat::folder_directory(&config, &root_name, &folder)?;
        let harness_session_id = chat::create_session(&url, &directory)?;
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
        };
        let connection = db::open(&db_path)
            .map_err(|_| ChatError::new("estado_invalido", "não foi possível abrir o banco"))?;
        if let Some(existing) = db::get_chat_session(&connection, &root_name, &folder)
            .map_err(|_| ChatError::new("estado_invalido", "não foi possível ler a sessão"))?
        {
            return Ok(existing);
        }
        db::create_chat_session(&connection, &record)
            .map_err(|_| ChatError::new("estado_invalido", "não foi possível salvar a sessão"))?;
        Ok(record)
    })
    .await
    .map_err(|_| ApiError::internal())?;

    created.map_err(|error| ApiError::harness(error.message))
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

fn session_view(session: ChatSessionRecord, messages: Vec<ChatMessageRecord>) -> ChatSessionView {
    ChatSessionView {
        id: session.id,
        root: session.root_name,
        path: session.folder_path,
        title: session.title,
        active: session.active_turn,
        last_seq: session.last_seq,
        messages,
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}
