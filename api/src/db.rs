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
use serde::{Deserialize, Serialize};

use crate::config::RootConfig;

/// Versão atual do schema criado por este crate.
pub const SCHEMA_VERSION: i64 = 22;

/// Item da lixeira persistido no SQLite. O objeto físico mora em
/// `data_dir/trash/<id>` ou, quando a origem está em outra montagem, em
/// `<raiz-ou-mount>/.cais-trash/<id>`; `trash_dir` guarda o diretório físico
/// alternativo e `None` significa a lixeira central.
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
    #[serde(default)]
    pub trash_dir: Option<String>,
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

    if current < 12 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "DROP TABLE IF EXISTS chat_messages;
             DROP TABLE IF EXISTS chat_sessions;
             DROP TABLE IF EXISTS chat_settings;
             DROP TABLE IF EXISTS mcp_tokens;
             DROP TABLE IF EXISTS mcp_audit;
             DELETE FROM app_settings WHERE key IN ('agent_provider', 'chat_model');",
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (12)", [])?;
        transaction.commit()?;
    }

    if current < 13 {
        // Recria users para aceitar contas comuns além do administrador.
        // FKs de sessions/uploads/devices apontam para "users" pelo nome;
        // desligar foreign_keys fora da transação preserva linhas existentes.
        connection.pragma_update(None, "foreign_keys", "OFF")?;
        let migration = (|| -> rusqlite::Result<()> {
            let has_users: i64 = connection.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'users'",
                [],
                |row| row.get(0),
            )?;
            let transaction = connection.unchecked_transaction()?;
            if has_users > 0 {
                transaction.execute_batch(
                    "CREATE TABLE users_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
                        password_hash TEXT NOT NULL,
                        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
                        created_at INTEGER NOT NULL
                    ) STRICT;
                    INSERT INTO users_new (id, username, password_hash, role, created_at)
                        SELECT id, username, password_hash, role, created_at FROM users;
                    DROP TABLE users;
                    ALTER TABLE users_new RENAME TO users;
                    INSERT INTO schema_migrations (version) VALUES (13);",
                )?;
            } else {
                transaction.execute_batch(
                    "CREATE TABLE users (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
                        password_hash TEXT NOT NULL,
                        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
                        created_at INTEGER NOT NULL
                    ) STRICT;
                    INSERT INTO schema_migrations (version) VALUES (13);",
                )?;
            }
            transaction.commit()
        })();
        connection.pragma_update(None, "foreign_keys", "ON")?;
        migration?;
        let violations: i64 =
            connection.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })?;
        if violations > 0 {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY),
                Some(format!(
                    "{violations} violações de chave estrangeira após migração 13"
                )),
            ));
        }
    }

    if current < 14 {
        // Toda pasta permitida tem permissão máxima; o antigo modo somente
        // leitura sai também das raízes já persistidas no banco.
        let transaction = connection.unchecked_transaction()?;
        transaction.execute(
            "UPDATE app_roots SET read_only = 0 WHERE read_only <> 0",
            [],
        )?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (14)", [])?;
        transaction.commit()?;
    }

    if current < 15 {
        let transaction = connection.unchecked_transaction()?;
        let has_cross_mounts = {
            let mut statement = transaction.prepare("PRAGMA table_info(app_roots)")?;
            let columns = statement.query_map([], |row| row.get::<_, String>(1))?;
            let mut found = false;
            for column in columns {
                if column? == "cross_mounts" {
                    found = true;
                    break;
                }
            }
            found
        };
        if !has_cross_mounts {
            transaction.execute(
                "ALTER TABLE app_roots ADD COLUMN cross_mounts INTEGER NOT NULL DEFAULT 0 CHECK (cross_mounts IN (0, 1))",
                [],
            )?;
        }
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (15)", [])?;
        transaction.commit()?;
    }

    if current < 16 {
        let transaction = connection.unchecked_transaction()?;
        let has_trash_table: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'trash_items'",
            [],
            |row| row.get(0),
        )?;
        if has_trash_table > 0 {
            let has_trash_dir = {
                let mut statement = transaction.prepare("PRAGMA table_info(trash_items)")?;
                let columns = statement.query_map([], |row| row.get::<_, String>(1))?;
                let mut found = false;
                for column in columns {
                    if column? == "trash_dir" {
                        found = true;
                        break;
                    }
                }
                found
            };
            if !has_trash_dir {
                transaction.execute("ALTER TABLE trash_items ADD COLUMN trash_dir TEXT", [])?;
            }
        }
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (16)", [])?;
        transaction.commit()?;
    }

    if current < 17 {
        // Transferências novas nascem vinculadas às contas de origem e destino.
        // Linhas antigas ficam com as duas colunas nulas e continuam restritas
        // aos aparelhos originais; os recibos são por aparelho/cliente para
        // que o primeiro ACK não bloqueie os demais. A migração tolera bancos
        // antigos de teste sem share_transfers e reaplicação após remoção do
        // registro de versão (não duplica colunas, índices nem tabela).
        let transaction = connection.unchecked_transaction()?;
        let has_share_transfers: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'share_transfers'",
            [],
            |row| row.get(0),
        )?;
        if has_share_transfers > 0 {
            for (column, definition) in [
                (
                    "sender_user_id",
                    "ALTER TABLE share_transfers ADD COLUMN sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
                ),
                (
                    "target_user_id",
                    "ALTER TABLE share_transfers ADD COLUMN target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL",
                ),
            ] {
                let exists: i64 = transaction.query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('share_transfers') WHERE name = ?1",
                    [column],
                    |row| row.get(0),
                )?;
                if exists == 0 {
                    transaction.execute(definition, [])?;
                }
            }
            transaction.execute_batch(
                "CREATE INDEX IF NOT EXISTS share_transfers_sender_user
                    ON share_transfers(sender_user_id, created_at_ms DESC);
                 CREATE INDEX IF NOT EXISTS share_transfers_target_user
                    ON share_transfers(target_user_id, created_at_ms DESC);

                 CREATE TABLE IF NOT EXISTS share_transfer_receipts (
                    transfer_id TEXT NOT NULL REFERENCES share_transfers(id) ON DELETE CASCADE,
                    device_key TEXT NOT NULL,
                    received_at_ms INTEGER NOT NULL,
                    PRIMARY KEY (transfer_id, device_key)
                 ) STRICT;

                 CREATE INDEX IF NOT EXISTS share_transfer_receipts_device
                    ON share_transfer_receipts(device_key, received_at_ms DESC);",
            )?;
        }
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (17)", [])?;
        transaction.commit()?;
    }
    if current < 18 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(include_str!("photos.sql"))?;
        transaction.execute("INSERT INTO schema_migrations (version) VALUES (18)", [])?;
        transaction.commit()?;
    }

    if current < 19 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS photo_control(source TEXT PRIMARY KEY, remote TEXT, finalized INTEGER DEFAULT 0, ready INTEGER DEFAULT 0) STRICT;
        CREATE TABLE IF NOT EXISTS photo_review(photo INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE, approved INTEGER DEFAULT 0) STRICT;
        CREATE TABLE IF NOT EXISTS photo_hash(photo INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE, digest TEXT NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS photo_digest ON photo_hash(digest);
        CREATE INDEX IF NOT EXISTS source_visibility ON photos(source,visible);
        CREATE INDEX IF NOT EXISTS photo_size ON photos(owner,CAST(json_extract('[\"' || replace(stamp,':','\",\"') || '\"]','$[2]') AS INTEGER),id) WHERE visible=1;
        INSERT INTO schema_migrations(version) VALUES(19);")?;
        tx.commit()?;
    }
    if current < 20 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS photo_volumes(path TEXT PRIMARY KEY, device INTEGER NOT NULL, inode INTEGER NOT NULL, owner INTEGER NOT NULL, UNIQUE(device,inode)) STRICT;
        CREATE INDEX IF NOT EXISTS photo_identity ON photos(owner,source,stamp);
        INSERT INTO schema_migrations(version) VALUES(20);")?;
        tx.commit()?;
    }

    if current < 21 {
        let tx = connection.unchecked_transaction()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('photos') WHERE name='archived')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute_batch("ALTER TABLE photos ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1));")?;
        }
        tx.execute_batch("CREATE INDEX IF NOT EXISTS photos_unarchived ON photos(owner,taken DESC,id DESC) WHERE visible=1 AND archived=0;
        INSERT INTO schema_migrations(version) VALUES(21);")?;
        tx.commit()?;
    }
    if current < 22 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch(
            "CREATE TABLE file_grants(
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          root TEXT NOT NULL,path TEXT NOT NULL,name TEXT NOT NULL UNIQUE,
          base TEXT NOT NULL,identity TEXT NOT NULL,PRIMARY KEY(user_id,root,path)
        ) STRICT;
        CREATE TABLE upload_cleanup(
          id TEXT PRIMARY KEY, temp TEXT NOT NULL, due INTEGER NOT NULL,
          base TEXT, identity TEXT
        ) STRICT;
        CREATE INDEX upload_cleanup_due ON upload_cleanup(due);
        CREATE INDEX upload_cleanup_temp ON upload_cleanup(temp);
        INSERT INTO upload_cleanup(id,temp,due) SELECT id,temp_path,expires_at_ms FROM uploads;
        CREATE TRIGGER track_upload AFTER INSERT ON uploads BEGIN
          INSERT INTO upload_cleanup(id,temp,due) VALUES(NEW.id,NEW.temp_path,NEW.expires_at_ms);
        END;
        CREATE TRIGGER renew_upload AFTER UPDATE OF expires_at_ms ON uploads BEGIN
          UPDATE upload_cleanup SET due=NEW.expires_at_ms WHERE id=NEW.id;
        END;
        CREATE TRIGGER forget_upload AFTER DELETE ON uploads
        WHEN EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id) BEGIN
          DELETE FROM upload_cleanup WHERE id=OLD.id;
        END;
        INSERT INTO schema_migrations(version) VALUES(22);",
        )?;
        tx.commit()?;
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
    let mut normalized = defaults.to_vec();
    for root in &mut normalized {
        root.read_only = false;
    }
    let defaults = normalized.as_slice();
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
                "INSERT INTO app_roots (name, path, read_only, cross_mounts, position)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    root.name,
                    root.path.to_string_lossy(),
                    i64::from(root.read_only),
                    i64::from(root.cross_mounts),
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
                && root.cross_mounts == candidate.cross_mounts
        });
        if unchanged {
            continue;
        }
        if let Some(existing) = current.iter_mut().find(|root| root.name == candidate.name) {
            existing.path = candidate.path.clone();
            existing.read_only = false;
            existing.cross_mounts = candidate.cross_mounts;
        } else {
            current.push(candidate.clone());
        }
    }
    save_roots(connection, &current)
}

