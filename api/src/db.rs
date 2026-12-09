//! Acesso ao SQLite.
//!
//! Sessões, auditoria, lixeira e configuração usam este banco. Aqui ficam a
//! conexão, os PRAGMAs e as migrações versionadas. A issue atual cria apenas
//! usuários e sessões; tabelas de produto entram com as issues de produto.

use std::path::Path;

use rusqlite::Connection;

/// Versão atual do schema criado por este crate.
const SCHEMA_VERSION: i64 = 1;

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
        transaction.execute(
            "INSERT INTO schema_migrations (version) VALUES (?1)",
            [SCHEMA_VERSION],
        )?;
        transaction.commit()?;
    }

    Ok(())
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
