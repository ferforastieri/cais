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
/// Teto de hashes Argon2id simultâneos por processo, inclusive por IPs distintos.
///
/// Protege a CPU de uma rajada distribuída sem bloquear a conta: a requisição
/// excedente recebe 429 e pode ser repetida em instantes.
pub const ARGON2_MAX_CONCURRENT: usize = 2;

const TOKEN_BYTES: usize = 32;
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const LOGIN_PAIR_MAX_FAILURES: usize = 5;
const LOGIN_IP_MAX_FAILURES: usize = 20;
/// Idade máxima absoluta de uma sessão, mesmo com renovação deslizante.
pub const MAX_SESSION_AGE_SECONDS: i64 = 30 * 24 * 60 * 60;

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
#[derive(Clone)]
pub struct User {
    pub id: i64,
    pub username: String,
    pub password_hash: String,
    pub role: String,
    pub created_at: i64,
}

impl std::fmt::Debug for User {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("User")
            .field("id", &self.id)
            .field("username", &self.username)
            .field("password_hash", &"[REDACTED]")
            .field("role", &self.role)
            .finish()
    }
}

/// Sessão válida com o usuário associado.
#[derive(Clone)]
pub struct Session {
    pub id: i64,
    pub user_id: i64,
    pub username: String,
    pub role: String,
    pub csrf_hash: String,
    pub created_at: i64,
    pub expires_at: i64,
    /// Presente quando a sessão veio de um token de aparelho (`Bearer`).
    pub device_id: Option<String>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Session")
            .field("id", &self.id)
            .field("user_id", &self.user_id)
            .field("username", &self.username)
            .field("role", &self.role)
            .field("csrf_hash", &"[REDACTED]")
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .field("device_id", &self.device_id)
            .finish()
    }
}

/// Tokens recém-criados. O valor em claro só existe nesta resposta.
#[derive(Clone)]
pub struct SessionTokens {
    pub token: String,
    pub csrf_token: String,
    pub expires_at: i64,
}

impl std::fmt::Debug for SessionTokens {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SessionTokens")
            .field("token", &"[REDACTED]")
            .field("csrf_token", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Conta usuários para saber se o primeiro acesso ainda está pendente.
pub fn count_users(connection: &Connection) -> rusqlite::Result<i64> {
    connection.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
}

/// Lista todos os usuários em ordem estável, sem expor hashes na API.
pub fn list_users(connection: &Connection) -> rusqlite::Result<Vec<User>> {
    let mut statement = connection.prepare(
        "SELECT id, username, password_hash, role, created_at FROM users ORDER BY created_at ASC, id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(User {
            id: row.get(0)?,
            username: row.get(1)?,
            password_hash: row.get(2)?,
            role: row.get(3)?,
            created_at: row.get(4)?,
        })
    })?;
    rows.collect()
}

/// Busca usuário pelo nome, sem diferenciar maiúsculas de minúsculas.
pub fn find_user(connection: &Connection, username: &str) -> rusqlite::Result<Option<User>> {
    connection
        .query_row(
            "SELECT id, username, password_hash, role, created_at FROM users WHERE username = ?1",
            [username],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    password_hash: row.get(2)?,
                    role: row.get(3)?,
                    created_at: row.get(4)?,
                })
            },
        )
        .optional()
}

/// Busca usuário pelo identificador numérico.
pub fn find_user_by_id(connection: &Connection, id: i64) -> rusqlite::Result<Option<User>> {
    connection
        .query_row(
            "SELECT id, username, password_hash, role, created_at FROM users WHERE id = ?1",
            [id],
            |row| {
                Ok(User {
                    id: row.get(0)?,
                    username: row.get(1)?,
                    password_hash: row.get(2)?,
                    role: row.get(3)?,
                    created_at: row.get(4)?,
                })
            },
        )
        .optional()
}

/// Cria uma conta comum. O chamador já validou nome, senha e unicidade.
pub fn insert_user(
    connection: &Connection,
    username: &str,
    password_hash: &str,
    role: &str,
    created_at: i64,
) -> rusqlite::Result<User> {
    connection.execute(
        "INSERT INTO users (username, password_hash, role, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![username, password_hash, role, created_at],
    )?;
    Ok(User {
        id: connection.last_insert_rowid(),
        username: username.to_string(),
        password_hash: password_hash.to_string(),
        role: role.to_string(),
        created_at,
    })
}

