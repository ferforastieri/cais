//! Acesso ao SQLite.
//!
//! Sessões, auditoria, lixeira e configuração usam este banco. Aqui ficam a
//! conexão, os PRAGMAs e as migrações versionadas. A issue atual cria apenas
//! usuários e sessões; tabelas de produto entram com as issues de produto.

use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::config::RootConfig;

/// Versão atual do schema criado por este crate.
pub const SCHEMA_VERSION: i64 = 11;

/// Item da lixeira persistido no SQLite. O objeto físico mora em
/// `data_dir/trash/<id>`; o banco guarda a origem e os metadados.
///
/// `ready = false` marca uma operação em andamento: a linha existe antes de
/// qualquer remoção da origem, mas só aparece na lixeira depois que o objeto
/// foi copiado/movido com integridade conferida.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrashRecord {
    pub id: String,
    pub root_name: String,
    pub original_path: String,
    pub kind: String,
    pub size_bytes: i64,
    pub mode: i64,
    pub deleted_at_ms: i64,
    pub expires_at_ms: i64,
    pub deleted_by: String,
    pub ready: bool,
}

/// Upload retomável: o temporário fica no diretório de destino e o banco
/// guarda o deslocamento já confirmado.
#[derive(Debug, Clone)]
pub struct UploadRecord {
    pub id: String,
    pub user_id: i64,
    pub root_name: String,
    pub target_path: String,
    pub temp_path: String,
    pub total_size: i64,
    pub offset: i64,
    pub mode: i64,
    pub mtime_ms: Option<i64>,
    pub on_conflict: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub expires_at_ms: i64,
}

/// Milissegundos desde a época, usado pela lixeira e pelos uploads.
pub fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(error) => -i64::try_from(error.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

/// Abre (ou cria) o banco no caminho informado e aplica as migrações.
pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    prepare(&connection)?;
    migrate(&connection)?;

    Ok(connection)
}

/// Conexão somente leitura para consultas de histórico, fora do lock global.
pub fn open_reader(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.pragma_update(None, "query_only", true)?;
    Ok(connection)
}

/// Conexão em memória para testes e validações rápidas.
pub fn open_in_memory() -> rusqlite::Result<Connection> {
    let connection = Connection::open_in_memory()?;
    prepare(&connection)?;
    migrate(&connection)?;

    Ok(connection)
}

/// Lê a versão do schema sem migrar nem escrever no banco. Devolve `None`
/// quando o arquivo ainda não existe (o primeiro start vai criá-lo).
pub fn schema_version_read_only(path: &Path) -> rusqlite::Result<Option<i64>> {
    if !path.is_file() {
        return Ok(None);
    }

    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let version = connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;

    Ok(Some(version))
}

fn prepare(connection: &Connection) -> rusqlite::Result<()> {
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    connection.pragma_update(None, "busy_timeout", 5_000)?;

    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );",
    )?;

    Ok(())
}

fn migrate(connection: &Connection) -> rusqlite::Result<()> {
    let current: i64 = connection.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;

    if current < 1 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL COLLATE NOCASE UNIQUE,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
                created_at INTEGER NOT NULL
            ) STRICT;

            CREATE TABLE sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_hash TEXT NOT NULL UNIQUE,
                csrf_hash TEXT NOT NULL,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            ) STRICT;

            CREATE INDEX sessions_expires_at ON sessions(expires_at);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (1)", [])?;
        transaction.commit()?;
    }

    if current < 2 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE trash_items (
                id TEXT PRIMARY KEY,
                root_name TEXT NOT NULL,
                original_path TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('file', 'directory', 'symlink', 'other')),
                size_bytes INTEGER NOT NULL,
                mode INTEGER NOT NULL,
                deleted_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                deleted_by TEXT NOT NULL
            ) STRICT;

            CREATE INDEX trash_items_expires_at ON trash_items(expires_at_ms);
            CREATE INDEX trash_items_deleted_at ON trash_items(deleted_at_ms DESC);

            CREATE TABLE uploads (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                root_name TEXT NOT NULL,
                target_path TEXT NOT NULL,
                temp_path TEXT NOT NULL,
                total_size INTEGER NOT NULL,
                offset INTEGER NOT NULL,
                mode INTEGER NOT NULL,
                mtime_ms INTEGER,
                on_conflict TEXT NOT NULL CHECK (on_conflict IN ('refuse', 'rename', 'overwrite')),
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL
            ) STRICT;

            CREATE INDEX uploads_expires_at ON uploads(expires_at_ms);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (2)", [])?;
        transaction.commit()?;
    }

    if current < 3 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "ALTER TABLE uploads ADD COLUMN lock_owner TEXT;
             ALTER TABLE uploads ADD COLUMN lock_expires_at_ms INTEGER;",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (3)", [])?;
        transaction.commit()?;
    }

    if current < 4 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "ALTER TABLE trash_items ADD COLUMN ready INTEGER NOT NULL DEFAULT 1
                 CHECK (ready IN (0, 1));",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (4)", [])?;
        transaction.commit()?;
    }

    if current < 5 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE mcp_tokens (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                roots_json TEXT NOT NULL,
                operations_json TEXT NOT NULL,
                denied_globs_json TEXT NOT NULL,
                max_bytes INTEGER NOT NULL,
                rate_per_minute INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                last_used_ms INTEGER,
                revoked_at_ms INTEGER
            ) STRICT;

            CREATE INDEX mcp_tokens_expires_at ON mcp_tokens(expires_at_ms);

            CREATE TABLE mcp_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_id TEXT NOT NULL,
                token_name TEXT NOT NULL,
                tool TEXT NOT NULL,
                root_name TEXT NOT NULL,
                path TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                result TEXT NOT NULL CHECK (result IN ('ok', 'negado', 'erro')),
                error_code TEXT,
                duration_ms INTEGER NOT NULL,
                origin TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            ) STRICT;

            CREATE INDEX mcp_audit_created_at ON mcp_audit(created_at_ms DESC);
            CREATE INDEX mcp_audit_token ON mcp_audit(token_id, created_at_ms DESC);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (5)", [])?;
        transaction.commit()?;
    }

    if current < 6 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE chat_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                harness_url TEXT NOT NULL,
                last_error TEXT,
                updated_at_ms INTEGER NOT NULL
            ) STRICT;

            CREATE TABLE chat_sessions (
                id TEXT PRIMARY KEY,
                harness_session_id TEXT NOT NULL,
                root_name TEXT NOT NULL,
                folder_path TEXT NOT NULL,
                title TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                last_seq INTEGER NOT NULL DEFAULT 0,
                active_turn INTEGER NOT NULL DEFAULT 0 CHECK (active_turn IN (0, 1)),
                UNIQUE (root_name, folder_path)
            ) STRICT;

            CREATE TABLE chat_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
                role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'permission', 'error', 'system')),
                content TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            ) STRICT;

            CREATE INDEX chat_messages_session ON chat_messages(session_id, id);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (6)", [])?;
        transaction.commit()?;
    }

    if current < 7 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute(
            "ALTER TABLE chat_sessions ADD COLUMN active_turn_id TEXT",
            [],
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (7)", [])?;
        transaction.commit()?;
    }

    if current < 8 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE mcp_audit_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                token_id TEXT NOT NULL,
                token_name TEXT NOT NULL,
                tool TEXT NOT NULL,
                root_name TEXT NOT NULL,
                path TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                result TEXT NOT NULL CHECK (result IN ('ok', 'negado', 'erro', 'pendente')),
                error_code TEXT,
                duration_ms INTEGER NOT NULL,
                origin TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            ) STRICT;
            INSERT INTO mcp_audit_new
                (id, token_id, token_name, tool, root_name, path, size_bytes,
                 result, error_code, duration_ms, origin, created_at_ms)
            SELECT id, token_id, token_name, tool, root_name, path, size_bytes,
                   result, error_code, duration_ms, origin, created_at_ms
            FROM mcp_audit;
            DROP TABLE mcp_audit;
            ALTER TABLE mcp_audit_new RENAME TO mcp_audit;
            CREATE INDEX mcp_audit_created_at ON mcp_audit(created_at_ms DESC);
            CREATE INDEX mcp_audit_token ON mcp_audit(token_id, created_at_ms DESC);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (8)", [])?;
        transaction.commit()?;
    }

    if current < 9 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            ) STRICT;

            CREATE TABLE app_roots (
                name TEXT PRIMARY KEY,
                path TEXT NOT NULL UNIQUE,
                read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
                position INTEGER NOT NULL
            ) STRICT;",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (9)", [])?;
        transaction.commit()?;
    }

    if current < 10 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE devices (
                id TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                platform TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
                app_version TEXT,
                push_token TEXT,
                token_hash TEXT NOT NULL UNIQUE,
                created_at_ms INTEGER NOT NULL,
                last_seen_ms INTEGER NOT NULL,
                revoked_at_ms INTEGER
            ) STRICT;

            CREATE INDEX devices_user ON devices(user_id);
            CREATE INDEX devices_token_hash ON devices(token_hash);

            CREATE TABLE share_transfers (
                id TEXT PRIMARY KEY,
                sender_device_id TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                target_device_id TEXT NOT NULL,
                target_name TEXT NOT NULL,
                file_name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                total_size INTEGER NOT NULL,
                offset INTEGER NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'received', 'canceled', 'expired')),
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                completed_at_ms INTEGER,
                received_at_ms INTEGER
            ) STRICT;

            CREATE INDEX share_transfers_target ON share_transfers(target_device_id, status, created_at_ms DESC);
            CREATE INDEX share_transfers_sender ON share_transfers(sender_device_id, created_at_ms DESC);
            CREATE INDEX share_transfers_expires ON share_transfers(expires_at_ms);",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (10)", [])?;
        transaction.commit()?;
    }

    if current < 11 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute("ALTER TABLE chat_messages ADD COLUMN attachments TEXT", [])?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (11)", [])?;
        transaction.commit()?;
    }

    Ok(())
}

