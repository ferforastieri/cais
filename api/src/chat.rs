//! Cliente do harness `opencode serve` para o chat do navegador.
//!
//! O Cais não tem chave de modelo: ele fala HTTP com o harness configurado,
//! persiste o histórico local e só encaminha eventos normalizados para o
//! navegador. O loop do agente continua sendo do harness.

use std::{
    io::{self, BufRead, BufReader, Read},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::Result;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use url::Url;

use crate::{config::Config, db, filesystem};

/// Maior mensagem aceita do navegador.
pub const MAX_PROMPT_CHARS: usize = 16_000;
/// Teto em bytes para o JSON do chat caber no body limit da rota.
pub const MAX_PROMPT_BYTES: usize = 48 * 1024;
/// Prazo de uma chamada administrativa ao harness.
pub const HARNESS_TIMEOUT: Duration = Duration::from_secs(3);
/// Prazo de leitura do SSE de um turno.
pub const TURN_READ_TIMEOUT: Duration = Duration::from_secs(300);
/// Mensagens mantidas por sessão; o excedente antigo é podado.
pub const MAX_STORED_MESSAGES: usize = 2_000;
/// Teto de uma linha SSE antes de descartar o evento.
const MAX_EVENT_LINE_BYTES: usize = 64 * 1024;
/// Teto de um evento SSE montado a partir de várias linhas `data:`.
const MAX_EVENT_BYTES: usize = 256 * 1024;
/// Teto de eventos e bytes por turno.
const MAX_TURN_EVENTS: usize = 10_000;
const MAX_TURN_BYTES: usize = 8 * 1024 * 1024;
/// Teto de um delta encaminhado ao navegador.
const MAX_DELTA_CHARS: usize = 4_096;
/// Teto do texto do assistente por turno.
const MAX_ASSISTANT_CHARS: usize = 200_000;
/// Teto de um campo de ferramenta ou metadado.
const MAX_TOOL_CHARS: usize = 4_000;
const MAX_RESOURCE_ITEMS: usize = 20;
const MAX_RESOURCE_CHARS: usize = 500;
/// Payload bruto exibido no cartão; acima disso a UI marca truncamento.
const MAX_PERMISSION_RAW_CHARS: usize = 8_000;
/// Teto de uma resposta JSON administrativa do harness.
const MAX_HARNESS_JSON_BYTES: usize = 64 * 1024;
const TOO_LONG_LINE: &str = "\u{0}__sse_line_too_long__";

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

    let url = Url::parse(raw)
        .map_err(|_| ChatError::invalid("a URL do harness não é um endereço HTTP válido"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ChatError::invalid(
            "a URL precisa começar com http:// ou https://",
        ));
    }
    if url.username() != "" || url.password().is_some() {
        return Err(ChatError::invalid(
            "a URL do harness não pode ter credenciais, query ou fragmento",
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(ChatError::invalid(
            "a URL do harness não pode ter credenciais, query ou fragmento",
        ));
    }
    url.host_str()
        .ok_or_else(|| ChatError::invalid("a URL do harness não tem host"))?;
    validate_harness_host(&url)?;
    Ok(url.to_string().trim_end_matches('/').to_string())
}

/// Resolve o host e recusa link-local, metadata e loopback em HTTP claro.
/// HTTPS é obrigatório fora de loopback.
fn validate_harness_host(url: &Url) -> Result<(), ChatError> {
    let addresses = url
        .socket_addrs(|| None)
        .map_err(|_| ChatError::invalid("o host do harness não resolve"))?;
    let mut any = false;

    for address in addresses {
        any = true;
        let ip = address.ip();
        if is_blocked_harness_ip(ip) {
            return Err(ChatError::invalid(
                "o harness não pode apontar para link-local, metadata ou endereço reservado",
            ));
        }
        if url.scheme() == "http" && !ip.is_loopback() {
            return Err(ChatError::invalid(
                "fora de loopback o harness precisa usar HTTPS",
            ));
        }
    }

    if !any {
        return Err(ChatError::invalid("o host do harness não resolve"));
    }
    Ok(())
}

fn is_blocked_harness_ip(ip: std::net::IpAddr) -> bool {
    let ip = match ip {
        std::net::IpAddr::V6(value) => value
            .to_ipv4_mapped()
            .map(std::net::IpAddr::V4)
            .unwrap_or(std::net::IpAddr::V6(value)),
        other => other,
    };
    match ip {
        std::net::IpAddr::V4(value) => {
            value.is_unspecified()
                || value.is_multicast()
                || value.is_link_local()
                || value.is_broadcast()
                || value.octets()[0] == 0
        }
        std::net::IpAddr::V6(value) => {
            value.is_unspecified() || value.is_multicast() || value.is_unicast_link_local()
        }
    }
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(HARNESS_TIMEOUT)
        .redirects(0)
        .build()
}

fn turn_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(TURN_READ_TIMEOUT)
        .redirects(0)
        .build()
}

/// Testa `/api/health` e, se o harness for antigo, `/global/health`.
pub fn test_connection(url: &str) -> Result<(), ChatError> {
    let url = normalize_harness_url(url)?;
    let agent = agent();

    match agent.get(&format!("{url}/api/health")).call() {
        Ok(response) => {
            if response.status() == 200
                && let Ok(value) = limited_json(response)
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
                && let Ok(value) = limited_json(response)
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

/// Normaliza a chave da pasta: `foo/`, `./foo` e `foo//bar` são a mesma
/// sessão. Caminho absoluto ou com `..` é recusado antes de tocar no disco.
pub fn normalize_folder_path(raw: &str) -> Result<String, ChatError> {
    let mut parts = Vec::new();
    for component in Path::new(raw).components() {
        match component {
            std::path::Component::Normal(name) => {
                let name = name
                    .to_str()
                    .ok_or_else(|| ChatError::invalid("o caminho da pasta não é UTF-8"))?;
                if name.is_empty() {
                    continue;
                }
                parts.push(name.to_string());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(ChatError::invalid(
                    "a pasta precisa ser um caminho relativo dentro da raiz",
                ));
            }
        }
    }
    Ok(parts.join("/"))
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
    let value = limited_json(response)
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

fn limited_json(response: ureq::Response) -> Result<Value, ChatError> {
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(MAX_HARNESS_JSON_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ChatError::new("harness_resposta", "resposta ilegível do harness"))?;
    if bytes.len() > MAX_HARNESS_JSON_BYTES {
        return Err(ChatError::new(
            "harness_resposta",
            "a resposta do harness excedeu o limite",
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| ChatError::new("harness_resposta", "JSON inválido do harness"))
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
    turn_id: String,
    cancel: Arc<AtomicBool>,
    sender: mpsc::Sender<Value>,
) {
    let connection = match db::open(&db_path) {
        Ok(connection) => connection,
        Err(_) => {
            let _ = sender.blocking_send(json!({
                "event": "error",
                "message": "não foi possível abrir o banco do chat"
            }));
            let _ = sender.blocking_send(json!({
                "event": "done",
                "error": "não foi possível abrir o banco do chat"
            }));
            return;
        }
    };

    if cancel.load(Ordering::SeqCst) {
        finish_turn(&connection, &local_session_id, &turn_id, &sender, None);
        return;
    }

    if let Err(error) = send_prompt(&harness_url, &harness_session_id, &text) {
        fail_turn(&connection, &local_session_id, &sender, &error.message);
        finish_turn(
            &connection,
            &local_session_id,
            &turn_id,
            &sender,
            Some(&error.message),
        );
        return;
    }

    let url = match normalize_harness_url(&harness_url) {
        Ok(url) => url,
        Err(error) => {
            fail_turn(&connection, &local_session_id, &sender, &error.message);
            finish_turn(
                &connection,
                &local_session_id,
                &turn_id,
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
            fail_turn(&connection, &local_session_id, &sender, message);
            finish_turn(
                &connection,
                &local_session_id,
                &turn_id,
                &sender,
                Some(message),
            );
            return;
        }
    };

    let reader = BufReader::new(response.into_reader());
    let mut assistant_text = String::new();
    let mut assistant_persisted = false;
    let mut failed = None;
    let mut natural_end = false;
    let mut answered_permission = false;

    let end = read_sse(reader, &cancel, |event| {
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
                    if assistant_text.chars().count() < MAX_ASSISTANT_CHARS {
                        assistant_text.push_str(delta);
                        if assistant_text.chars().count() > MAX_ASSISTANT_CHARS {
                            assistant_text =
                                assistant_text.chars().take(MAX_ASSISTANT_CHARS).collect();
                        }
                    }
                    let forwarded = truncate_chars(delta, MAX_DELTA_CHARS);
                    if !forwarded.is_empty() {
                        return send(&sender, json!({ "event": "delta", "text": forwarded }));
                    }
                }
            }
            "session.next.text.ended" => {
                if let Some(text) = data.get("text").and_then(Value::as_str) {
                    let text = truncate_chars(text, MAX_ASSISTANT_CHARS);
                    persist_message(&connection, &local_session_id, "assistant", &text);
                    assistant_persisted = true;
                }
            }
            "session.next.tool.called" => {
                let payload = json!({
                    "event": "tool",
                    "status": "called",
                    "tool": compact_text(data.get("tool").unwrap_or(&Value::Null), 200),
                    "input": compact_text(data.get("input").unwrap_or(&Value::Null), MAX_TOOL_CHARS),
                    "call_id": compact_text(data.get("callID").unwrap_or(&Value::Null), 200),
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
                    "call_id": compact_text(data.get("callID").unwrap_or(&Value::Null), 200),
                    "result": compact_text(data.get("structured").unwrap_or(&Value::Null), MAX_TOOL_CHARS),
                });
                persist_json(&connection, &local_session_id, "tool", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "session.next.tool.failed" => {
                let message =
                    compact_text(data.get("error").unwrap_or(&Value::Null), MAX_TOOL_CHARS);
                let payload = json!({
                    "event": "tool",
                    "status": "failed",
                    "call_id": compact_text(data.get("callID").unwrap_or(&Value::Null), 200),
                    "result": message,
                });
                persist_json(&connection, &local_session_id, "tool", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "permission.v2.asked" => {
                let (action, action_cut) =
                    bounded_text(data.get("action").unwrap_or(&Value::Null), 500);
                let (resources, resources_cut) = bounded_resources_with_flag(data.get("resources"));
                let (metadata, metadata_cut) =
                    bounded_text(data.get("metadata").unwrap_or(&Value::Null), 2_000);
                let (source, source_cut) =
                    bounded_text(data.get("source").unwrap_or(&Value::Null), 500);
                let (raw, raw_cut) = bounded_text(&data, MAX_PERMISSION_RAW_CHARS);
                let mut truncated_fields = Vec::new();
                for (name, cut) in [
                    ("action", action_cut),
                    ("resources", resources_cut),
                    ("metadata", metadata_cut),
                    ("source", source_cut),
                    ("raw", raw_cut),
                ] {
                    if cut {
                        truncated_fields.push(name);
                    }
                }
                let payload = json!({
                    "event": "permission",
                    "request_id": compact_text(data.get("id").unwrap_or(&Value::Null), 200),
                    "action": action,
                    "resources": resources,
                    "metadata": metadata,
                    "source": source,
                    "raw": raw,
                    "truncated": !truncated_fields.is_empty(),
                    "truncated_fields": truncated_fields,
                });
                persist_json(&connection, &local_session_id, "permission", &payload);
                if !send(&sender, payload) {
                    return false;
                }
            }
            "permission.v2.replied" => {
                answered_permission = true;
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
                    natural_end = true;
                    return false;
                }
            }
            "session.next.step.failed" | "session.error" => {
                let message = compact_text(data.get("error").unwrap_or(&Value::Null), 2_000);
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

    match end {
        SseEnd::TooLarge => {
            let message =
                "a resposta do harness excedeu o limite de tamanho; o turno foi encerrado";
            fail_turn(&connection, &local_session_id, &sender, message);
            failed = Some(message.to_string());
        }
        SseEnd::ReadError => {
            let message = "a conexão com o harness caiu durante a resposta";
            fail_turn(&connection, &local_session_id, &sender, message);
            failed = Some(message.to_string());
        }
        SseEnd::Cancelled | SseEnd::Completed | SseEnd::Stopped => {}
    }

    if !assistant_persisted && !assistant_text.is_empty() {
        persist_message(&connection, &local_session_id, "assistant", &assistant_text);
    }
    if failed.is_none() && (natural_end || answered_permission || matches!(end, SseEnd::Completed))
    {
        let _ = db::update_chat_error(&connection, None, db::now_ms());
    }
    finish_turn(
        &connection,
        &local_session_id,
        &turn_id,
        &sender,
        failed.as_deref(),
    );
}

fn fail_turn(
    connection: &rusqlite::Connection,
    session_id: &str,
    sender: &mpsc::Sender<Value>,
    message: &str,
) {
    let message = truncate_chars(message, 2_000);
    persist_message(connection, session_id, "error", &message);
    let _ = db::update_chat_error(connection, Some(&message), db::now_ms());
    let _ = send(sender, json!({ "event": "error", "message": message }));
}

fn finish_turn(
    connection: &rusqlite::Connection,
    session_id: &str,
    turn_id: &str,
    sender: &mpsc::Sender<Value>,
    error: Option<&str>,
) {
    let _ = db::release_chat_turn(connection, session_id, turn_id);
    let _ = db::prune_chat_messages(connection, session_id, MAX_STORED_MESSAGES);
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

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(limit).collect();
    truncated.push('…');
    truncated
}

/// Serializa um valor e corta em caracteres, sem deixar JSON gigante passar.
fn compact_text(value: &Value, limit: usize) -> String {
    bounded_text(value, limit).0
}

/// Igual a `compact_text`, mas diz se o texto foi cortado.
fn bounded_text(value: &Value, limit: usize) -> (String, bool) {
    let text = match value {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).unwrap_or_default(),
    };
    let cut = text.chars().count() > limit;
    (truncate_chars(&text, limit), cut)
}

/// Mantém no máximo `MAX_RESOURCE_ITEMS` recursos de até `MAX_RESOURCE_CHARS`.
/// String ou objeto são preservados como texto, não descartados.
fn bounded_resources_with_flag(value: Option<&Value>) -> (Value, bool) {
    match value {
        Some(Value::Array(items)) => {
            let cut = items.len() > MAX_RESOURCE_ITEMS;
            let bounded = items
                .iter()
                .take(MAX_RESOURCE_ITEMS)
                .map(|item| Value::String(compact_text(item, MAX_RESOURCE_CHARS)))
                .collect();
            (Value::Array(bounded), cut)
        }
        Some(other) => {
            let (text, cut) = bounded_text(other, 2_000);
            (Value::String(text), cut)
        }
        None => (Value::Null, false),
    }
}

#[cfg(test)]
fn bounded_resources(value: Option<&Value>) -> Value {
    bounded_resources_with_flag(value).0
}

enum SseEnd {
    Completed,
    Stopped,
    Cancelled,
    TooLarge,
    ReadError,
}

/// Lê uma linha com teto, descartando o resto se ela for grande demais.
fn read_capped_line<R: BufRead>(reader: &mut R, limit: usize) -> io::Result<Option<String>> {
    let mut bytes = Vec::new();
    let mut too_long = false;
    let mut any = false;

    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            if !any {
                return Ok(None);
            }
            break;
        }
        any = true;
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let end = newline.map_or(buffer.len(), |index| index + 1);

        if !too_long {
            if bytes.len() + end <= limit {
                bytes.extend_from_slice(&buffer[..end]);
            } else {
                too_long = true;
                bytes.clear();
            }
        }
        reader.consume(end);
        if newline.is_some() {
            break;
        }
    }

    if too_long {
        return Ok(Some(TOO_LONG_LINE.to_string()));
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// Lê SSE até o callback devolver falso, o turno ser cancelado ou um teto
/// estourar. Nunca acumula uma linha ou um evento sem limite.
fn read_sse<R: BufRead>(
    mut reader: R,
    cancel: &AtomicBool,
    mut callback: impl FnMut(Value) -> bool,
) -> SseEnd {
    let mut data = String::new();
    let mut total_bytes = 0usize;
    let mut events = 0usize;

    loop {
        if cancel.load(Ordering::SeqCst) {
            return SseEnd::Cancelled;
        }

        let line = match read_capped_line(&mut reader, MAX_EVENT_LINE_BYTES) {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(_) => return SseEnd::ReadError,
        };
        if line == TOO_LONG_LINE {
            return SseEnd::TooLarge;
        }
        total_bytes = total_bytes.saturating_add(line.len() + 1);
        if total_bytes > MAX_TURN_BYTES {
            return SseEnd::TooLarge;
        }

        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            if !data.is_empty() {
                if data.len() > MAX_EVENT_BYTES {
                    return SseEnd::TooLarge;
                }
                events = events.saturating_add(1);
                if events > MAX_TURN_EVENTS {
                    return SseEnd::TooLarge;
                }
                if let Ok(value) = serde_json::from_str::<Value>(&data)
                    && !callback(value)
                {
                    return SseEnd::Stopped;
                }
                data.clear();
            }
        } else if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim_start());
            if data.len() > MAX_EVENT_BYTES {
                return SseEnd::TooLarge;
            }
        }
    }

    if !data.is_empty() {
        if data.len() > MAX_EVENT_BYTES {
            return SseEnd::TooLarge;
        }
        if let Ok(value) = serde_json::from_str::<Value>(&data)
            && !callback(value)
        {
            return SseEnd::Stopped;
        }
    }

    SseEnd::Completed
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

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn harness_url_blocks_metadata_and_plain_http_off_loopback() {
        assert!(normalize_harness_url("http://169.254.169.254/latest").is_err());
        assert!(normalize_harness_url("http://10.1.2.3:4096").is_err());
        assert!(normalize_harness_url("http://127.0.0.1:4096").is_ok());
        assert!(normalize_harness_url("http://localhost:4096").is_ok());
        assert!(normalize_harness_url("http://[::1]:4096").is_ok());
        assert!(normalize_harness_url("http://example.com").is_err());
        assert!(normalize_harness_url("https://127.0.0.1:4096").is_ok());
    }

    #[test]
    fn sse_line_above_the_cap_is_rejected_without_buffering_it() {
        let input = format!("data: {}\n\n", "x".repeat(MAX_EVENT_LINE_BYTES + 10));
        let end = read_sse(Cursor::new(input), &AtomicBool::new(false), |_| true);
        assert!(matches!(end, SseEnd::TooLarge));
    }

    #[test]
    fn sse_event_above_the_cap_is_rejected() {
        let chunk = "x".repeat(60 * 1024);
        let mut input = String::new();
        for _ in 0..5 {
            input.push_str(&format!("data: {chunk}\n"));
        }
        input.push('\n');
        let end = read_sse(Cursor::new(input), &AtomicBool::new(false), |_| true);
        assert!(matches!(end, SseEnd::TooLarge));
    }

    #[test]
    fn cancelled_turn_stops_before_reading() {
        let input = "data: {\"type\":\"session.next.text.delta\"}\n\n";
        let cancel = AtomicBool::new(true);
        let end = read_sse(Cursor::new(input), &cancel, |_| true);
        assert!(matches!(end, SseEnd::Cancelled));
    }

    #[test]
    fn permission_resources_are_truncated() {
        let resources = Value::Array(
            (0..40)
                .map(|index| Value::String(format!("{index}-{}", "x".repeat(1_000))))
                .collect(),
        );
        let value = bounded_resources(Some(&resources));
        let items = value.as_array().expect("array");
        assert_eq!(items.len(), MAX_RESOURCE_ITEMS);
        assert!(items[0].as_str().expect("texto").chars().count() <= MAX_RESOURCE_CHARS + 1);
    }
}
