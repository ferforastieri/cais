//! Transferências de arquivos entre aparelhos do Cais.
//!
//! O aparelho remetente envia o arquivo em blocos retomáveis para o servidor,
//! que guarda o blob em `data_dir/share` e avisa o aparelho destinatário por
//! push do Expo (quando houver token). O destinatário baixa pelo mesmo
//! servidor e confirma o recebimento; só então o blob é apagado.

use std::{
    fs::{self, File, OpenOptions},
    io,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    time::Duration,
};

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use uuid::Uuid;

use crate::{auth, config::Config};

/// Nome exibido do arquivo, já reduzido a um componente seguro.
pub const MAX_FILE_NAME_CHARS: usize = 180;
/// Nome do aparelho na lista de dispositivos.
pub const MAX_DEVICE_NAME_CHARS: usize = 64;
/// Endpoint público de envio do Expo Push Service.
pub const EXPO_PUSH_ENDPOINT: &str = "https://exp.host/--/api/v2/push/send";

/// Aparelho registrado com token de dispositivo de longa duração.
#[derive(Debug, Clone)]
pub struct DeviceRecord {
    pub id: String,
    pub user_id: i64,
    pub name: String,
    pub platform: String,
    pub app_version: Option<String>,
    pub push_token: Option<String>,
    pub token_hash: String,
    pub created_at_ms: i64,
    pub last_seen_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

impl DeviceRecord {
    pub fn view(&self, current_device_id: Option<&str>, username: &str) -> DeviceView {
        DeviceView {
            id: self.id.clone(),
            username: username.to_string(),
            name: self.name.clone(),
            platform: self.platform.clone(),
            app_version: self.app_version.clone(),
            push_enabled: self.push_token.is_some(),
            current: current_device_id == Some(self.id.as_str()),
            created_at_ms: self.created_at_ms,
            last_seen_ms: self.last_seen_ms,
        }
    }
}

/// Aparelho exposto pela API; nunca inclui o hash nem o token.
#[derive(Debug, Clone, Serialize)]
pub struct DeviceView {
    pub id: String,
    pub username: String,
    pub name: String,
    pub platform: String,
    pub app_version: Option<String>,
    pub push_enabled: bool,
    pub current: bool,
    pub created_at_ms: i64,
    pub last_seen_ms: i64,
}

/// Transferência persistida. O blob fica em `data_dir/share/<id>.bin`.
#[derive(Debug, Clone)]
pub struct TransferRecord {
    pub id: String,
    pub sender_device_id: String,
    pub sender_name: String,
    pub target_device_id: String,
    pub target_name: String,
    pub file_name: String,
    pub mime_type: String,
    pub total_size: i64,
    pub offset: i64,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
    pub completed_at_ms: Option<i64>,
    pub received_at_ms: Option<i64>,
    pub sender_user_id: Option<i64>,
    pub target_user_id: Option<i64>,
}

impl TransferRecord {
    /// Transferências novas sempre têm as duas pontas vinculadas a contas.
    /// Linhas legadas mantêm as colunas nulas e o acesso por aparelho.
    pub fn account_linked(&self) -> bool {
        self.sender_user_id.is_some() || self.target_user_id.is_some()
    }

    pub fn view(&self, user_id: i64, current_device_id: Option<&str>) -> TransferView {
        let sent = if self.account_linked() {
            self.sender_user_id == Some(user_id)
        } else {
            current_device_id == Some(self.sender_device_id.as_str())
        };
        TransferView {
            id: self.id.clone(),
            role: if sent { "sent" } else { "received" }.to_string(),
            sender_device_id: self.sender_device_id.clone(),
            sender_name: self.sender_name.clone(),
            target_device_id: self.target_device_id.clone(),
            target_name: self.target_name.clone(),
            file_name: self.file_name.clone(),
            mime_type: self.mime_type.clone(),
            size: u64::try_from(self.total_size).unwrap_or(0),
            offset: u64::try_from(self.offset).unwrap_or(0),
            status: self.status.clone(),
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            expires_at_ms: self.expires_at_ms,
            completed_at_ms: self.completed_at_ms,
            received_at_ms: self.received_at_ms,
        }
    }
}

/// Resposta pública de uma transferência.
#[derive(Debug, Clone, Serialize)]
pub struct TransferView {
    pub id: String,
    pub role: String,
    pub sender_device_id: String,
    pub sender_name: String,
    pub target_device_id: String,
    pub target_name: String,
    pub file_name: String,
    pub mime_type: String,
    pub size: u64,
    pub offset: u64,
    pub status: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
    pub completed_at_ms: Option<i64>,
    pub received_at_ms: Option<i64>,
}

/// Novo upload de transferência. `file_name` e `mime_type` já saneados.
pub struct NewTransfer<'a> {
    pub id: &'a str,
    pub sender_device_id: &'a str,
    pub sender_user_id: i64,
    pub sender_name: &'a str,
    pub target_device_id: &'a str,
    pub target_user_id: i64,
    pub target_name: &'a str,
    pub file_name: &'a str,
    pub mime_type: &'a str,
    pub total_size: i64,
}