/// Semeia as raízes do TOML na primeira subida e devolve a lista persistida.
///
/// Depois que o administrador altera as pastas pela interface, o SQLite passa
/// a ser a fonte da verdade; o TOML continua servindo de bootstrap para
/// instalações existentes e para testes.
pub fn initialize_roots(
    connection: &Connection,
    defaults: &[RootConfig],
) -> rusqlite::Result<Vec<RootConfig>> {
    let initialized: Option<String> = connection
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'roots_initialized'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let snapshot = serde_json::to_string(defaults).unwrap_or_else(|_| "[]".to_string());

    if initialized.is_none() {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute("DELETE FROM app_roots", [])?;
        for (position, root) in defaults.iter().enumerate() {
            transaction.execute(
                "INSERT INTO app_roots (name, path, read_only, position)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    root.name,
                    root.path.to_string_lossy(),
                    i64::from(root.read_only),
                    position as i64,
                ],
            )?;
        }
        transaction.execute(
            "INSERT INTO app_settings (key, value) VALUES ('roots_initialized', '1')",
            [],
        )?;
        transaction.execute(
            "INSERT INTO app_settings (key, value) VALUES ('roots_defaults_snapshot', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![snapshot],
        )?;
        transaction.commit()?;
        return load_roots(connection);
    }

    let previous: Option<String> = connection
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'roots_defaults_snapshot'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    match previous {
        Some(previous) if previous != snapshot => {
            let old_roots: Vec<RootConfig> = serde_json::from_str(&previous).unwrap_or_default();
            sync_config_roots(connection, &old_roots, defaults)?;
            connection.execute(
                "INSERT INTO app_settings (key, value) VALUES ('roots_defaults_snapshot', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![snapshot],
            )?;
        }
        None => {
            connection.execute(
                "INSERT INTO app_settings (key, value) VALUES ('roots_defaults_snapshot', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![snapshot],
            )?;
        }
        _ => {}
    }

    load_roots(connection)
}

/// Aplica ao banco apenas as mudanças feitas nas raízes do TOML desde a última
/// subida. Raízes criadas ou alteradas pela tela de ajustes ficam preservadas
/// quando o TOML não mudou.
fn sync_config_roots(
    connection: &Connection,
    old: &[RootConfig],
    new: &[RootConfig],
) -> rusqlite::Result<()> {
    let mut current = load_roots(connection)?;
    for removed in old {
        if !new.iter().any(|root| root.name == removed.name) {
            current.retain(|root| !(root.name == removed.name && root.path == removed.path));
        }
    }
    for candidate in new {
        let unchanged = old.iter().any(|root| {
            root.name == candidate.name
                && root.path == candidate.path
                && root.read_only == candidate.read_only
        });
        if unchanged {
            continue;
        }
        if let Some(existing) = current.iter_mut().find(|root| root.name == candidate.name) {
            existing.path = candidate.path.clone();
            existing.read_only = candidate.read_only;
        } else {
            current.push(candidate.clone());
        }
    }
    save_roots(connection, &current)
}

/// Lê as raízes persistidas, na ordem em que foram configuradas.
pub fn load_roots(connection: &Connection) -> rusqlite::Result<Vec<RootConfig>> {
    let mut statement = connection
        .prepare("SELECT name, path, read_only FROM app_roots ORDER BY position ASC, name ASC")?;
    let rows = statement.query_map([], |row| {
        Ok(RootConfig {
            name: row.get(0)?,
            path: std::path::PathBuf::from(row.get::<_, String>(1)?),
            read_only: row.get::<_, i64>(2)? != 0,
        })
    })?;
    rows.collect()
}

