//! Cliente do harness `opencode serve` para o chat do navegador.
//!
//! O Cais não tem chave de modelo: ele fala HTTP com o harness configurado,
//! persiste o histórico local e só encaminha eventos normalizados para o
//! navegador. O loop do agente continua sendo do harness.

use std::{
    io::{BufRead, BufReader, Read},
    path::Path,
    time::Duration,
};

use anyhow::Result;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{config::Config, db, filesystem};

/// Maior mensagem aceita do navegador.
pub const MAX_PROMPT_CHARS: usize = 16_000;
/// Prazo de uma chamada administrativa ao harness.
pub const HARNESS_TIMEOUT: Duration = Duration::from_secs(3);
/// Prazo de leitura do SSE de um turno.
pub const TURN_READ_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, Clone)]
pub struct ChatError {
    pub code: &'static str,
    pub message: String,
}

impl ChatError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn offline() -> Self {
        Self::new("harness_fora", "o harness não respondeu")
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("parametros_invalidos", message)
    }
}

impl std::fmt::Display for ChatError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// Normaliza e valida a URL do harness. Só HTTP(S), sem credenciais na URL.
pub fn normalize_harness_url(raw: &str) -> Result<String, ChatError> {
    let raw = raw.trim().trim_end_matches('/');
    if raw.is_empty() {
        return Err(ChatError::invalid("informe a URL do harness"));
    }
    if raw.chars().any(char::is_whitespace)
        || raw.contains('@')
        || raw.contains('?')
        || raw.contains('#')
    {
        return Err(ChatError::invalid(
            "a URL do harness não pode ter credenciais, query ou fragmento",
        ));
    }
    let Some(rest) = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
    else {
        return Err(ChatError::invalid(
            "a URL precisa começar com http:// ou https://",
        ));
    };
    if rest.is_empty() || rest.starts_with('/') {
        return Err(ChatError::invalid("a URL do harness não tem host"));
    }
    Ok(raw.to_string())
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(HARNESS_TIMEOUT)
        .redirects(3)
        .build()
}

fn turn_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(TURN_READ_TIMEOUT)
        .redirects(3)
        .build()
}

/// Testa `/api/health` e, se o harness for antigo, `/global/health`.
pub fn test_connection(url: &str) -> Result<(), ChatError> {
    let url = normalize_harness_url(url)?;
    let agent = agent();

    match agent.get(&format!("{url}/api/health")).call() {
        Ok(response) => {
            if response.status() == 200
                && let Ok(value) = response.into_json::<Value>()
                && (value.get("healthy").and_then(Value::as_bool) == Some(true)
                    || value.get("status").and_then(Value::as_str) == Some("ok"))
            {
                Ok(())
            } else {
                Err(ChatError::offline())
            }
        }
        Err(ureq::Error::Status(404, _)) => {
            let response = agent
                .get(&format!("{url}/global/health"))
                .call()
                .map_err(|_| ChatError::offline())?;
            if response.status() == 200
                && let Ok(value) = response.into_json::<Value>()
                && (value.get("healthy").and_then(Value::as_bool) == Some(true)
                    || value.get("status").and_then(Value::as_str) == Some("ok"))
            {
                return Ok(());
            }
            Err(ChatError::offline())
        }
        Err(_) => Err(ChatError::offline()),
    }
}

/// Resolve a pasta da sessão dentro da raiz e devolve o caminho absoluto.
pub fn folder_directory(config: &Config, root: &str, path: &str) -> Result<String, ChatError> {
    let directory = filesystem::resolve_directory(config, root, path)
        .map_err(|_| ChatError::invalid("a pasta não existe ou não pertence à raiz"))?;
    directory
        .canonical
        .to_str()
        .map(str::to_string)
        .ok_or_else(|| ChatError::invalid("o caminho da pasta não é UTF-8"))
}

