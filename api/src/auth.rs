//! Senhas, sessões, tokens e proteção contra força bruta.
//!
//! As senhas usam Argon2id. Os tokens de sessão e CSRF são aleatórios e só o
//! hash SHA-256 fica no SQLite; o valor em claro existe apenas no cookie do
//! navegador. Nada aqui loga senha, token ou hash.

use std::{
    collections::HashMap,
    fmt::Write,
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use argon2::{
    Algorithm, Argon2, Params, Version,
    password_hash::{
        PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
        rand_core::{OsRng, RngCore},
    },
};
use axum::{
    extract::FromRequestParts,
    http::{HeaderMap, request::Parts},
};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};

use crate::{
    AppState,
    http::{cookies, error::ApiError},
};

/// Mínimo de caracteres para uma senha de administrador.
pub const PASSWORD_MIN_CHARS: usize = 12;
/// Máximo em bytes para não permitir corpo absurdo.
pub const PASSWORD_MAX_BYTES: usize = 256;
/// Custo de memória do Argon2id em KiB (19 MiB).
pub const ARGON2_MEMORY_KIB: u32 = 19_456;
/// Iterações do Argon2id.
pub const ARGON2_ITERATIONS: u32 = 2;
/// Paralelismo do Argon2id.
pub const ARGON2_PARALLELISM: u32 = 1;

const TOKEN_BYTES: usize = 32;
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_MAX_FAILURES: usize = 5;
const LOGIN_GLOBAL_MAX_FAILURES: usize = 20;
const GLOBAL_LOGIN_KEY: &str = "*";

/// Instante atual em segundos desde a época Unix.
pub fn now_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn argon2() -> Argon2<'static> {
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        None,
    )
    .expect("parâmetros Argon2id válidos");

    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
}

/// Gera o hash PHC de uma senha com sal aleatório.
pub fn hash_password(password: &str) -> Result<String, argon2::password_hash::Error> {
    let salt = SaltString::generate(&mut OsRng);
    Ok(argon2()
        .hash_password(password.as_bytes(), &salt)?
        .to_string())
}

/// Confere uma senha contra um hash PHC. Hash inválido nunca autentica.
pub fn verify_password(password: &str, encoded: &str) -> bool {
    match PasswordHash::new(encoded) {
        Ok(parsed) => argon2()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

/// Hash descartável para igualar o custo entre usuário existente e inexistente.
fn dummy_password_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();

    DUMMY
        .get_or_init(|| {
            hash_password("senha-inexistente-para-igualar-o-tempo-de-resposta").unwrap_or_default()
        })
        .as_str()
}

/// Valida e normaliza o nome de usuário. Não existe usuário fixo.
pub fn validate_username(raw: &str) -> Result<String, &'static str> {
    let name = raw.trim();

    if name.chars().count() < 3 || name.chars().count() > 32 {
        return Err("o usuário precisa ter entre 3 e 32 caracteres");
    }

    if !name
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-'))
    {
        return Err("o usuário só pode ter letras, números, ponto, hífen e sublinhado");
    }

    Ok(name.to_string())
}

/// Valida a senha. Comprimento mínimo, sem regra de composição artificial.
pub fn validate_password(password: &str) -> Result<(), &'static str> {
    if password.chars().count() < PASSWORD_MIN_CHARS {
        return Err("a senha precisa ter pelo menos 12 caracteres");
    }

    if password.len() > PASSWORD_MAX_BYTES {
        return Err("a senha não pode passar de 256 caracteres");
    }

    Ok(())
}

/// Token opaco de 32 bytes em hexadecimal.
pub fn random_token() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    OsRng.fill_bytes(&mut bytes);
    encode_hex(&bytes)
}

/// SHA-256 em hexadecimal, usado para guardar tokens sem o valor em claro.
pub fn hash_token(token: &str) -> String {
    let digest = Sha256::digest(token.as_bytes());
    encode_hex(digest.as_slice())
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);

    for byte in bytes {
        let _ = write!(output, "{byte:02x}");
    }

    output
}

/// Comparação em tempo constante para tokens de mesmo tamanho.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }

    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right) {
        difference |= a ^ b;
    }

    difference == 0
}

/// Usuário persistido. O hash nunca sai em resposta HTTP nem em log.
#[derive(Debug, Clone)]
pub struct User {
    pub id: i64,
    pub username: String,
    pub password_hash: String,
    pub role: String,
}