/// Substitui a lista de raízes de forma atômica e marca a configuração como
/// inicializada, para uma lista vazia continuar vazia depois de reiniciar.
pub fn save_roots(connection: &Connection, roots: &[RootConfig]) -> rusqlite::Result<()> {
    let transaction = connection.unchecked_transaction()?;
    transaction.execute("DELETE FROM app_roots", [])?;
    for (position, root) in roots.iter().enumerate() {
        transaction.execute(
            "INSERT INTO app_roots (name, path, read_only, position)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                root.name,
                root.path.to_string_lossy(),
                i64::from(root.read_only),
                position as i64,
            ],
        )?;
    }
    transaction.execute(
        "INSERT INTO app_settings (key, value) VALUES ('roots_initialized', '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'",
        [],
    )?;
    transaction.commit()?;
    Ok(())
}

const TRASH_COLUMNS: &str = "id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by, ready";

fn trash_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TrashRecord> {
    Ok(TrashRecord {
        id: row.get(0)?,
        root_name: row.get(1)?,
        original_path: row.get(2)?,
        kind: row.get(3)?,
        size_bytes: row.get(4)?,
        mode: row.get(5)?,
        deleted_at_ms: row.get(6)?,
        expires_at_ms: row.get(7)?,
        deleted_by: row.get(8)?,
        ready: row.get::<_, i64>(9)? != 0,
    })
}

/// Insere um item da lixeira. Com `ready = false`, a linha é apenas a reserva
/// transacional: o objeto ainda não existe e a origem não pode ser removida.
pub fn insert_trash(connection: &Connection, item: &TrashRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO trash_items
         (id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by, ready)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            item.id,
            item.root_name,
            item.original_path,
            item.kind,
            item.size_bytes,
            item.mode,
            item.deleted_at_ms,
            item.expires_at_ms,
            item.deleted_by,
            i64::from(item.ready),
        ],
    )?;
    Ok(())
}

/// Confirma que o objeto está legível na lixeira e pode aparecer para o usuário.
pub fn mark_trash_ready(connection: &Connection, id: &str) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE trash_items SET ready = 1 WHERE id = ?1 AND ready = 0",
        [id],
    )?;
    Ok(())
}

/// Lista a lixeira visível, do mais recente para o mais antigo.
pub fn list_trash(connection: &Connection, limit: usize) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TRASH_COLUMNS} FROM trash_items
         WHERE ready = 1 ORDER BY deleted_at_ms DESC, id DESC LIMIT ?1"
    ))?;
    let rows = statement.query_map([limit as i64], trash_from_row)?;
    rows.collect()
}

/// Página da lixeira por cursor `(deleted_at_ms, id)`, como a listagem de arquivos.
pub fn list_trash_page(
    connection: &Connection,
    limit: usize,
    cursor: Option<(i64, &str)>,
) -> rusqlite::Result<Vec<TrashRecord>> {
    match cursor {
        Some((deleted_at_ms, id)) => {
            let mut statement = connection.prepare(&format!(
                "SELECT {TRASH_COLUMNS} FROM trash_items
                 WHERE ready = 1 AND (deleted_at_ms < ?1 OR (deleted_at_ms = ?1 AND id < ?2))
                 ORDER BY deleted_at_ms DESC, id DESC LIMIT ?3"
            ))?;
            let rows =
                statement.query_map(params![deleted_at_ms, id, limit as i64], trash_from_row)?;
            rows.collect()
        }
        None => list_trash(connection, limit),
    }
}

/// Lista todos os itens visíveis para esvaziar a lixeira.
pub fn all_trash(connection: &Connection) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TRASH_COLUMNS} FROM trash_items WHERE ready = 1"
    ))?;
    let rows = statement.query_map([], trash_from_row)?;
    rows.collect()
}

/// Linhas pendentes antigas o bastante para reconciliar sem correr com uma
/// operação em andamento.
pub fn pending_trash(
    connection: &Connection,
    older_than_ms: i64,
    limit: usize,
) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TRASH_COLUMNS} FROM trash_items
         WHERE ready = 0 AND deleted_at_ms <= ?1
         ORDER BY deleted_at_ms ASC LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![older_than_ms, limit as i64], trash_from_row)?;
    rows.collect()
}

/// Busca um item da lixeira pelo identificador.
pub fn get_trash(connection: &Connection, id: &str) -> rusqlite::Result<Option<TrashRecord>> {
    connection
        .query_row(
            &format!("SELECT {TRASH_COLUMNS} FROM trash_items WHERE id = ?1"),
            [id],
            trash_from_row,
        )
        .optional()
}

/// Remove a linha depois que o objeto físico já saiu da lixeira.
pub fn delete_trash_row(connection: &Connection, id: &str) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM trash_items WHERE id = ?1", [id])?;
    Ok(())
}

/// Itens vencidos, limitados para não prender o processo em uma lixeira enorme.
pub fn expired_trash(
    connection: &Connection,
    now_ms: i64,
    limit: usize,
) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TRASH_COLUMNS} FROM trash_items
         WHERE ready = 1 AND expires_at_ms <= ?1
         ORDER BY expires_at_ms ASC LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![now_ms, limit as i64], trash_from_row)?;
    rows.collect()
}

const UPLOAD_COLUMNS: &str = "id, user_id, root_name, target_path, temp_path, total_size, offset, mode, mtime_ms, on_conflict, created_at_ms, updated_at_ms, expires_at_ms";

fn upload_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<UploadRecord> {
    Ok(UploadRecord {
        id: row.get(0)?,
        user_id: row.get(1)?,
        root_name: row.get(2)?,
        target_path: row.get(3)?,
        temp_path: row.get(4)?,
        total_size: row.get(5)?,
        offset: row.get(6)?,
        mode: row.get(7)?,
        mtime_ms: row.get(8)?,
        on_conflict: row.get(9)?,
        created_at_ms: row.get(10)?,
        updated_at_ms: row.get(11)?,
        expires_at_ms: row.get(12)?,
    })
}

/// Cria a sessão de upload. O temporário já deve existir em 0600.
pub fn insert_upload(connection: &Connection, upload: &UploadRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO uploads
         (id, user_id, root_name, target_path, temp_path, total_size, offset, mode, mtime_ms, on_conflict, created_at_ms, updated_at_ms, expires_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            upload.id,
            upload.user_id,
            upload.root_name,
            upload.target_path,
            upload.temp_path,
            upload.total_size,
            upload.offset,
            upload.mode,
            upload.mtime_ms,
            upload.on_conflict,
            upload.created_at_ms,
            upload.updated_at_ms,
            upload.expires_at_ms,
        ],
    )?;
    Ok(())
}

/// Busca um upload pelo identificador. A posse é conferida no handler.
pub fn get_upload(connection: &Connection, id: &str) -> rusqlite::Result<Option<UploadRecord>> {
    connection
        .query_row(
            &format!("SELECT {UPLOAD_COLUMNS} FROM uploads WHERE id = ?1"),
            [id],
            upload_from_row,
        )
        .optional()
}