/// Conta escolhida como destino; não expõe papel, datas nem aparelhos.
#[derive(Debug, Clone, Serialize)]
pub struct TransferTargetView {
    pub id: i64,
    pub username: String,
    pub current: bool,
}

/// Normaliza o nome exibido do arquivo para um único componente seguro.
pub fn sanitize_file_name(raw: &str) -> String {
    let component = raw.rsplit(['/', '\\']).next().unwrap_or_default().trim();
    let mut cleaned = String::new();
    for character in component.chars() {
        if character.is_control() || character == '\0' {
            continue;
        }
        cleaned.push(character);
    }
    let cleaned = cleaned.trim().trim_matches('.').trim();
    if cleaned.is_empty() {
        return "arquivo".to_string();
    }
    truncate_chars(cleaned, MAX_FILE_NAME_CHARS)
}

fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    value.chars().take(max).collect()
}

/// MIME conservador: ASCII imprimível curto, com fallback binário.
pub fn sanitize_mime(raw: Option<&str>) -> String {
    let value = raw.map(str::trim).unwrap_or_default();
    if value.is_empty()
        || value.len() > 127
        || !value
            .chars()
            .all(|character| character.is_ascii_graphic() && character != '"' && character != '\\')
    {
        return "application/octet-stream".to_string();
    }
    value.to_ascii_lowercase()
}

pub fn validate_device_name(raw: &str) -> Result<String, &'static str> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("informe um nome para o aparelho");
    }
    if name.chars().count() > MAX_DEVICE_NAME_CHARS {
        return Err("o nome do aparelho precisa ter no máximo 64 caracteres");
    }
    if name
        .chars()
        .any(|character| character.is_control() || matches!(character, '/' | '\\'))
    {
        return Err("o nome do aparelho não pode ter controle nem barras");
    }
    Ok(name.to_string())
}

pub fn validate_platform(raw: &str) -> Result<String, &'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "android" => Ok("android".to_string()),
        "ios" => Ok("ios".to_string()),
        "web" => Ok("web".to_string()),
        _ => Err("platform precisa ser android, ios ou web"),
    }
}

pub fn validate_device_id(raw: &str) -> Result<String, &'static str> {
    let id = raw.trim();
    if !(8..=64).contains(&id.len())
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return Err("identificador de aparelho inválido");
    }
    Ok(id.to_string())
}

pub fn validate_push_token(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let token = raw.trim();
    if token.is_empty() {
        return Ok(None);
    }
    if token.len() > 512
        || token
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err("token de notificação inválido");
    }
    Ok(Some(token.to_string()))
}

pub fn validate_app_version(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if value.len() > 32 || value.chars().any(|character| character.is_control()) {
        return Err("versão do app inválida");
    }
    Ok(Some(value.to_string()))
}

/// Campos validados do login de aparelho.
pub struct DeviceLoginInput<'a> {
    pub device_id: Option<&'a str>,
    pub name: &'a str,
    pub platform: &'a str,
    pub app_version: Option<&'a str>,
    pub push_token: Option<&'a str>,
}