/// Sessão válida com o usuário associado.
#[derive(Debug, Clone)]
pub struct Session {
    pub id: i64,
    pub user_id: i64,
    pub username: String,
    pub role: String,
    pub csrf_hash: String,
    pub expires_at: i64,
}

/// Tokens recém-criados. O valor em claro só existe nesta resposta.
#[derive(Debug, Clone)]
pub struct SessionTokens {
    pub token: String,
    pub csrf_token: String,
    pub expires_at: i64,
}

/// Conta usuários para saber se o primeiro acesso ainda está pendente.
pub fn count_users(connection: &Connection) -> rusqlite::Result<i64> {
    connection.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
}

/// Busca usuário pelo nome, sem diferenciar maiúsculas de minúsculas.
pub fn find_user(connection: &Connection, username: &str) -> rusqlite::Result<Option<User>> {
    connection
        .query_row(
            "SELECT id, username, password_hash, role FROM users WHERE username = ?1",
            [username],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    password_hash: row.get(2)?,
                    role: row.get(3)?,
                })
            },
        )
        .optional()
}

/// Insere o primeiro administrador apenas se a tabela ainda estiver vazia.
///
/// A cláusula `WHERE NOT EXISTS` torna a criação atômica: duas requisições
/// simultâneas não criam dois administradores.
pub fn insert_first_admin(
    connection: &Connection,
    username: &str,
    password_hash: &str,
    created_at: i64,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "INSERT INTO users (username, password_hash, role, created_at)
         SELECT ?1, ?2, 'admin', ?3
         WHERE NOT EXISTS (SELECT 1 FROM users)",
        params![username, password_hash, created_at],
    )?;

    Ok(changed == 1)
}

/// Cria uma sessão e devolve os tokens em claro para os cookies.
pub fn create_session(
    connection: &Connection,
    user_id: i64,
    ttl_seconds: i64,
    created_at: i64,
) -> rusqlite::Result<SessionTokens> {
    let token = random_token();
    let csrf_token = random_token();
    let expires_at = created_at.saturating_add(ttl_seconds);

    connection.execute(
        "INSERT INTO sessions (token_hash, csrf_hash, user_id, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            hash_token(&token),
            hash_token(&csrf_token),
            user_id,
            created_at,
            expires_at
        ],
    )?;

    Ok(SessionTokens {
        token,
        csrf_token,
        expires_at,
    })
}

/// Busca sessão pelo token em claro, apagando a linha se já expirou.
pub fn find_session(
    connection: &Connection,
    token: &str,
    now: i64,
) -> rusqlite::Result<Option<Session>> {
    let token_hash = hash_token(token);

    let session = {
        let mut statement = connection.prepare(
            "SELECT s.id, s.user_id, u.username, u.role, s.csrf_hash, s.expires_at
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = ?1",
        )?;

        statement
            .query_row([token_hash], |row| {
                Ok(Session {
                    id: row.get(0)?,
                    user_id: row.get(1)?,
                    username: row.get(2)?,
                    role: row.get(3)?,
                    csrf_hash: row.get(4)?,
                    expires_at: row.get(5)?,
                })
            })
            .optional()?
    };

    match session {
        Some(session) if session.expires_at <= now => {
            connection.execute("DELETE FROM sessions WHERE id = ?1", [session.id])?;
            Ok(None)
        }
        other => Ok(other),
    }
}

/// Remove uma sessão no servidor, não apenas no cookie.
pub fn delete_session(connection: &Connection, session_id: i64) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM sessions WHERE id = ?1", [session_id])?;
    Ok(())
}

/// Remove sessões vencidas na inicialização.
pub fn delete_expired_sessions(connection: &Connection, now: i64) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM sessions WHERE expires_at <= ?1", [now])?;
    Ok(())
}

/// Atualiza o hash CSRF de uma sessão quando o cookie correspondente sumiu.
pub fn rotate_session_csrf(
    connection: &Connection,
    session_id: i64,
    csrf_hash: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "UPDATE sessions SET csrf_hash = ?1 WHERE id = ?2",
        params![csrf_hash, session_id],
    )?;
    Ok(())
}

/// Lê a sessão do cookie, se houver. Usado por rotas que aceitam visitante.
pub fn session_from_headers(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<Option<Session>, ApiError> {
    let Some(token) = cookies::session_cookie(headers) else {
        return Ok(None);
    };

    let connection = state.db();
    find_session(&connection, &token, now_seconds()).map_err(|_| ApiError::internal())
}

/// Extrator que exige sessão válida e devolve o usuário autenticado.
pub struct AuthSession(pub Session);

impl FromRequestParts<AppState> for AuthSession {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let Some(token) = cookies::session_cookie(&parts.headers) else {
            return Err(ApiError::unauthorized());
        };

        let session = {
            let connection = state.db();
            find_session(&connection, &token, now_seconds()).map_err(|_| ApiError::internal())?
        };

        session.map(AuthSession).ok_or_else(ApiError::unauthorized)
    }
}