/// Atualiza o deslocamento confirmado e renova o prazo do temporário.
pub fn update_upload_offset(
    connection: &Connection,
    id: &str,
    offset: i64,
    updated_at_ms: i64,
    expires_at_ms: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE uploads SET offset = ?1, updated_at_ms = ?2, expires_at_ms = ?3 WHERE id = ?4",
        params![offset, updated_at_ms, expires_at_ms, id],
    )?;
    Ok(())
}

/// Remove a linha do upload, com o temporário já apagado ou renomeado.
pub fn delete_upload(connection: &Connection, id: &str) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM uploads WHERE id = ?1", [id])?;
    Ok(())
}

/// Tenta um lease curto por upload. Um lock abandonado expira sozinho.
pub fn acquire_upload_lock(
    connection: &Connection,
    id: &str,
    owner: &str,
    now_ms: i64,
    expires_at_ms: i64,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "UPDATE uploads
         SET lock_owner = ?1, lock_expires_at_ms = ?2
         WHERE id = ?3
           AND (lock_owner IS NULL OR lock_owner = ?1
                OR lock_expires_at_ms IS NULL OR lock_expires_at_ms <= ?4)",
        params![owner, expires_at_ms, id, now_ms],
    )?;
    Ok(changed == 1)
}

/// Libera o lease somente se ele ainda pertence ao dono.
pub fn release_upload_lock(connection: &Connection, id: &str, owner: &str) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE uploads SET lock_owner = NULL, lock_expires_at_ms = NULL
         WHERE id = ?1 AND lock_owner = ?2",
        params![id, owner],
    )?;
    Ok(())
}

/// Verifica se um temporário de upload ainda tem metadado no banco.
pub fn upload_temp_known(connection: &Connection, temp_path: &str) -> rusqlite::Result<bool> {
    let found: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM uploads WHERE temp_path = ?1 LIMIT 1",
            [temp_path],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Uploads vencidos para a limpeza agendada.
pub fn expired_uploads(
    connection: &Connection,
    now_ms: i64,
    limit: usize,
) -> rusqlite::Result<Vec<UploadRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {UPLOAD_COLUMNS} FROM uploads
         WHERE expires_at_ms <= ?1 ORDER BY expires_at_ms ASC LIMIT ?2"
    ))?;
    let rows = statement.query_map(params![now_ms, limit as i64], upload_from_row)?;
    rows.collect()
}

/// Token de capacidade do MCP. O valor em claro nunca é persistido; só o
/// SHA-256. As listas de raízes, operações e globs negados ficam em JSON.
#[derive(Debug, Clone, Serialize)]
pub struct McpTokenRecord {
    pub id: String,
    pub name: String,
    pub token_hash: String,
    pub roots: Vec<String>,
    pub operations: Vec<String>,
    pub denied_globs: Vec<String>,
    pub max_bytes: u64,
    pub rate_per_minute: u32,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub last_used_ms: Option<i64>,
    pub revoked_at_ms: Option<i64>,
}

/// Linha da auditoria de chamadas MCP. Não guarda token nem conteúdo.
#[derive(Debug, Clone, Serialize)]
pub struct McpAuditRecord {
    pub id: i64,
    pub token_id: String,
    pub token_name: String,
    pub tool: String,
    pub root_name: String,
    pub path: String,
    pub size_bytes: u64,
    pub result: String,
    pub error_code: Option<String>,
    pub duration_ms: u64,
    pub origin: String,
    pub created_at_ms: i64,
}

const MCP_TOKEN_COLUMNS: &str = "id, name, token_hash, roots_json, operations_json, denied_globs_json, max_bytes, rate_per_minute, created_at_ms, expires_at_ms, last_used_ms, revoked_at_ms";

fn json_list<T: Serialize>(values: &[T]) -> String {
    serde_json::to_string(values).unwrap_or_else(|_| "[]".to_string())
}

fn parse_json_list<T: DeserializeOwned>(raw: &str) -> Vec<T> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn mcp_token_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<McpTokenRecord> {
    Ok(McpTokenRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        token_hash: row.get(2)?,
        roots: parse_json_list(&row.get::<_, String>(3)?),
        operations: parse_json_list(&row.get::<_, String>(4)?),
        denied_globs: parse_json_list(&row.get::<_, String>(5)?),
        max_bytes: row.get::<_, i64>(6)?.try_into().unwrap_or(0),
        rate_per_minute: row.get::<_, i64>(7)?.try_into().unwrap_or(0),
        created_at_ms: row.get(8)?,
        expires_at_ms: row.get(9)?,
        last_used_ms: row.get(10)?,
        revoked_at_ms: row.get(11)?,
    })
}

/// Cria um token já com o hash do valor em claro.
pub fn insert_mcp_token(connection: &Connection, token: &McpTokenRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO mcp_tokens
         (id, name, token_hash, roots_json, operations_json, denied_globs_json,
          max_bytes, rate_per_minute, created_at_ms, expires_at_ms, last_used_ms, revoked_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            token.id,
            token.name,
            token.token_hash,
            json_list(&token.roots),
            json_list(&token.operations),
            json_list(&token.denied_globs),
            i64::try_from(token.max_bytes).unwrap_or(i64::MAX),
            i64::from(token.rate_per_minute),
            token.created_at_ms,
            token.expires_at_ms,
            token.last_used_ms,
            token.revoked_at_ms,
        ],
    )?;
    Ok(())
}

/// Busca pelo hash do token. A comparação é por índice único; o valor em
/// claro nunca chega ao banco.
pub fn find_mcp_token_by_hash(
    connection: &Connection,
    token_hash: &str,
) -> rusqlite::Result<Option<McpTokenRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {MCP_TOKEN_COLUMNS} FROM mcp_tokens WHERE token_hash = ?1"
    ))?;
    statement
        .query_row([token_hash], mcp_token_from_row)
        .optional()
}

pub fn get_mcp_token_by_id(
    connection: &Connection,
    id: &str,
) -> rusqlite::Result<Option<McpTokenRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {MCP_TOKEN_COLUMNS} FROM mcp_tokens WHERE id = ?1"
    ))?;
    statement.query_row([id], mcp_token_from_row).optional()
}

/// Lista tokens para a interface, do mais recente para o mais antigo.
pub fn list_mcp_tokens(connection: &Connection) -> rusqlite::Result<Vec<McpTokenRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {MCP_TOKEN_COLUMNS} FROM mcp_tokens ORDER BY created_at_ms DESC"
    ))?;
    let rows = statement.query_map([], mcp_token_from_row)?;
    rows.collect()
}

/// Revoga um token. Devolve verdadeiro se a linha existia e não estava revogada.
pub fn revoke_mcp_token(connection: &Connection, id: &str, now_ms: i64) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "UPDATE mcp_tokens SET revoked_at_ms = ?1
         WHERE id = ?2 AND revoked_at_ms IS NULL",
        params![now_ms, id],
    )?;
    Ok(changed == 1)
}