/// Autentica o aparelho criando ou rotacionando o token de dispositivo.
///
/// Um mesmo usuário pode ficar ativo em vários aparelhos ao mesmo tempo; cada
/// login só rotaciona o token do aparelho informado. O token em claro só
/// aparece nesta resposta; o SQLite guarda apenas SHA-256.
pub fn login_device(
    connection: &Connection,
    user_id: i64,
    input: DeviceLoginInput<'_>,
    now_ms: i64,
) -> rusqlite::Result<(String, DeviceRecord)> {
    let mut id = input
        .device_id
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if let Some(existing) = find_device(connection, &id)?
        && existing.user_id != user_id
    {
        // O identificador do navegador pode ter pertencido a outra conta no
        // mesmo dispositivo; a nova conta recebe um id próprio.
        id = Uuid::new_v4().to_string();
    }
    let existing = find_device(connection, &id)?;
    let token = format!("cais_dt_{}", auth::random_token());
    let token_hash = auth::hash_token(&token);

    match existing {
        Some(record) if record.user_id == user_id => {
            let push = match input.push_token {
                Some(value) => Some(value.to_string()),
                None => record.push_token,
            };
            let version = match input.app_version {
                Some(value) => Some(value.to_string()),
                None => record.app_version,
            };
            connection.execute(
                "UPDATE devices
                 SET name = ?1, platform = ?2, app_version = ?3, push_token = ?4,
                     token_hash = ?5, last_seen_ms = ?6, revoked_at_ms = NULL
                 WHERE id = ?7 AND user_id = ?8",
                params![
                    input.name,
                    input.platform,
                    version,
                    push,
                    token_hash,
                    now_ms,
                    id,
                    user_id
                ],
            )?;
        }
        Some(_) => {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        None => {
            connection.execute(
                "INSERT INTO devices
                    (id, user_id, name, platform, app_version, push_token, token_hash,
                     created_at_ms, last_seen_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![
                    id,
                    user_id,
                    input.name,
                    input.platform,
                    input.app_version,
                    input.push_token,
                    token_hash,
                    now_ms
                ],
            )?;
        }
    }

    let record = find_device(connection, &id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    Ok((token, record))
}

pub fn find_device(connection: &Connection, id: &str) -> rusqlite::Result<Option<DeviceRecord>> {
    connection
        .query_row(
            "SELECT id, user_id, name, platform, app_version, push_token, token_hash,
                    created_at_ms, last_seen_ms, revoked_at_ms
             FROM devices WHERE id = ?1",
            [id],
            device_from_row,
        )
        .optional()
}

fn device_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DeviceRecord> {
    Ok(DeviceRecord {
        id: row.get(0)?,
        user_id: row.get(1)?,
        name: row.get(2)?,
        platform: row.get(3)?,
        app_version: row.get(4)?,
        push_token: row.get(5)?,
        token_hash: row.get(6)?,
        created_at_ms: row.get(7)?,
        last_seen_ms: row.get(8)?,
        revoked_at_ms: row.get(9)?,
    })
}

pub fn list_devices(connection: &Connection, user_id: i64) -> rusqlite::Result<Vec<DeviceRecord>> {
    let mut statement = connection.prepare(
        "SELECT id, user_id, name, platform, app_version, push_token, token_hash,
                created_at_ms, last_seen_ms, revoked_at_ms
         FROM devices
         WHERE user_id = ?1 AND revoked_at_ms IS NULL
         ORDER BY last_seen_ms DESC, created_at_ms DESC",
    )?;
    let rows = statement.query_map([user_id], device_from_row)?;
    rows.collect()
}

/// Lista os aparelhos ativos de todos os usuários; cada linha é um destino de
/// envio possível e um usuário pode ter vários aparelhos ativos.
pub fn list_active_devices(
    connection: &Connection,
) -> rusqlite::Result<Vec<(DeviceRecord, String)>> {
    let mut statement = connection.prepare(
        "SELECT d.id, d.user_id, d.name, d.platform, d.app_version, d.push_token,
                d.token_hash, d.created_at_ms, d.last_seen_ms, d.revoked_at_ms, u.username
         FROM devices d
         JOIN users u ON u.id = d.user_id
         WHERE d.revoked_at_ms IS NULL
         ORDER BY u.username COLLATE NOCASE ASC, d.last_seen_ms DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((device_from_row(row)?, row.get::<_, String>(10)?))
    })?;
    rows.collect()
}

/// Revoga os aparelhos ativos do usuário, opcionalmente preservando o atual.
pub fn revoke_user_devices_except(
    connection: &Connection,
    user_id: i64,
    except_device_id: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<usize> {
    connection.execute(
        "UPDATE devices SET revoked_at_ms = ?1
         WHERE user_id = ?2 AND revoked_at_ms IS NULL
           AND (?3 IS NULL OR id != ?3)",
        params![now_ms, user_id, except_device_id],
    )
}

pub fn update_device(
    connection: &Connection,
    device_id: &str,
    name: Option<&str>,
    push_token: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<Option<DeviceRecord>> {
    let Some(record) = find_device(connection, device_id)? else {
        return Ok(None);
    };
    if record.revoked_at_ms.is_some() {
        return Ok(None);
    }
    let next_name = name.unwrap_or(&record.name);
    let next_push = match push_token {
        Some("") => None,
        Some(value) => Some(value.to_string()),
        None => record.push_token,
    };
    connection.execute(
        "UPDATE devices
         SET name = ?1, push_token = ?2, last_seen_ms = ?3
         WHERE id = ?4 AND revoked_at_ms IS NULL",
        params![next_name, next_push, now_ms, device_id],
    )?;
    find_device(connection, device_id)
}

pub fn revoke_device(
    connection: &Connection,
    device_id: &str,
    now_ms: i64,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "UPDATE devices SET revoked_at_ms = ?1
         WHERE id = ?2 AND revoked_at_ms IS NULL",
        params![now_ms, device_id],
    )?;
    Ok(changed == 1)
}

pub fn create_transfer(
    connection: &Connection,
    input: NewTransfer<'_>,
    now_ms: i64,
    retention_seconds: i64,
) -> rusqlite::Result<TransferRecord> {
    let id = input.id;
    let expires_at = now_ms.saturating_add(retention_seconds.saturating_mul(1000));
    connection.execute(
        "INSERT INTO share_transfers
            (id, sender_device_id, sender_user_id, sender_name, target_device_id,
             target_user_id, target_name, file_name, mime_type, total_size, offset,
             status, created_at_ms, updated_at_ms, expires_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, 'uploading', ?11, ?11, ?12)",
        params![
            id,
            input.sender_device_id,
            input.sender_user_id,
            input.sender_name,
            input.target_device_id,
            input.target_user_id,
            input.target_name,
            input.file_name,
            input.mime_type,
            input.total_size,
            now_ms,
            expires_at
        ],
    )?;
    get_transfer(connection, id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)
}

pub fn get_transfer(connection: &Connection, id: &str) -> rusqlite::Result<Option<TransferRecord>> {
    connection
        .query_row(
            "SELECT id, sender_device_id, sender_name, target_device_id, target_name,
                    file_name, mime_type, total_size, offset, status,
                    created_at_ms, updated_at_ms, expires_at_ms,
                    completed_at_ms, received_at_ms, sender_user_id, target_user_id
             FROM share_transfers WHERE id = ?1",
            [id],
            transfer_from_row,
        )
        .optional()
}

pub fn update_transfer_offset(
    connection: &Connection,
    id: &str,
    offset: i64,
    now_ms: i64,
    expires_at_ms: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE share_transfers
         SET offset = ?1, updated_at_ms = ?2, expires_at_ms = ?3
         WHERE id = ?4 AND status = 'uploading'",
        params![offset, now_ms, expires_at_ms, id],
    )?;
    Ok(())
}

pub fn mark_transfer_ready(connection: &Connection, id: &str, now_ms: i64) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE share_transfers
         SET status = 'ready', completed_at_ms = ?1, updated_at_ms = ?1
         WHERE id = ?2 AND status = 'uploading'",
        params![now_ms, id],
    )?;
    Ok(())
}