/// Troca o hash da senha. Devolve falso quando o id não existe.
pub fn update_password_hash(
    connection: &Connection,
    user_id: i64,
    password_hash: &str,
) -> rusqlite::Result<bool> {
    let changed = connection.execute(
        "UPDATE users SET password_hash = ?1 WHERE id = ?2",
        params![password_hash, user_id],
    )?;
    Ok(changed == 1)
}

/// Exclui um usuário; sessões e aparelhos caem por FK em cascata.
pub fn delete_user(connection: &Connection, user_id: i64) -> rusqlite::Result<bool> {
    let changed = connection.execute("DELETE FROM users WHERE id = ?1", [user_id])?;
    Ok(changed == 1)
}

/// Apaga sessões de cookie do usuário, opcionalmente preservando a atual.
pub fn delete_user_sessions_except(
    connection: &Connection,
    user_id: i64,
    except_session_id: Option<i64>,
) -> rusqlite::Result<usize> {
    connection.execute(
        "DELETE FROM sessions WHERE user_id = ?1 AND (?2 IS NULL OR id != ?2)",
        params![user_id, except_session_id],
    )
}

/// Só o primeiro administrador pode gerenciar pastas e usuários.
pub fn require_admin(session: &Session) -> Result<(), ApiError> {
    if session.role == "admin" {
        Ok(())
    } else {
        Err(ApiError::forbidden_path())
    }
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

/// Empurra o vencimento da sessão para `now + ttl`, desde que ela ainda exista
/// e não tenha passado da idade máxima absoluta.
///
/// É a renovação deslizante usada pelo app e pelo navegador enquanto há
/// atividade. O TTL continua sendo o tempo máximo sem renovação; a idade
/// absoluta limita quanto tempo uma sessão roubada pode ser mantida viva.
pub fn renew_session(
    connection: &Connection,
    session_id: i64,
    created_at: i64,
    now: i64,
    ttl_seconds: i64,
) -> rusqlite::Result<Option<i64>> {
    let absolute_deadline = created_at.saturating_add(MAX_SESSION_AGE_SECONDS);
    if now >= absolute_deadline {
        return Ok(None);
    }
    let expires_at = now.saturating_add(ttl_seconds).min(absolute_deadline);
    let updated = connection.execute(
        "UPDATE sessions SET expires_at = ?1 WHERE id = ?2 AND created_at = ?3",
        params![expires_at, session_id, created_at],
    )?;
    if updated != 1 {
        return Ok(None);
    }
    Ok(Some(expires_at))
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
            "SELECT s.id, s.user_id, u.username, u.role, s.csrf_hash, s.created_at, s.expires_at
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
                    created_at: row.get(5)?,
                    expires_at: row.get(6)?,
                    device_id: None,
                })
            })
            .optional()?
    };

    match session {
        Some(session)
            if session.expires_at <= now
                || now.saturating_sub(session.created_at) >= MAX_SESSION_AGE_SECONDS =>
        {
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

/// Confere se a sessão ainda existe e não expirou, apagando a linha vencida.
///
/// Usado pelo stream SSE antes de cada evento: um logout ou uma sessão vencida
/// encerram a conexão mesmo que o cookie continue no navegador.
pub fn session_is_active(
    connection: &Connection,
    session_id: i64,
    now: i64,
) -> rusqlite::Result<bool> {
    // Sessões de aparelho usam id negativo (-rowid de devices); o token Bearer
    // continua ativo enquanto o aparelho não for revogado.
    if session_id < 0 {
        let rowid = session_id.saturating_neg();
        let active: Option<i64> = connection
            .query_row(
                "SELECT 1 FROM devices WHERE rowid = ?1 AND revoked_at_ms IS NULL",
                [rowid],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(active.is_some());
    }

    let row = connection
        .query_row(
            "SELECT created_at, expires_at FROM sessions WHERE id = ?1",
            [session_id],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()?;

    match row {
        Some((created_at, expires_at))
            if expires_at > now && now.saturating_sub(created_at) < MAX_SESSION_AGE_SECONDS =>
        {
            Ok(true)
        }
        Some(_) => {
            delete_session(connection, session_id)?;
            Ok(false)
        }
        None => Ok(false),
    }
}

/// Remove sessões vencidas na inicialização.
pub fn expired_session_ids(connection: &Connection, now: i64) -> rusqlite::Result<Vec<i64>> {
    let mut statement = connection.prepare("SELECT id FROM sessions WHERE expires_at <= ?1")?;
    let rows = statement.query_map([now], |row| row.get(0))?;
    rows.collect()
}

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

/// Extrai `Authorization: Bearer <token>` quando presente.
pub fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    let (scheme, token) = raw.trim().split_once(char::is_whitespace)?;
    if !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() {
        return None;
    }
    Some(token.to_string())
}

/// Resolve um token de aparelho ativo em uma sessão autenticada.
///
/// Atualiza `last_seen_ms` no máximo uma vez por minuto. Tokens revogados
/// deixam de autenticar imediatamente.
pub fn find_device_session(
    connection: &Connection,
    token: &str,
    now_ms: i64,
) -> rusqlite::Result<Option<Session>> {
    let token_hash = hash_token(token);
    let row = connection
        .query_row(
            "SELECT -d.rowid, d.id, d.user_id, u.username, u.role, d.created_at_ms, d.last_seen_ms
             FROM devices d
             JOIN users u ON u.id = d.user_id
             WHERE d.token_hash = ?1 AND d.revoked_at_ms IS NULL",
            [token_hash],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()?;

    let Some((id, device_id, user_id, username, role, created_at_ms, last_seen_ms)) = row else {
        return Ok(None);
    };

    if now_ms.saturating_sub(last_seen_ms) >= 60_000 {
        connection.execute(
            "UPDATE devices SET last_seen_ms = ?1 WHERE id = ?2",
            params![now_ms, device_id],
        )?;
    }

    Ok(Some(Session {
        id,
        user_id,
        username,
        role,
        csrf_hash: String::new(),
        created_at: created_at_ms / 1000,
        expires_at: i64::MAX,
        device_id: Some(device_id),
    }))
}

/// Resolve a sessão de um `Authorization: Bearer` válido.
pub fn bearer_session_from_headers(
    headers: &HeaderMap,
    state: &AppState,
) -> Result<Option<Session>, ApiError> {
    let Some(token) = bearer_token(headers) else {
        return Ok(None);
    };
    let connection = state.db();
    find_device_session(&connection, &token, crate::db::now_ms()).map_err(|_| ApiError::internal())
}

/// Extrator que exige sessão válida (cookie ou token de aparelho).
pub struct AuthSession(pub Session);

impl FromRequestParts<AppState> for AuthSession {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if bearer_token(&parts.headers).is_some() {
            let session = bearer_session_from_headers(&parts.headers, state)?;
            return session.map(AuthSession).ok_or_else(ApiError::unauthorized);
        }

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

/// Limite simples em memória: 5 falhas por IP+conta e 20 por IP em 60 segundos.
#[derive(Debug, Default)]
pub struct LoginThrottle {
    failures: HashMap<String, Vec<Instant>>,
}

impl LoginThrottle {
    pub fn is_pair_blocked(&mut self, key: &str, now: Instant) -> bool {
        self.recent_count(key, now) >= LOGIN_PAIR_MAX_FAILURES
    }

    pub fn is_ip_blocked(&mut self, key: &str, now: Instant) -> bool {
        self.recent_count(key, now) >= LOGIN_IP_MAX_FAILURES
    }

    pub fn record_failure(&mut self, key: &str, now: Instant) {
        self.record(key, now);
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
    fn pair_throttle_blocks_only_that_pair_and_expires() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();
        let pair = "192.0.2.10|admin";

        for _ in 0..LOGIN_PAIR_MAX_FAILURES {
            assert!(!throttle.is_pair_blocked(pair, now));
            throttle.record_failure(pair, now);
        }

        assert!(throttle.is_pair_blocked(pair, now));
        assert!(!throttle.is_pair_blocked("192.0.2.10|outro", now));
        assert!(!throttle.is_pair_blocked("198.51.100.7|admin", now));

        throttle.clear(pair);
        assert!(!throttle.is_pair_blocked(pair, now));

        for _ in 0..LOGIN_PAIR_MAX_FAILURES {
            throttle.record_failure(pair, now);
        }
        let later = now + LOGIN_WINDOW + Duration::from_secs(1);
        assert!(!throttle.is_pair_blocked(pair, later));
    }

    #[test]
    fn ip_throttle_blocks_many_accounts_and_expires() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();
        let ip = "192.0.2.10";

        for _ in 0..LOGIN_IP_MAX_FAILURES {
            assert!(!throttle.is_ip_blocked(ip, now));
            throttle.record_failure(ip, now);
        }

        assert!(throttle.is_ip_blocked(ip, now));
        assert!(!throttle.is_ip_blocked("198.51.100.7", now));

        let later = now + LOGIN_WINDOW + Duration::from_secs(1);
        assert!(!throttle.is_ip_blocked(ip, later));
    }

    #[test]
    fn checking_unknown_keys_does_not_grow_the_map() {
        let mut throttle = LoginThrottle::default();
        let now = Instant::now();

        assert!(!throttle.is_pair_blocked("fantasma", now));
        assert!(!throttle.is_ip_blocked("fantasma", now));
        assert!(throttle.failures.is_empty());
    }

    #[test]
    fn renew_session_moves_expiry_without_changing_the_token() {
        let connection = crate::db::open_in_memory().expect("banco em memória");
        connection
            .execute(
                "INSERT INTO users (username, password_hash, role, created_at)
                 VALUES ('admin', 'hash', 'admin', 1000)",
                [],
            )
            .expect("usuário");
        let user_id = connection.last_insert_rowid();
        let tokens = create_session(&connection, user_id, 60, 1000).expect("sessão");

        let first = find_session(&connection, &tokens.token, 1001)
            .expect("busca")
            .expect("sessão viva");
        assert_eq!(first.expires_at, 1060);

        let renewed = renew_session(&connection, first.id, first.created_at, 1001, 60)
            .expect("renova")
            .expect("sessão viva");
        assert_eq!(renewed, 1061);

        let second = find_session(&connection, &tokens.token, 1060)
            .expect("busca")
            .expect("sessão renovada");
        assert_eq!(second.id, first.id);
        assert_eq!(second.expires_at, 1061);
    }

    #[test]
    fn session_has_an_absolute_maximum_age() {
        let connection = crate::db::open_in_memory().expect("banco em memória");
        connection
            .execute(
                "INSERT INTO users (username, password_hash, role, created_at)
                 VALUES ('admin', 'hash', 'admin', 1000)",
                [],
            )
            .expect("usuário");
        let user_id = connection.last_insert_rowid();
        let tokens =
            create_session(&connection, user_id, MAX_SESSION_AGE_SECONDS, 1000).expect("sessão");

        let almost = 1000 + MAX_SESSION_AGE_SECONDS - 1;
        let session = find_session(&connection, &tokens.token, almost)
            .expect("busca")
            .expect("sessão dentro da idade máxima");
        assert_eq!(session.created_at, 1000);

        let renewed = renew_session(
            &connection,
            session.id,
            session.created_at,
            almost,
            MAX_SESSION_AGE_SECONDS,
        )
        .expect("renova")
        .expect("renovação dentro da idade máxima");
        assert_eq!(renewed, 1000 + MAX_SESSION_AGE_SECONDS);

        let expired = 1000 + MAX_SESSION_AGE_SECONDS;
        assert!(
            find_session(&connection, &tokens.token, expired)
                .expect("busca")
                .is_none()
        );
        assert_eq!(
            renew_session(
                &connection,
                session.id,
                1000,
                expired,
                MAX_SESSION_AGE_SECONDS
            )
            .expect("renova"),
            None
        );
    }

    #[test]
    fn debug_redacts_password_hash_and_tokens() {
        let user = User {
            id: 1,
            username: "admin".to_string(),
            password_hash: "hash-secreto-da-senha".to_string(),
            role: "admin".to_string(),
            created_at: 1,
        };
        let user_debug = format!("{user:?}");
        assert!(!user_debug.contains("hash-secreto-da-senha"));
        assert!(user_debug.contains("[REDACTED]"));

        let session = Session {
            id: 2,
            user_id: 1,
            username: "admin".to_string(),
            role: "admin".to_string(),
            csrf_hash: "hash-csrf-secreto".to_string(),
            created_at: 100,
            expires_at: 123,
            device_id: None,
        };
        let session_debug = format!("{session:?}");
        assert!(!session_debug.contains("hash-csrf-secreto"));
        assert!(session_debug.contains("[REDACTED]"));

        let tokens = SessionTokens {
            token: "token-de-sessao-secreto".to_string(),
            csrf_token: "token-csrf-secreto".to_string(),
            expires_at: 123,
        };
        let tokens_debug = format!("{tokens:?}");
        assert!(!tokens_debug.contains("token-de-sessao-secreto"));
        assert!(!tokens_debug.contains("token-csrf-secreto"));
        assert!(tokens_debug.contains("[REDACTED]"));
    }
}
