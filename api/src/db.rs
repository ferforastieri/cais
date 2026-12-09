//! Acesso ao SQLite.
//!
//! Sessões, auditoria, lixeira e configuração usam este banco. As migrações
//! de produto entram nas issues de cada tabela; aqui fica só a fundação:
//! conexão, PRAGMAs e controle de versão do schema.

use std::path::Path;

use rusqlite::Connection;

/// Abre (ou cria) o banco no caminho informado e aplica a preparação base.
pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    prepare(&connection)?;

    Ok(connection)
}

/// Conexão em memória para testes e validações rápidas.
pub fn open_in_memory() -> rusqlite::Result<Connection> {
    let connection = Connection::open_in_memory()?;
    prepare(&connection)?;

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
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .expect("conta migrações");
        assert_eq!(migrations, 0);
    }
}