pub fn mark_transfer_received(
    connection: &Connection,
    id: &str,
    now_ms: i64,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "UPDATE share_transfers
         SET status = 'received', received_at_ms = ?1, updated_at_ms = ?1
         WHERE id = ?2 AND status = 'ready'",
        params![now_ms, id],
    )?;
    Ok(changed == 1)
}

/// Registra o recebimento por aparelho/cliente sem apagar o blob nem impedir
/// que outro aparelho da mesma conta baixe e confirme depois.
pub fn record_transfer_receipt(
    connection: &Connection,
    transfer_id: &str,
    device_key: &str,
    now_ms: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO share_transfer_receipts (transfer_id, device_key, received_at_ms)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(transfer_id, device_key) DO NOTHING",
        params![transfer_id, device_key, now_ms],
    )?;
    Ok(())
}

pub fn cancel_transfer(connection: &Connection, id: &str, now_ms: i64) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE share_transfers
         SET status = 'canceled', updated_at_ms = ?1
         WHERE id = ?2 AND status IN ('uploading', 'ready')",
        params![now_ms, id],
    )?;
    Ok(())
}

pub fn list_transfers(
    connection: &Connection,
    user_id: i64,
    device_id: Option<&str>,
    cursor: Option<(i64, &str)>,
    limit: usize,
    now_ms: i64,
) -> rusqlite::Result<Vec<TransferRecord>> {
    let (cursor_time, cursor_id) = match cursor {
        Some((time, id)) => (Some(time), Some(id)),
        None => (None, None),
    };
    let mut statement = connection.prepare(
        "SELECT id, sender_device_id, sender_name, target_device_id, target_name,
                file_name, mime_type, total_size, offset, status,
                created_at_ms, updated_at_ms, expires_at_ms,
                completed_at_ms, received_at_ms, sender_user_id, target_user_id
         FROM share_transfers
         WHERE status != 'expired'
           AND expires_at_ms > ?6
           AND (
                ((sender_user_id IS NOT NULL OR target_user_id IS NOT NULL)
                 AND (sender_user_id = ?1 OR target_user_id = ?1))
                OR (sender_user_id IS NULL AND target_user_id IS NULL
                    AND ?2 IS NOT NULL
                    AND (sender_device_id = ?2 OR target_device_id = ?2))
           )
           AND (?3 IS NULL OR created_at_ms < ?3 OR (created_at_ms = ?3 AND id < ?4))
         ORDER BY created_at_ms DESC, id DESC
         LIMIT ?5",
    )?;
    let rows = statement.query_map(
        params![
            user_id,
            device_id,
            cursor_time,
            cursor_id,
            limit as i64,
            now_ms
        ],
        transfer_from_row,
    )?;
    rows.collect()
}