/// Cria uma sessão no harness para a pasta escolhida.
pub fn create_session(url: &str, directory: &str) -> Result<String, ChatError> {
    let url = normalize_harness_url(url)?;
    let response = agent()
        .post(&format!("{url}/api/session"))
        .send_json(json!({ "location": { "directory": directory } }))
        .map_err(|_| {
            ChatError::new("harness_fora", "não foi possível criar a sessão no harness")
        })?;
    let value: Value = response
        .into_json()
        .map_err(|_| ChatError::new("harness_resposta", "resposta inválida do harness"))?;
    value
        .pointer("/data/id")
        .and_then(Value::as_str)
        .filter(|id| id.starts_with("ses"))
        .map(str::to_string)
        .ok_or_else(|| ChatError::new("harness_resposta", "o harness não devolveu uma sessão"))
}

/// Envia o texto do usuário. O streaming vem pelo SSE da sessão.
pub fn send_prompt(url: &str, session_id: &str, text: &str) -> Result<(), ChatError> {
    let url = normalize_harness_url(url)?;
    validate_session_id(session_id)?;
    agent()
        .post(&format!("{url}/api/session/{session_id}/prompt"))
        .send_json(json!({ "prompt": { "text": text } }))
        .map(|_| ())
        .map_err(|_| ChatError::new("harness_fora", "não foi possível enviar a mensagem"))
}

/// Responde um pedido de permissão, opcionalmente com uma orientação editada.
pub fn reply_permission(
    url: &str,
    session_id: &str,
    request_id: &str,
    reply: &str,
    message: Option<&str>,
) -> Result<(), ChatError> {
    if !matches!(reply, "once" | "always" | "reject") {
        return Err(ChatError::invalid(
            "reply precisa ser once, always ou reject",
        ));
    }
    validate_session_id(session_id)?;
    validate_permission_id(request_id)?;
    let url = normalize_harness_url(url)?;
    let mut body = json!({ "reply": reply });
    if let Some(message) = message.filter(|value| !value.trim().is_empty()) {
        body["message"] = Value::String(message.chars().take(MAX_PROMPT_CHARS).collect());
    }
    agent()
        .post(&format!(
            "{url}/api/session/{session_id}/permission/{request_id}/reply"
        ))
        .send_json(body)
        .map(|_| ())
        .map_err(|_| ChatError::new("harness_fora", "não foi possível responder a permissão"))
}

/// Interrompe o turno no harness.
pub fn interrupt(url: &str, session_id: &str) -> Result<(), ChatError> {
    validate_session_id(session_id)?;
    let url = normalize_harness_url(url)?;
    agent()
        .post(&format!("{url}/api/session/{session_id}/interrupt"))
        .send_string("")
        .map(|_| ())
        .map_err(|_| ChatError::new("harness_fora", "não foi possível parar o turno"))
}

/// Apaga a sessão no harness; falha é ignorada no apagamento local.
pub fn delete_harness_session(url: &str, session_id: &str) {
    if validate_session_id(session_id).is_err() {
        return;
    }
    let Ok(url) = normalize_harness_url(url) else {
        return;
    };
    let _ = agent()
        .delete(&format!("{url}/api/session/{session_id}"))
        .call();
}

fn validate_session_id(id: &str) -> Result<(), ChatError> {
    if id.starts_with("ses")
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        Ok(())
    } else {
        Err(ChatError::new(
            "harness_resposta",
            "sessão inválida no harness",
        ))
    }
}

fn validate_permission_id(id: &str) -> Result<(), ChatError> {
    if id.starts_with("per")
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        Ok(())
    } else {
        Err(ChatError::invalid("pedido de permissão inválido"))
    }
}