/// Limite simples em memória: 5 falhas por usuário e 20 globais em 60 segundos.
#[derive(Debug, Default)]
pub struct LoginThrottle {
    failures: HashMap<String, Vec<Instant>>,
}

impl LoginThrottle {
    pub fn is_blocked(&mut self, key: &str, now: Instant) -> bool {
        self.recent_count(key, now) >= LOGIN_MAX_FAILURES
    }

    pub fn is_globally_blocked(&mut self, now: Instant) -> bool {
        self.recent_count(GLOBAL_LOGIN_KEY, now) >= LOGIN_GLOBAL_MAX_FAILURES
    }

    pub fn record_failure(&mut self, key: &str, now: Instant) {
        self.record(key, now);
    }

    pub fn record_global_failure(&mut self, now: Instant) {
        self.record(GLOBAL_LOGIN_KEY, now);
    }

    pub fn clear(&mut self, key: &str) {
        self.failures.remove(key);
    }

    fn recent_count(&mut self, key: &str, now: Instant) -> usize {
        match self.failures.get_mut(key) {
            Some(entries) => {
                entries.retain(|instant| now.saturating_duration_since(*instant) < LOGIN_WINDOW);
                entries.len()
            }
            None => 0,
        }
    }

    fn record(&mut self, key: &str, now: Instant) {
        self.prune(now);
        self.failures.entry(key.to_string()).or_default().push(now);
    }

    fn prune(&mut self, now: Instant) {
        self.failures.retain(|_, entries| {
            entries.retain(|instant| now.saturating_duration_since(*instant) < LOGIN_WINDOW);
            !entries.is_empty()
        });
    }
}

/// Executa a verificação de senha inclusive para usuário inexistente.
///
/// O custo do Argon2id é pago nos dois casos para não revelar, pelo tempo de
/// resposta, se o nome existe.
pub fn verify_login(password: &str, user: Option<&User>) -> bool {
    match user {
        Some(user) => verify_password(password, &user.password_hash),
        None => {
            let _ = verify_password(password, dummy_password_hash());
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_hash_is_argon2id_and_verifies() {
        let hash = hash_password("uma senha longa e válida").expect("hash");

        assert!(hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(verify_password("uma senha longa e válida", &hash));
        assert!(!verify_password("outra senha qualquer", &hash));
        assert!(!verify_password(
            "uma senha longa e válida",
            "hash-invalido"
        ));
    }

    #[test]
    fn tokens_are_random_and_stored_as_hash() {
        let first = random_token();
        let second = random_token();

        assert_eq!(first.len(), TOKEN_BYTES * 2);
        assert_ne!(first, second);
        assert_eq!(hash_token(&first).len(), 64);
        assert_ne!(hash_token(&first), first);
    }

    #[test]
    fn validates_username_and_password() {
        assert_eq!(validate_username("  admin.local ").unwrap(), "admin.local");
        assert!(validate_username("ab").is_err());
        assert!(validate_username("com espaço").is_err());
        assert!(validate_username("acentuação").is_err());

        assert!(validate_password("123456789012").is_ok());
        assert!(validate_password("curta").is_err());
    }

    #[test]
    fn throttle_blocks_after_five_failures_and_clears() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();

        for _ in 0..LOGIN_MAX_FAILURES {
            assert!(!throttle.is_blocked("admin", now));
            throttle.record_failure("admin", now);
        }

        assert!(throttle.is_blocked("admin", now));
        assert!(!throttle.is_blocked("outro", now));

        throttle.clear("admin");
        assert!(!throttle.is_blocked("admin", now));
    }

    #[test]
    fn global_throttle_covers_many_distinct_usernames() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();

        for _ in 0..LOGIN_GLOBAL_MAX_FAILURES {
            assert!(!throttle.is_globally_blocked(now));
            throttle.record_global_failure(now);
        }

        assert!(throttle.is_globally_blocked(now));
    }

    #[test]
    fn checking_unknown_keys_does_not_grow_the_map() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();

        assert!(!throttle.is_blocked("fantasma", now));
        assert!(throttle.failures.is_empty());
    }
}