pub fn list_inbox(
    connection: &Connection,
    user_id: i64,
    device_id: Option<&str>,
    receipt_key: &str,
    now_ms: i64,
    limit: usize,
) -> rusqlite::Result<Vec<TransferRecord>> {
    let mut statement = connection.prepare(
        "SELECT id, sender_device_id, sender_name, target_device_id, target_name,
                file_name, mime_type, total_size, offset, status,
                created_at_ms, updated_at_ms, expires_at_ms,
                completed_at_ms, received_at_ms, sender_user_id, target_user_id
         FROM share_transfers
         WHERE expires_at_ms > ?4
           AND (
                (target_user_id IS NOT NULL
                 AND target_user_id = ?1
                 AND status IN ('ready', 'received')
                 AND NOT EXISTS (
                    SELECT 1 FROM share_transfer_receipts receipt
                    WHERE receipt.transfer_id = share_transfers.id
                      AND receipt.device_key = ?3
                 ))
                OR (sender_user_id IS NULL AND target_user_id IS NULL
                    AND ?2 IS NOT NULL
                    AND target_device_id = ?2
                    AND status = 'ready'
                    AND received_at_ms IS NULL)
           )
         ORDER BY created_at_ms DESC, id DESC
         LIMIT ?5",
    )?;
    let rows = statement.query_map(
        params![user_id, device_id, receipt_key, now_ms, limit as i64],
        transfer_from_row,
    )?;
    rows.collect()
}

pub fn list_transfer_targets(
    connection: &Connection,
    current_user_id: i64,
) -> rusqlite::Result<Vec<TransferTargetView>> {
    let mut statement = connection
        .prepare("SELECT id, username FROM users ORDER BY username COLLATE NOCASE ASC, id ASC")?;
    let rows = statement.query_map([], |row| {
        let id: i64 = row.get(0)?;
        Ok(TransferTargetView {
            id,
            username: row.get(1)?,
            current: id == current_user_id,
        })
    })?;
    rows.collect()
}

fn transfer_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TransferRecord> {
    Ok(TransferRecord {
        id: row.get(0)?,
        sender_device_id: row.get(1)?,
        sender_name: row.get(2)?,
        target_device_id: row.get(3)?,
        target_name: row.get(4)?,
        file_name: row.get(5)?,
        mime_type: row.get(6)?,
        total_size: row.get(7)?,
        offset: row.get(8)?,
        status: row.get(9)?,
        created_at_ms: row.get(10)?,
        updated_at_ms: row.get(11)?,
        expires_at_ms: row.get(12)?,
        completed_at_ms: row.get(13)?,
        received_at_ms: row.get(14)?,
        sender_user_id: row.get(15)?,
        target_user_id: row.get(16)?,
    })
}