/// Executa um turno em thread blocking: envia o prompt, lê o SSE do harness,
/// persiste o histórico e manda eventos normalizados para o canal do navegador.
#[allow(clippy::too_many_arguments)]
pub fn run_turn(
    db_path: std::path::PathBuf,
    harness_url: String,
    local_session_id: String,
    harness_session_id: String,
    mut last_seq: i64,
    text: String,
    sender: mpsc::Sender<Value>,
) {
    let connection = match db::open(&db_path) {
        Ok(connection) => connection,
        Err(_) => {
            let _ = sender.blocking_send(json!({
                "event": "error",
                "message": "não foi possível abrir o banco do chat"
            }));
            return;
        }
    };

    if let Err(error) = send_prompt(&harness_url, &harness_session_id, &text) {
        persist_message(&connection, &local_session_id, "error", &error.message);
        let _ = db::update_chat_error(&connection, Some(&error.message), db::now_ms());
        finish_turn(
            &connection,
            &local_session_id,
            &sender,
            Some(&error.message),
        );
        return;
    }

    let url = match normalize_harness_url(&harness_url) {
        Ok(url) => url,
        Err(error) => {
            persist_message(&connection, &local_session_id, "error", &error.message);
            finish_turn(
                &connection,
                &local_session_id,
                &sender,
                Some(&error.message),
            );
            return;
        }
    };

    let response = turn_agent()
        .get(&format!(
            "{url}/api/session/{harness_session_id}/event?after={last_seq}"
        ))
        .set("Accept", "text/event-stream")
        .call();

    let response = match response {
        Ok(response) => response,
        Err(_) => {
            let message = "o harness caiu antes de enviar a resposta";
            persist_message(&connection, &local_session_id, "error", message);
            let _ = db::update_chat_error(&connection, Some(message), db::now_ms());
            finish_turn(&connection, &local_session_id, &sender, Some(message));
            return;
        }
    };

    let reader = BufReader::new(response.into_reader());
    let mut assistant_text = String::new();
    let mut assistant_persisted = false;
    let mut failed = None;

    let completed = read_sse(reader, |event| {
        if let Some(seq) = event.pointer("/durable/seq").and_then(Value::as_i64)
            && seq > last_seq
        {
            last_seq = seq;
            let _ = db::update_chat_seq(&connection, &local_session_id, seq);
        }

        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let data = event.get("data").cloned().unwrap_or(Value::Null);

        match event_type {
            "session.next.text.delta" => {
                if let Some(delta) = data.get("delta").and_then(Value::as_str) {
                    if assistant_text.chars().count() < 200_000 {
                        assistant_text.push_str(delta);
                    }
                    return send(&sender, json!({ "event": "delta", "text": delta }));
                }
            }
            "session.next.text.ended" => {
                if let Some(text) = data.get("text").and_then(Value::as_str) {
                    persist_message(&connection, &local_session_id, "assistant", text);
                    assistant_persisted = true;
                }
            }
            "session.next.tool.called" => {
                let payload = json!({
                    "event": "tool",
                    "status": "called",
                    "tool": data.get("tool").cloned().unwrap_or(Value::Null),
                    "input": data.get("input").cloned().unwrap_or(Value::Null),
                    "call_id": data.get("callID").cloned().unwrap_or(Value::Null),
                });
                persist_json(&connection, &local_session_id, "tool", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "session.next.tool.success" => {
                let payload = json!({
                    "event": "tool",
                    "status": "success",
                    "call_id": data.get("callID").cloned().unwrap_or(Value::Null),
                    "result": compact(&data.get("structured").cloned().unwrap_or(Value::Null)),
                });
                persist_json(&connection, &local_session_id, "tool", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "session.next.tool.failed" => {
                let message = compact(&data.get("error").cloned().unwrap_or(Value::Null));
                let payload = json!({
                    "event": "tool",
                    "status": "failed",
                    "call_id": data.get("callID").cloned().unwrap_or(Value::Null),
                    "result": message,
                });
                persist_json(&connection, &local_session_id, "tool", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "permission.v2.asked" => {
                let payload = json!({
                    "event": "permission",
                    "request_id": data.get("id").cloned().unwrap_or(Value::Null),
                    "action": data.get("action").cloned().unwrap_or(Value::Null),
                    "resources": data.get("resources").cloned().unwrap_or(Value::Null),
                    "metadata": data.get("metadata").cloned().unwrap_or(Value::Null),
                    "source": data.get("source").cloned().unwrap_or(Value::Null),
                });
                persist_json(&connection, &local_session_id, "permission", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "session.next.step.ended" => {
                let finish = data
                    .get("finish")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if !send(&sender, json!({ "event": "step", "finish": finish })) {
                    return false;
                }
                if finish != "tool-calls" && finish != "tool_calls" {
                    return false;
                }
            }
            "session.next.step.failed" | "session.error" => {
                let error = data.get("error").cloned().unwrap_or(Value::Null);
                let message = compact(&error).to_string();
                failed = Some(message.clone());
                persist_message(&connection, &local_session_id, "error", &message);
                let _ = db::update_chat_error(&connection, Some(&message), db::now_ms());
                let _ = send(&sender, json!({ "event": "error", "message": message }));
                return false;
            }
            _ => {}
        }
        true
    });

    if !assistant_persisted && !assistant_text.is_empty() {
        persist_message(&connection, &local_session_id, "assistant", &assistant_text);
    }
    if completed {
        let _ = db::update_chat_error(&connection, None, db::now_ms());
    }
    finish_turn(&connection, &local_session_id, &sender, failed.as_deref());
}

fn finish_turn(
    connection: &rusqlite::Connection,
    session_id: &str,
    sender: &mpsc::Sender<Value>,
    error: Option<&str>,
) {
    let _ = db::set_chat_active(connection, session_id, false);
    let _ = sender.blocking_send(json!({
        "event": "done",
        "error": error,
    }));
}

fn send(sender: &mpsc::Sender<Value>, value: Value) -> bool {
    sender.blocking_send(value).is_ok()
}

fn persist_message(connection: &rusqlite::Connection, session_id: &str, role: &str, content: &str) {
    let _ = db::insert_chat_message(connection, session_id, role, content, db::now_ms());
}

fn persist_json(connection: &rusqlite::Connection, session_id: &str, role: &str, value: &Value) {
    let content = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    persist_message(connection, session_id, role, &content);
}

/// Limita o tamanho de um resultado de ferramenta encaminhado ao navegador.
fn compact(value: &Value) -> Value {
    let text = serde_json::to_string(value).unwrap_or_default();
    if text.chars().count() <= 4_000 {
        return value.clone();
    }
    Value::String(text.chars().take(4_000).collect())
}

/// Lê SSE até o callback devolver falso. Devolve verdadeiro quando a leitura
/// terminou normalmente (callbacks podem encerrar o turno antes).
fn read_sse<R: BufRead>(mut reader: R, mut callback: impl FnMut(Value) -> bool) -> bool {
    let mut data = String::new();
    let mut line = String::new();
    let mut completed = true;

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let line = line.trim_end_matches(['\r', '\n']);
                if line.is_empty() {
                    if !data.is_empty() {
                        if let Ok(value) = serde_json::from_str::<Value>(&data)
                            && !callback(value)
                        {
                            completed = false;
                            break;
                        }
                        data.clear();
                    }
                } else if let Some(rest) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(rest.trim_start());
                }
            }
            Err(_) => {
                completed = false;
                break;
            }
        }
    }

    if !data.is_empty()
        && let Ok(value) = serde_json::from_str::<Value>(&data)
        && !callback(value)
    {
        completed = false;
    }

    completed
}

/// Lê o corpo inteiro de uma resposta limitada, útil para diagnóstico.
#[allow(dead_code)]
fn read_limited(reader: impl Read, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit as u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Caminho do banco usado pela thread do turno.
pub fn database_path(config: &Config) -> std::path::PathBuf {
    config.database_path()
}

/// Usado pelo handler para checar se a pasta ainda existe antes de criar a
/// sessão; mantém a mensagem de erro estável.
pub fn folder_exists(path: &Path) -> bool {
    path.is_dir()
}