/// Lê as raízes persistidas, na ordem em que foram configuradas.
pub fn load_roots(connection: &Connection) -> rusqlite::Result<Vec<RootConfig>> {
    let mut statement = connection.prepare(
        "SELECT name, path, cross_mounts FROM app_roots ORDER BY position ASC, name ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(RootConfig {
            name: row.get(0)?,
            path: std::path::PathBuf::from(row.get::<_, String>(1)?),
            read_only: false,
            cross_mounts: row.get::<_, i64>(2)? != 0,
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
            "INSERT INTO app_roots (name, path, read_only, cross_mounts, position)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                root.name,
                root.path.to_string_lossy(),
                0,
                i64::from(root.cross_mounts),
                position as i64,
            ],
        )?;
    }
    transaction.execute("DELETE FROM file_grants WHERE NOT EXISTS(SELECT 1 FROM app_roots WHERE name=file_grants.root AND path=file_grants.base)",[])?;
    transaction.execute(
        "INSERT INTO app_settings (key, value) VALUES ('roots_initialized', '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'",
        [],
    )?;
    transaction.commit()?;
    Ok(())
}

const TRASH_COLUMNS: &str = "id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by, ready, trash_dir";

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
        trash_dir: row.get(10)?,
    })
}

/// Insere um item da lixeira. Com `ready = false`, a linha é apenas a reserva
/// transacional: o objeto ainda não existe e a origem não pode ser removida.
pub fn insert_trash(connection: &Connection, item: &TrashRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO trash_items
         (id, root_name, original_path, kind, size_bytes, mode, deleted_at_ms, expires_at_ms, deleted_by, ready, trash_dir)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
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
            item.trash_dir,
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
    roots: &str,
) -> rusqlite::Result<Vec<TrashRecord>> {
    let mut stmt=connection.prepare(&format!("SELECT {TRASH_COLUMNS} FROM trash_items WHERE ready=1 AND root_name IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR (deleted_at_ms,id)<(?2,?3)) ORDER BY deleted_at_ms DESC,id DESC LIMIT ?4"))?;
    stmt.query_map(
        params![
            roots,
            cursor.map(|v| v.0),
            cursor.map(|v| v.1),
            limit as i64
        ],
        trash_from_row,
    )?
    .collect()
}