/// Caminho do blob de uma transferência, sempre dentro de `data_dir/share`.
pub fn blob_path(config: &Config, id: &str) -> Option<PathBuf> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return None;
    }
    Some(config.share_dir().join(format!("{id}.bin")))
}

/// Cria o diretório e o arquivo do blob com permissão privada.
pub fn create_blob(config: &Config, id: &str) -> io::Result<File> {
    let directory = config.share_dir();
    if !directory.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&directory)?;
        let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700));
    }
    let path = blob_path(config, id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "id inválido"))?;
    OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(path)
}

/// Abre o blob existente para leitura/escrita e devolve o tamanho atual.
pub fn open_blob(config: &Config, id: &str) -> io::Result<(File, u64)> {
    let path = blob_path(config, id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "id inválido"))?;
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    let length = file.metadata()?.len();
    Ok((file, length))
}

pub fn remove_blob(config: &Config, id: &str) {
    let Some(path) = blob_path(config, id) else {
        return;
    };
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(%error, id = %id, "falha ao remover blob de transferência"),
    }
}

/// Remove transferências vencidas (inclusive já recebidas) e canceladas
/// antigas, junto com seus blobs e recibos em cascata. Devolve quantas saíram.
pub fn purge_expired_transfers(
    connection: &Connection,
    data_dir: &std::path::Path,
    now_ms: i64,
) -> usize {
    let mut statement = match connection.prepare(
        "SELECT id FROM share_transfers
         WHERE expires_at_ms <= ?1
            OR (status = 'canceled' AND updated_at_ms <= ?1 - 86400000)",
    ) {
        Ok(statement) => statement,
        Err(error) => {
            tracing::warn!(%error, "falha ao preparar limpeza de transferências");
            return 0;
        }
    };
    let ids: Vec<String> = match statement.query_map([now_ms], |row| row.get(0)) {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(error) => {
            tracing::warn!(%error, "falha ao listar transferências vencidas");
            return 0;
        }
    };
    let mut removed = 0;
    for id in ids {
        let deleted = connection
            .execute("DELETE FROM share_transfers WHERE id = ?1", [&id])
            .unwrap_or(0);
        if deleted > 0 {
            if id
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || character == '-')
            {
                let _ = fs::remove_file(data_dir.join("share").join(format!("{id}.bin")));
            }
            removed += 1;
        }
    }
    removed
}

/// Aparelhos ativos e com push da conta destinatária (ou o aparelho legado).
pub fn notification_targets(
    connection: &Connection,
    transfer: &TransferRecord,
) -> rusqlite::Result<Vec<DeviceRecord>> {
    if transfer.account_linked() {
        let Some(user_id) = transfer.target_user_id else {
            return Ok(Vec::new());
        };
        let mut statement = connection.prepare(
            "SELECT id, user_id, name, platform, app_version, push_token, token_hash,
                    created_at_ms, last_seen_ms, revoked_at_ms
             FROM devices
             WHERE user_id = ?1
               AND revoked_at_ms IS NULL
               AND push_token IS NOT NULL
               AND push_token <> ''
             ORDER BY last_seen_ms DESC
             LIMIT 64",
        )?;
        let rows = statement.query_map([user_id], device_from_row)?;
        rows.collect()
    } else {
        Ok(find_device(connection, &transfer.target_device_id)?
            .into_iter()
            .filter(|device| {
                device.revoked_at_ms.is_none()
                    && device
                        .push_token
                        .as_deref()
                        .is_some_and(|token| !token.is_empty())
            })
            .collect())
    }
}

fn unique_push_tokens<'a>(tokens: impl Iterator<Item = &'a str>) -> impl Iterator<Item = &'a str> {
    let mut seen = std::collections::HashSet::new();
    tokens.filter(move |token| !token.is_empty() && seen.insert(*token))
}

fn dispatch_push_payloads<T: Send>(payloads: Vec<T>, send: impl Fn(T) + Sync) {
    let parallel = payloads.len() > 1;
    let pending = std::sync::Mutex::new(payloads.into_iter());
    let dispatch = || loop {
        let next = pending.lock().expect("push queue poisoned").next();
        match next {
            Some(payload) => send(payload),
            None => break,
        }
    };
    std::thread::scope(|scope| {
        if parallel {
            scope.spawn(dispatch);
        }
        dispatch();
    });
}

