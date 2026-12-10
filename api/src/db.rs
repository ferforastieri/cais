//! Acesso ao SQLite.
//!
//! Sessões, auditoria, lixeira e configuração usam este banco. Aqui ficam a
//! conexão, os PRAGMAs e as migrações versionadas. A issue atual cria apenas
//! usuários e sessões; tabelas de produto entram com as issues de produto.

use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OptionalExtension, params};

/// Versão atual do schema criado por este crate.
#[cfg(test)]
const SCHEMA_VERSION: i64 = 2;

/// Item da lixeira persistido no SQLite. O objeto físico mora em
/// `data_dir/trash/<id>`; o banco guarda a origem e os metadados.
#[derive(Debug, Clone)]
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

/// Conexão em memória para testes e validações rápidas.
pub fn open_in_memory() -> rusqlite::Result<Connection> {
    let connection = Connection::open_in_memory()?;
    prepare(&connection)?;
    migrate(&connection)?;

    Ok(connection)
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

    Ok(())
}

const TRASH_COLUMNS: &str = "id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by";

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
    })
}

/// Insere um item da lixeira. O objeto físico já deve estar no diretório.
pub fn insert_trash(connection: &Connection, item: &TrashRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO trash_items
         (id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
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
        ],
    )?;
    Ok(())
}

/// Lista a lixeira, do mais recente para o mais antigo.
pub fn list_trash(connection: &Connection, limit: usize) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!(
        "SELECT {TRASH_COLUMNS} FROM trash_items ORDER BY deleted_at_ms DESC, id DESC LIMIT ?1"
    ))?;
    let rows = statement.query_map([limit as i64], trash_from_row)?;
    rows.collect()
}

/// Lista todos os itens para esvaziar a lixeira.
pub fn all_trash(connection: &Connection) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut statement = connection.prepare(&format!("SELECT {TRASH_COLUMNS} FROM trash_items"))?;
    let rows = statement.query_map([], trash_from_row)?;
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
         WHERE expires_at_ms <= ?1 ORDER BY expires_at_ms ASC LIMIT ?2"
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn migrations_are_idempotent() {
        let connection = open_in_memory().expect("abre banco em memória");
        migrate(&connection).expect("migração repetida");

        let users: i64 = connection
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .expect("conta usuários");
        assert_eq!(users, 0);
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
}