/// Atualiza o último uso; chamado a cada requisição autenticada.
pub fn touch_mcp_token(connection: &Connection, id: &str, now_ms: i64) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE mcp_tokens SET last_used_ms = ?1 WHERE id = ?2",
        params![now_ms, id],
    )?;
    Ok(())
}

/// Registra uma chamada de ferramenta. Falha de auditoria não pode derrubar a
/// operação, mas o chamador decide se loga o erro.
pub fn insert_mcp_audit(connection: &Connection, audit: &McpAuditRecord) -> rusqlite::Result<i64> {
    connection.execute(
        "INSERT INTO mcp_audit
         (token_id, token_name, tool, root_name, path, size_bytes, result,
          error_code, duration_ms, origin, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            audit.token_id,
            audit.token_name,
            audit.tool,
            audit.root_name,
            audit.path,
            i64::try_from(audit.size_bytes).unwrap_or(i64::MAX),
            audit.result,
            audit.error_code,
            i64::try_from(audit.duration_ms).unwrap_or(i64::MAX),
            audit.origin,
            audit.created_at_ms,
        ],
    )?;
    Ok(connection.last_insert_rowid())
}

/// Fecha uma auditoria pendente com o resultado real da operação.
pub fn finish_mcp_audit(
    connection: &Connection,
    id: i64,
    result: &str,
    error_code: Option<&str>,
    size_bytes: u64,
    duration_ms: u64,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE mcp_audit
         SET result = ?1, error_code = ?2, size_bytes = ?3, duration_ms = ?4
         WHERE id = ?5",
        params![
            result,
            error_code,
            i64::try_from(size_bytes).unwrap_or(i64::MAX),
            i64::try_from(duration_ms).unwrap_or(i64::MAX),
            id,
        ],
    )?;
    Ok(())
}

/// Conta chamadas auditadas do token na janela, para o limite compartilhado
/// entre processos stdio.
pub fn count_mcp_audit_since(
    connection: &Connection,
    token_id: &str,
    since_ms: i64,
) -> rusqlite::Result<u64> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*) FROM mcp_audit WHERE token_id = ?1 AND created_at_ms >= ?2",
        params![token_id, since_ms],
        |row| row.get(0),
    )?;
    Ok(u64::try_from(count).unwrap_or(0))
}

/// Últimas chamadas para a interface, com teto de 500.
pub fn list_mcp_audit(
    connection: &Connection,
    limit: usize,
) -> rusqlite::Result<Vec<McpAuditRecord>> {
    let limit = limit.clamp(1, 500);
    let mut statement = connection.prepare(
        "SELECT id, token_id, token_name, tool, root_name, path, size_bytes,
                result, error_code, duration_ms, origin, created_at_ms
         FROM mcp_audit ORDER BY id DESC LIMIT ?1",
    )?;
    let rows = statement.query_map([limit as i64], |row| {
        Ok(McpAuditRecord {
            id: row.get(0)?,
            token_id: row.get(1)?,
            token_name: row.get(2)?,
            tool: row.get(3)?,
            root_name: row.get(4)?,
            path: row.get(5)?,
            size_bytes: row.get::<_, i64>(6)?.try_into().unwrap_or(0),
            result: row.get(7)?,
            error_code: row.get(8)?,
            duration_ms: row.get::<_, i64>(9)?.try_into().unwrap_or(0),
            origin: row.get(10)?,
            created_at_ms: row.get(11)?,
        })
    })?;
    rows.collect()
}

/// Provedor de IA escolhido no login do agente (openai, anthropic ou opencode).
pub fn get_agent_provider(connection: &Connection) -> rusqlite::Result<Option<String>> {
    connection
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'agent_provider'",
            [],
            |row| row.get(0),
        )
        .optional()
}

pub fn set_agent_provider(connection: &Connection, provider: &str) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO app_settings (key, value) VALUES ('agent_provider', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [provider],
    )?;
    Ok(())
}

/// Modelo padrão do chat (JSON `{id, provider_id}`), escolhido na tela Chat.
pub fn get_chat_model(connection: &Connection) -> rusqlite::Result<Option<String>> {
    connection
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'chat_model'",
            [],
            |row| row.get(0),
        )
        .optional()
}

pub fn set_chat_model(connection: &Connection, model: Option<&str>) -> rusqlite::Result<()> {
    match model {
        Some(value) => {
            connection.execute(
                "INSERT INTO app_settings (key, value) VALUES ('chat_model', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [value],
            )?;
        }
        None => {
            connection.execute("DELETE FROM app_settings WHERE key = 'chat_model'", [])?;
        }
    }
    Ok(())
}

/// Configuração singleton do harness de chat.
#[derive(Debug, Clone, Serialize)]
pub struct ChatSettingsRecord {
    pub harness_url: String,
    pub last_error: Option<String>,
    pub updated_at_ms: i64,
}

/// Sessão de chat amarrada a uma pasta.
#[derive(Debug, Clone, Serialize)]
pub struct ChatSessionRecord {
    pub id: String,
    pub harness_session_id: String,
    pub root_name: String,
    pub folder_path: String,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_seq: i64,
    pub active_turn: bool,
    pub active_turn_id: Option<String>,
}

/// Metadados do anexo guardados no histórico. O conteúdo da imagem não fica
/// no SQLite do Cais; ele segue apenas para o harness no turno.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatAttachmentMeta {
    pub name: String,
    pub mime: String,
    pub size: usize,
}

/// Mensagem persistida do chat. `content` é texto ou JSON compacto de um
/// evento de ferramenta/permissão.
#[derive(Debug, Clone, Serialize)]
pub struct ChatMessageRecord {
    pub id: i64,
    pub session_id: String,
    pub role: String,
    pub content: String,
    pub created_at_ms: i64,
    pub attachments: Vec<ChatAttachmentMeta>,
}

pub fn get_chat_settings(connection: &Connection) -> rusqlite::Result<Option<ChatSettingsRecord>> {
    connection
        .query_row(
            "SELECT harness_url, last_error, updated_at_ms FROM chat_settings WHERE id = 1",
            [],
            |row| {
                Ok(ChatSettingsRecord {
                    harness_url: row.get(0)?,
                    last_error: row.get(1)?,
                    updated_at_ms: row.get(2)?,
                })
            },
        )
        .optional()
}

pub fn set_chat_settings(
    connection: &Connection,
    harness_url: &str,
    last_error: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO chat_settings (id, harness_url, last_error, updated_at_ms)
         VALUES (1, ?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET harness_url = excluded.harness_url,
                                       last_error = excluded.last_error,
                                       updated_at_ms = excluded.updated_at_ms",
        params![harness_url, last_error, now_ms],
    )?;
    Ok(())
}

pub fn update_chat_error(
    connection: &Connection,
    last_error: Option<&str>,
    now_ms: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE chat_settings SET last_error = ?1, updated_at_ms = ?2 WHERE id = 1",
        params![last_error, now_ms],
    )?;
    Ok(())
}