/// Dispara o push de chegada para os aparelhos válidos da conta destinatária,
/// sem bloquear a API. Uma falha no Expo não desfaz a transferência.
pub fn notify_transfer_ready(config: &Config, targets: &[DeviceRecord], transfer: &TransferRecord) {
    if !config.push_enabled {
        return;
    }
    let payloads: Vec<serde_json::Value> = unique_push_tokens(
        targets
            .iter()
            .filter_map(|target| target.push_token.as_deref()),
    )
    .map(|push_token| {
        serde_json::json!({
            "to": push_token,
            "data": {
                "type": "cais_transfer",
                "transfer_id": transfer.id,
                "file_name": transfer.file_name,
                "sender_name": transfer.sender_name,
                "size": transfer.total_size,
                "expires_at_ms": transfer.expires_at_ms,
            },
            "priority": "high",
            "contentAvailable": true,
            "ttl": 3600,
        })
    })
    .collect();
    if payloads.is_empty() {
        return;
    }

    let queued_at = std::time::Instant::now();
    tokio::task::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .timeout_connect(Duration::from_secs(5))
            .build();
        dispatch_push_payloads(payloads, |payload| {
            let started = std::time::Instant::now();
            tracing::debug!(
                queue_ms = started.duration_since(queued_at).as_millis() as u64,
                "despachando push de transferência"
            );
            match agent.post(EXPO_PUSH_ENDPOINT).send_json(payload) {
                Ok(response) => tracing::debug!(
                    status = response.status(),
                    request_ms = started.elapsed().as_millis() as u64,
                    "push de transferência enviado"
                ),
                Err(error) => tracing::warn!(%error, "falha ao enviar push de transferência"),
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_dispatch_deduplicates_and_replaces_an_available_slot() {
        use std::sync::{Mutex, mpsc};
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Mutex::new(release_rx);
        let tokens = unique_push_tokens(["a", "", "a", "b", "c"].into_iter()).collect();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                dispatch_push_payloads(tokens, |token| {
                    started_tx.send(token).unwrap();
                    if token == "a" {
                        release_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(5))
                            .unwrap();
                    }
                });
            });
            let mut started = Vec::new();
            for _ in 0..3 {
                started.push(started_rx.recv_timeout(Duration::from_secs(4)).unwrap());
            }
            release_tx.send(()).unwrap();
            started.sort_unstable();
            assert_eq!(started, ["a", "b", "c"]);
        });
        assert!(started_rx.try_recv().is_err());
    }

    #[test]
    fn sanitizes_file_name_to_single_safe_component() {
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name("C:\\temp\\foto.jpg"), "foto.jpg");
        assert_eq!(
            sanitize_file_name("  relatório\n2026.pdf "),
            "relatório2026.pdf"
        );
        assert_eq!(sanitize_file_name(".."), "arquivo");
        assert_eq!(sanitize_file_name(""), "arquivo");
        let long = "a".repeat(300);
        assert_eq!(
            sanitize_file_name(&long).chars().count(),
            MAX_FILE_NAME_CHARS
        );
    }

    #[test]
    fn validates_devices_fields() {
        assert_eq!(validate_platform("Android").unwrap(), "android");
        assert!(validate_platform("windows").is_err());
        assert!(validate_device_name("  Meu celular ").is_ok());
        assert!(validate_device_name("a/b").is_err());
        assert!(validate_device_id("aparelho-123").is_ok());
        assert!(validate_device_id("../x").is_err());
        assert_eq!(validate_push_token(Some("  ")).unwrap(), None);
        assert!(
            validate_push_token(Some("ExpoPushToken[abc]"))
                .unwrap()
                .is_some()
        );
        assert!(validate_push_token(Some("Expo Push")).is_err());
        assert_eq!(sanitize_mime(Some("image/JPEG")), "image/jpeg");
        assert_eq!(sanitize_mime(Some("bad mime")), "application/octet-stream");
    }

    #[test]
    fn blob_path_rejects_traversal() {
        let config = Config::default();
        assert!(blob_path(&config, "../../etc/passwd").is_none());
        assert!(blob_path(&config, "abc-def").is_some());
    }
}