/// Diretórios alternativos de lixeira já registrados no banco.
pub fn trash_dirs(connection: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection.prepare(
        "SELECT DISTINCT trash_dir FROM trash_items
         WHERE trash_dir IS NOT NULL AND trash_dir <> '' ORDER BY trash_dir ASC",
    )?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    rows.collect()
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
            "SELECT 1 FROM upload_cleanup WHERE temp = ?1 OR id = ?2 LIMIT 1",
            params![
                temp_path,
                std::path::Path::new(temp_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .and_then(|n| n.strip_prefix(crate::operations::RESERVED_UPLOAD_PREFIX))
            ],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub struct PendingUpload {
    pub id: String,
    pub temp: std::path::PathBuf,
    pub base: Option<std::path::PathBuf>,
    pub identity: Option<String>,
    pub legacy_root: Option<String>,
    pub target: Option<String>,
}

pub fn expired_uploads(connection: &Connection, now: i64) -> rusqlite::Result<Vec<PendingUpload>> {
    let mut stmt = connection.prepare(
        "SELECT c.id,c.temp,c.base,c.identity,u.root_name,u.target_path
 FROM upload_cleanup c LEFT JOIN uploads u ON u.id=c.id
 WHERE c.due<=? AND COALESCE(u.lock_expires_at_ms,0)<=? ORDER BY c.due LIMIT 500",
    )?;
    stmt.query_map([now, now], |r| {
        Ok(PendingUpload {
            id: r.get(0)?,
            temp: r.get::<_, String>(1)?.into(),
            base: r.get::<_, Option<String>>(2)?.map(Into::into),
            identity: r.get(3)?,
            legacy_root: r.get(4)?,
            target: r.get(5)?,
        })
    })?
    .collect()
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
    fn migration_14_clears_legacy_read_only_roots() {
        let connection = open_in_memory().expect("abre banco em memória");
        connection
            .execute(
                "INSERT INTO app_roots (name, path, read_only, position)
                 VALUES ('legado', '/srv/legado', 1, 99)",
                [],
            )
            .expect("raiz somente leitura legada");
        connection
            .execute_batch("DROP TABLE file_grants; DROP TRIGGER track_upload; DROP TRIGGER renew_upload; DROP TRIGGER forget_upload; DROP TABLE upload_cleanup;")
            .expect("remove concessões");
        connection
            .execute("DELETE FROM schema_migrations WHERE version >= 14", [])
            .expect("remove migrações 14 a 16");
        migrate(&connection).expect("reaplica migrações 14 a 16");
        let read_only: i64 = connection
            .query_row(
                "SELECT read_only FROM app_roots WHERE name = 'legado'",
                [],
                |row| row.get(0),
            )
            .expect("consulta");
        assert_eq!(read_only, 0);
        let roots = load_roots(&connection).expect("raízes");
        assert!(!roots[0].read_only);
        assert!(!roots[0].cross_mounts, "cross_mounts deve nascer desligado");
    }

    #[test]
    fn roots_roundtrip_cross_mounts() {
        let connection = open_in_memory().expect("abre banco em memória");
        save_roots(
            &connection,
            &[RootConfig {
                name: "proxmox".to_string(),
                path: std::path::PathBuf::from("/host/proxmox"),
                read_only: false,
                cross_mounts: true,
            }],
        )
        .expect("salva raiz");
        let roots = load_roots(&connection).expect("lê raízes");
        assert_eq!(roots.len(), 1);
        assert!(roots[0].cross_mounts, "cross_mounts precisa persistir");
        assert!(!roots[0].read_only);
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
    fn migrations_are_idempotent() {
        let connection = open_in_memory().expect("abre banco em memória");
        migrate(&connection).expect("migração repetida");

        let users: i64 = connection
            .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
            .expect("conta usuários");
        assert_eq!(users, 0);
    }

    #[test]
    fn migration_17_preserves_legacy_transfers_and_adds_receipts() {
        let connection = Connection::open_in_memory().expect("banco em memória");
        prepare(&connection).expect("pragma e migrações");
        connection
            .execute_batch(
                "CREATE TABLE users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
                    created_at INTEGER NOT NULL
                ) STRICT;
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
                INSERT INTO schema_migrations (version) VALUES (16);
                INSERT INTO users (id, username, password_hash, created_at)
                    VALUES (1, 'maria', 'hash', 1);
                INSERT INTO share_transfers
                    (id, sender_device_id, sender_name, target_device_id, target_name,
                     file_name, mime_type, total_size, offset, status,
                     created_at_ms, updated_at_ms, expires_at_ms)
                    VALUES ('legado-1', 'aparelho-a', 'admin', 'aparelho-b', 'maria',
                            'antigo.txt', 'text/plain', 3, 3, 'ready', 10, 10, 9999999999999);",
            )
            .expect("schema v16 com transferência legada");

        connection.execute_batch("CREATE TABLE uploads(id TEXT PRIMARY KEY,temp_path TEXT,expires_at_ms INTEGER,user_id INTEGER);").unwrap();
        migrate(&connection).expect("aplica migração 17");
        let (sender_user, target_user, sender_device, target_device): (
            Option<i64>,
            Option<i64>,
            String,
            String,
        ) = connection
            .query_row(
                "SELECT sender_user_id, target_user_id, sender_device_id, target_device_id
                 FROM share_transfers WHERE id = 'legado-1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("linha legada preservada");
        assert_eq!(sender_user, None);
        assert_eq!(target_user, None);
        assert_eq!(sender_device, "aparelho-a");
        assert_eq!(target_device, "aparelho-b");

        connection
            .execute(
                "INSERT INTO share_transfer_receipts (transfer_id, device_key, received_at_ms)
                 VALUES ('legado-1', 'aparelho-b', 20)",
                [],
            )
            .expect("recibo");
        connection
            .execute("DELETE FROM share_transfers WHERE id = 'legado-1'", [])
            .expect("remove transferência");
        let receipts: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM share_transfer_receipts WHERE transfer_id = 'legado-1'",
                [],
                |row| row.get(0),
            )
            .expect("conta recibos");
        assert_eq!(receipts, 0, "recibos somem em cascata");
        let violations: i64 = connection
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })
            .expect("checa FKs");
        assert_eq!(violations, 0);
        migrate(&connection).expect("migração 17 idempotente");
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

        connection.execute_batch("CREATE TABLE uploads(id TEXT PRIMARY KEY,temp_path TEXT,expires_at_ms INTEGER,user_id INTEGER);").unwrap();
        migrate(&connection).expect("migra para a versão atual");

        let ready: i64 = connection
            .query_row(
                "SELECT ready FROM trash_items WHERE id = 'antigo'",
                [],
                |row| row.get(0),
            )
            .expect("linha antiga preservada");
        assert_eq!(ready, 1, "item existente continua visível na lixeira");
        let legacy_trash_dir: Option<String> = connection
            .query_row(
                "SELECT trash_dir FROM trash_items WHERE id = 'antigo'",
                [],
                |row| row.get(0),
            )
            .expect("coluna trash_dir adicionada");
        assert_eq!(
            legacy_trash_dir, None,
            "item antigo precisa continuar apontando para a lixeira central"
        );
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
    fn migration_12_drops_removed_ai_data_and_keeps_file_data() {
        let connection = Connection::open_in_memory().expect("abre banco em memória");
        prepare(&connection).expect("prepara banco");
        connection
            .execute_batch(
                "INSERT INTO schema_migrations (version) VALUES (11);
                 CREATE TABLE users (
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
                 CREATE TABLE devices (
                     id TEXT PRIMARY KEY,
                     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                     name TEXT NOT NULL,
                     platform TEXT NOT NULL
                 ) STRICT;
                 CREATE TABLE app_roots (
                     name TEXT PRIMARY KEY,
                     path TEXT NOT NULL UNIQUE,
                     read_only INTEGER NOT NULL DEFAULT 0,
                     position INTEGER NOT NULL
                 );
                 CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE chat_settings (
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
                     active_turn INTEGER NOT NULL DEFAULT 0,
                     active_turn_id TEXT
                 ) STRICT;
                 CREATE TABLE chat_messages (
                     id INTEGER PRIMARY KEY AUTOINCREMENT,
                     session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
                     role TEXT NOT NULL,
                     content TEXT NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     attachments TEXT
                 ) STRICT;
                 CREATE TABLE mcp_tokens (
                     id TEXT PRIMARY KEY,
                     name TEXT NOT NULL,
                     token_hash TEXT NOT NULL UNIQUE
                 ) STRICT;
                 CREATE TABLE mcp_audit (
                     id INTEGER PRIMARY KEY AUTOINCREMENT,
                     token_id TEXT NOT NULL,
                     token_name TEXT NOT NULL,
                     tool TEXT NOT NULL
                 ) STRICT;
                 INSERT INTO users (id, username, password_hash, role, created_at)
                     VALUES (1, 'admin', 'hash-admin', 'admin', 1);
                 INSERT INTO sessions (token_hash, csrf_hash, user_id, created_at, expires_at)
                     VALUES ('token', 'csrf', 1, 1, 2);
                 INSERT INTO devices (id, user_id, name, platform)
                     VALUES ('device-1', 1, 'Celular', 'android');
                 INSERT INTO app_roots (name, path, read_only, position)
                     VALUES ('dados', '/srv/dados', 0, 0);
                 INSERT INTO app_settings (key, value) VALUES
                     ('roots_initialized', '1'),
                     ('chat_model', '{\"id\":\"modelo\"}'),
                     ('agent_provider', 'openai');
                 INSERT INTO chat_settings (id, harness_url, last_error, updated_at_ms)
                     VALUES (1, 'http://127.0.0.1:4096', NULL, 10);
                 INSERT INTO chat_sessions
                     (id, harness_session_id, root_name, folder_path, title, created_at_ms, updated_at_ms)
                     VALUES ('local-1', 'ses_1', 'dados', '', 'dados', 10, 10);
                 INSERT INTO chat_messages (session_id, role, content, created_at_ms)
                     VALUES ('local-1', 'user', 'oi', 11);
                 INSERT INTO mcp_tokens (id, name, token_hash)
                     VALUES ('tok-1', 'agente', 'hash');
                 INSERT INTO mcp_audit (token_id, token_name, tool)
                     VALUES ('tok-1', 'agente', 'fs_read');",
            )
            .expect("schema v11 com dados");

        connection.execute_batch("CREATE TABLE uploads(id TEXT PRIMARY KEY,temp_path TEXT,expires_at_ms INTEGER,user_id INTEGER);").unwrap();
        migrate(&connection).expect("migra para versão atual");

        let version: i64 = connection
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .expect("versão");
        assert_eq!(version, SCHEMA_VERSION);
        let removed_tables: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN
                 ('chat_settings', 'chat_sessions', 'chat_messages', 'mcp_tokens', 'mcp_audit')",
                [],
                |row| row.get(0),
            )
            .expect("conta tabelas removidas");
        assert_eq!(removed_tables, 0);
        let keys: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM app_settings WHERE key IN ('chat_model', 'agent_provider')",
                [],
                |row| row.get(0),
            )
            .expect("chaves removidas");
        assert_eq!(keys, 0);
        let root: String = connection
            .query_row(
                "SELECT path FROM app_roots WHERE name = 'dados'",
                [],
                |row| row.get(0),
            )
            .expect("raiz preservada");
        assert_eq!(root, "/srv/dados");
        let user: String = connection
            .query_row("SELECT username FROM users WHERE id = 1", [], |row| {
                row.get(0)
            })
            .expect("usuário preservado");
        assert_eq!(user, "admin");
        let initialized: String = connection
            .query_row(
                "SELECT value FROM app_settings WHERE key = 'roots_initialized'",
                [],
                |row| row.get(0),
            )
            .expect("configuração preservada");
        assert_eq!(initialized, "1");
        connection
            .execute(
                "INSERT INTO users (username, password_hash, role, created_at)
                 VALUES ('maria', 'hash', 'user', 2)",
                [],
            )
            .expect("migração aceita conta comum");
        let linked: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM devices WHERE id = 'device-1'",
                [],
                |row| row.get(0),
            )
            .expect("aparelho preservado");
        assert_eq!(linked, 1);
    }
}