fn chat_session_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatSessionRecord> {
    Ok(ChatSessionRecord {
        id: row.get(0)?,
        harness_session_id: row.get(1)?,
        root_name: row.get(2)?,
        folder_path: row.get(3)?,
        title: row.get(4)?,
        created_at_ms: row.get(5)?,
        updated_at_ms: row.get(6)?,
        last_seq: row.get(7)?,
        active_turn: row.get::<_, i64>(8)? != 0,
        active_turn_id: row.get(9)?,
    })
}

const CHAT_SESSION_COLUMNS: &str = "id, harness_session_id, root_name, folder_path, title, created_at_ms, updated_at_ms, last_seq, active_turn, active_turn_id";

pub fn get_chat_session(
    connection: &Connection,
    root_name: &str,
    folder_path: &str,
) -> rusqlite::Result<Option<ChatSessionRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {CHAT_SESSION_COLUMNS} FROM chat_sessions WHERE root_name = ?1 AND folder_path = ?2"
    ))?;
    statement
        .query_row(params![root_name, folder_path], chat_session_from_row)
        .optional()
}

pub fn get_chat_session_by_id(
    connection: &Connection,
    id: &str,
) -> rusqlite::Result<Option<ChatSessionRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {CHAT_SESSION_COLUMNS} FROM chat_sessions WHERE id = ?1"
    ))?;
    statement.query_row([id], chat_session_from_row).optional()
}

pub fn create_chat_session(
    connection: &Connection,
    session: &ChatSessionRecord,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO chat_sessions
         (id, harness_session_id, root_name, folder_path, title, created_at_ms, updated_at_ms, last_seq, active_turn)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)",
        params![
            session.id,
            session.harness_session_id,
            session.root_name,
            session.folder_path,
            session.title,
            session.created_at_ms,
            session.updated_at_ms,
            session.last_seq,
        ],
    )?;
    Ok(())
}

/// Insere a sessão se a pasta ainda não tem uma; devolve `false` quando
/// outra requisição venceu a corrida.
pub fn create_chat_session_if_absent(
    connection: &Connection,
    session: &ChatSessionRecord,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "INSERT INTO chat_sessions
         (id, harness_session_id, root_name, folder_path, title, created_at_ms, updated_at_ms, last_seq, active_turn)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)
         ON CONFLICT (root_name, folder_path) DO NOTHING",
        params![
            session.id,
            session.harness_session_id,
            session.root_name,
            session.folder_path,
            session.title,
            session.created_at_ms,
            session.updated_at_ms,
            session.last_seq,
        ],
    )?;
    Ok(changed == 1)
}

/// Lista as mensagens mais recentes em ordem crescente.
///
/// `before_id` pagina para trás; `limit` é aplicado no SQL, nunca no cliente.
/// O `+1` fica no chamador para saber se ainda há mensagens anteriores.
pub fn list_chat_messages(
    connection: &Connection,
    session_id: &str,
    before_id: Option<i64>,
    limit: usize,
) -> rusqlite::Result<Vec<ChatMessageRecord>> {
    let mut statement = connection.prepare(
        "SELECT id, session_id, role, content, created_at_ms, attachments FROM (
             SELECT id, session_id, role,
                    substr(CAST(content AS BLOB), 1, 65536) AS content,
                    created_at_ms, attachments
             FROM chat_messages
             WHERE session_id = ?1 AND (?2 IS NULL OR id < ?2)
             ORDER BY id DESC
             LIMIT ?3
         ) ORDER BY id ASC",
    )?;
    let rows = statement.query_map(params![session_id, before_id, limit as i64], |row| {
        let bytes: Option<Vec<u8>> = row.get(3)?;
        let attachments: Option<String> = row.get(5)?;
        Ok(ChatMessageRecord {
            id: row.get(0)?,
            session_id: row.get(1)?,
            role: row.get(2)?,
            content: bytes
                .map(|value| String::from_utf8_lossy(&value).into_owned())
                .unwrap_or_default(),
            created_at_ms: row.get(4)?,
            attachments: attachments
                .and_then(|raw| serde_json::from_str::<Vec<ChatAttachmentMeta>>(&raw).ok())
                .unwrap_or_default(),
        })
    })?;
    rows.collect()
}

/// Reserva o turno e grava a mensagem do usuário na mesma transação.
///
/// Duas abas não conseguem abrir dois turnos: só a primeira `UPDATE` vê
/// `active_turn = 0` e devolve `true`.
pub fn begin_chat_turn(
    connection: &Connection,
    session_id: &str,
    turn_id: &str,
    message: &str,
    now_ms: i64,
) -> rusqlite::Result<bool> {
    begin_chat_turn_with_attachments(connection, session_id, turn_id, message, &[], now_ms)
}

pub fn begin_chat_turn_with_attachments(
    connection: &Connection,
    session_id: &str,
    turn_id: &str,
    message: &str,
    attachments: &[ChatAttachmentMeta],
    now_ms: i64,
) -> rusqlite::Result<bool> {
    let transaction = connection.unchecked_transaction()?;
    let reserved = transaction.execute(
        "UPDATE chat_sessions
         SET active_turn = 1, active_turn_id = ?1
         WHERE id = ?2 AND active_turn = 0",
        params![turn_id, session_id],
    )? == 1;

    if reserved {
        let serialized = attachment_json(attachments)?;
        transaction.execute(
            "INSERT INTO chat_messages (session_id, role, content, created_at_ms, attachments)
             VALUES (?1, 'user', ?2, ?3, ?4)",
            params![session_id, message, now_ms, serialized],
        )?;
    }
    transaction.commit()?;
    Ok(reserved)
}

/// Libera o turno somente se ele ainda for o dono da reserva.
pub fn release_chat_turn(
    connection: &Connection,
    session_id: &str,
    turn_id: &str,
) -> rusqlite::Result<bool> {
    Ok(connection.execute(
        "UPDATE chat_sessions
         SET active_turn = 0, active_turn_id = NULL
         WHERE id = ?1 AND active_turn_id = ?2",
        params![session_id, turn_id],
    )? == 1)
}

/// Limpa a reserva sem exigir o id, para o stop e o restart.
pub fn clear_chat_turn(connection: &Connection, session_id: &str) -> rusqlite::Result<bool> {
    Ok(connection.execute(
        "UPDATE chat_sessions
         SET active_turn = 0, active_turn_id = NULL
         WHERE id = ?1 AND active_turn = 1",
        [session_id],
    )? == 1)
}

/// Devolve e limpa a reserva atual, para o stop saber qual turno cancelar.
pub fn take_chat_turn(
    connection: &Connection,
    session_id: &str,
) -> rusqlite::Result<Option<String>> {
    let transaction = connection.unchecked_transaction()?;
    let turn_id = transaction
        .query_row(
            "SELECT active_turn_id FROM chat_sessions WHERE id = ?1 AND active_turn = 1",
            [session_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    if let Some(id) = &turn_id {
        transaction.execute(
            "UPDATE chat_sessions SET active_turn = 0, active_turn_id = NULL
             WHERE id = ?1 AND active_turn_id = ?2",
            params![session_id, id],
        )?;
    }
    transaction.commit()?;
    Ok(turn_id)
}

/// Mantém no máximo `keep` mensagens por sessão, descartando as mais antigas.
pub fn prune_chat_messages(
    connection: &Connection,
    session_id: &str,
    keep: usize,
) -> rusqlite::Result<usize> {
    connection.execute(
        "DELETE FROM chat_messages
         WHERE session_id = ?1 AND id NOT IN (
             SELECT id FROM chat_messages WHERE session_id = ?1 ORDER BY id DESC LIMIT ?2
         )",
        params![session_id, keep as i64],
    )
}

fn attachment_json(attachments: &[ChatAttachmentMeta]) -> rusqlite::Result<Option<String>> {
    if attachments.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(attachments)
        .map(Some)
        .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))
}

pub fn insert_chat_message(
    connection: &Connection,
    session_id: &str,
    role: &str,
    content: &str,
    now_ms: i64,
) -> rusqlite::Result<i64> {
    connection.execute(
        "INSERT INTO chat_messages (session_id, role, content, created_at_ms)
         VALUES (?1, ?2, ?3, ?4)",
        params![session_id, role, content, now_ms],
    )?;
    Ok(connection.last_insert_rowid())
}

pub fn insert_chat_message_with_attachments(
    connection: &Connection,
    session_id: &str,
    role: &str,
    content: &str,
    attachments: &[ChatAttachmentMeta],
    now_ms: i64,
) -> rusqlite::Result<i64> {
    let serialized = attachment_json(attachments)?;
    connection.execute(
        "INSERT INTO chat_messages (session_id, role, content, created_at_ms, attachments)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![session_id, role, content, now_ms, serialized],
    )?;
    Ok(connection.last_insert_rowid())
}

pub fn update_chat_seq(
    connection: &Connection,
    session_id: &str,
    seq: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE chat_sessions SET last_seq = ?1, updated_at_ms = ?2 WHERE id = ?3",
        params![seq, now_ms(), session_id],
    )?;
    Ok(())
}

pub fn set_chat_active(
    connection: &Connection,
    session_id: &str,
    active: bool,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE chat_sessions SET active_turn = ?1 WHERE id = ?2",
        params![i64::from(active), session_id],
    )?;
    Ok(())
}

/// Um restart do servidor encerra turnos em andamento; nenhum deles continua
/// vivo no processo antigo.
pub fn reset_active_chat_turns(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE chat_sessions SET active_turn = 0, active_turn_id = NULL",
        [],
    )?;
    Ok(())
}

pub fn delete_chat_session(connection: &Connection, id: &str) -> rusqlite::Result<bool> {
    Ok(connection.execute("DELETE FROM chat_sessions WHERE id = ?1", [id])? == 1)
}

/// Poda auditoria antiga e mantém no máximo `max_rows` linhas.
pub fn prune_mcp_audit(
    connection: &Connection,
    before_ms: i64,
    max_rows: usize,
) -> rusqlite::Result<usize> {
    let old = connection.execute(
        "DELETE FROM mcp_audit WHERE created_at_ms < ?1",
        [before_ms],
    )?;
    let excess = connection.execute(
        "DELETE FROM mcp_audit WHERE id NOT IN
         (SELECT id FROM mcp_audit ORDER BY id DESC LIMIT ?1)",
        [i64::try_from(max_rows).unwrap_or(i64::MAX)],
    )?;
    Ok(old.saturating_add(excess))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_version_can_be_read_without_writing() {
        let directory = tempfile::tempdir().expect("diretório temporário");
        let path = directory.path().join("cais.sqlite3");
        assert_eq!(
            schema_version_read_only(&path).expect("arquivo ausente é ok"),
            None
        );

        let connection = open(&path).expect("cria banco");
        drop(connection);

        assert_eq!(
            schema_version_read_only(&path).expect("lê schema"),
            Some(SCHEMA_VERSION)
        );
    }

    #[test]
    fn memory_database_has_foreign_keys_and_migration_table() {
        let connection = open_in_memory().expect("abre banco em memória");

        let foreign_keys: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("lê foreign_keys");
        assert_eq!(foreign_keys, 1);

        let migrations: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .expect("conta migrações");
        assert_eq!(migrations, SCHEMA_VERSION);
    }

    #[test]
    fn chat_turn_reservation_is_atomic_and_guarded_by_turn_id() {
        let connection = open_in_memory().expect("abre banco em memória");
        let now = now_ms();
        create_chat_session(
            &connection,
            &ChatSessionRecord {
                id: "local-1".to_string(),
                harness_session_id: "ses_1".to_string(),
                root_name: "dados".to_string(),
                folder_path: String::new(),
                title: "dados".to_string(),
                created_at_ms: now,
                updated_at_ms: now,
                last_seq: 0,
                active_turn: false,
                active_turn_id: None,
            },
        )
        .expect("cria sessão");

        assert!(
            begin_chat_turn(&connection, "local-1", "turn-a", "primeira", now).expect("reserva"),
            "a primeira reserva vence"
        );
        assert!(
            !begin_chat_turn(&connection, "local-1", "turn-b", "segunda", now)
                .expect("segunda reserva"),
            "a segunda não pode abrir outro turno"
        );

        assert!(
            !release_chat_turn(&connection, "local-1", "turn-b").expect("libera errado"),
            "um turno estranho não limpa a reserva"
        );
        assert!(
            release_chat_turn(&connection, "local-1", "turn-a").expect("libera certo"),
            "o dono limpa a própria reserva"
        );
        assert!(begin_chat_turn(&connection, "local-1", "turn-c", "terceira", now).expect("nova"));
    }

    #[test]
    fn chat_history_truncates_oversized_messages() {
        let connection = open_in_memory().expect("abre banco em memória");
        let now = now_ms();
        create_chat_session(
            &connection,
            &ChatSessionRecord {
                id: "local-1".to_string(),
                harness_session_id: "ses_1".to_string(),
                root_name: "dados".to_string(),
                folder_path: String::new(),
                title: "dados".to_string(),
                created_at_ms: now,
                updated_at_ms: now,
                last_seq: 0,
                active_turn: false,
                active_turn_id: None,
            },
        )
        .expect("cria sessão");
        insert_chat_message(
            &connection,
            "local-1",
            "assistant",
            &"x".repeat(70_000),
            now,
        )
        .expect("mensagem");
        let page = list_chat_messages(&connection, "local-1", None, 10).expect("página");
        assert!(page[0].content.len() <= 65_539);
        insert_chat_message(
            &connection,
            "local-1",
            "assistant",
            &"á".repeat(70_000),
            now,
        )
        .expect("mensagem multibyte");
        let page = list_chat_messages(&connection, "local-1", None, 10).expect("página");
        assert!(
            page[1].content.len() <= 65_539,
            "o corte é por bytes, não por chars"
        );
    }

    #[test]
    fn chat_session_insert_is_idempotent_for_the_same_folder() {
        let connection = open_in_memory().expect("abre banco em memória");
        let now = now_ms();
        let mut record = ChatSessionRecord {
            id: "local-1".to_string(),
            harness_session_id: "ses_1".to_string(),
            root_name: "dados".to_string(),
            folder_path: "notas".to_string(),
            title: "dados/notas".to_string(),
            created_at_ms: now,
            updated_at_ms: now,
            last_seq: 0,
            active_turn: false,
            active_turn_id: None,
        };
        assert!(create_chat_session_if_absent(&connection, &record).expect("primeira"));
        record.id = "local-2".to_string();
        record.harness_session_id = "ses_2".to_string();
        assert!(!create_chat_session_if_absent(&connection, &record).expect("segunda"));
        let saved = get_chat_session(&connection, "dados", "notas")
            .expect("consulta")
            .expect("sessão");
        assert_eq!(saved.id, "local-1");
        assert_eq!(saved.harness_session_id, "ses_1");
    }

    #[test]
    fn chat_history_is_paginated_from_the_end() {
        let connection = open_in_memory().expect("abre banco em memória");
        let now = now_ms();
        create_chat_session(
            &connection,
            &ChatSessionRecord {
                id: "local-1".to_string(),
                harness_session_id: "ses_1".to_string(),
                root_name: "dados".to_string(),
                folder_path: String::new(),
                title: "dados".to_string(),
                created_at_ms: now,
                updated_at_ms: now,
                last_seq: 0,
                active_turn: false,
                active_turn_id: None,
            },
        )
        .expect("cria sessão");
        for index in 0..5 {
            insert_chat_message(&connection, "local-1", "user", &format!("m{index}"), now)
                .expect("mensagem");
        }

        let last_two = list_chat_messages(&connection, "local-1", None, 2).expect("duas últimas");
        assert_eq!(
            last_two
                .iter()
                .map(|message| message.content.as_str())
                .collect::<Vec<_>>(),
            vec!["m3", "m4"]
        );

        let middle = list_chat_messages(&connection, "local-1", Some(last_two[0].id), 2)
            .expect("página anterior");
        assert_eq!(
            middle
                .iter()
                .map(|message| message.content.as_str())
                .collect::<Vec<_>>(),
            vec!["m1", "m2"]
        );
    }

    #[test]
    fn migrations_are_idempotent() {
        let connection = open_in_memory().expect("abre banco em memória");
        migrate(&connection).expect("migração repetida");

        let users: i64 = connection
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .expect("conta usuários");
        assert_eq!(users, 0);
    }

    #[test]
    fn existing_trash_rows_become_ready_on_migration() {
        let connection = Connection::open_in_memory().expect("abre banco em memória");
        prepare(&connection).expect("prepara banco");
        connection
            .execute_batch(
                "INSERT INTO schema_migrations (version) VALUES (3);
                 CREATE TABLE trash_items (
                     id TEXT PRIMARY KEY,
                     root_name TEXT NOT NULL,
                     original_path TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     size_bytes INTEGER NOT NULL,
                     mode INTEGER NOT NULL,
                     deleted_at_ms INTEGER NOT NULL,
                     expires_at_ms INTEGER NOT NULL,
                     deleted_by TEXT NOT NULL
                 ) STRICT;
                 INSERT INTO trash_items
                     (id, root_name, original_path, kind, size_bytes, mode,
                      deleted_at_ms, expires_at_ms, deleted_by)
                 VALUES ('antigo', 'dados', 'nota.txt', 'file', 4, 420, 1, 2, 'admin');",
            )
            .expect("schema antigo");

        migrate(&connection).expect("migra para a versão atual");

        let ready: i64 = connection
            .query_row(
                "SELECT ready FROM trash_items WHERE id = 'antigo'",
                [],
                |row| row.get(0),
            )
            .expect("linha antiga preservada");
        assert_eq!(ready, 1, "item existente continua visível na lixeira");
    }

    #[test]
    fn users_and_sessions_tables_exist() {
        let connection = open_in_memory().expect("abre banco em memória");

        let count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'table' AND name IN ('users', 'sessions')",
                [],
                |row| row.get(0),
            )
            .expect("consulta tabelas");
        assert_eq!(count, 2);
    }

    #[test]
    fn mcp_token_roundtrip_keeps_only_the_hash() {
        let connection = open_in_memory().expect("abre banco em memória");
        let token = McpTokenRecord {
            id: "tok-1".to_string(),
            name: "agente".to_string(),
            token_hash: "hash-nao-secreto".to_string(),
            roots: vec!["dados".to_string()],
            operations: vec!["read".to_string(), "write".to_string()],
            denied_globs: vec!["**/.env".to_string()],
            max_bytes: 4096,
            rate_per_minute: 30,
            created_at_ms: 10,
            expires_at_ms: 20,
            last_used_ms: None,
            revoked_at_ms: None,
        };
        insert_mcp_token(&connection, &token).expect("insere token");

        let found = find_mcp_token_by_hash(&connection, "hash-nao-secreto")
            .expect("consulta")
            .expect("token");
        assert_eq!(found.roots, vec!["dados"]);
        assert_eq!(found.denied_globs, vec!["**/.env"]);
        assert_eq!(found.max_bytes, 4096);

        let listed = list_mcp_tokens(&connection).expect("lista");
        assert_eq!(listed.len(), 1);
        assert!(!format!("{listed:?}").contains("valor-em-claro"));

        assert!(revoke_mcp_token(&connection, "tok-1", 30).expect("revoga"));
        assert!(!revoke_mcp_token(&connection, "tok-1", 31).expect("revoga de novo"));
        assert!(
            find_mcp_token_by_hash(&connection, "hash-nao-secreto")
                .expect("consulta")
                .expect("token")
                .revoked_at_ms
                .is_some()
        );
    }

    #[test]
    fn mcp_audit_is_listed_newest_first() {
        let connection = open_in_memory().expect("abre banco em memória");
        for (id, created) in [(0, 100), (1, 200)] {
            let _ = insert_mcp_audit(
                &connection,
                &McpAuditRecord {
                    id,
                    token_id: "tok".to_string(),
                    token_name: "agente".to_string(),
                    tool: "fs_read".to_string(),
                    root_name: "dados".to_string(),
                    path: format!("arquivo-{id}.txt"),
                    size_bytes: 10,
                    result: "ok".to_string(),
                    error_code: None,
                    duration_ms: 3,
                    origin: "http".to_string(),
                    created_at_ms: created,
                },
            )
            .expect("audita");
        }

        assert_eq!(
            count_mcp_audit_since(&connection, "tok", 150).expect("conta"),
            1,
            "só a chamada dentro da janela"
        );
        let audit = list_mcp_audit(&connection, 10).expect("lista");
        assert_eq!(audit.len(), 2);
        assert_eq!(audit[0].path, "arquivo-1.txt");
    }
}
