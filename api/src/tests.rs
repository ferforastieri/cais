use std::{
    collections::HashMap,
    fs,
    net::SocketAddr,
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, Request, StatusCode, header},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::tempdir;
use tower::ServiceExt;

use crate::{
    AppState, agent, auth,
    config::{Config, CookieSecure, RootConfig},
    db, mcp, operations, router, share, update,
};

const PASSWORD: &str = "senha-de-teste-1234";
const DEFAULT_PEER: &str = "127.0.0.1:40000";

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

struct RawReply {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

async fn send(
    state: &AppState,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> Reply {
    send_from(state, method, uri, headers, body, DEFAULT_PEER).await
}

async fn send_from(
    state: &AppState,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
    peer: &str,
) -> Reply {
    let mut builder = Request::builder().method(method).uri(uri);

    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }

    let body = match body {
        Some(value) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        None => Body::empty(),
    };

    let mut request = builder.body(body).expect("request válida");
    let peer: SocketAddr = peer.parse().expect("peer válido");
    request.extensions_mut().insert(ConnectInfo(peer));

    let response = router(state.clone())
        .oneshot(request)
        .await
        .expect("resposta do roteador");

    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("corpo da resposta")
        .to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };

    Reply {
        status,
        headers,
        body,
    }
}

async fn send_raw(
    state: &AppState,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> RawReply {
    let mut builder = Request::builder().method(method).uri(uri);

    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }

    let request = builder
        .body(body.map(Body::from).unwrap_or_else(Body::empty))
        .expect("request válida");
    let mut request = request;
    request.extensions_mut().insert(ConnectInfo(
        DEFAULT_PEER.parse::<SocketAddr>().expect("peer"),
    ));

    let response = router(state.clone())
        .oneshot(request)
        .await
        .expect("resposta do roteador");
    let status = response.status();
    let headers = response.headers().clone();
    let body = response
        .into_body()
        .collect()
        .await
        .expect("corpo da resposta")
        .to_bytes()
        .to_vec();

    RawReply {
        status,
        headers,
        body,
    }
}

fn sha256_tag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hash = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(hash, "{byte:02x}");
    }

    format!("sha256:{hash}")
}

fn set_cookies(headers: &HeaderMap) -> HashMap<String, String> {
    headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|raw| {
            let pair = raw.split(';').next()?;
            let (name, value) = pair.split_once('=')?;
            Some((name.to_string(), value.to_string()))
        })
        .collect()
}

fn cookies_to_header(cookies: &HashMap<String, String>) -> String {
    cookies
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn csrf_cookie(cookies: &HashMap<String, String>) -> String {
    cookies
        .get(crate::http::cookies::CSRF_COOKIE)
        .expect("cookie CSRF presente")
        .clone()
}

#[cfg(target_os = "linux")]
fn set_xattr(path: &Path, name: &str, value: &[u8]) {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let path = CString::new(path.as_os_str().as_bytes()).expect("caminho sem nulo");
    let name = CString::new(name).expect("nome sem nulo");
    let result = unsafe {
        libc::setxattr(
            path.as_ptr(),
            name.as_ptr(),
            value.as_ptr().cast(),
            value.len(),
            0,
        )
    };

    assert_eq!(
        result,
        0,
        "setxattr falhou: {}",
        std::io::Error::last_os_error()
    );
}

#[cfg(target_os = "linux")]
fn get_xattr(path: &Path, name: &str) -> Option<Vec<u8>> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};

    let path = CString::new(path.as_os_str().as_bytes()).expect("caminho sem nulo");
    let name = CString::new(name).expect("nome sem nulo");
    let size = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), std::ptr::null_mut(), 0) };
    if size < 0 {
        return None;
    }

    let mut value = vec![0u8; usize::try_from(size).expect("tamanho")];
    if size > 0 {
        let read = unsafe {
            libc::getxattr(
                path.as_ptr(),
                name.as_ptr(),
                value.as_mut_ptr().cast(),
                value.len(),
            )
        };
        if read < 0 {
            return None;
        }
        value.truncate(usize::try_from(read).expect("tamanho lido"));
    }

    Some(value)
}

#[cfg(target_os = "linux")]
fn set_named_acl(path: &Path) {
    let mut acl = Vec::new();
    acl.extend_from_slice(&2u32.to_le_bytes());
    for (tag, permissions, id) in [
        (1u16, 6u16, u32::MAX),
        (2, 4, 65534),
        (4, 4, u32::MAX),
        (0x10, 4, u32::MAX),
        (0x20, 0, u32::MAX),
    ] {
        acl.extend_from_slice(&tag.to_le_bytes());
        acl.extend_from_slice(&permissions.to_le_bytes());
        acl.extend_from_slice(&id.to_le_bytes());
    }

    set_xattr(path, "system.posix_acl_access", &acl);
}

async fn anonymous_csrf(state: &AppState) -> (String, HashMap<String, String>) {
    let reply = send(state, "GET", "/api/auth/csrf", &[], None).await;
    assert_eq!(reply.status, StatusCode::OK);

    let token = reply.body["csrf_token"]
        .as_str()
        .expect("token CSRF no JSON")
        .to_string();
    let cookies = set_cookies(&reply.headers);

    assert_eq!(cookies.get(crate::http::cookies::CSRF_COOKIE), Some(&token));

    (token, cookies)
}

async fn setup_admin(state: &AppState) -> HashMap<String, String> {
    let (token, anonymous) = anonymous_csrf(state).await;
    let cookie_header = cookies_to_header(&anonymous);

    let reply = send(
        state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({
            "username": "admin",
            "password": PASSWORD,
        })),
    )
    .await;

    assert_eq!(reply.status, StatusCode::CREATED, "{:?}", reply.body);
    set_cookies(&reply.headers)
}

async fn login(state: &AppState, username: &str, password: &str) -> Reply {
    login_from(state, username, password, DEFAULT_PEER).await
}

async fn login_from(state: &AppState, username: &str, password: &str, peer: &str) -> Reply {
    let (token, anonymous) = anonymous_csrf(state).await;
    let cookie_header = cookies_to_header(&anonymous);

    send_from(
        state,
        "POST",
        "/api/auth/login",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({
            "username": username,
            "password": password,
        })),
        peer,
    )
    .await
}

async fn login_via_proxy(
    state: &AppState,
    username: &str,
    password: &str,
    peer: &str,
    forwarded_for: &str,
) -> Reply {
    login_via_proxy_lines(state, username, password, peer, &[forwarded_for]).await
}

async fn login_via_proxy_lines(
    state: &AppState,
    username: &str,
    password: &str,
    peer: &str,
    forwarded_for: &[&str],
) -> Reply {
    let (token, anonymous) = anonymous_csrf(state).await;
    let cookie_header = cookies_to_header(&anonymous);
    let mut headers = vec![
        ("cookie", cookie_header.as_str()),
        ("x-csrf-token", token.as_str()),
    ];

    for value in forwarded_for {
        headers.push(("x-forwarded-for", value));
    }

    send_from(
        state,
        "POST",
        "/api/auth/login",
        &headers,
        Some(json!({
            "username": username,
            "password": password,
        })),
        peer,
    )
    .await
}

async fn logout(state: &AppState, cookies: &HashMap<String, String>) {
    let cookie_header = cookies_to_header(cookies);
    let csrf = csrf_cookie(cookies);

    let reply = send(
        state,
        "POST",
        "/api/auth/logout",
        &[("cookie", &cookie_header), ("x-csrf-token", &csrf)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::NO_CONTENT);
}

fn test_state() -> AppState {
    let config = Config {
        cookie_secure: CookieSecure::Never,
        ..Config::default()
    };

    AppState::new(config, db::open_in_memory().expect("banco em memória"))
}

fn state_with_root(path: &Path, read_only: bool) -> AppState {
    state_with_root_limit(path, read_only, 5 * 1024 * 1024)
}

fn state_with_root_limit(path: &Path, read_only: bool, max_text_file_bytes: u64) -> AppState {
    let config = Config {
        cookie_secure: CookieSecure::Never,
        max_text_file_bytes,
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(path).expect("raiz canônica"),
            read_only,
        }],
        ..Config::default()
    };

    AppState::new(config, db::open_in_memory().expect("banco em memória"))
}

#[tokio::test]
async fn first_setup_creates_admin_and_hashes_secrets() {
    let state = test_state();

    let status = send(&state, "GET", "/api/setup/status", &[], None).await;
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(status.body["needs_setup"], true);

    let cookies = setup_admin(&state).await;
    let session_token = cookies
        .get(crate::http::cookies::SESSION_COOKIE)
        .expect("cookie de sessão")
        .clone();
    let cookie_header = cookies_to_header(&cookies);

    let session = send(
        &state,
        "GET",
        "/api/auth/session",
        &[("cookie", &cookie_header)],
        None,
    )
    .await;
    assert_eq!(session.status, StatusCode::OK);
    assert_eq!(session.body["authenticated"], true);
    assert_eq!(session.body["user"]["username"], "admin");
    assert_eq!(session.body["user"]["role"], "admin");

    {
        let connection = state.db();
        let (username, password_hash): (String, String) = connection
            .query_row("SELECT username, password_hash FROM users", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("usuário criado");
        assert_eq!(username, "admin");
        assert!(password_hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(!password_hash.contains(PASSWORD));

        let token_hash: String = connection
            .query_row("SELECT token_hash FROM sessions", [], |row| row.get(0))
            .expect("sessão criada");
        assert_ne!(token_hash, session_token);
        assert_eq!(token_hash, auth::hash_token(&session_token));
    }

    let status = send(&state, "GET", "/api/setup/status", &[], None).await;
    assert_eq!(status.body["needs_setup"], false);

    let (token, anonymous) = anonymous_csrf(&state).await;
    let cookie_header = cookies_to_header(&anonymous);
    let second = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({
            "username": "outro",
            "password": "outra-senha-longa-123",
        })),
    )
    .await;
    assert_eq!(second.status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn login_logout_and_invalid_credentials() {
    let state = test_state();
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let old_cookie_header = cookies_to_header(&cookies);
    let expired = send(
        &state,
        "GET",
        "/api/auth/session",
        &[("cookie", &old_cookie_header)],
        None,
    )
    .await;
    assert_eq!(expired.status, StatusCode::UNAUTHORIZED);

    let wrong = login(&state, "admin", "senha-errada-1234").await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong.body["code"], "credenciais_invalidas");

    let unknown = login(&state, "ninguem", PASSWORD).await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
    assert_eq!(unknown.body["code"], "credenciais_invalidas");

    let reply = login(&state, "ADMIN", PASSWORD).await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    let cookies = set_cookies(&reply.headers);
    let cookie_header = cookies_to_header(&cookies);

    let session = send(
        &state,
        "GET",
        "/api/auth/session",
        &[("cookie", &cookie_header)],
        None,
    )
    .await;
    assert_eq!(session.status, StatusCode::OK);
    assert_eq!(session.body["user"]["username"], "admin");
}

#[tokio::test]
async fn authenticated_renew_extends_session_expiry() {
    let state = test_state();
    let cookies = setup_admin(&state).await;
    let cookie_header = cookies_to_header(&cookies);
    let token = cookies
        .get(crate::http::cookies::SESSION_COOKIE)
        .expect("cookie de sessão")
        .clone();
    let csrf = cookies
        .get(crate::http::cookies::CSRF_COOKIE)
        .expect("cookie CSRF")
        .clone();

    let before: i64 = state
        .db()
        .query_row(
            "SELECT expires_at FROM sessions WHERE token_hash = ?1",
            [auth::hash_token(&token)],
            |row| row.get(0),
        )
        .expect("vencimento antes");

    tokio::time::sleep(std::time::Duration::from_secs(1)).await;

    let renewed = send(
        &state,
        "POST",
        "/api/auth/renew",
        &[("cookie", &cookie_header), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(renewed.status, StatusCode::OK, "{:?}", renewed.body);
    assert_eq!(renewed.body["authenticated"], true);

    let set_cookies: Vec<&str> = renewed
        .headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    assert!(
        set_cookies.iter().any(|cookie| {
            cookie.contains(&format!("{}={token}", crate::http::cookies::SESSION_COOKIE))
                && cookie.contains("Max-Age=")
        }),
        "renew deveria reemitir o cookie de sessão: {set_cookies:?}"
    );
    assert!(
        set_cookies.iter().any(|cookie| {
            cookie.contains(&format!("{}={csrf}", crate::http::cookies::CSRF_COOKIE))
                && cookie.contains("Max-Age=")
        }),
        "renew deveria reemitir o cookie CSRF: {set_cookies:?}"
    );

    let after: i64 = state
        .db()
        .query_row(
            "SELECT expires_at FROM sessions WHERE token_hash = ?1",
            [auth::hash_token(&token)],
            |row| row.get(0),
        )
        .expect("vencimento depois");
    assert!(after > before, "sessão deveria ter sido renovada");
}

#[tokio::test]
async fn expired_session_is_rejected_and_removed() {
    let state = test_state();
    setup_admin(&state).await;

    let token = "token-de-sessao-expirada";
    let now = auth::now_seconds();

    {
        let connection = state.db();
        let user_id: i64 = connection
            .query_row("SELECT id FROM users LIMIT 1", [], |row| row.get(0))
            .expect("usuário");
        connection
            .execute(
                "INSERT INTO sessions (token_hash, csrf_hash, user_id, created_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    auth::hash_token(token),
                    auth::hash_token("csrf-expirado"),
                    user_id,
                    now - 100,
                    now - 1
                ],
            )
            .expect("sessão expirada");
    }

    let reply = send(
        &state,
        "GET",
        "/api/auth/session",
        &[("cookie", &format!("cais_session={token}"))],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::UNAUTHORIZED);

    let remaining: i64 = state
        .db()
        .query_row(
            "SELECT COUNT(*) FROM sessions WHERE token_hash = ?1",
            [auth::hash_token(token)],
            |row| row.get(0),
        )
        .expect("consulta sessões");
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn csrf_is_required_on_mutations() {
    let state = test_state();
    let (token, anonymous) = anonymous_csrf(&state).await;
    let cookie_header = cookies_to_header(&anonymous);

    let missing_header = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header)],
        Some(json!({"username": "admin", "password": PASSWORD})),
    )
    .await;
    assert_eq!(missing_header.status, StatusCode::FORBIDDEN);
    assert_eq!(
        missing_header
            .headers
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );

    let missing_cookie = send(
        &state,
        "POST",
        "/api/setup",
        &[("x-csrf-token", &token)],
        Some(json!({"username": "admin", "password": PASSWORD})),
    )
    .await;
    assert_eq!(missing_cookie.status, StatusCode::FORBIDDEN);

    let mismatch = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", "token-errado")],
        Some(json!({"username": "admin", "password": PASSWORD})),
    )
    .await;
    assert_eq!(mismatch.status, StatusCode::FORBIDDEN);

    let created = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({"username": "admin", "password": PASSWORD})),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED);

    let cookies = set_cookies(&created.headers);
    let cookie_header = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let no_csrf = send(
        &state,
        "POST",
        "/api/auth/logout",
        &[("cookie", &cookie_header)],
        None,
    )
    .await;
    assert_eq!(no_csrf.status, StatusCode::FORBIDDEN);

    let wrong_csrf = send(
        &state,
        "POST",
        "/api/auth/logout",
        &[("cookie", &cookie_header), ("x-csrf-token", "errado")],
        None,
    )
    .await;
    assert_eq!(wrong_csrf.status, StatusCode::FORBIDDEN);

    let out = send(
        &state,
        "POST",
        "/api/auth/logout",
        &[("cookie", &cookie_header), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(out.status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn setup_rejects_weak_password() {
    let state = test_state();
    let (token, anonymous) = anonymous_csrf(&state).await;
    let cookie_header = cookies_to_header(&anonymous);

    let reply = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({"username": "admin", "password": "curta"})),
    )
    .await;

    assert_eq!(reply.status, StatusCode::BAD_REQUEST);

    let users: i64 = state
        .db()
        .query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))
        .expect("conta usuários");
    assert_eq!(users, 0);
}

#[tokio::test]
async fn health_exposes_version_commit_and_uptime_without_paths() {
    let state = test_state();

    for uri in ["/health", "/api/health"] {
        let reply = send(&state, "GET", uri, &[], None).await;
        assert_eq!(reply.status, StatusCode::OK);
        assert_eq!(reply.body["status"], "ok");
        assert_eq!(reply.body["version"], env!("CARGO_PKG_VERSION"));
        assert!(
            reply.body["commit"]
                .as_str()
                .is_some_and(|value| !value.is_empty())
        );
        assert!(reply.body["uptime_seconds"].as_u64().is_some());
        if uri.starts_with("/api/") {
            assert_eq!(
                reply
                    .headers
                    .get(header::CACHE_CONTROL)
                    .and_then(|value| value.to_str().ok()),
                Some("no-store"),
                "respostas da API continuam sem cache"
            );
        }

        let raw = reply.body.to_string();
        assert!(!raw.contains("data_dir"));
        assert!(!raw.contains("storage"));
    }

    let version = send(&state, "GET", "/api/version", &[], None).await;
    assert_eq!(version.status, StatusCode::OK);
    assert_eq!(version.body["version"], env!("CARGO_PKG_VERSION"));
}

#[tokio::test]
async fn metrics_require_session_and_count_requests_by_matched_route() {
    let state = test_state();

    let denied = send(&state, "GET", "/api/metrics", &[], None).await;
    assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
    assert_eq!(denied.body["code"], "nao_autenticado");

    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let health = send(&state, "GET", "/health", &[], None).await;
    assert_eq!(health.status, StatusCode::OK);
    let request_id = health
        .headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .expect("request id na resposta");
    assert_eq!(request_id.len(), 32, "uuid simples sem hífens");
    assert!(health.body["alerts"].is_array());
    assert!(
        !health.body.to_string().contains("data_dir"),
        "a saúde pública não expõe chave interna"
    );

    let metrics = send(&state, "GET", "/api/metrics", &[("cookie", &cookie)], None).await;
    assert_eq!(metrics.status, StatusCode::OK, "{:?}", metrics.body);
    assert!(metrics.body["requests"]["total"].as_u64().unwrap_or(0) >= 2);
    assert!(metrics.body["latency_ms"]["p95"].as_u64().is_some());
    assert!(
        metrics.body["routes"]
            .as_array()
            .expect("rotas")
            .iter()
            .any(|route| route["route"] == "/health"),
        "a rota casada entra no lugar do caminho cru"
    );
    assert!(
        metrics.body["disk"]["data_dir"]["total_bytes"]
            .as_u64()
            .unwrap_or(0)
            > 0
    );
    assert!(metrics.body["update"]["last_status"].is_string());
}

#[tokio::test]
async fn serves_front_and_spa_fallback_but_not_unknown_api() {
    let state = test_state();

    let root = send(&state, "GET", "/", &[], None).await;
    assert_eq!(root.status, StatusCode::OK);
    assert_eq!(
        root.headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("text/html")
    );
    assert!(root.headers.contains_key(header::CONTENT_SECURITY_POLICY));

    let spa = send(&state, "GET", "/qualquer/rota", &[], None).await;
    assert_eq!(spa.status, StatusCode::OK);
    assert_eq!(
        spa.headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("text/html")
    );

    let api = send(&state, "GET", "/api/nao-existe", &[], None).await;
    assert_eq!(api.status, StatusCode::NOT_FOUND);
    assert_eq!(api.body["code"], "nao_encontrado");
}

#[tokio::test]
async fn api_and_health_with_trailing_slash_never_return_spa_html() {
    let state = test_state();

    for uri in ["/api/", "/api", "/health/"] {
        let reply = send(&state, "GET", uri, &[], None).await;

        assert!(
            matches!(
                reply.status,
                StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
            ),
            "{uri} devolveu {}",
            reply.status
        );
        assert_eq!(
            reply
                .headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("application/json"),
            "{uri}"
        );
        assert_eq!(reply.body["code"], "nao_encontrado", "{uri}");
    }
}

#[tokio::test]
async fn encoded_or_normalized_api_paths_never_return_spa_html() {
    let state = test_state();

    for uri in ["/api%2Fsetup", "/health%2F", "//api/setup", "/api;x"] {
        let reply = send(&state, "GET", uri, &[], None).await;

        assert_eq!(reply.status, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(
            reply
                .headers
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("application/json"),
            "{uri}"
        );
        assert_eq!(reply.body["code"], "nao_encontrado", "{uri}");
    }
}

#[tokio::test]
async fn secure_cookie_is_configurable() {
    let state = AppState::new(
        Config {
            cookie_secure: CookieSecure::Always,
            ..Config::default()
        },
        db::open_in_memory().expect("banco"),
    );

    let (token, anonymous) = anonymous_csrf(&state).await;
    let cookie_header = cookies_to_header(&anonymous);

    let reply = send(
        &state,
        "POST",
        "/api/setup",
        &[("cookie", &cookie_header), ("x-csrf-token", &token)],
        Some(json!({"username": "admin", "password": PASSWORD})),
    )
    .await;
    assert_eq!(reply.status, StatusCode::CREATED);

    let cookies: Vec<&str> = reply
        .headers
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect();
    assert!(
        cookies
            .iter()
            .all(|cookie| cookie.contains("Secure") && cookie.contains("SameSite=Lax"))
    );
}

#[tokio::test]
async fn login_throttle_blocks_attacker_but_not_other_ips() {
    let state = test_state();
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let attacker = "198.51.100.10:40001";
    let legitimate = "203.0.113.20:40002";

    for _ in 0..5 {
        let reply = login_from(&state, "admin", "senha-errada-1234", attacker).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    }

    let blocked = login_from(&state, "admin", PASSWORD, attacker).await;
    assert_eq!(blocked.status, StatusCode::TOO_MANY_REQUESTS);

    let allowed = login_from(&state, "admin", PASSWORD, legitimate).await;
    assert_eq!(allowed.status, StatusCode::OK, "{:?}", allowed.body);
}

#[tokio::test]
async fn login_ip_cap_blocks_only_the_attacking_ip() {
    let state = test_state();
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let attacker = "198.51.100.11:40003";
    let legitimate = "203.0.113.21:40004";

    for index in 0..20 {
        let username = format!("fantasma{index}");
        let reply = login_from(&state, &username, "senha-errada-1234", attacker).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED);
    }

    let blocked = login_from(&state, "admin", PASSWORD, attacker).await;
    assert_eq!(blocked.status, StatusCode::TOO_MANY_REQUESTS);

    let allowed = login_from(&state, "admin", PASSWORD, legitimate).await;
    assert_eq!(allowed.status, StatusCode::OK, "{:?}", allowed.body);
}

#[tokio::test]
async fn forwarded_for_from_untrusted_peer_cannot_bypass_login_throttle() {
    let state = AppState::new(
        Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            trusted_proxies: vec!["192.0.2.200/32".to_string()],
            ..Config::default()
        },
        db::open_in_memory().expect("banco em memória"),
    );
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let attacker = "198.51.100.40:40101";
    for index in 0..5 {
        let forwarded = format!("203.0.113.{}", index + 10);
        let reply =
            login_via_proxy(&state, "admin", "senha-errada-1234", attacker, &forwarded).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "tentativa {index}");
    }

    let blocked = login_via_proxy(&state, "admin", PASSWORD, attacker, "203.0.113.200").await;
    assert_eq!(blocked.status, StatusCode::TOO_MANY_REQUESTS);

    let legitimate = "203.0.113.41:40102";
    let allowed = login_from(&state, "admin", PASSWORD, legitimate).await;
    assert_eq!(allowed.status, StatusCode::OK, "{:?}", allowed.body);
}

#[tokio::test]
async fn forwarded_for_from_trusted_peer_uses_nearest_untrusted_hop() {
    let state = AppState::new(
        Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        },
        db::open_in_memory().expect("banco em memória"),
    );
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let proxy = DEFAULT_PEER;
    let client = "198.51.100.77";
    for index in 0..5 {
        let forwarded = format!("203.0.113.{}, {client}, 127.0.0.1", index + 100);
        let reply = login_via_proxy(&state, "admin", "senha-errada-1234", proxy, &forwarded).await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "tentativa {index}");
    }

    let blocked = login_via_proxy(
        &state,
        "admin",
        PASSWORD,
        proxy,
        &format!("203.0.113.250, {client}, 127.0.0.1"),
    )
    .await;
    assert_eq!(
        blocked.status,
        StatusCode::TOO_MANY_REQUESTS,
        "o hop mais à esquerda não pode reiniciar o limite"
    );

    let allowed = login_via_proxy(
        &state,
        "admin",
        PASSWORD,
        proxy,
        "203.0.113.251, 198.51.100.78, 127.0.0.1",
    )
    .await;
    assert_eq!(allowed.status, StatusCode::OK, "{:?}", allowed.body);
}

#[tokio::test]
async fn multiple_forwarded_for_lines_cannot_bypass_login_throttle() {
    let state = AppState::new(
        Config {
            cookie_secure: CookieSecure::Always,
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string()],
            ..Config::default()
        },
        db::open_in_memory().expect("banco em memória"),
    );
    let cookies = setup_admin(&state).await;
    logout(&state, &cookies).await;

    let proxy = DEFAULT_PEER;
    let client = "198.51.100.90";
    for index in 0..5 {
        let injected = format!("203.0.113.{}", index + 100);
        let real = format!("{client}, 127.0.0.1");
        let reply = login_via_proxy_lines(
            &state,
            "admin",
            "senha-errada-1234",
            proxy,
            &[&injected, &real],
        )
        .await;
        assert_eq!(reply.status, StatusCode::UNAUTHORIZED, "tentativa {index}");
    }

    let injected = "203.0.113.250";
    let real = format!("{client}, 127.0.0.1");
    let blocked = login_via_proxy_lines(&state, "admin", PASSWORD, proxy, &[injected, &real]).await;
    assert_eq!(
        blocked.status,
        StatusCode::TOO_MANY_REQUESTS,
        "a segunda linha não pode escapar do limite"
    );

    let allowed = login_via_proxy_lines(
        &state,
        "admin",
        PASSWORD,
        proxy,
        &["203.0.113.251", "198.51.100.91, 127.0.0.1"],
    )
    .await;
    assert_eq!(allowed.status, StatusCode::OK, "{:?}", allowed.body);
}

#[tokio::test]
async fn argon2_burst_has_a_process_wide_ceiling() {
    let state = test_state();
    let permits: Vec<_> = (0..crate::auth::ARGON2_MAX_CONCURRENT)
        .map(|_| state.argon2_permit().expect("vaga disponível"))
        .collect();

    assert!(
        state.argon2_permit().is_none(),
        "a rajada precisa ser barrada acima do teto"
    );

    drop(permits);

    assert!(
        state.argon2_permit().is_some(),
        "vaga volta quando o hash termina"
    );
}

#[tokio::test]
async fn roots_and_entries_require_a_session_and_hide_absolute_paths() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("a.txt"), b"abc").expect("arquivo");
    let canonical = fs::canonicalize(root.path()).expect("canônico");
    let state = state_with_root(root.path(), false);

    let anonymous = send(&state, "GET", "/api/roots", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let roots = send(&state, "GET", "/api/roots", &[("cookie", &cookie)], None).await;
    assert_eq!(roots.status, StatusCode::OK);
    assert_eq!(roots.body["roots"][0]["name"], "dados");
    assert_eq!(roots.body["roots"][0]["read_only"], false);
    assert!(
        !roots
            .body
            .to_string()
            .contains(canonical.to_str().expect("utf-8"))
    );

    let entries = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=&sort=name&limit=10",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(entries.status, StatusCode::OK, "{:?}", entries.body);
    assert_eq!(entries.body["entries"][0]["name"], "a.txt");
    assert_eq!(entries.body["entries"][0]["kind"], "file");
    assert_eq!(entries.body["entries"][0]["size"], 3);
    assert_eq!(entries.body["entries"][0]["hidden"], false);
    assert!(entries.body["entries"][0]["modified_ms"].is_number());
}

#[tokio::test]
async fn entries_reject_escapes_and_do_not_reveal_outside_paths() {
    let root = tempdir().expect("raiz");
    let outside = tempdir().expect("fora");
    fs::write(outside.path().join("segredo"), b"x").expect("fora");
    symlink(outside.path(), root.path().join("fuga")).expect("symlink externo");
    fs::create_dir(root.path().join("fechado")).expect("fechado");
    fs::set_permissions(
        root.path().join("fechado"),
        fs::Permissions::from_mode(0o000),
    )
    .expect("chmod");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    for query in ["path=..", "path=%2Fetc", "path=a%2F..%2Fb"] {
        let reply = send(
            &state,
            "GET",
            &format!("/api/roots/dados/entries?{query}"),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{query}");
    }

    let outside_reply = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=fuga",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let missing_reply = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=nao-existe",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(outside_reply.status, StatusCode::NOT_FOUND);
    assert_eq!(missing_reply.status, StatusCode::NOT_FOUND);
    assert_eq!(outside_reply.body["code"], missing_reply.body["code"]);
    assert!(!outside_reply.body.to_string().contains("segredo"));

    let denied = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=fechado",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    fs::set_permissions(
        root.path().join("fechado"),
        fs::Permissions::from_mode(0o700),
    )
    .expect("restaura chmod");
}

#[tokio::test]
async fn listing_concurrency_returns_429_and_releases_the_slot() {
    let _delay = ScanDelay::set(80);
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..10 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        list_max_concurrent: 2,
        list_max_concurrent_per_session: 1,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let uri = "/api/roots/dados/entries?path=&limit=10";
    let headers = [("cookie", cookie.as_str())];

    let first = send(&state, "GET", uri, &headers, None);
    let second = send(&state, "GET", uri, &headers, None);
    let third = send(&state, "GET", uri, &headers, None);
    let fourth = send(&state, "GET", uri, &headers, None);
    let replies = tokio::join!(first, second, third, fourth);
    let statuses = [
        replies.0.status,
        replies.1.status,
        replies.2.status,
        replies.3.status,
    ];

    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::OK)
            .count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::TOO_MANY_REQUESTS)
            .count(),
        3,
        "{statuses:?}"
    );
    assert!(
        [
            replies.0.body["code"].as_str(),
            replies.1.body["code"].as_str(),
            replies.2.body["code"].as_str(),
            replies.3.body["code"].as_str(),
        ]
        .contains(&Some("listagem_ocupada")),
        "o 429 precisa ter código estável"
    );
    assert_eq!(state.active_list_slots(), 0);

    let after = send(&state, "GET", uri, &headers, None).await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
}

#[tokio::test]
async fn listing_disconnect_cancels_the_scan_and_releases_the_slot() {
    let _delay = ScanDelay::set(5_000);
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("a.txt"), b"a").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let task_state = state.clone();
    let task_cookie = cookie.clone();
    let handle = tokio::spawn(async move {
        let mut request = Request::builder()
            .method("GET")
            .uri("/api/roots/dados/entries?path=&limit=10")
            .header("cookie", task_cookie)
            .body(Body::empty())
            .expect("requisição");
        request.extensions_mut().insert(ConnectInfo(
            DEFAULT_PEER.parse::<SocketAddr>().expect("peer"),
        ));
        router(task_state).oneshot(request).await
    });

    tokio::time::sleep(Duration::from_millis(80)).await;
    handle.abort();
    let _ = handle.await;
    tokio::time::sleep(Duration::from_millis(150)).await;

    assert_eq!(
        state.active_list_slots(),
        0,
        "o cliente que caiu precisa liberar a vaga sem esperar o teto de tempo"
    );

    crate::filesystem::TEST_SCAN_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);
    let after = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=&limit=10",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
}

#[tokio::test]
async fn entries_return_uniform_not_found_for_denied_external_symlink() {
    let root = tempdir().expect("raiz");
    let outside = tempdir().expect("fora");
    let target = outside.path().join("alvo");
    fs::create_dir(&target).expect("alvo");
    symlink(&target, root.path().join("fuga")).expect("symlink externo");
    fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o000)).expect("chmod");

    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let reply = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=fuga",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    fs::set_permissions(outside.path(), fs::Permissions::from_mode(0o700)).expect("restaura chmod");

    assert_eq!(reply.status, StatusCode::NOT_FOUND);
    assert_eq!(reply.body["code"], "caminho_nao_encontrado");
}

#[tokio::test]
async fn entries_paginate_sort_and_filter_by_extension() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("a.rs"), b"0123456789").expect("a");
    fs::write(root.path().join("b.txt"), b"12").expect("b");
    fs::write(root.path().join(".oculto"), b"x").expect("oculto");
    fs::create_dir(root.path().join("pasta")).expect("pasta");
    let state = state_with_root(root.path(), true);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let first = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=&sort=name&order=asc&limit=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{:?}", first.body);
    assert_eq!(first.body["read_only"], true);
    let names: Vec<&str> = first.body["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect();
    assert_eq!(names, vec![".oculto", "a.rs"]);
    let cursor = first.body["next_cursor"].as_str().expect("cursor");

    let second = send(
        &state,
        "GET",
        &format!("/api/roots/dados/entries?path=&sort=name&order=asc&limit=2&cursor={cursor}"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let names: Vec<&str> = second.body["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect();
    assert_eq!(names, vec!["b.txt", "pasta"]);
    assert!(second.body["next_cursor"].is_null());

    let filtered = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=&ext=rs",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let names: Vec<&str> = filtered.body["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect();
    assert_eq!(names, vec!["a.rs", "pasta"]);

    let by_size = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=&sort=size&order=desc",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let sizes: Vec<u64> = by_size.body["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .filter_map(|entry| entry["size"].as_u64())
        .collect();
    assert!(sizes.windows(2).all(|pair| pair[0] >= pair[1]));
}

#[tokio::test]
async fn text_read_returns_line_range_and_full_file_hash() {
    let root = tempdir().expect("raiz");
    let bytes = b"um\ndois\ntres\nquatro\n";
    fs::write(root.path().join("nota.txt"), bytes).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&start_line=2&max_lines=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert_eq!(reply.body["content"], "dois\ntres\n");
    assert_eq!(reply.body["start_line"], 2);
    assert_eq!(reply.body["end_line"], 3);
    assert_eq!(reply.body["total_lines"], 4);
    assert_eq!(reply.body["truncated"], true);
    assert_eq!(reply.body["encoding"], "utf-8");
    assert_eq!(
        reply.body["editable"], false,
        "faixa parcial é somente leitura"
    );
    assert!(
        reply.body["hash"].is_null(),
        "faixa parcial não pode liberar um hash de arquivo inteiro"
    );

    let full = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(full.status, StatusCode::OK, "{:?}", full.body);
    assert_eq!(full.body["content"], "um\ndois\ntres\nquatro\n");
    assert_eq!(full.body["editable"], true);
    assert_eq!(full.body["hash"], sha256_tag(bytes));
}

#[tokio::test]
async fn text_read_flags_binary_and_unknown_encoding_instead_of_garbage() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("binario.dat"), [0u8, 159, 146, 150]).expect("binário");
    fs::write(root.path().join("latino.txt"), [0x63, 0x61, 0x66, 0xE9]).expect("latino");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let binary = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=binario.dat&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(binary.status, StatusCode::OK);
    assert_eq!(binary.body["binary"], true);
    assert_eq!(binary.body["content"], Value::Null);
    assert!(
        binary.body["warnings"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    );

    let latin = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=latino.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(latin.status, StatusCode::OK);
    assert_eq!(latin.body["binary"], false);
    assert_eq!(latin.body["encoding"], "nao-utf8");
    assert!(
        latin.body["content"]
            .as_str()
            .is_some_and(|value| value.contains('�'))
    );
    assert!(
        latin.body["warnings"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    );
}

#[tokio::test]
async fn large_latin1_probe_keeps_encoding_warning_above_reader_limit() {
    let root = tempdir().expect("raiz");
    let mut bytes = Vec::new();
    for index in 0..2_500 {
        bytes.extend_from_slice(format!("linha {index} caf").as_bytes());
        bytes.push(0xE9);
        bytes.push(b'\n');
    }
    fs::write(root.path().join("latino-grande.txt"), bytes).expect("latino grande");

    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let probe = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=latino-grande.txt&start_line=1&max_lines=1&max_bytes=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(probe.status, StatusCode::OK);
    assert_eq!(probe.body["encoding"], "nao-utf8");
    assert_eq!(probe.body["binary"], false);
    assert_eq!(probe.body["total_lines"], 2_500);
    assert!(
        probe.body["warnings"]
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "a sonda do leitor grande precisa carregar o aviso de codificação"
    );
}

#[tokio::test]
async fn text_read_rejects_files_over_the_configured_limit() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("grande.txt"), vec![b'a'; 2048]).expect("arquivo");
    let state = state_with_root_limit(root.path(), false, 1024);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=grande.txt",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(reply.body["code"], "arquivo_grande");
    assert!(
        reply.body["error"]
            .as_str()
            .is_some_and(|value| value.contains("1024"))
    );
}

#[tokio::test]
async fn range_read_cannot_be_saved_as_a_partial_file() {
    let root = tempdir().expect("raiz");
    let bytes = b"um\ndois\ntres\nquatro\n";
    fs::write(root.path().join("nota.txt"), bytes).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let range = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&start_line=2&max_lines=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(range.status, StatusCode::OK);
    assert_eq!(range.body["content"], "dois\ntres\n");
    assert_eq!(range.body["editable"], false);
    assert!(range.body["hash"].is_null());

    let partial = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(bytes)),
        ],
        Some(b"dois\ntres\n".to_vec()),
    )
    .await;
    assert_eq!(partial.status, StatusCode::CONFLICT);
    let body: Value = serde_json::from_slice(&partial.body).expect("JSON");
    assert_eq!(body["code"], "conteudo_parcial");
    assert_eq!(body["current_hash"], sha256_tag(bytes));
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        bytes,
        "gravação parcial não pode alterar o arquivo"
    );

    let confirmed = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt&allow_partial=1",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(bytes)),
        ],
        Some(b"dois\ntres\n".to_vec()),
    )
    .await;
    assert_eq!(confirmed.status, StatusCode::OK);
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        b"dois\ntres\n"
    );
}

#[tokio::test]
async fn text_page_after_eof_is_empty_with_coherent_metadata() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"um\ndois\ntres\nquatro\n").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&start_line=10&max_lines=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.body["content"], "");
    assert_eq!(reply.body["total_lines"], 4);
    assert_eq!(reply.body["start_line"], 5);
    assert_eq!(reply.body["end_line"], 4);
    assert_eq!(reply.body["truncated"], false);
    assert_eq!(reply.body["editable"], false);
}

#[tokio::test]
async fn media_raw_supports_range_and_conditional_cache() {
    let root = tempdir().expect("raiz");
    let bytes = b"0123456789";
    fs::write(root.path().join("media.bin"), bytes).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let full = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(full.body, bytes);
    assert_eq!(
        full.headers
            .get(header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    let etag = full
        .headers
        .get(header::ETAG)
        .and_then(|value| value.to_str().ok())
        .expect("ETag")
        .to_string();
    assert!(full.headers.contains_key(header::LAST_MODIFIED));
    assert_eq!(
        full.headers
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("private, no-cache"),
        "o /raw precisa manter o cache condicional, não o no-store da API"
    );
    let last_modified = full
        .headers
        .get(header::LAST_MODIFIED)
        .and_then(|value| value.to_str().ok())
        .expect("Last-Modified")
        .to_string();

    let if_range_etag = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[
            ("cookie", &cookie),
            ("range", "bytes=2-5"),
            ("if-range", &etag),
        ],
        None,
    )
    .await;
    assert_eq!(if_range_etag.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(if_range_etag.body, b"2345");

    let if_range_date = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[
            ("cookie", &cookie),
            ("range", "bytes=2-5"),
            ("if-range", &last_modified),
        ],
        None,
    )
    .await;
    assert_eq!(if_range_date.status, StatusCode::PARTIAL_CONTENT);

    let stale_if_range = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[
            ("cookie", &cookie),
            ("range", "bytes=2-5"),
            ("if-range", "Wed, 21 Oct 2015 07:28:00 GMT"),
        ],
        None,
    )
    .await;
    assert_eq!(
        stale_if_range.status,
        StatusCode::OK,
        "If-Range velho não pode produzir 206"
    );
    assert_eq!(stale_if_range.body, bytes);

    let weak_if_range = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[
            ("cookie", &cookie),
            ("range", "bytes=2-5"),
            ("if-range", &format!("W/{etag}")),
        ],
        None,
    )
    .await;
    assert_eq!(weak_if_range.status, StatusCode::OK);

    let ranged = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[("cookie", &cookie), ("range", "bytes=2-5")],
        None,
    )
    .await;
    assert_eq!(ranged.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(ranged.body, b"2345");
    assert_eq!(
        ranged
            .headers
            .get(header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok()),
        Some("bytes 2-5/10")
    );
    assert_eq!(
        ranged
            .headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok()),
        Some("4")
    );

    let suffix = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[("cookie", &cookie), ("range", "bytes=-3")],
        None,
    )
    .await;
    assert_eq!(suffix.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(suffix.body, b"789");

    let invalid = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[("cookie", &cookie), ("range", "bytes=99-")],
        None,
    )
    .await;
    assert_eq!(invalid.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        invalid
            .headers
            .get(header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok()),
        Some("bytes */10")
    );

    let cached = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=media.bin",
        &[("cookie", &cookie), ("if-none-match", &etag)],
        None,
    )
    .await;
    assert_eq!(cached.status, StatusCode::NOT_MODIFIED);
    assert!(cached.body.is_empty());
    assert_eq!(
        cached
            .headers
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("private, no-cache")
    );

    fs::write(
        root.path().join("pagina.html"),
        b"<script>alert(1)</script>",
    )
    .expect("html");
    let active = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=pagina.html",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(
        active
            .headers
            .get(header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok()),
        Some("attachment"),
        "conteúdo ativo não pode abrir inline na origem do app"
    );
}

#[tokio::test]
async fn save_requires_if_match_and_writes_the_file() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"versao um").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    let hash = sha256_tag(b"versao um");

    let missing = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(b"versao dois".to_vec()),
    )
    .await;
    assert_eq!(missing.status, StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        b"versao um"
    );

    let saved = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &hash),
        ],
        Some(b"versao dois".to_vec()),
    )
    .await;
    assert_eq!(saved.status, StatusCode::OK);
    let body: Value = serde_json::from_slice(&saved.body).expect("JSON");
    assert_eq!(body["hash"], sha256_tag(b"versao dois"));
    assert_eq!(body["size"], 11);
    assert_eq!(body["total_lines"], 1);
    assert!(
        body["modified_ms"].is_number(),
        "a resposta da gravação precisa atualizar tamanho e data na lista"
    );
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        b"versao dois"
    );
}

#[tokio::test]
async fn save_conflict_returns_current_hash_and_keeps_external_change() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"versao um").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    let old_hash = sha256_tag(b"versao um");

    fs::write(root.path().join("nota.txt"), b"mudou fora").expect("mudança externa");

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &old_hash),
        ],
        Some(b"versao dois".to_vec()),
    )
    .await;

    assert_eq!(reply.status, StatusCode::CONFLICT);
    let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
    assert_eq!(body["code"], "conflito_de_conteudo");
    assert_eq!(body["current_hash"], sha256_tag(b"mudou fora"));
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        b"mudou fora"
    );
}

#[tokio::test]
async fn save_conflict_detects_same_size_and_restored_mtime_change() {
    use std::fs::FileTimes;

    let root = tempdir().expect("raiz");
    let path = root.path().join("nota.txt");
    fs::write(&path, b"versao A\n").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let read = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(read.status, StatusCode::OK);
    let old_hash = read.body["hash"].as_str().expect("hash").to_string();
    assert_eq!(old_hash, sha256_tag(b"versao A\n"));
    let before = fs::metadata(&path).expect("metadados antes");

    fs::write(&path, b"versao B\n").expect("mudança externa");
    fs::File::options()
        .write(true)
        .open(&path)
        .expect("abrir para restaurar mtime")
        .set_times(FileTimes::new().set_modified(before.modified().expect("mtime")))
        .expect("restaura mtime");
    let after = fs::metadata(&path).expect("metadados depois");
    assert_eq!(
        after.len(),
        before.len(),
        "o tamanho precisa continuar igual"
    );
    assert_eq!(
        after.modified().ok(),
        before.modified().ok(),
        "o mtime precisa ser restaurado para exercitar o cache"
    );

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &old_hash),
        ],
        Some(b"versao C\n".to_vec()),
    )
    .await;

    assert_eq!(reply.status, StatusCode::CONFLICT);
    let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
    assert_eq!(body["code"], "conflito_de_conteudo");
    assert_eq!(body["current_hash"], sha256_tag(b"versao B\n"));
    assert_eq!(
        fs::read(&path).expect("arquivo"),
        b"versao B\n",
        "o conteúdo externo não pode ser sobrescrito"
    );
    assert_eq!(
        crate::filesystem::hash_computations_for_tests(&path),
        2,
        "o PUT precisa recalcular o hash mesmo com cache aquecido"
    );
}

#[tokio::test]
async fn save_keeps_temporary_file_private_until_final_rename() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempdir().expect("raiz");
    let canonical_root = fs::canonicalize(root.path()).expect("raiz canônica");
    let path = root.path().join("modo.txt");
    fs::write(&path, b"original").expect("arquivo");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("chmod");

    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=modo.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(b"original")),
        ],
        Some(b"conteudo novo".to_vec()),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK);

    assert_eq!(
        crate::filesystem::temp_mode_observations_for_tests(&canonical_root),
        vec![
            ("criado", 0o600),
            ("conteudo", 0o600),
            ("atributos", 0o600),
            ("antes_do_rename", 0o644),
        ],
        "o temporário só pode receber o modo final depois dos atributos e antes do rename"
    );
    assert_eq!(
        fs::metadata(&path)
            .expect("metadados finais")
            .permissions()
            .mode()
            & 0o777,
        0o644,
        "o arquivo final precisa manter o modo original"
    );
}

#[tokio::test]
async fn pdf_raw_is_served_as_attachment() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("documento.pdf"), b"%PDF-1.4\n%%EOF\n").expect("pdf");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send_raw(
        &state,
        "GET",
        "/api/roots/dados/raw?path=documento.pdf",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(
        reply
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/pdf")
    );
    assert_eq!(
        reply
            .headers
            .get(header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok()),
        Some("attachment"),
        "PDF não pode abrir inline na origem do app"
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn save_preserves_mode_owner_acl_and_xattrs() {
    use std::os::unix::fs::MetadataExt;

    let root = tempdir().expect("raiz");
    let path = root.path().join("metadados.txt");
    fs::write(&path, b"original").expect("arquivo");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).expect("chmod");
    set_named_acl(&path);
    set_xattr(&path, "user.cais-teste", b"preservar");

    let before = fs::metadata(&path).expect("metadados");
    let acl_before = get_xattr(&path, "system.posix_acl_access").expect("ACL antes");
    let xattr_before = get_xattr(&path, "user.cais-teste").expect("xattr antes");

    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=metadados.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(b"original")),
        ],
        Some(b"conteudo novo".to_vec()),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK);

    let after = fs::metadata(&path).expect("metadados depois");
    assert_eq!(
        after.mode() & 0o777,
        0o640,
        "o modo original precisa sobreviver à gravação"
    );
    assert_eq!(after.uid(), before.uid(), "o dono precisa sobreviver");
    assert_eq!(after.gid(), before.gid(), "o grupo precisa sobreviver");
    assert_eq!(
        get_xattr(&path, "system.posix_acl_access"),
        Some(acl_before),
        "a ACL nomeada precisa sobreviver à gravação"
    );
    assert_eq!(
        get_xattr(&path, "user.cais-teste"),
        Some(xattr_before),
        "xattrs comuns precisam sobreviver à gravação"
    );
}

#[tokio::test]
async fn save_rejects_binary_and_utf16_without_explicit_encoding() {
    let root = tempdir().expect("raiz");
    let binary = [0u8, 159, 146, 150];
    let utf16 = [0xFF, 0xFE, b'o', 0, b'i', 0];
    fs::write(root.path().join("binario.dat"), binary).expect("binário");
    fs::write(root.path().join("utf16.txt"), utf16).expect("utf-16");

    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    for (name, bytes) in [
        ("binario.dat", binary.as_slice()),
        ("utf16.txt", utf16.as_slice()),
    ] {
        let read = send(
            &state,
            "GET",
            &format!("/api/roots/dados/file?path={name}&full=1"),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(read.status, StatusCode::OK);
        assert_eq!(read.body["editable"], false, "{name}");
        assert_eq!(read.body["hash"], sha256_tag(bytes), "{name}");

        let reply = send_raw(
            &state,
            "PUT",
            &format!("/api/roots/dados/file?path={name}"),
            &[
                ("cookie", &cookie),
                ("x-csrf-token", &csrf),
                ("if-match", &sha256_tag(bytes)),
            ],
            Some(b"texto".to_vec()),
        )
        .await;

        assert_eq!(reply.status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{name}");
        let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
        assert_eq!(body["code"], "arquivo_nao_editavel", "{name}");
        assert_eq!(fs::read(root.path().join(name)).expect("arquivo"), bytes);
    }

    let converted = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=binario.dat&encoding=utf-8",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(binary.as_slice())),
        ],
        Some(b"convertido".to_vec()),
    )
    .await;
    assert_eq!(converted.status, StatusCode::OK);
    assert_eq!(
        fs::read(root.path().join("binario.dat")).expect("arquivo"),
        b"convertido"
    );
}

#[tokio::test]
async fn save_rejects_files_above_the_full_read_line_limit() {
    let root = tempdir().expect("raiz");
    let bytes = "x\n".repeat(crate::filesystem::MAX_TEXT_PAGE_LINES + 1);
    fs::write(root.path().join("longo.txt"), bytes.as_bytes()).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let full = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=longo.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(full.body["truncated"], true);
    assert!(full.body["hash"].is_null());
    assert_eq!(full.body["editable"], false);

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=longo.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(bytes.as_bytes())),
        ],
        Some(b"texto menor".to_vec()),
    )
    .await;

    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
    assert_eq!(body["code"], "arquivo_grande");
    assert_eq!(
        fs::read(root.path().join("longo.txt")).expect("arquivo"),
        bytes.as_bytes()
    );
}

#[tokio::test]
async fn full_read_hash_is_cached_and_pages_do_not_hash() {
    let root = tempdir().expect("raiz");
    let path = root.path().join("cache.txt");
    fs::write(&path, vec![b'a'; 5 * 1024 * 1024]).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let started = Instant::now();
    let first = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=cache.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let first_elapsed = started.elapsed();
    assert_eq!(first.status, StatusCode::OK);
    assert!(first.body["hash"].is_string());
    assert_eq!(
        crate::filesystem::hash_computations_for_tests(&path),
        1,
        "a primeira leitura completa precisa calcular o hash"
    );

    let started = Instant::now();
    let second = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=cache.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let second_elapsed = started.elapsed();
    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.body["hash"], first.body["hash"]);
    assert_eq!(
        crate::filesystem::hash_computations_for_tests(&path),
        1,
        "a segunda leitura completa precisa reaproveitar o hash em cache"
    );

    let page = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=cache.txt&start_line=1&max_lines=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(page.status, StatusCode::OK);
    assert!(page.body["hash"].is_null());
    assert_eq!(page.body["editable"], false);
    assert_eq!(crate::filesystem::hash_computations_for_tests(&path), 1);

    eprintln!(
        "leitura completa de 5 MiB: primeira {first_elapsed:?}, segunda (hash em cache) {second_elapsed:?}"
    );
}

#[tokio::test]
async fn save_too_large_is_rejected_with_limit_message() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"pequeno").expect("arquivo");
    let state = state_with_root_limit(root.path(), false, 1024);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(b"pequeno")),
        ],
        Some(vec![b'a'; 2048]),
    )
    .await;

    assert_eq!(reply.status, StatusCode::PAYLOAD_TOO_LARGE);
    let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
    assert_eq!(body["code"], "arquivo_grande");
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|value| value.contains("1024"))
    );
}

#[tokio::test]
async fn read_only_root_disables_editing_in_the_api() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"travado").expect("arquivo");
    let state = state_with_root(root.path(), true);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let read = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=nota.txt&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(read.status, StatusCode::OK);
    assert_eq!(read.body["read_only"], true);
    assert_eq!(read.body["editable"], false);

    let reply = send_raw(
        &state,
        "PUT",
        "/api/roots/dados/file?path=nota.txt",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("if-match", &sha256_tag(b"travado")),
        ],
        Some(b"novo".to_vec()),
    )
    .await;
    assert_eq!(reply.status, StatusCode::FORBIDDEN);
    let body: Value = serde_json::from_slice(&reply.body).expect("JSON");
    assert_eq!(body["code"], "raiz_somente_leitura");
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("arquivo"),
        b"travado"
    );
}

#[tokio::test]
async fn text_read_rejects_directory_and_missing_path() {
    let root = tempdir().expect("raiz");
    fs::create_dir(root.path().join("pasta")).expect("pasta");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let directory = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=pasta",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(directory.status, StatusCode::BAD_REQUEST);
    assert_eq!(directory.body["code"], "nao_e_arquivo");

    let missing = send(
        &state,
        "GET",
        "/api/roots/dados/file",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn events_require_session_and_known_root() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);

    let anonymous = send(&state, "GET", "/api/roots/dados/events", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let unknown = send(
        &state,
        "GET",
        "/api/roots/nao/events",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(unknown.status, StatusCode::NOT_FOUND);
}

#[test]
fn sse_slots_are_limited_per_session_and_released() {
    let state = test_state();
    let slots: Vec<_> = (0..crate::SSE_MAX_CONNECTIONS_PER_SESSION)
        .map(|_| state.sse_slot(7).expect("vaga SSE").0)
        .collect();

    assert!(state.sse_slot(7).is_none());
    assert!(state.sse_slot(8).is_some());

    drop(slots);
    assert!(state.sse_slot(7).is_some());
}

#[test]
fn sse_slots_have_a_global_cap_across_sessions() {
    let state = test_state();
    let mut slots = Vec::new();

    for index in 0..state.config.sse_max_connections {
        let session_id = 1_000 + index as i64;
        slots.push(state.sse_slot(session_id).expect("vaga global").0);
    }

    assert!(
        state.sse_slot(9_999).is_none(),
        "o teto global precisa valer somando sessões diferentes"
    );

    drop(slots);
    assert!(state.sse_slot(9_999).is_some());
}

#[tokio::test]
async fn logout_closes_sse_streams_of_that_session() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let request = Request::builder()
        .method("GET")
        .uri("/api/roots/dados/events")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .expect("request SSE");
    let response = router(state.clone())
        .oneshot(request)
        .await
        .expect("resposta SSE");
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/event-stream"))
    );

    logout(&state, &cookies).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    fs::write(root.path().join("depois-do-logout.txt"), b"x").expect("arquivo");

    let body = tokio::time::timeout(Duration::from_secs(3), response.into_body().collect())
        .await
        .expect("o stream precisa fechar após o logout")
        .expect("corpo do SSE")
        .to_bytes();
    let text = String::from_utf8_lossy(&body);

    assert!(
        text.contains("event: session_ended"),
        "evento de encerramento ausente: {text}"
    );
    assert!(
        !text.contains("event: change"),
        "nenhum evento de mudança pode chegar depois do logout: {text}"
    );
}

#[tokio::test]
async fn root_removal_emits_root_removed_before_closing_the_stream() {
    let temp = tempdir().expect("raiz temporária");
    let root = temp.path().join("raiz");
    fs::create_dir(&root).expect("raiz");
    let state = state_with_root(&root, false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let request = Request::builder()
        .method("GET")
        .uri("/api/roots/dados/events")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .expect("request SSE");
    let response = router(state.clone())
        .oneshot(request)
        .await
        .expect("resposta SSE");
    assert_eq!(response.status(), StatusCode::OK);

    fs::remove_dir_all(&root).expect("remove a raiz");

    let body = tokio::time::timeout(Duration::from_secs(3), response.into_body().collect())
        .await
        .expect("o stream precisa fechar após remover a raiz")
        .expect("corpo do SSE")
        .to_bytes();
    let text = String::from_utf8_lossy(&body);

    assert!(
        text.contains("event: root_removed"),
        "a remoção real precisa publicar root_removed antes do EOF: {text}"
    );
    assert!(
        !text.contains("event: error"),
        "remoção normal da raiz não é erro do watcher: {text}"
    );
}

#[tokio::test]
async fn events_respect_the_global_stream_cap_across_sessions() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let mut slots = Vec::new();

    for index in 0..state.config.sse_max_connections {
        let session_id = 10_000 + index as i64;
        slots.push(state.sse_slot(session_id).expect("vaga global").0);
    }

    let reply = send(
        &state,
        "GET",
        "/api/roots/dados/events",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(reply.body["code"], "muitas_conexoes_sse");

    drop(slots);
}

static SCAN_DELAY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct ScanDelay {
    _guard: std::sync::MutexGuard<'static, ()>,
}

impl ScanDelay {
    fn set(milliseconds: u64) -> Self {
        let guard = SCAN_DELAY_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        crate::filesystem::TEST_SCAN_DELAY_MS
            .store(milliseconds, std::sync::atomic::Ordering::Relaxed);
        Self { _guard: guard }
    }
}

impl Drop for ScanDelay {
    fn drop(&mut self) {
        crate::filesystem::TEST_SCAN_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);
    }
}

#[tokio::test]
async fn health_answers_while_a_slow_scan_runs_off_the_async_worker() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("a.txt"), b"a").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let _delay = ScanDelay::set(600);
    let started = Instant::now();

    let listing = tokio::spawn({
        let state = state.clone();
        let cookie = cookie.clone();
        async move {
            send(
                &state,
                "GET",
                "/api/roots/dados/entries?path=&limit=10",
                &[("cookie", &cookie)],
                None,
            )
            .await
        }
    });

    tokio::time::sleep(Duration::from_millis(50)).await;
    let health = send(&state, "GET", "/health", &[], None).await;
    let elapsed = started.elapsed();

    assert_eq!(health.status, StatusCode::OK);
    assert!(
        elapsed < Duration::from_millis(300),
        "o /health demorou {elapsed:?}; a varredura não pode ocupar o worker async"
    );
    assert_eq!(
        listing.await.expect("tarefa de listagem").status,
        StatusCode::OK
    );
}

fn state_with_roots_and_data(roots: &[(&str, &Path, bool)], data_dir: &Path) -> AppState {
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data_dir.to_path_buf(),
        roots: roots
            .iter()
            .map(|(name, path, read_only)| RootConfig {
                name: name.to_string(),
                path: fs::canonicalize(path).expect("raiz canônica"),
                read_only: *read_only,
            })
            .collect(),
        ..Config::default()
    };

    AppState::new(config, db::open_in_memory().expect("banco em memória"))
}

fn policy_body(path: &str, policy: &str) -> Value {
    json!({ "path": path, "on_conflict": policy })
}

#[tokio::test]
async fn file_operations_create_rename_copy_move_and_conflicts() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("a.txt"), b"alfa").expect("arquivo");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body("pasta", "refuse")),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    assert!(root.path().join("pasta").is_dir());

    let duplicate = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body("pasta", "refuse")),
    )
    .await;
    assert_eq!(duplicate.status, StatusCode::CONFLICT);
    assert_eq!(duplicate.body["code"], "conflito_destino");

    let renamed_folder = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body("pasta", "rename")),
    )
    .await;
    assert_eq!(renamed_folder.status, StatusCode::OK);
    assert_eq!(renamed_folder.body["path"], "pasta (1)");

    let renamed = send(
        &state,
        "POST",
        "/api/roots/dados/rename",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "a.txt", "new_name": "b.txt", "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(renamed.status, StatusCode::OK, "{:?}", renamed.body);
    assert!(!root.path().join("a.txt").exists());
    assert_eq!(fs::read(root.path().join("b.txt")).expect("b.txt"), b"alfa");

    use std::{
        fs::FileTimes,
        os::unix::fs::MetadataExt,
        time::{Duration, UNIX_EPOCH},
    };
    let copy_mtime = UNIX_EPOCH + Duration::from_millis(1_600_000_000_123);
    fs::set_permissions(
        root.path().join("b.txt"),
        std::os::unix::fs::PermissionsExt::from_mode(0o4640),
    )
    .expect("modo de origem");
    fs::File::options()
        .write(true)
        .open(root.path().join("b.txt"))
        .expect("abrir origem")
        .set_times(FileTimes::new().set_modified(copy_mtime))
        .expect("mtime da origem");

    let copied = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "b.txt",
            "target_root": "dados",
            "target_path": "pasta/copia.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);
    assert_eq!(
        fs::read(root.path().join("pasta/copia.txt")).expect("copia"),
        b"alfa"
    );
    let copied_metadata =
        fs::metadata(root.path().join("pasta/copia.txt")).expect("metadados da cópia");
    assert_eq!(
        copied_metadata.mode() & 0o777,
        0o640,
        "a cópia precisa preservar o modo sem bits especiais"
    );
    assert_eq!(copied_metadata.mode() & 0o7000, 0);
    assert_eq!(copied_metadata.mtime(), 1_600_000_000);

    let conflict = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "b.txt",
            "target_root": "dados",
            "target_path": "pasta/copia.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    assert_eq!(conflict.body["code"], "conflito_destino");

    let overwritten = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "b.txt",
            "target_root": "dados",
            "target_path": "pasta/copia.txt",
            "on_conflict": "overwrite"
        })),
    )
    .await;
    assert_eq!(overwritten.status, StatusCode::OK, "{:?}", overwritten.body);

    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(trash.status, StatusCode::OK);
    assert!(
        trash.body["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["path"] == "pasta/copia.txt")),
        "a sobrescrita precisa mandar o destino antigo para a lixeira"
    );

    let moved = send(
        &state,
        "POST",
        "/api/roots/dados/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "b.txt",
            "target_root": "dados",
            "target_path": "pasta/movido.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{:?}", moved.body);
    assert!(!root.path().join("b.txt").exists());
    assert_eq!(
        fs::read(root.path().join("pasta/movido.txt")).expect("movido"),
        b"alfa"
    );

    let copy_self = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "pasta/movido.txt",
            "target_root": "dados",
            "target_path": "pasta/movido.txt",
            "on_conflict": "overwrite"
        })),
    )
    .await;
    assert_eq!(copy_self.status, StatusCode::CONFLICT);
    assert_eq!(
        fs::read(root.path().join("pasta/movido.txt")).expect("movido intacto"),
        b"alfa"
    );

    let move_self = send(
        &state,
        "POST",
        "/api/roots/dados/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "pasta/movido.txt",
            "target_root": "dados",
            "target_path": "pasta/movido.txt",
            "on_conflict": "overwrite"
        })),
    )
    .await;
    assert_eq!(move_self.status, StatusCode::OK);
    assert_eq!(
        fs::read(root.path().join("pasta/movido.txt")).expect("movido idempotente"),
        b"alfa"
    );
}

#[tokio::test]
async fn cross_root_copy_is_real_copy_and_move_uses_trash() {
    let first = tempdir().expect("raiz um");
    let second = tempdir().expect("raiz dois");
    let data = tempdir().expect("dados");
    fs::write(first.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_roots_and_data(
        &[("um", first.path(), false), ("dois", second.path(), false)],
        data.path(),
    );
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let copied = send(
        &state,
        "POST",
        "/api/roots/um/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "nota.txt",
            "target_root": "dois",
            "target_path": "copia.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);
    assert_eq!(
        fs::read(second.path().join("copia.txt")).expect("cópia"),
        b"conteudo"
    );
    assert!(first.path().join("nota.txt").exists());

    let moved = send(
        &state,
        "POST",
        "/api/roots/um/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "nota.txt",
            "target_root": "dois",
            "target_path": "movido.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{:?}", moved.body);
    assert!(!first.path().join("nota.txt").exists());
    assert_eq!(
        fs::read(second.path().join("movido.txt")).expect("movido"),
        b"conteudo"
    );

    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert!(
        trash.body["items"].as_array().is_some_and(|items| items
            .iter()
            .any(|item| item["root"] == "um" && item["path"] == "nota.txt")),
        "o move entre raízes precisa deixar a origem recuperável na lixeira"
    );
}

#[tokio::test]
async fn folder_copy_and_move_across_roots_recurse_and_preserve_metadata() {
    use std::{
        os::unix::fs::{MetadataExt, PermissionsExt},
        time::{Duration, UNIX_EPOCH},
    };

    let first = tempdir().expect("raiz um");
    let second = tempdir().expect("raiz dois");
    let data = tempdir().expect("dados");
    let tree = first.path().join("arvore");
    fs::create_dir_all(tree.join("nivel2/nivel3")).expect("árvore");
    fs::write(tree.join("topo.txt"), b"topo").expect("topo");
    fs::write(tree.join("nivel2/meio.txt"), b"meio").expect("meio");
    let leaf = tree.join("nivel2/nivel3/fim.txt");
    fs::write(&leaf, b"fim").expect("fim");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o640)).expect("modo");
    let mtime = UNIX_EPOCH + Duration::from_millis(1_600_000_000_123);
    fs::File::options()
        .write(true)
        .open(&leaf)
        .expect("abrir folha")
        .set_times(fs::FileTimes::new().set_modified(mtime))
        .expect("mtime");

    let state = state_with_roots_and_data(
        &[("um", first.path(), false), ("dois", second.path(), false)],
        data.path(),
    );
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let copied = send(
        &state,
        "POST",
        "/api/roots/um/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore",
            "target_root": "dois",
            "target_path": "copia",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);
    assert!(first.path().join("arvore/nivel2/nivel3/fim.txt").exists());
    assert_eq!(
        fs::read(second.path().join("copia/nivel2/nivel3/fim.txt")).expect("cópia da folha"),
        b"fim"
    );
    assert_eq!(
        fs::read(second.path().join("copia/nivel2/meio.txt")).expect("cópia do meio"),
        b"meio"
    );
    let copied_leaf =
        fs::symlink_metadata(second.path().join("copia/nivel2/nivel3/fim.txt")).expect("metadados");
    assert_eq!(copied_leaf.mode() & 0o777, 0o640);
    assert_eq!(copied_leaf.mtime(), 1_600_000_000);
    assert_eq!(copied_leaf.mtime_nsec(), 123_000_000);

    let moved = send(
        &state,
        "POST",
        "/api/roots/um/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore",
            "target_root": "dois",
            "target_path": "movida",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(moved.status, StatusCode::OK, "{:?}", moved.body);
    assert!(!first.path().join("arvore").exists());
    assert_eq!(
        fs::read(second.path().join("movida/nivel2/nivel3/fim.txt")).expect("movida"),
        b"fim"
    );
    let moved_leaf = fs::symlink_metadata(second.path().join("movida/nivel2/nivel3/fim.txt"))
        .expect("metadados");
    assert_eq!(moved_leaf.mode() & 0o777, 0o640);
    assert_eq!(moved_leaf.mtime(), 1_600_000_000);

    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert!(
        trash.body["items"].as_array().is_some_and(|items| items
            .iter()
            .any(|item| item["root"] == "um" && item["path"] == "arvore")),
        "o move entre raízes precisa deixar a árvore na lixeira"
    );
}

#[tokio::test]
async fn trash_and_restore_non_empty_folder_across_devices() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let Ok(source_base) = tempfile::Builder::new()
        .prefix("cais-exdev-")
        .tempdir_in("/dev/shm")
    else {
        eprintln!("/dev/shm indisponível; fallback testado isoladamente na unidade");
        return;
    };
    let data = tempdir().expect("dados");
    if fs::metadata(source_base.path()).expect("origem").dev()
        == fs::metadata(data.path()).expect("dados").dev()
    {
        eprintln!("/dev/shm usa o mesmo dispositivo; fallback testado isoladamente na unidade");
        return;
    }

    let root_path = source_base.path().join("raiz");
    fs::create_dir_all(root_path.join("arvore/nivel2")).expect("raiz");
    fs::write(root_path.join("arvore/topo.txt"), b"topo").expect("topo");
    let leaf = root_path.join("arvore/nivel2/fim.txt");
    fs::write(&leaf, b"fim").expect("fim");
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o640)).expect("modo");

    let state = state_with_roots_and_data(&[("shm", &root_path, false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/shm/delete?path=arvore",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let id = deleted_body["id"].as_str().expect("id").to_string();
    assert!(!root_path.join("arvore").exists());
    let trashed = data.path().join("trash").join(&id);
    assert_eq!(
        fs::read(trashed.join("nivel2/fim.txt")).expect("cópia na lixeira"),
        b"fim"
    );
    let trashed_leaf = fs::symlink_metadata(trashed.join("nivel2/fim.txt")).expect("metadados");
    assert_eq!(trashed_leaf.mode() & 0o777, 0o640);
    assert!(
        trashed_leaf.mtime() > 0,
        "a cópia por EXDEV precisa preservar o mtime"
    );

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{:?}", restored.body);
    assert_eq!(
        fs::read(root_path.join("arvore/nivel2/fim.txt")).expect("restaurado"),
        b"fim"
    );
    let restored_leaf =
        fs::symlink_metadata(root_path.join("arvore/nivel2/fim.txt")).expect("metadados");
    assert_eq!(restored_leaf.mode() & 0o777, 0o640);
    assert!(!trashed.exists());
}

#[tokio::test]
async fn recursive_removal_aborts_when_tree_moves_out_of_root() {
    use std::os::unix::fs::MetadataExt;

    let Ok(source_base) = tempfile::Builder::new()
        .prefix("cais-remove-")
        .tempdir_in("/dev/shm")
    else {
        eprintln!("/dev/shm indisponível; remoção por descritor testada na unidade");
        return;
    };
    let data = tempdir().expect("dados");
    if fs::metadata(source_base.path()).expect("origem").dev()
        == fs::metadata(data.path()).expect("dados").dev()
    {
        eprintln!("/dev/shm usa o mesmo dispositivo; remoção por descritor testada na unidade");
        return;
    }

    let root_path = source_base.path().join("raiz");
    let tree = root_path.join("arvore");
    fs::create_dir_all(tree.join("nivel")).expect("árvore");
    for index in 0..100 {
        fs::write(
            tree.join(format!("nivel/arquivo-{index:03}.txt")),
            b"conteudo",
        )
        .expect("arquivo");
    }

    let state = state_with_roots_and_data(&[("shm", &root_path, false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let outside = source_base.path().join("fora");
    fs::create_dir(&outside).expect("fora");
    let outside_tree = outside.join("arvore");
    let tree_for_hook = tree.clone();
    let outside_for_hook = outside_tree.clone();
    crate::operations::set_remove_hook("nivel", move || {
        fs::rename(&tree_for_hook, &outside_for_hook).expect("move a árvore para fora da raiz");
    });

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/shm/delete?path=arvore",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted.status,
        StatusCode::CONFLICT,
        "mover a árvore durante a remoção precisa abortar: {:?}",
        deleted.body
    );
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    assert_eq!(deleted_body["code"], "remocao_abortada");

    let outside_files = fs::read_dir(outside_tree.join("nivel"))
        .expect("árvore movida preservada")
        .count();
    assert_eq!(
        outside_files, 100,
        "nenhum arquivo pode ser apagado depois de a árvore sair da raiz"
    );
    assert!(!tree.exists(), "o cenário moveu a árvore para fora da raiz");

    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(
        trash.body["items"].as_array().map(Vec::len),
        Some(1),
        "a cópia verificada precisa ficar registrada, não órfã"
    );
    let trash_id = trash.body["items"][0]["id"]
        .as_str()
        .expect("id do item preservado")
        .to_string();
    let preserved = data.path().join("trash").join(&trash_id);
    assert_eq!(
        fs::read_dir(preserved.join("nivel"))
            .expect("cópia preservada na lixeira")
            .count(),
        100,
        "a cópia registrada não pode ser apagada após o aborto"
    );
    assert!(
        db::get_trash(&state.db(), &trash_id)
            .expect("consulta")
            .is_some_and(|item| item.ready),
        "o item preservado precisa estar visível e restaurável"
    );

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{trash_id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(
        restored.status,
        StatusCode::OK,
        "a cópia preservada precisa ser recuperável: {:?}",
        restored.body
    );
    assert_eq!(
        fs::read_dir(tree.join("nivel"))
            .expect("árvore restaurada")
            .count(),
        100,
        "restaurar precisa devolver todos os arquivos preservados"
    );
}

#[tokio::test]
async fn upload_complete_never_changes_mode_through_symlink() {
    use std::os::unix::fs::MetadataExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let external = tempdir().expect("externo");
    let external_file = external.path().join("externo.txt");
    fs::write(&external_file, b"externo").expect("arquivo externo");
    fs::set_permissions(&external_file, fs::Permissions::from_mode(0o600)).expect("modo externo");
    let external_before = fs::metadata(&external_file).expect("metadados externos");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "novo.bin", "size": 4, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"novo".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK, "{:?}", chunk.body);

    let temp = std::path::PathBuf::from(
        db::get_upload(&state.db(), &id)
            .expect("consulta")
            .expect("upload")
            .temp_path,
    );
    let backup = temp.with_extension("backup");
    let temp_for_hook = temp.clone();
    let backup_for_hook = backup.clone();
    let external_for_hook = external_file.clone();
    crate::operations::set_upload_finalize_hook(&temp, move || {
        fs::rename(&temp_for_hook, &backup_for_hook).expect("guarda o temporário");
        symlink(&external_for_hook, &temp_for_hook).expect("troca o temporário por symlink");
    });

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        completed.status,
        StatusCode::CONFLICT,
        "o complete precisa recusar o temporário trocado: {:?}",
        completed.body
    );
    let completed_body: Value = serde_json::from_slice(&completed.body).expect("JSON");
    assert_eq!(completed_body["code"], "upload_alterado");

    let external_after = fs::metadata(&external_file).expect("metadados externos");
    assert_eq!(
        external_after.mode() & 0o777,
        0o600,
        "o arquivo externo não pode mudar de modo por symlink"
    );
    assert_eq!(external_after.ino(), external_before.ino());
    assert_eq!(
        fs::read(&external_file).expect("conteúdo externo"),
        b"externo",
        "o arquivo externo não pode ser tocado"
    );
    assert!(
        fs::symlink_metadata(&temp)
            .expect("symlink")
            .file_type()
            .is_symlink()
    );
    assert!(
        backup.exists(),
        "o arquivo real do upload continua preservado"
    );
}

#[tokio::test]
async fn concurrent_upload_chunks_do_not_reorder_bytes() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "corrida.bin", "size": 4, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let uri = format!("/api/uploads/{id}");

    let headers = [
        ("cookie", cookie.as_str()),
        ("x-csrf-token", csrf.as_str()),
        ("upload-offset", "0"),
    ];
    let first = send_raw(&state, "PATCH", &uri, &headers, Some(b"AAAA".to_vec()));
    let second = send_raw(&state, "PATCH", &uri, &headers, Some(b"BBBB".to_vec()));
    let (first, second) = tokio::join!(first, second);
    let statuses = [first.status, second.status];
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::OK)
            .count(),
        1,
        "exatamente um PATCH concorrente pode gravar: {statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::CONFLICT)
            .count(),
        1,
        "o outro PATCH precisa ser recusado com 409: {statuses:?}"
    );
    let rejected = if first.status == StatusCode::CONFLICT {
        &first
    } else {
        &second
    };
    let rejected_body: Value = serde_json::from_slice(&rejected.body).expect("JSON");
    assert!(
        matches!(
            rejected_body["code"].as_str(),
            Some("upload_em_andamento" | "offset_incorreto")
        ),
        "código de recusa inesperado: {}",
        rejected_body["code"]
    );

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    let bytes = fs::read(root.path().join("corrida.bin")).expect("arquivo final");
    assert!(
        bytes == b"AAAA" || bytes == b"BBBB",
        "os bytes não podem ser misturados ou reordenados: {bytes:?}"
    );
}

#[tokio::test]
async fn delete_refuses_target_swapped_to_symlink_after_check() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let external = tempdir().expect("externo");
    let external_file = external.path().join("externo.txt");
    fs::write(&external_file, b"externo").expect("externo");
    let target = root.path().join("toctou-delete");
    fs::write(&target, b"interno").expect("alvo");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let link_target = external_file.clone();
    let target_for_hook = target.clone();
    crate::operations::set_rename_hook("toctou-delete", move || {
        fs::remove_file(&target_for_hook).expect("remove alvo");
        symlink(&link_target, &target_for_hook).expect("troca por symlink");
    });

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=toctou-delete",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted.status,
        StatusCode::CONFLICT,
        "a troca do alvo precisa ser recusada: {:?}",
        deleted.body
    );
    assert_eq!(
        fs::read(&external_file).expect("externo intacto"),
        b"externo",
        "o alvo externo não pode ser movido nem apagado"
    );
    assert!(
        fs::symlink_metadata(&target)
            .expect("alvo devolvido")
            .file_type()
            .is_symlink(),
        "o rollback precisa devolver o symlink ao lugar"
    );
    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(
        trash.body["items"].as_array().map(Vec::len),
        Some(0),
        "nada pode ser registrado na lixeira"
    );
}

#[tokio::test]
async fn move_refuses_target_swapped_to_symlink_after_check() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let external = tempdir().expect("externo");
    let external_file = external.path().join("externo.txt");
    fs::write(&external_file, b"externo").expect("externo");
    fs::create_dir(root.path().join("pasta")).expect("pasta");
    let target = root.path().join("toctou-move");
    fs::write(&target, b"interno").expect("alvo");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let link_target = external_file.clone();
    let target_for_hook = target.clone();
    crate::operations::set_rename_hook("toctou-move", move || {
        fs::remove_file(&target_for_hook).expect("remove alvo");
        symlink(&link_target, &target_for_hook).expect("troca por symlink");
    });

    let moved = send(
        &state,
        "POST",
        "/api/roots/dados/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "toctou-move",
            "target_root": "dados",
            "target_path": "pasta/movido.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(moved.status, StatusCode::CONFLICT, "{:?}", moved.body);
    assert_eq!(
        fs::read(&external_file).expect("externo intacto"),
        b"externo"
    );
    assert!(
        fs::symlink_metadata(&target)
            .expect("alvo devolvido")
            .file_type()
            .is_symlink()
    );
    assert!(
        !root.path().join("pasta/movido.txt").exists(),
        "o destino não pode receber o alvo trocado"
    );
}

#[tokio::test]
async fn restore_refuses_trash_object_swapped_to_symlink_after_check() {
    use std::os::unix::fs::symlink;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let external = tempdir().expect("externo");
    let external_file = external.path().join("externo.txt");
    fs::write(&external_file, b"externo").expect("externo");
    fs::write(root.path().join("nota.txt"), b"original").expect("nota");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=nota.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let id = deleted_body["id"].as_str().expect("id").to_string();
    let trashed = data.path().join("trash").join(&id);

    let link_target = external_file.clone();
    let trashed_for_hook = trashed.clone();
    crate::operations::set_rename_hook(&id, move || {
        fs::remove_file(&trashed_for_hook).expect("remove objeto");
        symlink(&link_target, &trashed_for_hook).expect("troca por symlink");
    });

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::CONFLICT, "{:?}", restored.body);
    assert_eq!(
        fs::read(&external_file).expect("externo intacto"),
        b"externo"
    );
    assert!(!root.path().join("nota.txt").exists());
    assert!(
        fs::symlink_metadata(&trashed)
            .expect("objeto devolvido")
            .file_type()
            .is_symlink()
    );
}

#[tokio::test]
async fn hidden_names_are_refused_and_bidi_names_are_marked() {
    use std::os::unix::ffi::OsStringExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("ok.txt"), b"ok").expect("normal");
    fs::write(root.path().join(".cais-upload-escondido"), b"temp").expect("temporário");
    let bidi = root.path().join("\u{202E}txt.exe");
    fs::write(&bidi, b"bidi").expect("bidi");
    let invalid = root
        .path()
        .join(std::ffi::OsString::from_vec(b"ruim-\xFF.txt".to_vec()));
    fs::write(&invalid, b"invalido").expect("inválido");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let listing = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(listing.status, StatusCode::OK, "{:?}", listing.body);
    let entries = listing.body["entries"].as_array().expect("lista");
    assert!(
        entries.iter().all(|entry| !entry["name"]
            .as_str()
            .unwrap_or_default()
            .starts_with(".cais-upload-")),
        "temporário de upload não pode aparecer na listagem"
    );

    let normal = entries
        .iter()
        .find(|entry| entry["name"] == "ok.txt")
        .expect("normal");
    assert_eq!(normal["display_name"], "ok.txt");
    assert_eq!(normal["unsafe_name"], false);

    let bidi_entry = entries
        .iter()
        .find(|entry| {
            entry["name"]
                .as_str()
                .unwrap_or_default()
                .contains('\u{202E}')
        })
        .expect("nome bidi");
    assert_eq!(bidi_entry["unsafe_name"], true);
    assert_eq!(bidi_entry["display_name"], "\\u{202e}txt.exe");

    let invalid_entry = entries
        .iter()
        .find(|entry| entry["unsafe_name"] == true && entry["name"] != bidi_entry["name"])
        .expect("nome não UTF-8");
    assert!(
        invalid_entry["display_name"]
            .as_str()
            .unwrap_or_default()
            .contains('\u{FFFD}'),
        "bytes inválidos precisam aparecer marcados"
    );

    let raw = send(
        &state,
        "GET",
        "/api/roots/dados/raw?path=.cais-upload-escondido",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(raw.status, StatusCode::NOT_FOUND);
    let text = send(
        &state,
        "GET",
        "/api/roots/dados/file?path=.cais-upload-escondido&full=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(text.status, StatusCode::NOT_FOUND);
    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=.cais-upload-escondido",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::NOT_FOUND);
    assert!(root.path().join(".cais-upload-escondido").exists());
}

#[tokio::test]
async fn delete_to_trash_restore_conflict_and_empty() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("nota.txt"), b"original").expect("arquivo");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=nota.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let id = deleted_body["id"].as_str().expect("id").to_string();
    assert_eq!(deleted_body["size"], 8);
    assert!(deleted_body["deleted_at_ms"].is_number());
    assert!(
        deleted_body["expires_at_ms"].as_i64().unwrap_or(0)
            > deleted_body["deleted_at_ms"].as_i64().unwrap_or(0)
    );
    assert!(!root.path().join("nota.txt").exists());
    assert!(data.path().join("trash").join(&id).exists());

    fs::write(root.path().join("nota.txt"), b"novo").expect("arquivo novo");

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "overwrite"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{:?}", restored.body);
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("restaurado por cima"),
        b"original"
    );

    let second = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=nota.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(second.status, StatusCode::OK, "{:?}", second.body);
    let second_body: Value = serde_json::from_slice(&second.body).expect("JSON");
    let second_id = second_body["id"].as_str().expect("id").to_string();

    fs::write(root.path().join("nota.txt"), b"novo 2").expect("arquivo novo 2");

    let refused = send(
        &state,
        "POST",
        &format!("/api/trash/{second_id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(refused.status, StatusCode::CONFLICT);
    assert_eq!(refused.body["code"], "conflito_destino");

    let renamed = send(
        &state,
        "POST",
        &format!("/api/trash/{second_id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "rename"})),
    )
    .await;
    assert_eq!(renamed.status, StatusCode::OK, "{:?}", renamed.body);
    assert_eq!(renamed.body["path"], "nota (1).txt");
    assert_eq!(
        fs::read(root.path().join("nota (1).txt")).expect("restaurado renomeado"),
        b"original"
    );

    let emptied = send_raw(
        &state,
        "DELETE",
        "/api/trash",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(emptied.status, StatusCode::OK, "{:?}", emptied.body);
    let emptied_body: Value = serde_json::from_slice(&emptied.body).expect("JSON");
    assert!(emptied_body["removed"].as_u64().unwrap_or(0) >= 1);
    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(trash.body["items"].as_array().map(Vec::len), Some(0));
}

#[tokio::test]
async fn cleanup_removes_expired_trash_and_orphan_uploads() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let _cookies = setup_admin(&state).await;
    fs::create_dir_all(data.path().join("trash")).expect("lixeira");
    let trash_id = "vencido";
    fs::write(data.path().join("trash").join(trash_id), b"velho").expect("objeto");
    let now = db::now_ms();
    {
        let connection = state.db();
        db::insert_trash(
            &connection,
            &db::TrashRecord {
                id: trash_id.to_string(),
                root_name: "dados".to_string(),
                original_path: "velho.txt".to_string(),
                kind: "file".to_string(),
                size_bytes: 5,
                mode: 0o644,
                deleted_at_ms: now - 2_000,
                expires_at_ms: now - 1_000,
                deleted_by: "admin".to_string(),
                ready: true,
            },
        )
        .expect("item vencido");
    }

    let upload_temp = root.path().join(".cais-upload-vencido");
    fs::write(&upload_temp, b"parcial").expect("temporário");
    let orphan_temp_old = root.path().join(".cais-upload-orfao-velho");
    fs::write(&orphan_temp_old, b"orfao").expect("órfão antigo");
    let orphan_temp_new = root.path().join(".cais-upload-orfao-novo");
    fs::write(&orphan_temp_new, b"orfao").expect("órfão novo");
    let orphan_trash_old = data.path().join("trash").join("orfao-velho");
    fs::write(&orphan_trash_old, b"orfao").expect("lixeira órfã antiga");
    let orphan_trash_new = data.path().join("trash").join("orfao-novo");
    fs::write(&orphan_trash_new, b"orfao").expect("lixeira órfã nova");

    use std::time::SystemTime;
    let old_time = SystemTime::now() - Duration::from_secs(40 * 24 * 60 * 60);
    for path in [&orphan_temp_old, &orphan_trash_old] {
        fs::File::options()
            .write(true)
            .open(path)
            .expect("abre órfão")
            .set_times(fs::FileTimes::new().set_modified(old_time))
            .expect("mtime antigo");
    }

    {
        let connection = state.db();
        db::insert_upload(
            &connection,
            &db::UploadRecord {
                id: "upload-vencido".to_string(),
                user_id: 1,
                root_name: "dados".to_string(),
                target_path: "novo.bin".to_string(),
                temp_path: upload_temp.to_string_lossy().into_owned(),
                total_size: 10,
                offset: 7,
                mode: 0o644,
                mtime_ms: None,
                on_conflict: "refuse".to_string(),
                created_at_ms: now - 2_000,
                updated_at_ms: now - 2_000,
                expires_at_ms: now - 1_000,
            },
        )
        .expect("upload vencido");
    }

    let (trash, _, uploads) = state.cleanup_expired();
    assert_eq!(trash, 1, "só a lixeira vencida com metadado pode sair");
    assert_eq!(uploads, 2, "upload vencido mais o temporário órfão antigo");
    assert!(!data.path().join("trash").join(trash_id).exists());
    assert!(!upload_temp.exists());
    assert!(!orphan_temp_old.exists());
    assert!(
        orphan_trash_old.exists(),
        "objeto sem metadado e sem origem comprovada não pode ser apagado"
    );
    assert!(
        orphan_temp_new.exists(),
        "órfão recente pode ser de upload em curso"
    );
    assert!(
        orphan_trash_new.exists(),
        "órfão recente pode ser de inserção em curso"
    );
    assert!(
        db::get_trash(&state.db(), trash_id)
            .expect("consulta")
            .is_none()
    );
}

#[tokio::test]
async fn trash_registration_failure_keeps_origin_intact() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let source = root.path().join("importante.txt");
    fs::write(&source, b"conteudo que nao pode sumir").expect("origem");
    {
        let connection = state.db();
        connection
            .execute_batch(
                "CREATE TRIGGER falha_lixeira BEFORE INSERT ON trash_items
                 BEGIN SELECT RAISE(ABORT, 'falha simulada de registro'); END;",
            )
            .expect("gatilho de falha");
    }

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=importante.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "falha de registro precisa interromper a operação: {:?}",
        deleted.body
    );
    assert_eq!(
        fs::read(&source).expect("origem preservada"),
        b"conteudo que nao pode sumir"
    );
    let trash = data.path().join("trash");
    if trash.exists() {
        let objects = fs::read_dir(&trash)
            .expect("lixeira")
            .flatten()
            .filter(|entry| entry.file_name() != "meta")
            .count();
        assert_eq!(objects, 0, "nenhum objeto pode ficar sem registro");
    }
    let listed = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(listed.body["items"].as_array().map(Vec::len), Some(0));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn trash_registration_failure_on_exdev_keeps_origin_intact() {
    use std::os::unix::fs::MetadataExt;

    let Ok(source_base) = tempfile::Builder::new()
        .prefix("cais-register-")
        .tempdir_in("/dev/shm")
    else {
        eprintln!("/dev/shm indisponível; falha de registro EXDEV coberta pelo teste de unidade");
        return;
    };
    let data = tempdir().expect("dados");
    if fs::metadata(source_base.path()).expect("origem").dev()
        == fs::metadata(data.path()).expect("dados").dev()
    {
        eprintln!("/dev/shm usa o mesmo dispositivo; falha de registro EXDEV não aplicável");
        return;
    }
    let root_path = source_base.path().join("raiz");
    fs::create_dir_all(&root_path).expect("raiz");
    let source = root_path.join("importante.txt");
    fs::write(&source, b"conteudo em outro mount").expect("origem");

    let state = state_with_roots_and_data(&[("shm", &root_path, false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    {
        let connection = state.db();
        connection
            .execute_batch(
                "CREATE TRIGGER falha_lixeira BEFORE INSERT ON trash_items
                 BEGIN SELECT RAISE(ABORT, 'falha simulada de registro'); END;",
            )
            .expect("gatilho de falha");
    }

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/shm/delete?path=importante.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted.status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "falha de registro EXDEV precisa interromper antes da cópia: {:?}",
        deleted.body
    );
    assert_eq!(
        fs::read(&source).expect("origem preservada"),
        b"conteudo em outro mount"
    );
    let trash = data.path().join("trash");
    if trash.exists() {
        let objects = fs::read_dir(&trash)
            .expect("lixeira")
            .flatten()
            .filter(|entry| entry.file_name() != "meta")
            .count();
        assert_eq!(objects, 0, "a cópia EXDEV não pode existir sem registro");
    }
}

#[tokio::test]
async fn orphan_trash_cleanup_preserves_only_copy_and_restores_it() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let intact_source = root.path().join("preservado.txt");
    fs::write(&intact_source, b"origem intacta").expect("origem");
    let intact_metadata = fs::metadata(&intact_source).expect("metadados da origem");

    let missing_source = root.path().join("sumiu.txt");
    fs::write(&missing_source, b"x").expect("origem transitória");
    let missing_metadata = fs::metadata(&missing_source).expect("metadados transitórios");
    fs::remove_file(&missing_source).expect("remove origem transitória");

    let trash_dir = data.path().join("trash");
    fs::create_dir_all(&trash_dir).expect("lixeira");
    let now = db::now_ms();

    let intact_id = "orfao-origem-intacta";
    let intact_object = trash_dir.join(intact_id);
    fs::write(&intact_object, b"copia redundante").expect("objeto redundante");
    operations::write_trash_manifest(
        &trash_dir,
        &db::TrashRecord {
            id: intact_id.to_string(),
            root_name: "dados".to_string(),
            original_path: "preservado.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 14,
            mode: 0o644,
            deleted_at_ms: now,
            expires_at_ms: now + 60_000,
            deleted_by: "admin".to_string(),
            ready: false,
        },
        &intact_metadata,
    )
    .expect("manifesto com origem intacta");

    let lost_id = "orfao-unica-copia";
    let lost_object = trash_dir.join(lost_id);
    fs::write(&lost_object, b"unica copia").expect("única cópia");
    operations::write_trash_manifest(
        &trash_dir,
        &db::TrashRecord {
            id: lost_id.to_string(),
            root_name: "dados".to_string(),
            original_path: "sumiu.txt".to_string(),
            kind: "file".to_string(),
            size_bytes: 11,
            mode: 0o644,
            deleted_at_ms: now,
            expires_at_ms: now + 60_000,
            deleted_by: "admin".to_string(),
            ready: false,
        },
        &missing_metadata,
    )
    .expect("manifesto com origem ausente");

    let old_time = std::time::SystemTime::now() - Duration::from_secs(40 * 24 * 60 * 60);
    for path in [&intact_object, &lost_object] {
        fs::File::options()
            .write(true)
            .open(path)
            .expect("abre objeto")
            .set_times(fs::FileTimes::new().set_modified(old_time))
            .expect("mtime antigo");
    }

    let (removed, _, _) = state.cleanup_expired();
    assert_eq!(removed, 1, "só a cópia com origem comprovada pode sair");
    assert!(
        !intact_object.exists(),
        "cópia redundante com origem intacta pode ser limpa"
    );
    assert!(
        lost_object.exists(),
        "cópia sem origem não pode ser apagada pela limpeza"
    );
    assert!(
        db::get_trash(&state.db(), lost_id)
            .expect("consulta")
            .is_some_and(|item| item.ready),
        "a cópia sem origem precisa ser registrada e recuperável"
    );

    let listed = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(listed.body["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed.body["items"][0]["id"], lost_id);

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{lost_id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{:?}", restored.body);
    assert_eq!(
        fs::read(root.path().join("sumiu.txt")).expect("cópia restaurada"),
        b"unica copia"
    );
}

#[tokio::test]
async fn pending_trash_is_reconciled_without_losing_the_only_copy() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let present = root.path().join("presente.txt");
    fs::write(&present, b"presente").expect("origem");
    let trash_dir = data.path().join("trash");
    fs::create_dir_all(&trash_dir).expect("lixeira");
    let old = db::now_ms() - 120_000;

    let only_id = "pendente-unica-copia";
    fs::write(trash_dir.join(only_id), b"unica copia").expect("objeto pendente");
    let redundant_id = "pendente-redundante";
    fs::write(trash_dir.join(redundant_id), b"presente").expect("cópia redundante");
    {
        let connection = state.db();
        for (id, path, size, deleted_at) in [
            (only_id, "sumiu.txt", 11, old),
            (redundant_id, "presente.txt", 8, old),
        ] {
            db::insert_trash(
                &connection,
                &db::TrashRecord {
                    id: id.to_string(),
                    root_name: "dados".to_string(),
                    original_path: path.to_string(),
                    kind: "file".to_string(),
                    size_bytes: size,
                    mode: 0o644,
                    deleted_at_ms: deleted_at,
                    expires_at_ms: deleted_at + 86_400_000,
                    deleted_by: "admin".to_string(),
                    ready: false,
                },
            )
            .expect("reserva pendente");
        }
    }

    let (_, _, _) = state.cleanup_expired();
    assert!(
        db::get_trash(&state.db(), only_id)
            .expect("consulta")
            .is_some_and(|item| item.ready),
        "a única cópia precisa ser confirmada, não apagada"
    );
    assert!(
        trash_dir.join(only_id).exists(),
        "o objeto da única cópia precisa continuar na lixeira"
    );
    assert!(
        db::get_trash(&state.db(), redundant_id)
            .expect("consulta")
            .is_none(),
        "cópia pendente com origem intacta pode ser descartada"
    );
    assert!(
        !trash_dir.join(redundant_id).exists(),
        "o objeto redundante precisa sair"
    );
    assert_eq!(fs::read(&present).expect("origem preservada"), b"presente");

    let listed = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(listed.body["items"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed.body["items"][0]["id"], only_id);
}

// O lock fica preso durante os awaits de propósito: o umask é do processo e os
// testes de snapshot o mudam em paralelo.
#[allow(clippy::await_holding_lock)]
#[tokio::test]
async fn upload_resumes_with_offsets_and_completes_with_metadata() {
    let _umask_test_lock = crate::update::UMASK_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "grande.bin",
            "size": 9,
            "on_conflict": "refuse",
            "mtime_ms": 1_600_000_000_000i64
        })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    assert_eq!(created.body["offset"], 0);

    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"1234".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK, "{:?}", chunk.body);
    let chunk_body: Value = serde_json::from_slice(&chunk.body).expect("JSON");
    assert_eq!(chunk_body["offset"], 4);

    let listing = send(
        &state,
        "GET",
        "/api/roots/dados/entries?path=",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert!(
        listing.body["entries"]
            .as_array()
            .is_some_and(|entries| entries.iter().all(|entry| !entry["name"]
                .as_str()
                .unwrap_or_default()
                .starts_with(".cais-upload-"))),
        "o temporário de upload não pode aparecer na listagem"
    );

    let resumed = send(
        &state,
        "GET",
        &format!("/api/uploads/{id}"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(resumed.status, StatusCode::OK);
    assert_eq!(resumed.body["offset"], 4);

    let second = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "4"),
        ],
        Some(b"56".to_vec()),
    )
    .await;
    assert_eq!(second.status, StatusCode::OK);

    let third = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "6"),
        ],
        Some(b"789".to_vec()),
    )
    .await;
    assert_eq!(third.status, StatusCode::OK, "{:?}", third.body);

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    assert_eq!(
        fs::read(root.path().join("grande.bin")).expect("arquivo"),
        b"123456789"
    );
    let completed_body: Value = serde_json::from_slice(&completed.body).expect("JSON");
    assert_eq!(completed_body["size"], 9);

    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(root.path().join("grande.bin")).expect("metadados");
    assert_eq!(
        metadata.mode() & 0o777,
        crate::operations::upload_mode(),
        "o upload precisa respeitar o umask"
    );
    assert_eq!(metadata.mtime(), 1_600_000_000);
}

#[tokio::test]
async fn upload_reconciles_after_drop_and_rejects_bad_offsets() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "retoma.bin", "size": 8, "on_conflict": "refuse"})),
    )
    .await;
    let id = created.body["upload_id"].as_str().expect("id").to_string();

    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"1234".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK);

    let temp = fs::read_dir(root.path())
        .expect("raiz")
        .flatten()
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".cais-upload-")
        })
        .expect("temporário")
        .path();
    {
        use std::io::Write;
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&temp)
            .expect("temporário aberto");
        file.write_all(b"x").expect("byte extra");
        file.flush().expect("flush");
    }

    let status = send(
        &state,
        "GET",
        &format!("/api/uploads/{id}"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status.status, StatusCode::OK);
    assert_eq!(
        status.body["offset"], 5,
        "o status precisa reconciliar o arquivo real"
    );

    let stale = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "4"),
        ],
        Some(b"56".to_vec()),
    )
    .await;
    assert_eq!(stale.status, StatusCode::CONFLICT);
    let stale_body: Value = serde_json::from_slice(&stale.body).expect("JSON");
    assert_eq!(stale_body["code"], "offset_incorreto");
    assert_eq!(stale_body["offset"], 5);

    let resumed = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "5"),
        ],
        Some(b"567".to_vec()),
    )
    .await;
    assert_eq!(resumed.status, StatusCode::OK);
    let resumed_body: Value = serde_json::from_slice(&resumed.body).expect("JSON");
    assert_eq!(resumed_body["offset"], 8);

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
}

#[tokio::test]
async fn upload_overwrite_preserves_existing_mode_and_keeps_temp_private() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let target = root.path().join("alvo.bin");
    fs::write(&target, b"antigo").expect("arquivo");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).expect("modo antigo");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "alvo.bin", "size": 4, "on_conflict": "overwrite"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let temp = db::get_upload(&state.db(), &id)
        .expect("consulta")
        .expect("upload")
        .temp_path;

    assert_eq!(
        fs::metadata(&temp)
            .expect("temporário")
            .permissions()
            .mode()
            & 0o777,
        0o600,
        "o temporário nasce 0600 e não pode herdar o modo final antes da hora"
    );

    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"novo".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK, "{:?}", chunk.body);
    assert_eq!(
        fs::metadata(&temp)
            .expect("temporário")
            .permissions()
            .mode()
            & 0o777,
        0o600,
        "o chunk não pode deixar o temporário legível para outros"
    );

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    assert_eq!(
        fs::metadata(&target).expect("destino").permissions().mode() & 0o777,
        0o600,
        "a sobrescrita precisa preservar o modo do arquivo substituído"
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn upload_overwrite_preserves_owner_acl_and_xattrs() {
    use std::os::unix::fs::MetadataExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let target = root.path().join("alvo-acl.bin");
    fs::write(&target, b"antigo").expect("arquivo");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).expect("modo antigo");
    let acl = std::process::Command::new("setfacl")
        .args(["-m", "u:nobody:r--"])
        .arg(&target)
        .status()
        .expect("setfacl disponível");
    assert!(acl.success(), "não foi possível preparar a ACL de teste");
    set_xattr(&target, "user.cais-upload", b"preservar");

    let before = fs::metadata(&target).expect("metadados antes");
    let acl_before = get_xattr(&target, "system.posix_acl_access").expect("ACL antes");
    let xattr_before = get_xattr(&target, "user.cais-upload").expect("xattr antes");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "alvo-acl.bin", "size": 4, "on_conflict": "overwrite"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"novo".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK, "{:?}", chunk.body);

    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    assert_eq!(fs::read(&target).expect("conteúdo"), b"novo");

    let after = fs::metadata(&target).expect("metadados depois");
    assert_eq!(after.mode() & 0o777, 0o640, "o modo precisa sobreviver");
    assert_eq!(after.uid(), before.uid(), "o dono precisa sobreviver");
    assert_eq!(after.gid(), before.gid(), "o grupo precisa sobreviver");
    assert_eq!(
        get_xattr(&target, "system.posix_acl_access"),
        Some(acl_before),
        "a ACL nomeada precisa sobreviver à sobrescrita"
    );
    assert_eq!(
        get_xattr(&target, "user.cais-upload"),
        Some(xattr_before),
        "xattrs comuns precisam sobreviver à sobrescrita"
    );
}

#[tokio::test]
async fn failed_upload_complete_resets_temp_to_private_mode() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let destination_dir = root.path().join("travada");
    fs::create_dir(&destination_dir).expect("pasta");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "travada/novo.bin", "size": 4, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"novo".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK);

    fs::set_permissions(&destination_dir, fs::Permissions::from_mode(0o500)).expect("trava");
    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        completed.status,
        StatusCode::FORBIDDEN,
        "o rename sem permissão precisa ser recusado: {:?}",
        completed.body
    );

    let temp = db::get_upload(&state.db(), &id)
        .expect("consulta")
        .expect("upload ainda existe")
        .temp_path;
    assert_eq!(
        fs::metadata(&temp)
            .expect("temporário")
            .permissions()
            .mode()
            & 0o777,
        0o600,
        "falha no rename não pode deixar o temporário em 0644"
    );
    fs::set_permissions(&destination_dir, fs::Permissions::from_mode(0o755)).expect("destrava");
}

#[tokio::test]
async fn copy_preserves_acl_and_extended_attributes() {
    use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};

    let first = tempdir().expect("raiz um");
    let second = tempdir().expect("raiz dois");
    let data = tempdir().expect("dados");
    let source = first.path().join("acl.txt");
    fs::write(&source, b"conteudo com acl").expect("origem");
    fs::set_permissions(&source, fs::Permissions::from_mode(0o640)).expect("modo");

    let acl = std::process::Command::new("setfacl")
        .args(["-m", "u:nobody:r--"])
        .arg(&source)
        .status()
        .expect("setfacl disponível");
    assert!(acl.success(), "não foi possível preparar a ACL de teste");

    let xattr_name = c"user.cais_copy_test";
    let xattr_value = b"preservado";
    let source_c = std::ffi::CString::new(source.as_os_str().as_bytes()).expect("caminho");
    let written = unsafe {
        libc::setxattr(
            source_c.as_ptr(),
            xattr_name.as_ptr(),
            xattr_value.as_ptr().cast(),
            xattr_value.len(),
            0,
        )
    };
    assert_eq!(written, 0, "xattr de teste");

    let state = state_with_roots_and_data(
        &[("um", first.path(), false), ("dois", second.path(), false)],
        data.path(),
    );
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let copied = send(
        &state,
        "POST",
        "/api/roots/um/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "acl.txt",
            "target_root": "dois",
            "target_path": "acl-copia.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);
    let destination = second.path().join("acl-copia.txt");
    assert_eq!(
        fs::metadata(&destination)
            .expect("destino")
            .permissions()
            .mode()
            & 0o777,
        0o640
    );

    let destination_c =
        std::ffi::CString::new(destination.as_os_str().as_bytes()).expect("caminho");
    let mut buffer = [0u8; 64];
    let read = unsafe {
        libc::getxattr(
            destination_c.as_ptr(),
            xattr_name.as_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
        )
    };
    assert_eq!(
        &buffer[..usize::try_from(read).expect("tamanho")],
        xattr_value
    );

    let acl_output = std::process::Command::new("getfacl")
        .args(["-cp"])
        .arg(&destination)
        .output()
        .expect("getfacl disponível");
    assert!(
        String::from_utf8_lossy(&acl_output.stdout).contains("user:nobody:r--"),
        "a ACL precisa sobreviver à cópia: {}",
        String::from_utf8_lossy(&acl_output.stdout)
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn copy_folder_with_restrictive_acl_preserves_content_and_acl() {
    use std::os::unix::fs::PermissionsExt;

    let first = tempdir().expect("raiz um");
    let second = tempdir().expect("raiz dois");
    let data = tempdir().expect("dados");
    let source = first.path().join("arvore");
    let restricted = source.join("nivel1");
    fs::create_dir_all(restricted.join("nivel2/nivel3")).expect("árvore");
    fs::write(
        restricted.join("nivel2/nivel3/arquivo.txt"),
        b"conteudo preservado",
    )
    .expect("arquivo");

    let acl = std::process::Command::new("setfacl")
        .args([
            "-m",
            "u:nobody:r-x",
            "-m",
            "u::r-x",
            "-m",
            "g::r-x",
            "-m",
            "m::r-x",
        ])
        .arg(&restricted)
        .status()
        .expect("setfacl disponível");
    assert!(acl.success(), "não foi possível preparar a ACL restritiva");
    let source_mode = fs::metadata(&restricted)
        .expect("modo restrito")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(
        source_mode & 0o200,
        0,
        "a ACL precisa bloquear escrita do dono antes da cópia"
    );

    // O destino também herda uma ACL default restritiva do pai; a cópia
    // precisa de escrita garantida enquanto monta os filhos.
    let default_acl = std::process::Command::new("setfacl")
        .args([
            "-d", "-m", "u::r-x", "-m", "g::r-x", "-m", "m::r-x", "-m", "o::---",
        ])
        .arg(second.path())
        .status()
        .expect("setfacl disponível");
    assert!(
        default_acl.success(),
        "não foi possível preparar a ACL default"
    );

    let state = state_with_roots_and_data(
        &[("um", first.path(), false), ("dois", second.path(), false)],
        data.path(),
    );
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let copied = send(
        &state,
        "POST",
        "/api/roots/um/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore",
            "target_root": "dois",
            "target_path": "arvore-copia",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);

    let destination = second.path().join("arvore-copia");
    assert_eq!(
        fs::read(destination.join("nivel1/nivel2/nivel3/arquivo.txt")).expect("conteúdo copiado"),
        b"conteudo preservado"
    );
    assert_eq!(
        fs::metadata(destination.join("nivel1"))
            .expect("modo do destino")
            .permissions()
            .mode()
            & 0o777,
        source_mode,
        "o modo restritivo entra só depois dos filhos"
    );
    let acl_output = std::process::Command::new("getfacl")
        .args(["-cp"])
        .arg(destination.join("nivel1"))
        .output()
        .expect("getfacl disponível");
    let acl_text = String::from_utf8_lossy(&acl_output.stdout);
    assert!(
        acl_text.contains("user:nobody:r-x") && acl_text.contains("mask::r-x"),
        "a ACL restritiva precisa sobreviver à cópia: {acl_text}"
    );

    // Devolve escrita para os temporários poderem ser limpos no fim do teste.
    for path in [
        restricted.clone(),
        restricted.join("nivel2"),
        restricted.join("nivel2/nivel3"),
        destination.join("nivel1"),
        destination.join("nivel1/nivel2"),
        destination.join("nivel1/nivel2/nivel3"),
    ] {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o755));
    }
}

#[tokio::test]
async fn trash_restore_and_empty_handle_read_only_tree() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let directory = root.path().join("preservada");
    fs::create_dir(&directory).expect("pasta");
    let file = directory.join("arquivo.txt");
    fs::write(&file, b"conteudo em 0400").expect("arquivo");

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=preservada",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let first_id = deleted_body["id"].as_str().expect("id").to_string();
    let first_object = data.path().join("trash").join(&first_id);
    fs::set_permissions(&first_object, fs::Permissions::from_mode(0o555))
        .expect("objeto somente leitura");
    fs::set_permissions(
        first_object.join("arquivo.txt"),
        fs::Permissions::from_mode(0o400),
    )
    .expect("arquivo somente leitura");
    state
        .db()
        .execute(
            "UPDATE trash_items SET mode = ?1 WHERE id = ?2",
            rusqlite::params![0o555_i64, &first_id],
        )
        .expect("modo registrado da pasta");

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{first_id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{:?}", restored.body);
    assert_eq!(
        fs::read(&file).expect("conteúdo restaurado"),
        b"conteudo em 0400"
    );
    assert_eq!(
        fs::metadata(&directory)
            .expect("pasta restaurada")
            .permissions()
            .mode()
            & 0o777,
        0o555,
        "o modo original da pasta precisa voltar"
    );
    assert_eq!(
        fs::metadata(&file).expect("arquivo restaurado").mode() & 0o777,
        0o400,
        "o modo original do arquivo precisa voltar"
    );

    // Remove a restrição só para colocar o item de volta na lixeira; em
    // seguida o objeto da lixeira fica 0555/0400 para testar o esvaziamento.
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o755))
        .expect("libera a pasta para nova remoção");
    let deleted_again = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=preservada",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted_again.status,
        StatusCode::OK,
        "{:?}",
        deleted_again.body
    );
    let second_body: Value = serde_json::from_slice(&deleted_again.body).expect("JSON");
    let second_id = second_body["id"].as_str().expect("id").to_string();
    let second_object = data.path().join("trash").join(&second_id);
    fs::set_permissions(&second_object, fs::Permissions::from_mode(0o555))
        .expect("objeto da segunda remoção somente leitura");
    fs::set_permissions(
        second_object.join("arquivo.txt"),
        fs::Permissions::from_mode(0o400),
    )
    .expect("arquivo da segunda remoção somente leitura");
    state
        .db()
        .execute(
            "UPDATE trash_items SET mode = ?1 WHERE id = ?2",
            rusqlite::params![0o555_i64, &second_id],
        )
        .expect("modo registrado da segunda pasta");

    let emptied = send_raw(
        &state,
        "DELETE",
        "/api/trash",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(emptied.status, StatusCode::OK, "{:?}", emptied.body);
    let emptied_body: Value = serde_json::from_slice(&emptied.body).expect("JSON");
    assert_eq!(emptied_body["removed"], 1, "{:?}", emptied_body);
    assert_eq!(emptied_body["failed"], 0, "{:?}", emptied_body);
    assert!(!directory.exists());
    assert!(!second_object.exists());
    assert!(
        db::get_trash(&state.db(), &second_id)
            .expect("consulta")
            .is_none()
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn trash_restore_read_only_tree_across_devices() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let Ok(base) = tempfile::Builder::new()
        .prefix("cais-ro-")
        .tempdir_in("/dev/shm")
    else {
        eprintln!("/dev/shm indisponível; restore 0555 entre mounts não aplicável");
        return;
    };
    let data = tempdir().expect("dados");
    if fs::metadata(base.path()).expect("origem").dev()
        == fs::metadata(data.path()).expect("dados").dev()
    {
        eprintln!("/dev/shm usa o mesmo dispositivo; restore 0555 entre mounts não aplicável");
        return;
    }

    let root_path = base.path().join("raiz");
    fs::create_dir_all(&root_path).expect("raiz");
    let directory = root_path.join("preservada");
    fs::create_dir(&directory).expect("pasta");
    let file = directory.join("arquivo.txt");
    fs::write(&file, b"conteudo entre mounts").expect("arquivo");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o400)).expect("modo do arquivo");
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o555)).expect("modo da pasta");

    let state = state_with_roots_and_data(&[("shm", &root_path, false)], data.path());
    // No EXDEV o rename devolve EXDEV antes da checagem de escrita; a cópia e
    // a remoção da origem precisam funcionar com a pasta 0555.
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/shm/delete?path=preservada",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    let body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let id = body["id"].as_str().expect("id").to_string();

    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::OK, "{:?}", restored.body);
    assert_eq!(
        fs::read(&file).expect("conteúdo restaurado entre mounts"),
        b"conteudo entre mounts"
    );
    assert_eq!(
        fs::metadata(&directory)
            .expect("pasta restaurada")
            .permissions()
            .mode()
            & 0o777,
        0o555
    );
    assert_eq!(
        fs::metadata(&file).expect("arquivo restaurado").mode() & 0o777,
        0o400
    );

    let _ = fs::set_permissions(&directory, fs::Permissions::from_mode(0o755));
}

#[tokio::test]
async fn upload_chunk_respects_read_only_root() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), true)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let temp = root.path().join(".cais-upload-teste");
    fs::write(&temp, b"").expect("temporário");
    let now = db::now_ms();
    db::insert_upload(
        &state.db(),
        &db::UploadRecord {
            id: "upload-read-only".to_string(),
            user_id: 1,
            root_name: "dados".to_string(),
            target_path: "novo.bin".to_string(),
            temp_path: temp.to_string_lossy().into_owned(),
            total_size: 4,
            offset: 0,
            mode: 0o644,
            mtime_ms: None,
            on_conflict: "refuse".to_string(),
            created_at_ms: now,
            updated_at_ms: now,
            expires_at_ms: now.saturating_add(3_600_000),
        },
    )
    .expect("upload");

    let chunk = send_raw(
        &state,
        "PATCH",
        "/api/uploads/upload-read-only",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"abcd".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::FORBIDDEN);
    assert_eq!(
        fs::metadata(&temp).expect("temporário").len(),
        0,
        "raiz somente leitura não pode receber bytes"
    );

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "outro.bin", "size": 4, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn expired_upload_lock_releases_for_the_next_chunk() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "lease.bin", "size": 4, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let now = db::now_ms();

    {
        let connection = state.db();
        connection
            .execute(
                "UPDATE uploads SET lock_owner = 'abandonado', lock_expires_at_ms = ?1 WHERE id = ?2",
                rusqlite::params![now.saturating_add(60_000), &id],
            )
            .expect("lock ativo");
    }
    let blocked = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"abcd".to_vec()),
    )
    .await;
    assert_eq!(blocked.status, StatusCode::CONFLICT);
    let blocked_body: Value = serde_json::from_slice(&blocked.body).expect("JSON");
    assert_eq!(blocked_body["code"], "upload_em_andamento");

    {
        let connection = state.db();
        connection
            .execute(
                "UPDATE uploads SET lock_expires_at_ms = ?1 WHERE id = ?2",
                rusqlite::params![now.saturating_sub(1), &id],
            )
            .expect("lock vencido");
    }
    let resumed = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"abcd".to_vec()),
    )
    .await;
    assert_eq!(
        resumed.status,
        StatusCode::OK,
        "lock abandonado precisa liberar sozinho: {:?}",
        resumed.body
    );

    let owner: Option<String> = state
        .db()
        .query_row(
            "SELECT lock_owner FROM uploads WHERE id = ?1",
            [&id],
            |row| row.get(0),
        )
        .expect("consulta lock");
    assert_eq!(owner, None, "o lease precisa ser liberado ao fim do chunk");
}

#[tokio::test]
async fn trash_list_is_paginated_by_cursor() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for name in ["um.txt", "dois.txt", "tres.txt"] {
        fs::write(root.path().join(name), b"nota").expect("arquivo");
    }
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    for name in ["um.txt", "dois.txt", "tres.txt"] {
        let deleted = send_raw(
            &state,
            "DELETE",
            &format!("/api/roots/dados/delete?path={name}"),
            &[("cookie", &cookie), ("x-csrf-token", &csrf)],
            None,
        )
        .await;
        assert_eq!(deleted.status, StatusCode::OK, "{:?}", deleted.body);
    }

    let first = send(
        &state,
        "GET",
        "/api/trash?limit=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{:?}", first.body);
    assert_eq!(first.body["items"].as_array().map(Vec::len), Some(2));
    let cursor = first.body["next_cursor"]
        .as_str()
        .expect("cursor da primeira página")
        .to_string();

    let second = send(
        &state,
        "GET",
        &format!("/api/trash?limit=2&cursor={cursor}"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(second.status, StatusCode::OK, "{:?}", second.body);
    assert_eq!(second.body["items"].as_array().map(Vec::len), Some(1));
    assert!(second.body["next_cursor"].is_null());

    let first_ids: Vec<&str> = first.body["items"]
        .as_array()
        .expect("itens")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    let second_ids: Vec<&str> = second.body["items"]
        .as_array()
        .expect("itens")
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    assert!(
        first_ids.iter().all(|id| !second_ids.contains(id)),
        "as páginas não podem repetir itens"
    );
}

fn search_uri(
    root: &str,
    query: &str,
    mode: &str,
    limit: usize,
    cursor: Option<&str>,
    search_id: &str,
    generation: u64,
) -> String {
    let mut uri = format!(
        "/api/roots/{root}/search?q={query}&mode={mode}&limit={limit}&search_id={search_id}&generation={generation}"
    );
    if let Some(cursor) = cursor {
        uri.push_str("&cursor=");
        uri.push_str(cursor);
    }
    uri
}

#[tokio::test]
async fn search_by_name_glob_is_case_insensitive_and_paginated() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for name in ["Alpha.RS", "beta.rs", "gamma.txt"] {
        fs::write(root.path().join(name), b"x").expect("arquivo");
    }
    fs::create_dir_all(root.path().join("docs")).expect("docs");
    fs::write(root.path().join("docs/manual.Rs"), b"x").expect("manual");
    fs::create_dir_all(root.path().join("node_modules")).expect("node_modules");
    fs::write(root.path().join("node_modules/oculto.rs"), b"x").expect("oculto");
    fs::create_dir_all(root.path().join(".git")).expect(".git");
    fs::write(root.path().join(".git/config.rs"), b"x").expect("config");
    let outside = tempdir().expect("fora");
    fs::write(outside.path().join("externo.rs"), b"x").expect("externo");
    std::os::unix::fs::symlink(
        outside.path().join("externo.rs"),
        root.path().join("externo.rs"),
    )
    .expect("link externo");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let mut found = Vec::new();
    let mut cursor: Option<String> = None;
    let mut skipped_symlinks = 0u64;
    for generation in 1..=10 {
        let reply = send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "*.rs",
                "name",
                1,
                cursor.as_deref(),
                "busca-glob-01",
                generation,
            ),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
        skipped_symlinks = skipped_symlinks.max(
            reply.body["stats"]["skipped_symlinks"]
                .as_u64()
                .unwrap_or(0),
        );
        for item in reply.body["items"].as_array().expect("itens") {
            found.push(item["path"].as_str().expect("path").to_string());
        }
        cursor = reply.body["next_cursor"].as_str().map(str::to_string);
        if generation == 1 {
            // A árvore muda entre páginas: o cursor não pode repetir nem
            // pular o que ainda está depois dele.
            fs::remove_file(root.path().join("beta.rs")).expect("remover beta");
        }
        if cursor.is_none() {
            break;
        }
    }

    assert_eq!(
        found,
        vec!["Alpha.RS", "docs/manual.Rs"],
        "glob sem maiúsculas, paginado e estável com a árvore mudando"
    );
    assert!(
        skipped_symlinks >= 1,
        "symlink externo precisa ser recusado"
    );
}

#[tokio::test]
async fn search_content_returns_line_and_skips_binary_gitignore_and_symlink() {
    let root = tempdir().expect("raiz");
    let outside = tempdir().expect("fora");
    let data = tempdir().expect("dados");
    fs::write(outside.path().join("externo.txt"), b"segredo externo").expect("externo");
    std::os::unix::fs::symlink(
        outside.path().join("externo.txt"),
        root.path().join("link.txt"),
    )
    .expect("link");

    fs::write(
        root.path().join("mantido.txt"),
        b"primeira\nsegredo na linha dois\nterceira",
    )
    .expect("mantido");
    fs::write(root.path().join("ignorado.txt"), b"segredo ignorado").expect("ignorado");
    fs::write(root.path().join("binario.bin"), b"\0segredo binario").expect("binario");
    fs::create_dir_all(root.path().join("sub")).expect("sub");
    fs::write(root.path().join("sub/arquivo.txt"), b"segredo na subpasta").expect("sub");
    fs::write(root.path().join(".gitignore"), b"ignorado.txt\nsub/\n").expect("gitignore");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "segredo", "content", 20, None, "busca-conteudo", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);

    let items = reply.body["items"].as_array().expect("itens");
    assert_eq!(items.len(), 1, "{:?}", reply.body);
    assert_eq!(items[0]["path"], "mantido.txt");
    let matches = items[0]["matches"].as_array().expect("trechos");
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0]["line"], 2);
    assert!(
        matches[0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("segredo na linha dois")),
        "{:?}",
        matches[0]
    );

    assert!(reply.body["stats"]["skipped_binary"].as_u64().unwrap_or(0) >= 1);
    assert!(reply.body["stats"]["skipped_ignored"].as_u64().unwrap_or(0) >= 2);
    assert!(
        items
            .iter()
            .all(|item| item["path"] != "link.txt" && item["path"] != "ignorado.txt"),
        "symlink externo e .gitignore não podem aparecer"
    );
}

#[tokio::test]
async fn search_truncates_at_the_configured_result_limit() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for name in ["um.txt", "dois.txt", "tres.txt", "quatro.txt"] {
        fs::write(root.path().join(name), b"alvo").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_max_results: 2,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "alvo", "content", 100, None, "busca-limite", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert_eq!(reply.body["items"].as_array().map(Vec::len), Some(2));
    assert_eq!(reply.body["truncated"], true);
    assert_eq!(reply.body["reason"], "limite");
    assert!(reply.body["next_cursor"].is_string());
}

#[tokio::test]
async fn search_truncates_by_time() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..30 {
        fs::write(root.path().join(format!("arquivo-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 50,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    crate::search::TEST_SEARCH_DELAY_MS.store(20, std::sync::atomic::Ordering::Relaxed);
    let timed = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 50, None, "busca-tempo-01", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    assert_eq!(timed.status, StatusCode::OK, "{:?}", timed.body);
    assert_eq!(timed.body["truncated"], true);
    assert_eq!(timed.body["reason"], "tempo");
}

#[tokio::test]
async fn search_cancels_the_previous_generation() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..30 {
        fs::write(root.path().join(format!("arquivo-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    crate::search::TEST_SEARCH_DELAY_MS.store(20, std::sync::atomic::Ordering::Relaxed);
    let first_uri = search_uri("dados", "*.txt", "name", 50, None, "busca-cancela-1", 1);
    let first_headers = [("cookie", cookie.as_str())];
    let first = send(&state, "GET", &first_uri, &first_headers, None);
    let second = async {
        tokio::time::sleep(Duration::from_millis(80)).await;
        send(
            &state,
            "GET",
            &search_uri("dados", "*.txt", "name", 50, None, "busca-cancela-1", 2),
            &[("cookie", &cookie)],
            None,
        )
        .await
    };
    let (first, second) = tokio::join!(first, second);
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    assert_eq!(first.status, StatusCode::OK, "{:?}", first.body);
    assert_eq!(first.body["cancelled"], true, "{:?}", first.body);
    assert_eq!(first.body["reason"], "cancelada");
    assert!(
        first.body["items"].as_array().map(Vec::len).unwrap_or(0) < 30,
        "a primeira consulta precisa parar antes do fim: {:?}",
        first.body
    );
    assert_eq!(second.status, StatusCode::OK, "{:?}", second.body);
    assert_eq!(second.body["cancelled"], false);
}

#[tokio::test]
async fn search_invalid_cursor_does_not_cancel_the_current_search() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..10 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    crate::search::TEST_SEARCH_DELAY_MS.store(30, std::sync::atomic::Ordering::Relaxed);
    let first_uri = search_uri("dados", "*.txt", "name", 50, None, "busca-cursor-ruim", 1);
    let headers = [("cookie", cookie.as_str())];
    let first = send(&state, "GET", &first_uri, &headers, None);
    let invalid = async {
        tokio::time::sleep(Duration::from_millis(60)).await;
        send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "*.txt",
                "name",
                50,
                Some("lixo"),
                "busca-cursor-ruim",
                2,
            ),
            &headers,
            None,
        )
        .await
    };
    let (first, invalid) = tokio::join!(first, invalid);
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    assert_eq!(
        invalid.status,
        StatusCode::BAD_REQUEST,
        "{:?}",
        invalid.body
    );
    assert_eq!(first.status, StatusCode::OK, "{:?}", first.body);
    assert_eq!(first.body["cancelled"], false, "{:?}", first.body);
    assert_eq!(first.body["reason"], Value::Null);
    assert_eq!(first.body["items"].as_array().map(Vec::len), Some(10));
}

#[tokio::test]
async fn search_respects_gitignore_from_ancestor_when_scoped_to_a_subfolder() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::create_dir_all(root.path().join("sub")).expect("sub");
    fs::write(root.path().join(".gitignore"), b"*.log\n").expect("gitignore");
    fs::write(root.path().join("sub/nota.log"), b"segredo no log").expect("log");
    fs::write(root.path().join("sub/nota.txt"), b"segredo no texto").expect("texto");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &format!(
            "{}&path=sub",
            search_uri(
                "dados",
                "segredo",
                "content",
                20,
                None,
                "busca-gitignore-01",
                1
            )
        ),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    let paths = reply.body["items"]
        .as_array()
        .expect("itens")
        .iter()
        .filter_map(|item| item["path"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(paths, vec!["sub/nota.txt"]);
    assert!(reply.body["stats"]["skipped_ignored"].as_u64().unwrap_or(0) >= 1);
}

#[tokio::test]
async fn search_rejects_missing_generation_and_supports_the_cancel_route() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let missing = send(
        &state,
        "GET",
        "/api/roots/dados/search?q=nota&mode=name&limit=10&search_id=busca-sem-geracao",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);
    assert_eq!(missing.body["code"], "requisicao_invalida");

    let bad_path = send(
        &state,
        "GET",
        "/api/roots/dados/search?q=nota&mode=name&path=../fora&search_id=busca-path-invalido&generation=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(bad_path.status, StatusCode::BAD_REQUEST);
    assert_eq!(bad_path.body["code"], "requisicao_invalida");

    let cancelled = send(
        &state,
        "DELETE",
        "/api/search/busca-cancelada",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(cancelled.status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn search_content_snippet_handles_unicode_expansion_without_500() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(
        root.path().join("i.txt"),
        format!("{}segredo no fim", "İ".repeat(500)),
    )
    .expect("arquivo");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "segredo", "content", 20, None, "busca-unicode", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    let items = reply.body["items"].as_array().expect("itens");
    assert_eq!(items.len(), 1, "{:?}", reply.body);
    let text = items[0]["matches"][0]["text"].as_str().expect("trecho");
    assert!(text.contains("segredo no fim"), "{text}");
}

#[tokio::test]
async fn search_concurrency_per_session_returns_429_and_releases_the_slot() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..10 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        search_max_concurrent: 2,
        search_max_concurrent_per_session: 1,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    crate::search::TEST_SEARCH_DELAY_MS.store(25, std::sync::atomic::Ordering::Relaxed);
    let uri_one = search_uri(
        "dados",
        "*.txt",
        "name",
        200,
        None,
        "busca-concorrente-1",
        1,
    );
    let uri_two = search_uri(
        "dados",
        "*.txt",
        "name",
        200,
        None,
        "busca-concorrente-2",
        1,
    );
    let uri_three = search_uri(
        "dados",
        "*.txt",
        "name",
        200,
        None,
        "busca-concorrente-3",
        1,
    );
    let uri_four = search_uri(
        "dados",
        "*.txt",
        "name",
        200,
        None,
        "busca-concorrente-4",
        1,
    );
    let headers = [("cookie", cookie.as_str())];
    let first = send(&state, "GET", &uri_one, &headers, None);
    let second = send(&state, "GET", &uri_two, &headers, None);
    let third = send(&state, "GET", &uri_three, &headers, None);
    let fourth = send(&state, "GET", &uri_four, &headers, None);
    let replies = tokio::join!(first, second, third, fourth);
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    let statuses = [replies.0, replies.1, replies.2, replies.3].map(|reply| reply.status);
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::OK)
            .count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::TOO_MANY_REQUESTS)
            .count(),
        3,
        "{statuses:?}"
    );
    assert_eq!(state.active_search_slots(), 0);

    let after = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 200, None, "busca-depois", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
}

#[tokio::test]
async fn search_rapid_generations_never_429_the_latest() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..30 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        search_max_concurrent: 2,
        search_max_concurrent_per_session: 1,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let headers = [("cookie", cookie.as_str())];

    crate::search::TEST_SEARCH_DELAY_MS.store(10, std::sync::atomic::Ordering::Relaxed);
    for round in 0..10 {
        let search_id = format!("busca-geracoes-{round:02}");
        let first_uri = search_uri("dados", "*.txt", "name", 200, None, &search_id, 1);
        let second_uri = search_uri("dados", "*.txt", "name", 200, None, &search_id, 2);
        let third_uri = search_uri("dados", "*.txt", "name", 200, None, &search_id, 3);
        let fourth_uri = search_uri("dados", "*.txt", "name", 200, None, &search_id, 4);

        let (first, second, third, fourth) = tokio::join!(
            send(&state, "GET", &first_uri, &headers, None),
            async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                send(&state, "GET", &second_uri, &headers, None).await
            },
            async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                send(&state, "GET", &third_uri, &headers, None).await
            },
            async {
                tokio::time::sleep(Duration::from_millis(30)).await;
                send(&state, "GET", &fourth_uri, &headers, None).await
            },
        );

        let statuses = [first.status, second.status, third.status, fourth.status];
        assert_eq!(
            statuses
                .iter()
                .filter(|status| **status == StatusCode::TOO_MANY_REQUESTS)
                .count(),
            0,
            "rodada {round}: 429 indevido em {statuses:?}"
        );
        assert_eq!(
            fourth.status,
            StatusCode::OK,
            "rodada {round}: {statuses:?}"
        );
        assert_eq!(
            fourth.body["cancelled"], false,
            "rodada {round}: {:?}",
            fourth.body
        );
        assert!(
            !fourth.body["items"]
                .as_array()
                .map(Vec::is_empty)
                .unwrap_or(true),
            "rodada {round}: {:?}",
            fourth.body
        );
        assert_eq!(
            state.active_search_slots(),
            0,
            "rodada {round} não devolveu as vagas"
        );
    }
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    let after = send(
        &state,
        "GET",
        &search_uri(
            "dados",
            "*.txt",
            "name",
            200,
            None,
            "busca-geracoes-depois",
            1,
        ),
        &headers,
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
}

#[tokio::test]
async fn search_page_budget_releases_slots_and_lets_other_sessions_in() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..300 {
        fs::write(root.path().join(format!("arq-{index:03}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        search_max_concurrent: 1,
        search_max_concurrent_per_session: 1,
        search_max_pages: 100,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let second_cookie = {
        let connection = state.db();
        let user_id: i64 = connection
            .query_row("SELECT user_id FROM sessions LIMIT 1", [], |row| row.get(0))
            .expect("sessão");
        let tokens =
            auth::create_session(&connection, user_id, 3_600, auth::now_seconds()).expect("sessão");
        format!(
            "{}={}; {}={}",
            crate::http::cookies::SESSION_COOKIE,
            tokens.token,
            crate::http::cookies::CSRF_COOKIE,
            tokens.csrf_token
        )
    };

    let mut cursor: Option<String> = None;
    let mut successful_pages = 0u64;
    let mut rejected_at = None;
    for page in 1..=200u64 {
        let reply = send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "*.txt",
                "name",
                1,
                cursor.as_deref(),
                "busca-paginas",
                page,
            ),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(
            state.active_search_slots(),
            0,
            "a página {page} não devolveu a vaga"
        );

        if reply.status == StatusCode::OK {
            successful_pages += 1;
            cursor = reply.body["next_cursor"].as_str().map(str::to_string);
            assert!(cursor.is_some(), "página {page}: {:?}", reply.body);
            if successful_pages == 5 {
                let other = send(
                    &state,
                    "GET",
                    &search_uri("dados", "*.txt", "name", 1, None, "busca-outra-sessao", 1),
                    &[("cookie", second_cookie.as_str())],
                    None,
                )
                .await;
                assert_eq!(
                    other.status,
                    StatusCode::OK,
                    "outra sessão precisa entrar: {:?}",
                    other.body
                );
            }
            continue;
        }

        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "página {page}: {:?}",
            reply.body
        );
        assert_eq!(reply.body["code"], "limite_de_paginas");
        rejected_at = Some(page);
        break;
    }

    assert_eq!(successful_pages, 100, "o orçamento precisa valer por busca");
    assert_eq!(rejected_at, Some(101));

    // Insistir no mesmo cursor até a tentativa 200 não segura vaga nem abre
    // uma geração nova: todas continuam recusadas pelo orçamento.
    for page in 102..=200u64 {
        let reply = send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "*.txt",
                "name",
                1,
                cursor.as_deref(),
                "busca-paginas",
                page,
            ),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(
            reply.status,
            StatusCode::UNPROCESSABLE_ENTITY,
            "página {page}: {:?}",
            reply.body
        );
        assert_eq!(reply.body["code"], "limite_de_paginas");
        assert_eq!(
            state.active_search_slots(),
            0,
            "a página {page} recusada não pode segurar vaga"
        );
    }
    assert_eq!(state.active_search_slots(), 0);

    // Uma busca nova, sem cursor, reinicia o orçamento e volta a funcionar.
    let restarted = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 1, None, "busca-paginas", 202),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(restarted.status, StatusCode::OK, "{:?}", restarted.body);
}

#[tokio::test]
async fn search_global_concurrency_refuses_the_second_session_with_429() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..10 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        search_max_concurrent: 1,
        search_max_concurrent_per_session: 2,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let second_cookie = {
        let connection = state.db();
        let user_id: i64 = connection
            .query_row("SELECT user_id FROM sessions LIMIT 1", [], |row| row.get(0))
            .expect("sessão");
        let tokens =
            auth::create_session(&connection, user_id, 3_600, auth::now_seconds()).expect("sessão");
        format!(
            "{}={}; {}={}",
            crate::http::cookies::SESSION_COOKIE,
            tokens.token,
            crate::http::cookies::CSRF_COOKIE,
            tokens.csrf_token
        )
    };

    crate::search::TEST_SEARCH_DELAY_MS.store(25, std::sync::atomic::Ordering::Relaxed);
    let uri_one = search_uri("dados", "*.txt", "name", 200, None, "busca-global-1", 1);
    let uri_two = search_uri("dados", "*.txt", "name", 200, None, "busca-global-2", 1);
    let headers_one = [("cookie", cookie.as_str())];
    let headers_two = [("cookie", second_cookie.as_str())];
    let first = send(&state, "GET", &uri_one, &headers_one, None);
    let second = send(&state, "GET", &uri_two, &headers_two, None);
    let (first, second) = tokio::join!(first, second);
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    let statuses = [first.status, second.status];
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::OK)
            .count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|status| **status == StatusCode::TOO_MANY_REQUESTS)
            .count(),
        1,
        "{statuses:?}"
    );
}

#[tokio::test]
async fn search_disconnect_cancels_the_worker_and_releases_the_slot() {
    let _delay_guard = crate::search::test_search_delay_lock().await;
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..30 {
        fs::write(root.path().join(format!("arq-{index:02}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let session_id: i64 = state
        .db()
        .query_row(
            "SELECT id FROM sessions ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .expect("sessão");

    crate::search::TEST_SEARCH_DELAY_MS.store(50, std::sync::atomic::Ordering::Relaxed);
    let uri = search_uri("dados", "*.txt", "name", 200, None, "busca-desconexao", 1);
    let task_state = state.clone();
    let task_cookie = cookie.clone();
    let handle = tokio::spawn(async move {
        let mut request = Request::builder()
            .method("GET")
            .uri(uri)
            .header("cookie", task_cookie)
            .body(Body::empty())
            .expect("requisição");
        request.extensions_mut().insert(ConnectInfo(
            DEFAULT_PEER.parse::<SocketAddr>().expect("peer"),
        ));
        router(task_state).oneshot(request).await
    });

    tokio::time::sleep(Duration::from_millis(80)).await;
    handle.abort();
    let _ = handle.await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    crate::search::TEST_SEARCH_DELAY_MS.store(0, std::sync::atomic::Ordering::Relaxed);

    assert_eq!(state.active_search_slots(), 0);
    let token = state
        .search
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .token(session_id, "busca-desconexao")
        .expect("token da busca");
    assert!(
        token.load(std::sync::atomic::Ordering::SeqCst),
        "o cliente que caiu precisa cancelar a busca"
    );
}

#[tokio::test]
async fn search_reports_entry_limit_as_200_with_reason_and_cursor() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..1_500 {
        fs::write(root.path().join(format!("arquivo-{index:04}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_max_dir_entries: 1_000,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let mut cursor: Option<String> = None;
    let mut found = std::collections::HashSet::new();
    let mut saw_batch = false;
    for generation in 1..=20 {
        let reply = send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "*.txt",
                "name",
                200,
                cursor.as_deref(),
                "busca-dir-grande",
                generation,
            ),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
        saw_batch |= reply.body["stats"]["skipped_dir_entries"]
            .as_u64()
            .unwrap_or(0)
            >= 1;
        for item in reply.body["items"].as_array().expect("itens") {
            found.insert(item["path"].as_str().expect("path").to_string());
        }
        cursor = reply.body["next_cursor"].as_str().map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }
    assert!(saw_batch, "o lote do diretório precisa ser registrado");
    assert_eq!(found.len(), 1_500, "a paginação precisa alcançar o fim");
    assert!(cursor.is_none());

    let empty = send(
        &state,
        "GET",
        &search_uri(
            "dados",
            "nao-existe",
            "name",
            200,
            None,
            "busca-dir-vazio",
            1,
        ),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(empty.status, StatusCode::OK, "{:?}", empty.body);
    assert!(empty.body["items"].as_array().is_some_and(Vec::is_empty));
    assert_eq!(empty.body["truncated"], true);
    assert_eq!(empty.body["reason"], "entradas");
    assert!(
        empty.body["next_cursor"].is_string(),
        "página vazia com mais trabalho precisa de cursor: {:?}",
        empty.body
    );
}

#[tokio::test]
async fn search_content_does_not_follow_hardlinks() {
    let root = tempdir().expect("raiz");
    let outside = tempdir().expect("fora");
    let data = tempdir().expect("dados");
    fs::write(
        outside.path().join("secret.txt"),
        b"segredo-fora-por-hardlink",
    )
    .expect("externo");
    fs::hard_link(
        outside.path().join("secret.txt"),
        root.path().join("hardlink.txt"),
    )
    .expect("hardlink");
    fs::write(root.path().join("normal.txt"), b"segredo normal").expect("normal");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri(
            "dados",
            "segredo-fora-por-hardlink",
            "content",
            20,
            None,
            "busca-hardlink",
            1,
        ),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert!(
        reply.body["items"].as_array().is_some_and(Vec::is_empty),
        "{:?}",
        reply.body
    );
    assert!(
        reply.body["stats"]["skipped_hardlinks"]
            .as_u64()
            .unwrap_or(0)
            >= 1
    );
}

#[tokio::test]
async fn search_ignores_fifo_without_blocking() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let fifo = root.path().join("canal.txt");
    let raw = std::ffi::CString::new(fifo.as_os_str().as_encoded_bytes()).expect("caminho");
    let created = unsafe { libc::mkfifo(raw.as_ptr(), 0o600) };
    assert_eq!(created, 0, "mkfifo: {}", std::io::Error::last_os_error());

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = tokio::time::timeout(
        Duration::from_secs(2),
        send(
            &state,
            "GET",
            &search_uri("dados", "segredo", "content", 20, None, "busca-fifo", 1),
            &[("cookie", &cookie)],
            None,
        ),
    )
    .await
    .expect("a busca não pode bloquear no FIFO");

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert!(reply.body["items"].as_array().is_some_and(Vec::is_empty));
}

#[tokio::test]
async fn search_bounds_pathological_gitignore_rules() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let mut ignore = String::new();
    for _ in 0..13_000 {
        ignore.push_str("*\n");
    }
    fs::write(root.path().join(".gitignore"), ignore).expect("gitignore");
    for index in 0..100 {
        fs::write(root.path().join(format!("arq-{index:03}.txt")), b"x").expect("arquivo");
    }
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 1_500,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 200, None, "busca-gitignore", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert!(
        reply.body["elapsed_ms"].as_u64().unwrap_or(u64::MAX) < 1_000,
        "{:?}",
        reply.body["elapsed_ms"]
    );
    assert!(reply.body["stats"]["skipped_ignored"].as_u64().unwrap_or(0) >= 100);
}

#[tokio::test]
async fn search_marks_depth_and_large_file_truncation() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::create_dir_all(root.path().join("sub/deep")).expect("pastas");
    fs::write(root.path().join("sub/deep/alvo.txt"), b"marca funda").expect("fundo");
    let mut big = b"marca no inicio\n".to_vec();
    big.resize(8 * 1024, b'x');
    fs::write(root.path().join("grande.txt"), big).expect("grande");

    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_max_depth: 1,
        search_max_file_bytes: 4 * 1024,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "marca", "content", 20, None, "busca-limites", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert_eq!(reply.body["truncated"], true, "{:?}", reply.body);
    assert_eq!(reply.body["reason"], "profundidade");
    assert!(reply.body["stats"]["skipped_depth"].as_u64().unwrap_or(0) >= 1);
    assert!(reply.body["stats"]["files_capped"].as_u64().unwrap_or(0) >= 1);
    assert_eq!(reply.body["items"][0]["path"], "grande.txt");
}

#[tokio::test]
async fn search_marks_large_file_truncation_with_the_stable_reason() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let mut big = b"marca no inicio\n".to_vec();
    big.resize(8 * 1024, b'x');
    fs::write(root.path().join("grande.txt"), big).expect("grande");

    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_max_file_bytes: 4 * 1024,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "marca", "content", 20, None, "busca-grande", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert_eq!(reply.body["truncated"], true, "{:?}", reply.body);
    assert_eq!(reply.body["reason"], "arquivo_grande");
    assert_eq!(reply.body["stats"]["skipped_depth"], 0);
    assert!(reply.body["stats"]["files_capped"].as_u64().unwrap_or(0) >= 1);
    assert_eq!(reply.body["items"][0]["path"], "grande.txt");
}

#[tokio::test]
async fn search_marks_permission_truncation() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let closed = root.path().join("fechada");
    fs::create_dir_all(&closed).expect("pasta");
    fs::write(closed.join("arquivo.txt"), b"conteudo").expect("arquivo");
    fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).expect("sem permissão");

    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 20, None, "busca-permissao", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    fs::set_permissions(&closed, fs::Permissions::from_mode(0o700)).expect("restaurar");

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    if unsafe { libc::geteuid() } != 0 {
        assert!(
            reply.body["stats"]["skipped_permissions"]
                .as_u64()
                .unwrap_or(0)
                >= 1,
            "{:?}",
            reply.body
        );
        assert_eq!(reply.body["truncated"], true);
        assert_eq!(reply.body["reason"], "permissao");
    }
}

#[tokio::test]
async fn search_empty_time_page_still_returns_a_cursor() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..30 {
        fs::write(root.path().join(format!("arquivo-{index:02}.txt")), b"x").expect("arquivo");
    }
    let canonical = fs::canonicalize(root.path()).expect("raiz canônica");

    // O gancho de teste expira o prazo logo depois de o diretório ser lido,
    // antes da primeira entrada. Não há relógio nem atraso: o resultado é o
    // mesmo em qualquer runner.
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: canonical.clone(),
            read_only: false,
        }],
        search_timeout_ms: 30_000,
        test_search_expire_after_read: true,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri(
            "dados",
            "nao-casa",
            "name",
            50,
            None,
            "busca-tempo-vazio",
            1,
        ),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    assert!(reply.body["items"].as_array().is_some_and(Vec::is_empty));
    assert_eq!(reply.body["truncated"], true);
    assert_eq!(reply.body["reason"], "tempo");
    let cursor = reply.body["next_cursor"]
        .as_str()
        .unwrap_or_else(|| panic!("página vazia por tempo precisa de cursor: {:?}", reply.body));
    assert_ne!(
        cursor, "start",
        "a primeira entrada precisa avançar o cursor"
    );
    assert_eq!(reply.body["stats"]["entries"], 1);

    // A retomada parte do cursor depois da primeira entrada e lê só as 29
    // restantes, sem pular nem repetir.
    let resume_config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: canonical,
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        ..Config::default()
    };
    let resume_state = AppState::new(resume_config, db::open_in_memory().expect("banco"));
    let resume_cookies = setup_admin(&resume_state).await;
    let resume_cookie = cookies_to_header(&resume_cookies);

    let after = send(
        &resume_state,
        "GET",
        &search_uri(
            "dados",
            "nao-casa",
            "name",
            50,
            Some(cursor),
            "busca-tempo-retoma",
            1,
        ),
        &[("cookie", &resume_cookie)],
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
    assert!(after.body["items"].as_array().is_some_and(Vec::is_empty));
    assert!(after.body["next_cursor"].is_null());
    assert_eq!(
        after.body["stats"]["entries"], 29,
        "a retomada precisa começar depois da primeira entrada: {:?}",
        after.body
    );

    // O cursor opaco `start` também é aceito e lê a pasta desde o começo.
    let from_start = send(
        &resume_state,
        "GET",
        &search_uri(
            "dados",
            "*.txt",
            "name",
            50,
            Some("start"),
            "busca-tempo-inicio",
            1,
        ),
        &[("cookie", &resume_cookie)],
        None,
    )
    .await;
    assert_eq!(from_start.status, StatusCode::OK, "{:?}", from_start.body);
    assert!(from_start.body["next_cursor"].is_null());
    assert_eq!(
        from_start.body["items"].as_array().map(Vec::len),
        Some(30),
        "{:?}",
        from_start.body
    );
}

#[tokio::test]
async fn search_timeout_before_reading_returns_422() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("a.txt"), b"x").expect("arquivo");
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 0,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let reply = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 50, None, "busca-sem-tempo", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(
        reply.status,
        StatusCode::UNPROCESSABLE_ENTITY,
        "{:?}",
        reply.body
    );
    assert_eq!(reply.body["code"], "limite_tempo");
    assert!(
        reply.body["error"]
            .as_str()
            .is_some_and(|message| message.contains("search_timeout_ms")),
        "a mensagem precisa dizer o que ajustar: {:?}",
        reply.body
    );
    assert!(reply.body["next_cursor"].is_null());
}

#[tokio::test]
async fn search_content_reaches_target_at_the_end_of_200k_entries() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    for index in 0..200_000 {
        fs::File::create(root.path().join(format!("arq-{index:06}.txt"))).expect("arquivo vazio");
    }
    fs::write(root.path().join("zzz-alvo.txt"), b"achado no fim").expect("alvo");

    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        search_timeout_ms: 5_000,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let mut cursor: Option<String> = None;
    let mut found = Vec::new();
    let mut first_page_empty = false;
    for generation in 1..=8 {
        let reply = send(
            &state,
            "GET",
            &search_uri(
                "dados",
                "achado",
                "content",
                50,
                cursor.as_deref(),
                "busca-200k",
                generation,
            ),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
        let items = reply.body["items"].as_array().expect("itens");
        if generation == 1 {
            assert!(items.is_empty(), "o alvo está no fim: {:?}", reply.body);
            first_page_empty = true;
            assert!(
                reply.body["next_cursor"].is_string(),
                "página vazia por tempo precisa de cursor: {:?}",
                reply.body
            );
        }
        for item in items {
            found.push(item["path"].as_str().expect("path").to_string());
        }
        cursor = reply.body["next_cursor"].as_str().map(str::to_string);
        if cursor.is_none() {
            break;
        }
    }

    assert!(first_page_empty);
    assert_eq!(found, vec!["zzz-alvo.txt"], "{found:?}");
    assert!(cursor.is_none());
}

fn insert_trash_fixture(
    state: &AppState,
    trash: &Path,
    id: &str,
    root_name: &str,
    original_path: &str,
    size_bytes: i64,
) {
    fs::write(
        trash.join(id),
        vec![b'x'; usize::try_from(size_bytes).unwrap_or(0)],
    )
    .expect("objeto da lixeira");
    let now = db::now_ms();
    let connection = state.db();
    db::insert_trash(
        &connection,
        &db::TrashRecord {
            id: id.to_string(),
            root_name: root_name.to_string(),
            original_path: original_path.to_string(),
            kind: "file".to_string(),
            size_bytes,
            mode: 0o644,
            deleted_at_ms: now,
            expires_at_ms: now + 3_600_000,
            deleted_by: "admin".to_string(),
            ready: true,
        },
    )
    .expect("linha da lixeira");
}

#[test]
fn empty_trash_loads_mount_table_once_for_500_items() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let trash = state.config.trash_dir();
    fs::create_dir_all(&trash).expect("lixeira");
    for index in 0..500 {
        insert_trash_fixture(
            &state,
            &trash,
            &format!("perf-{index:03}"),
            "dados",
            &format!("arquivo-{index:03}.txt"),
            1,
        );
    }

    let load_cost = operations::measure_mount_table_load();
    let before = operations::mount_table_loads();
    let started = Instant::now();
    let result = operations::empty_trash(&state.config, &state.db(), "admin").expect("esvaziar");
    let elapsed = started.elapsed();

    let loads = operations::mount_table_loads() - before;
    println!(
        "empty 500 itens: {:?}; uma carga de mountinfo: {:?}; carga antiga estimada (2 por item): {:?}",
        elapsed,
        load_cost,
        load_cost * 1000
    );
    assert_eq!(result.removed, 500);
    assert_eq!(result.failed, 0);
    assert_eq!(
        loads, 1,
        "a tabela de mounts deve ser carregada uma vez por request, não por item"
    );
}

#[test]
fn empty_trash_with_large_synthetic_mount_table_does_not_reload_per_item() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let trash = state.config.trash_dir();
    fs::create_dir_all(&trash).expect("lixeira");
    for index in 0..500 {
        insert_trash_fixture(
            &state,
            &trash,
            &format!("grande-{index:03}"),
            "dados",
            &format!("arquivo-{index:03}.txt"),
            1,
        );
    }
    fs::create_dir_all(root.path().join("montado")).expect("origem do mount");
    insert_trash_fixture(&state, &trash, "no-mount", "dados", "montado", 1);

    let mut points = Vec::with_capacity(1001);
    for index in 0..1000 {
        points.push(std::path::PathBuf::from(format!(
            "/sintetico/mount-{index}"
        )));
    }
    points.push(root.path().join("montado"));
    let mounts = operations::MountTable::with_points(points);

    let before = operations::mount_table_loads();
    let started = Instant::now();
    let connection = state.db();
    let result = operations::empty_trash_with_mounts(&state.config, &connection, "admin", &mounts)
        .expect("esvaziar com tabela sintética");
    let elapsed = started.elapsed();
    let loads = operations::mount_table_loads() - before;

    println!(
        "empty 500 itens com 1.000 mounts sintéticos: {:?}; recargas: {loads}",
        elapsed
    );
    assert_eq!(result.removed, 500);
    assert_eq!(
        result.failed, 1,
        "item ligado a mount precisa ser preservado"
    );
    assert_eq!(loads, 0, "a foto de mounts já foi carregada pelo chamador");
    assert!(
        trash.join("no-mount").exists(),
        "o objeto do item ligado a mount não pode ser apagado"
    );
    assert!(
        db::get_trash(&connection, "no-mount")
            .expect("consulta")
            .is_some(),
        "o item ligado a mount precisa continuar na lixeira"
    );
}

#[tokio::test]
async fn upload_overwrite_and_size_limit_are_explicit() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("alvo.bin"), b"antigo").expect("arquivo");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let refused = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "alvo.bin", "size": 5, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(refused.status, StatusCode::CONFLICT);

    let created = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "alvo.bin", "size": 5, "on_conflict": "overwrite"})),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK);
    let id = created.body["upload_id"].as_str().expect("id").to_string();
    let chunk = send_raw(
        &state,
        "PATCH",
        &format!("/api/uploads/{id}"),
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("upload-offset", "0"),
        ],
        Some(b"novo!".to_vec()),
    )
    .await;
    assert_eq!(chunk.status, StatusCode::OK);
    let completed = send_raw(
        &state,
        "POST",
        &format!("/api/uploads/{id}/complete"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(completed.status, StatusCode::OK, "{:?}", completed.body);
    assert_eq!(
        fs::read(root.path().join("alvo.bin")).expect("arquivo"),
        b"novo!"
    );
    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert!(
        trash.body["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["path"] == "alvo.bin")),
        "a sobrescrita de upload precisa preservar o arquivo antigo na lixeira"
    );

    let too_large = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"path": "outro.bin", "size": 11 * 1024 * 1024 * 1024u64, "on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(too_large.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn names_are_normalized_and_invalid_names_are_rejected() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = state_with_roots_and_data(&[("dados", root.path(), false)], data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    for invalid in ["CON", "a:b", "fim.", "fim ", "a\\b", "a\nb"] {
        let reply = send(
            &state,
            "POST",
            "/api/roots/dados/directories",
            &[("cookie", &cookie), ("x-csrf-token", &csrf)],
            Some(policy_body(invalid, "refuse")),
        )
        .await;
        assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{invalid:?}");
        assert_eq!(reply.body["code"], "nome_invalido", "{invalid:?}");
    }

    let normalized = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body("cafe\u{301}", "refuse")),
    )
    .await;
    assert_eq!(normalized.status, StatusCode::OK, "{:?}", normalized.body);
    assert_eq!(normalized.body["path"], "café");
    assert!(root.path().join("café").is_dir());

    let long_name = "a".repeat(256);
    let too_long = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body(&long_name, "refuse")),
    )
    .await;
    assert_eq!(too_long.status, StatusCode::BAD_REQUEST);
    assert_eq!(too_long.body["code"], "nome_invalido");

    let long_path = format!("{}fim", "a/".repeat(2_048));
    assert!(long_path.len() > 4_096);
    let path_too_long = send(
        &state,
        "POST",
        "/api/roots/dados/directories",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(policy_body(&long_path, "refuse")),
    )
    .await;
    assert_eq!(path_too_long.status, StatusCode::BAD_REQUEST);
    assert_eq!(path_too_long.body["code"], "requisicao_invalida");
}

#[tokio::test]
async fn restore_refuses_read_only_root_after_restart() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root.path()).expect("raiz canônica"),
            read_only: false,
        }],
        ..Config::default()
    };

    let state = AppState::from_config(config.clone()).expect("estado persistente");
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=nota.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::OK);
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    let id = deleted_body["id"].as_str().expect("id").to_string();
    drop(state);

    let mut read_only_config = config;
    read_only_config.roots[0].read_only = true;
    let state = AppState::from_config(read_only_config).expect("estado somente leitura");
    let restored = send(
        &state,
        "POST",
        &format!("/api/trash/{id}/restore"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({"on_conflict": "refuse"})),
    )
    .await;
    assert_eq!(restored.status, StatusCode::FORBIDDEN);
    assert_eq!(restored.body["code"], "raiz_somente_leitura");
}

#[test]
fn disk_full_check_is_clear() {
    assert!(crate::operations::check_space(10, 2 * 1024 * 1024).is_ok());
    let error = crate::operations::check_space(10, 0).expect_err("sem espaço");
    assert!(matches!(
        error,
        crate::operations::OpsError::NoSpace {
            required: 10,
            available: 0
        }
    ));
}

#[cfg(target_os = "linux")]
fn mount_tmpfs(path: &Path) {
    fs::create_dir_all(path).expect("criar ponto de montagem");
    let status = std::process::Command::new("mount")
        .args(["-t", "tmpfs", "tmpfs"])
        .arg(path)
        .status()
        .expect("executar mount");
    assert!(status.success(), "mount tmpfs falhou em {}", path.display());
}

#[cfg(target_os = "linux")]
fn mount_bind(source: &Path, target: &Path) {
    fs::create_dir_all(target).expect("criar ponto de bind");
    let status = std::process::Command::new("mount")
        .arg("--bind")
        .arg(source)
        .arg(target)
        .status()
        .expect("executar bind mount");
    assert!(
        status.success(),
        "bind mount falhou de {} para {}",
        source.display(),
        target.display()
    );
}

#[cfg(target_os = "linux")]
#[test]
fn mount_and_capability_scenarios_run_in_user_namespace() {
    if std::env::var_os("CAIS_NS_CHILD").is_some() {
        return;
    }
    let base = tempdir().expect("base");
    let probe_dir = base.path().join("probe");
    fs::create_dir_all(&probe_dir).expect("probe");
    let probe = std::process::Command::new("unshare")
        .args(["-Ur", "-m", "mount", "-t", "tmpfs", "tmpfs"])
        .arg(&probe_dir)
        .status();
    if !probe.is_ok_and(|status| status.success()) {
        eprintln!("namespace sem permissão de mount; cenários de mount/capability pulados");
        return;
    }
    let exe = std::env::current_exe().expect("binário de teste");
    let status = std::process::Command::new("unshare")
        .args(["-Ur", "-m"])
        .arg(&exe)
        .args([
            "--exact",
            "tests::mount_and_capability_child",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("CAIS_NS_CHILD", "1")
        .env("CAIS_NS_BASE", base.path())
        .status();
    match status {
        Ok(status) if status.success() => {}
        Ok(status) if status.code() == Some(1) => {
            eprintln!("unshare indisponível; cenários de mount/capability pulados");
        }
        Ok(status) => panic!("cenário de mount/capability falhou: {status}"),
        Err(error) => eprintln!("unshare indisponível ({error}); cenários pulados"),
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn mount_and_capability_child() {
    if std::env::var_os("CAIS_NS_CHILD").is_none() {
        return;
    }
    let base = std::path::PathBuf::from(std::env::var_os("CAIS_NS_BASE").expect("base do cenário"));
    mount_scenarios(&base).await;
    capability_copy_scenario(&base).await;
}

#[cfg(target_os = "linux")]
async fn mount_scenarios(base: &Path) {
    let root_path = base.join("mount-root/dados");
    fs::create_dir_all(root_path.join("arvore/montada")).expect("árvore");
    fs::write(root_path.join("arvore/topo.txt"), b"topo").expect("topo");
    mount_tmpfs(&root_path.join("arvore/montada"));
    for index in 0..100 {
        fs::write(
            root_path.join(format!("arvore/montada/dentro-{index:03}.txt")),
            b"montado",
        )
        .expect("arquivo dentro do mount");
    }
    fs::create_dir_all(root_path.join("destino-mount")).expect("destino mount");
    mount_tmpfs(&root_path.join("destino-mount"));

    let data = base.join("mount-data");
    fs::create_dir_all(&data).expect("dados");
    let state = state_with_roots_and_data(&[("dados", &root_path, false)], &data);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=arvore",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        deleted.status,
        StatusCode::CONFLICT,
        "delete de pasta com mount precisa recusar: {:?}",
        deleted.body
    );
    let deleted_body: Value = serde_json::from_slice(&deleted.body).expect("JSON");
    assert_eq!(deleted_body["code"], "ponto_de_montagem");
    assert!(root_path.join("arvore/topo.txt").exists());
    assert_eq!(
        fs::read_dir(root_path.join("arvore/montada"))
            .expect("mount intacto")
            .count(),
        100,
        "nada dentro do mount pode ser apagado"
    );

    let inside_mount = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=arvore/montada/dentro-000.txt",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        inside_mount.status,
        StatusCode::CONFLICT,
        "apagar arquivo dentro de mount precisa recusar: {:?}",
        inside_mount.body
    );
    let inside_mount_body: Value = serde_json::from_slice(&inside_mount.body).expect("JSON");
    assert_eq!(inside_mount_body["code"], "ponto_de_montagem");
    assert!(
        root_path.join("arvore/montada/dentro-000.txt").exists(),
        "arquivo dentro do mount precisa continuar"
    );
    assert_eq!(
        fs::read_dir(root_path.join("arvore/montada"))
            .expect("mount intacto")
            .count(),
        100
    );
    let trash = send(&state, "GET", "/api/trash", &[("cookie", &cookie)], None).await;
    assert_eq!(trash.body["items"].as_array().map(Vec::len), Some(0));

    let searched = send(
        &state,
        "GET",
        &search_uri("dados", "*.txt", "name", 50, None, "busca-mount-01", 1),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(searched.status, StatusCode::OK, "{:?}", searched.body);
    let searched_paths = searched.body["items"]
        .as_array()
        .expect("itens")
        .iter()
        .filter_map(|item| item["path"].as_str())
        .collect::<Vec<_>>();
    assert!(searched_paths.contains(&"arvore/topo.txt"));
    assert!(
        searched_paths
            .iter()
            .all(|path| !path.starts_with("arvore/montada/")),
        "a busca não pode entrar no mount: {searched_paths:?}"
    );
    assert!(
        searched.body["stats"]["skipped_mounts"]
            .as_u64()
            .unwrap_or(0)
            >= 1
    );

    let refused_search = send(
        &state,
        "GET",
        "/api/roots/dados/search?q=*.txt&mode=name&path=arvore/montada&search_id=busca-mount-02&generation=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(refused_search.status, StatusCode::CONFLICT);
    assert_eq!(refused_search.body["code"], "ponto_de_montagem");

    // Bind mount tem o mesmo st_dev do pai; a detecção precisa usar mountinfo
    // ou o mnt_id do descritor.
    use std::os::unix::fs::MetadataExt;
    let bind_origin = base.join("bind-origem");
    fs::create_dir_all(&bind_origin).expect("origem do bind");
    for index in 0..30 {
        fs::write(bind_origin.join(format!("bind-{index:03}.txt")), b"bind").expect("arquivo");
    }
    let bind_root = root_path.join("arvore-bind");
    fs::create_dir_all(&bind_root).expect("árvore do bind");
    let bind_target = bind_root.join("montada");
    mount_bind(&bind_origin, &bind_target);
    assert_eq!(
        fs::metadata(&bind_origin).expect("origem").dev(),
        fs::metadata(&bind_target).expect("alvo").dev(),
        "o bind mount precisa compartilhar o mesmo dispositivo"
    );

    let bind_deleted = send_raw(
        &state,
        "DELETE",
        "/api/roots/dados/delete?path=arvore-bind",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(
        bind_deleted.status,
        StatusCode::CONFLICT,
        "delete de bind mount no mesmo dispositivo precisa recusar: {:?}",
        bind_deleted.body
    );
    let bind_deleted_body: Value = serde_json::from_slice(&bind_deleted.body).expect("JSON");
    assert_eq!(bind_deleted_body["code"], "ponto_de_montagem");
    assert_eq!(
        fs::read_dir(&bind_target).expect("bind intacto").count(),
        30,
        "nada dentro do bind mount pode ser apagado"
    );
    assert_eq!(
        fs::read_dir(&bind_origin).expect("origem intacta").count(),
        30
    );

    let bind_copied = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore-bind",
            "target_root": "dados",
            "target_path": "copia-bind",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(
        bind_copied.status,
        StatusCode::CONFLICT,
        "cópia de bind mount no mesmo dispositivo precisa recusar: {:?}",
        bind_copied.body
    );
    assert_eq!(bind_copied.body["code"], "ponto_de_montagem");
    assert!(!root_path.join("copia-bind").exists());

    let copied = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore",
            "target_root": "dados",
            "target_path": "copia",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::CONFLICT, "{:?}", copied.body);
    assert_eq!(copied.body["code"], "ponto_de_montagem");
    assert!(!root_path.join("copia").exists());

    let moved = send(
        &state,
        "POST",
        "/api/roots/dados/move",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore",
            "target_root": "dados",
            "target_path": "movida",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(moved.status, StatusCode::CONFLICT, "{:?}", moved.body);
    assert_eq!(moved.body["code"], "ponto_de_montagem");
    assert!(root_path.join("arvore/topo.txt").exists());
    assert!(!root_path.join("movida").exists());

    let into_mount = send(
        &state,
        "POST",
        "/api/roots/dados/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "arvore/topo.txt",
            "target_root": "dados",
            "target_path": "destino-mount/novo.txt",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(
        into_mount.status,
        StatusCode::CONFLICT,
        "destino dentro de mount precisa recusar: {:?}",
        into_mount.body
    );
    assert_eq!(into_mount.body["code"], "ponto_de_montagem");
    assert!(!root_path.join("destino-mount/novo.txt").exists());

    let upload = send(
        &state,
        "POST",
        "/api/roots/dados/uploads",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "destino-mount/novo.bin",
            "size": 4,
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(
        upload.status,
        StatusCode::CONFLICT,
        "upload para dentro de mount precisa recusar: {:?}",
        upload.body
    );
    assert_eq!(upload.body["code"], "ponto_de_montagem");

    let trash_dir = data.join("trash");
    fs::create_dir_all(&trash_dir).expect("lixeira");
    let id = "orfao-mount";
    let object = trash_dir.join(id);
    fs::create_dir_all(object.join("montada")).expect("objeto com mount");
    mount_tmpfs(&object.join("montada"));
    for index in 0..50 {
        fs::write(
            object.join(format!("montada/item-{index:03}.txt")),
            b"montado",
        )
        .expect("arquivo no mount da lixeira");
    }
    let now = db::now_ms();
    {
        let connection = state.db();
        db::insert_trash(
            &connection,
            &db::TrashRecord {
                id: id.to_string(),
                root_name: "dados".to_string(),
                original_path: "arvore".to_string(),
                kind: "directory".to_string(),
                size_bytes: 0,
                mode: 0o755,
                deleted_at_ms: now,
                expires_at_ms: now + 60_000,
                deleted_by: "admin".to_string(),
                ready: true,
            },
        )
        .expect("item da lixeira");
    }

    // Metadado aponta para o mount, mesmo com cópia física normal.
    let metadata_id = "orfao-meta";
    let metadata_object = trash_dir.join(metadata_id);
    fs::create_dir_all(&metadata_object).expect("objeto com metadado de mount");
    fs::write(metadata_object.join("copia.txt"), b"copia").expect("cópia normal");
    {
        let connection = state.db();
        db::insert_trash(
            &connection,
            &db::TrashRecord {
                id: metadata_id.to_string(),
                root_name: "dados".to_string(),
                original_path: "arvore/montada".to_string(),
                kind: "directory".to_string(),
                size_bytes: 5,
                mode: 0o755,
                deleted_at_ms: now,
                expires_at_ms: now + 60_000,
                deleted_by: "admin".to_string(),
                ready: true,
            },
        )
        .expect("item com metadado de mount");
    }

    let emptied = send(
        &state,
        "DELETE",
        "/api/trash",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(emptied.status, StatusCode::OK, "{:?}", emptied.body);
    assert_eq!(emptied.body["removed"], 0);
    assert_eq!(
        emptied.body["failed"], 2,
        "os dois itens ligados a mount precisam ser preservados: {:?}",
        emptied.body
    );
    assert_eq!(
        fs::read_dir(object.join("montada"))
            .expect("mount da lixeira intacto")
            .count(),
        50,
        "esvaziar a lixeira não pode apagar conteúdo montado"
    );
    assert!(
        metadata_object.join("copia.txt").exists(),
        "item cujo metadado aponta para mount não pode ser apagado"
    );
    {
        let connection = state.db();
        assert!(
            db::get_trash(&connection, id).expect("consulta").is_some(),
            "item com mount precisa continuar na lixeira"
        );
        assert!(
            db::get_trash(&connection, metadata_id)
                .expect("consulta")
                .is_some(),
            "item com metadado de mount precisa continuar na lixeira"
        );
    }
}

#[cfg(target_os = "linux")]
async fn capability_copy_scenario(base: &Path) {
    let caps = base.join("caps");
    mount_tmpfs(&caps);
    let source_root = caps.join("um");
    let target_root = caps.join("dois");
    fs::create_dir_all(&source_root).expect("raiz um");
    fs::create_dir_all(&target_root).expect("raiz dois");
    let source = source_root.join("cap.bin");
    fs::write(&source, b"conteudo").expect("arquivo");
    let status = std::process::Command::new("setcap")
        .args(["cap_net_raw+ep"])
        .arg(&source)
        .status()
        .expect("executar setcap");
    assert!(status.success(), "setcap falhou no namespace");
    assert!(
        get_xattr(&source, "security.capability").is_some(),
        "a origem precisa ter capability antes da cópia"
    );

    let data = base.join("cap-data");
    fs::create_dir_all(&data).expect("dados");
    let state = state_with_roots_and_data(
        &[("um", &source_root, false), ("dois", &target_root, false)],
        &data,
    );
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let copied = send(
        &state,
        "POST",
        "/api/roots/um/copy",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "path": "cap.bin",
            "target_root": "dois",
            "target_path": "cap.bin",
            "on_conflict": "refuse"
        })),
    )
    .await;
    assert_eq!(copied.status, StatusCode::OK, "{:?}", copied.body);
    let destination = target_root.join("cap.bin");
    assert_eq!(
        fs::read(&destination).expect("conteúdo copiado"),
        b"conteudo"
    );
    assert!(
        get_xattr(&destination, "security.capability").is_none(),
        "a cópia não pode replicar security.capability"
    );
    assert!(
        get_xattr(&source, "security.capability").is_some(),
        "a origem precisa continuar com a capability"
    );
}

#[tokio::test]
async fn update_status_requires_session_and_reports_saved_state() {
    let directory = tempdir().expect("estado");
    let state_path = directory.path().join("state.json");
    let mut state = AppState::new(
        Config {
            cookie_secure: CookieSecure::Never,
            ..Config::default()
        },
        db::open_in_memory().expect("banco em memória"),
    );
    state.update_state_path = state_path.clone();

    let anonymous = send(&state, "GET", "/api/update/status", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);

    let saved = update::UpdateState {
        last_status: "rolled_back".to_string(),
        last_error: Some("health falhou".to_string()),
        available_version: Some("0.2.0".to_string()),
        last_check_ms: 1_234,
        ..update::UpdateState::default()
    };
    update::UpdateState::write(&state_path, &saved).expect("grava estado");

    let reply = send(
        &state,
        "GET",
        "/api/update/status",
        &[("cookie", &cookie)],
        None,
    )
    .await;

    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.body["enabled"], true);
    assert_eq!(reply.body["last_status"], "rolled_back");
    assert_eq!(reply.body["available_version"], "0.2.0");
    assert_eq!(reply.body["last_error"], "health falhou");
    assert_eq!(reply.body["last_check_ms"], 1_234);
}

fn issue_mcp_token(
    state: &AppState,
    operations: &[&str],
    denied_globs: &[&str],
    max_bytes: u64,
    rate_per_minute: u32,
) -> (String, db::McpTokenRecord) {
    let created = mcp::create_token(
        &state.db(),
        &state.config,
        mcp::NewTokenRequest {
            name: "teste".to_string(),
            roots: vec!["dados".to_string()],
            operations: operations.iter().map(|value| value.to_string()).collect(),
            denied_globs: denied_globs.iter().map(|value| value.to_string()).collect(),
            expires_hours: 24,
            max_bytes,
            rate_per_minute,
        },
        db::now_ms(),
    )
    .expect("token MCP");
    (created.plaintext, created.record)
}

fn call_mcp(
    state: &AppState,
    token: &db::McpTokenRecord,
    rate: &mcp::McpRateLimiter,
    name: &str,
    arguments: Value,
) -> mcp::ToolOutcome {
    let connection = state.db();
    mcp::call_tool(
        &state.config,
        &connection,
        token,
        rate,
        "teste",
        None,
        name,
        arguments,
    )
}

#[tokio::test]
async fn mcp_token_is_shown_once_listed_and_revoked() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let created = send(
        &state,
        "POST",
        "/api/mcp/tokens",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "name": "editor",
            "roots": ["dados"],
            "operations": ["read", "write"],
            "denied_globs": ["**/.env"],
            "expires_hours": 24,
            "max_bytes": 4096,
            "rate_per_minute": 30
        })),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    let plaintext = created.body["token"].as_str().expect("token").to_string();
    assert!(plaintext.starts_with(mcp::TOKEN_PREFIX));
    assert_eq!(created.body["info"]["active"], true);

    let stored_hash: String = state
        .db()
        .query_row("SELECT token_hash FROM mcp_tokens LIMIT 1", [], |row| {
            row.get(0)
        })
        .expect("hash");
    assert_ne!(stored_hash, plaintext);
    assert_eq!(stored_hash, auth::hash_token(&plaintext));

    let listed = send(
        &state,
        "GET",
        "/api/mcp/tokens",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK);
    assert_eq!(listed.body["tokens"].as_array().expect("lista").len(), 1);
    assert!(!listed.body.to_string().contains(&plaintext));

    let id = created.body["info"]["id"].as_str().expect("id").to_string();
    let revoked = send(
        &state,
        "DELETE",
        &format!("/api/mcp/tokens/{id}"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT);
    assert!(
        mcp::authenticate(&state.db(), &plaintext, db::now_ms())
            .expect("consulta")
            .is_none()
    );
}

#[tokio::test]
async fn mcp_http_requires_bearer_and_lists_tools() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let (plaintext, _) = issue_mcp_token(&state, &["read"], &[], 4096, 60);
    let auth_header = format!("Bearer {plaintext}");

    let anonymous = send(
        &state,
        "POST",
        "/mcp",
        &[],
        Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" })),
    )
    .await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let initialized = send(
        &state,
        "POST",
        "/mcp",
        &[("authorization", &auth_header)],
        Some(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-06-18" }
        })),
    )
    .await;
    assert_eq!(initialized.status, StatusCode::OK, "{:?}", initialized.body);
    assert_eq!(initialized.body["result"]["serverInfo"]["name"], "cais");

    let tools = send(
        &state,
        "POST",
        "/mcp",
        &[("authorization", &auth_header)],
        Some(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })),
    )
    .await;
    let names = tools.body["result"]["tools"]
        .as_array()
        .expect("ferramentas")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect::<Vec<_>>();
    assert_eq!(names.len(), 8);
    assert!(names.contains(&"fs_read"));

    let listed = send(
        &state,
        "POST",
        "/mcp",
        &[("authorization", &auth_header)],
        Some(json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "fs_list", "arguments": { "root": "dados" } }
        })),
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{:?}", listed.body);
    assert_eq!(
        listed.body["result"]["structuredContent"]["entries"]
            .as_array()
            .expect("entradas")
            .len(),
        1
    );
}

#[tokio::test]
async fn mcp_scope_rate_limit_and_audit_are_enforced() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read"], &[], 4096, 2);
    let rate = mcp::McpRateLimiter::default();

    let read = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "nota.txt", "full": true }),
    );
    assert!(!read.is_error, "{:?}", read.payload);

    let write = call_mcp(
        &state,
        &token,
        &rate,
        "fs_write",
        json!({ "root": "dados", "path": "nota.txt", "content": "x", "if_match": "sha256:0" }),
    );
    assert_eq!(write.code, Some("operacao_negada"));

    let limited = call_mcp(
        &state,
        &token,
        &rate,
        "fs_stat",
        json!({ "root": "dados", "path": "nota.txt" }),
    );
    assert_eq!(limited.code, Some("taxa_excedida"));

    let audit = db::list_mcp_audit(&state.db(), 10).expect("auditoria");
    assert_eq!(audit.len(), 3);
    assert_eq!(audit[0].result, "negado");
    assert_eq!(audit[0].error_code.as_deref(), Some("taxa_excedida"));
    assert!(audit.iter().any(|item| item.result == "ok"));
    assert!(audit.iter().any(|item| item.result == "negado"));
    assert!(audit.iter().all(|item| item.path.contains("nota.txt")));
}

#[tokio::test]
async fn mcp_expired_and_revoked_tokens_are_rejected() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);
    let (plaintext, token) = issue_mcp_token(&state, &["read"], &[], 4096, 60);
    state
        .db()
        .execute(
            "UPDATE mcp_tokens SET expires_at_ms = 0 WHERE id = ?1",
            [&token.id],
        )
        .expect("expira");
    assert!(
        mcp::authenticate(&state.db(), &plaintext, db::now_ms())
            .expect("consulta")
            .is_none()
    );

    let (plaintext, token) = issue_mcp_token(&state, &["read"], &[], 4096, 60);
    assert!(db::revoke_mcp_token(&state.db(), &token.id, db::now_ms()).expect("revoga"));
    assert!(
        mcp::authenticate(&state.db(), &plaintext, db::now_ms())
            .expect("consulta")
            .is_none()
    );
}

#[tokio::test]
async fn mcp_delete_uses_trash_and_denied_globs_hide_files() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    fs::write(root.path().join(".env"), b"segredo").expect("env");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read", "write"], &["**/.env"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();

    let list = call_mcp(&state, &token, &rate, "fs_list", json!({ "root": "dados" }));
    let names = list.payload["entries"]
        .as_array()
        .expect("lista")
        .iter()
        .filter_map(|entry| entry["name"].as_str())
        .collect::<Vec<_>>();
    assert!(names.contains(&"nota.txt"));
    assert!(!names.contains(&".env"));

    let denied = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": ".env" }),
    );
    assert_eq!(denied.code, Some("caminho_negado"));

    let deleted = call_mcp(
        &state,
        &token,
        &rate,
        "fs_delete",
        json!({ "root": "dados", "path": "nota.txt" }),
    );
    assert!(!deleted.is_error, "{:?}", deleted.payload);
    assert!(!root.path().join("nota.txt").exists());
    let trash = db::list_trash(&state.db(), 10).expect("lixeira");
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0].original_path, "nota.txt");
}

#[tokio::test]
async fn mcp_write_requires_if_match_and_respects_the_token_limit() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read", "write"], &[], 1024, 60);
    let rate = mcp::McpRateLimiter::default();

    let read = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "nota.txt", "full": true }),
    );
    let hash = read.payload["hash"].as_str().expect("hash").to_string();

    let missing = call_mcp(
        &state,
        &token,
        &rate,
        "fs_write",
        json!({ "root": "dados", "path": "nota.txt", "content": "novo", "if_match": "" }),
    );
    assert_eq!(missing.code, Some("if_match_obrigatorio"));

    let written = call_mcp(
        &state,
        &token,
        &rate,
        "fs_write",
        json!({ "root": "dados", "path": "nota.txt", "content": "novo", "if_match": hash }),
    );
    assert!(!written.is_error, "{:?}", written.payload);
    assert_eq!(
        fs::read(root.path().join("nota.txt")).expect("lido"),
        b"novo"
    );

    let too_large = call_mcp(
        &state,
        &token,
        &rate,
        "fs_write",
        json!({ "root": "dados", "path": "nota.txt", "content": "x".repeat(2048), "if_match": "sha256:0" }),
    );
    assert_eq!(too_large.code, Some("muito_grande"));
}

#[tokio::test]
async fn mcp_rejects_path_outside_root() {
    let root = tempdir().expect("raiz");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read"], &[], 4096, 60);
    let rate = mcp::McpRateLimiter::default();

    let escaped = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "../fora.txt" }),
    );
    assert!(escaped.is_error);
    assert_eq!(escaped.code, Some("caminho_invalido"));
}

#[tokio::test]
async fn mcp_search_and_stat_return_compact_results() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"linha com agulha\n").expect("arquivo");
    fs::write(root.path().join(".env"), b"agulha escondida\n").expect("env");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read"], &["**/.env"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();

    let stat = call_mcp(
        &state,
        &token,
        &rate,
        "fs_stat",
        json!({ "root": "dados", "path": "nota.txt" }),
    );
    assert!(!stat.is_error, "{:?}", stat.payload);
    assert_eq!(stat.payload["kind"], "file");
    assert_eq!(stat.payload["has_more"], false);

    let search = call_mcp(
        &state,
        &token,
        &rate,
        "fs_search",
        json!({ "root": "dados", "query": "agulha", "mode": "content" }),
    );
    assert!(!search.is_error, "{:?}", search.payload);
    let items = search.payload["items"].as_array().expect("itens");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["path"], "nota.txt");
    assert_eq!(search.payload["has_more"], false);
}

#[tokio::test]
async fn mcp_mkdir_and_move_refuse_conflicts() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join("nota.txt"), b"conteudo").expect("arquivo");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read", "write"], &[], 4096, 60);
    let rate = mcp::McpRateLimiter::default();

    let made = call_mcp(
        &state,
        &token,
        &rate,
        "fs_mkdir",
        json!({ "root": "dados", "path": "nova" }),
    );
    assert!(!made.is_error, "{:?}", made.payload);
    assert!(root.path().join("nova").is_dir());

    let moved = call_mcp(
        &state,
        &token,
        &rate,
        "fs_move",
        json!({
            "from_root": "dados",
            "from_path": "nota.txt",
            "to_root": "dados",
            "to_path": "nova/nota.txt"
        }),
    );
    assert!(!moved.is_error, "{:?}", moved.payload);
    assert!(root.path().join("nova/nota.txt").is_file());
    assert!(!root.path().join("nota.txt").exists());

    fs::write(root.path().join("outro.txt"), b"x").expect("outro");
    let conflict = call_mcp(
        &state,
        &token,
        &rate,
        "fs_move",
        json!({
            "from_root": "dados",
            "from_path": "outro.txt",
            "to_root": "dados",
            "to_path": "nova/nota.txt"
        }),
    );
    assert_eq!(conflict.code, Some("conflito_destino"));
}

struct FakeHarness {
    address: SocketAddr,
    requests: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
}

impl FakeHarness {
    fn start() -> Self {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("harness");
        let address = listener.local_addr().expect("endereço");
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = requests.clone();
        let credentials = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let auth_state = credentials.clone();

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else {
                    break;
                };
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                let mut raw = Vec::new();
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                raw.extend_from_slice(&buffer[..read]);
                let header_end = raw
                    .windows(4)
                    .position(|window| window == b"\r\n\r\n")
                    .map(|index| index + 4)
                    .unwrap_or(raw.len());
                let headers = String::from_utf8_lossy(&raw[..header_end]).to_string();
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                while raw.len() < header_end + content_length {
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buffer[..read]);
                }
                let request = String::from_utf8_lossy(&raw).to_string();
                let mut lines = request.lines();
                let first = lines.next().unwrap_or_default();
                let path = first.split_whitespace().nth(1).unwrap_or_default();
                let method = first.split_whitespace().next().unwrap_or_default();
                recorded
                    .lock()
                    .expect("requests")
                    .push(format!("{method} {path} {request}"));

                let integration_methods = |id: &str| -> Vec<Value> {
                    match id {
                        "opencode" => vec![
                            json!({"type":"key","label":"API key (service account)"}),
                            json!({"id":"device","type":"oauth","label":"OpenCode account"}),
                        ],
                        "openai" => vec![
                            json!({"type":"key"}),
                            json!({"id":"chatgpt-headless","type":"oauth","label":"Codex device code (legacy)"}),
                        ],
                        "anthropic" => vec![json!({"type":"key"})],
                        _ => Vec::new(),
                    }
                };

                let response = if path == "/api/info" && method == "GET" {
                    (
                        200,
                        "application/json",
                        json!({"version":"2.6.7","pid":1,"urls":[]}).to_string(),
                    )
                } else if path == "/api/credential" && method == "GET" {
                    let list = auth_state.lock().expect("auth").clone();
                    let data: Vec<Value> = list
                        .into_iter()
                        .map(|id| json!({"id":format!("cred_{id}"),"integrationID":id,"label":"teste","active":true,"value":{"type":"key","key":"sk-teste"}}))
                        .collect();
                    (200, "application/json", json!({"data": data}).to_string())
                } else if path == "/api/model" && method == "GET" {
                    let data = json!([
                        {"id":"big-pickle","modelID":"big-pickle","providerID":"opencode","name":"Big Pickle","type":"chat","status":"active","enabled":true},
                        {"id":"gpt-test","modelID":"gpt-test","providerID":"openai","name":"GPT Test","type":"chat","status":"active","enabled":true},
                        {"id":"claude-test","modelID":"claude-test","providerID":"anthropic","name":"Claude Test","type":"chat","status":"active","enabled":true}
                    ]);
                    (
                        200,
                        "application/json",
                        json!({"location":{"directory":"/tmp"},"data":data}).to_string(),
                    )
                } else if path == "/api/model/default" && method == "GET" {
                    (200, "application/json", json!({"location":{"directory":"/tmp"},"data":{"id":"big-pickle","modelID":"big-pickle","providerID":"opencode","name":"Big Pickle","type":"chat","status":"active","enabled":true}}).to_string())
                } else if path == "/api/session" && method == "POST" {
                    (
                        200,
                        "application/json",
                        "{\"data\":{\"id\":\"ses_fake\"}}".to_string(),
                    )
                } else if path == "/api/session/ses_fake/model" && method == "POST" {
                    (200, "application/json", "{\"data\":{}}".to_string())
                } else if path == "/api/session/ses_fake/prompt" && method == "POST" {
                    (
                        200,
                        "application/json",
                        "{\"data\":{\"id\":\"msg_1\"}}".to_string(),
                    )
                } else if path == "/api/event" && method == "GET" {
                    let events = concat!(
                        "data: {\"type\":\"session.created\",\"data\":{\"sessionID\":\"ses_fake\"},\"durable\":{\"aggregateID\":\"ses_fake\",\"seq\":0}}\n\n",
                        "data: {\"type\":\"session.text.delta\",\"data\":{\"sessionID\":\"ses_fake\",\"delta\":\"Olá\"}}\n\n",
                        "data: {\"type\":\"permission.asked\",\"data\":{\"sessionID\":\"ses_fake\",\"id\":\"per_1\",\"action\":\"write\",\"resources\":[\"a.txt\"]}}\n\n",
                        "data: {\"type\":\"session.text.ended\",\"data\":{\"sessionID\":\"ses_fake\",\"text\":\"Olá\"},\"durable\":{\"aggregateID\":\"ses_fake\",\"seq\":3}}\n\n",
                        "data: {\"type\":\"session.step.ended\",\"data\":{\"sessionID\":\"ses_fake\",\"finish\":\"stop\"},\"durable\":{\"aggregateID\":\"ses_fake\",\"seq\":4}}\n\n"
                    );
                    (200, "text/event-stream", events.to_string())
                } else if path == "/api/session/ses_fake/permission/per_1/reply"
                    || path == "/api/session/ses_fake/interrupt"
                    || (path == "/api/session/ses_fake" && method == "DELETE")
                {
                    (204, "application/json", String::new())
                } else if let Some(rest) = path.strip_prefix("/api/integration/") {
                    let parts: Vec<&str> = rest.split('/').collect();
                    match parts.as_slice() {
                        [provider] if method == "GET" && matches!(*provider, "opencode" | "openai" | "anthropic") => {
                            (200, "application/json", json!({"location":{"directory":"/tmp"},"data":{"id":provider,"name":provider,"methods":integration_methods(provider),"connections":[]}}).to_string())
                        }
                        [provider, "connect", "key"] if method == "POST" && matches!(*provider, "opencode" | "openai" | "anthropic") => {
                            let mut list = auth_state.lock().expect("auth");
                            if !list.iter().any(|item| item == provider) {
                                list.push((*provider).to_string());
                            }
                            (200, "application/json", json!({"data":{"id":"cred_1","integrationID":provider,"label":"teste","active":true}}).to_string())
                        }
                        [provider, "connect", "oauth"] if method == "POST" && matches!(*provider, "opencode" | "openai") => {
                            (200, "application/json", json!({"location":{"directory":"/tmp"},"data":{"attemptID":"con_fake","url":"https://auth.example.test/login","instructions":"Enter code: 1234","mode":"auto","time":{"created":1,"expires":2}}}).to_string())
                        }
                        [provider, "connect", "oauth", "con_fake"] if method == "GET" && matches!(*provider, "opencode" | "openai") => {
                            (200, "application/json", json!({"location":{"directory":"/tmp"},"data":{"status":"complete","time":{"created":1,"expires":2}}}).to_string())
                        }
                        [provider, "connect", "oauth", "con_fake", "complete"] if method == "POST" && matches!(*provider, "opencode" | "openai") => {
                            let mut list = auth_state.lock().expect("auth");
                            if !list.iter().any(|item| item == provider) {
                                list.push((*provider).to_string());
                            }
                            (200, "application/json", "{}".to_string())
                        }
                        _ => (404, "application/json", "{}".to_string()),
                    }
                } else {
                    (404, "application/json", "{}".to_string())
                };
                let response = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response.0,
                    if response.0 == 200 {
                        "OK"
                    } else if response.0 == 204 {
                        "No Content"
                    } else {
                        "Not Found"
                    },
                    response.1,
                    response.2.len(),
                    response.2
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        Self { address, requests }
    }

    fn url(&self) -> String {
        format!("http://{}", self.address)
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().expect("requests").clone()
    }
}

fn chat_state(root: &Path, data: &Path) -> AppState {
    let config = Config {
        data_dir: data.to_path_buf(),
        cookie_secure: CookieSecure::Never,
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: fs::canonicalize(root).expect("raiz"),
            read_only: false,
        }],
        ..Config::default()
    };
    let connection = db::open(&config.database_path()).expect("banco em arquivo");
    AppState::new(config, connection)
}

fn recorded_json(requests: &[String], method: &str, path: &str) -> Value {
    let needle = format!("{method} {path} ");
    let request = requests
        .iter()
        .rev()
        .find(|entry| entry.contains(&needle))
        .unwrap_or_else(|| panic!("requisição {needle} não encontrada"));
    let (_, body) = request
        .split_once("\r\n\r\n")
        .unwrap_or_else(|| panic!("corpo ausente em {needle}"));
    serde_json::from_str(body).unwrap_or_else(|_| panic!("JSON inválido em {needle}: {body}"))
}

#[tokio::test]
async fn chat_config_connection_stream_permission_and_stop() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let harness = FakeHarness::start();
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let configured = send(
        &state,
        "PUT",
        "/api/chat/config",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "harness_url": harness.url() })),
    )
    .await;
    assert_eq!(configured.status, StatusCode::OK, "{:?}", configured.body);
    assert_eq!(configured.body["last_error"], Value::Null);

    let created = send(
        &state,
        "POST",
        "/api/chat/session",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "root": "dados", "path": "" })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let session_id = created.body["session"]["id"]
        .as_str()
        .expect("sessão")
        .to_string();

    let normalized = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=./",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(normalized.status, StatusCode::OK);
    assert_eq!(normalized.body["session"]["id"], session_id);

    let too_long = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({ "root": "dados", "path": "", "text": "x".repeat(20_000) })
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!(
        too_long.status,
        StatusCode::BAD_REQUEST,
        "o body limit da rota não pode responder 413 antes da validação"
    );

    let streamed = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({ "root": "dados", "path": "", "text": "leia a nota" })
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!(streamed.status, StatusCode::OK);
    let body = String::from_utf8_lossy(&streamed.body);
    assert!(body.contains("session.next.text.delta") || body.contains("\"event\":\"delta\""));
    assert!(body.contains("\"event\":\"permission\""));
    assert!(body.contains("\"event\":\"done\""));

    let history = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(history.status, StatusCode::OK);
    assert_eq!(history.body["has_more"], false);
    assert!(
        history.body["session"].get("messages").is_none(),
        "as mensagens não podem aparecer duas vezes"
    );
    assert_eq!(history.body["session"]["active"], false);
    let roles = history.body["messages"]
        .as_array()
        .expect("mensagens")
        .iter()
        .filter_map(|message| message["role"].as_str())
        .collect::<Vec<_>>();
    assert!(roles.contains(&"user"));
    assert!(roles.contains(&"assistant"));
    assert!(roles.contains(&"permission"));

    let page = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=&limit=1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(page.status, StatusCode::OK);
    assert_eq!(page.body["messages"].as_array().expect("página").len(), 1);
    assert_eq!(page.body["has_more"], true);

    let replied = send(
        &state,
        "POST",
        &format!("/api/chat/sessions/{session_id}/permissions/per_1"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "reply": "reject", "message": "não escreva aí" })),
    )
    .await;
    assert_eq!(replied.status, StatusCode::NO_CONTENT, "{:?}", replied.body);

    let stopped = send(
        &state,
        "POST",
        &format!("/api/chat/sessions/{session_id}/stop"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(stopped.status, StatusCode::NO_CONTENT);

    // O stop e o fim normal liberam a reserva: a pasta aceita outro turno.
    let again = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({ "root": "dados", "path": "", "text": "de novo" })
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!(again.status, StatusCode::OK);

    let deleted = send(
        &state,
        "DELETE",
        &format!("/api/chat/sessions/{session_id}"),
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT);
    let gone = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(gone.body["session"], Value::Null);

    let requests = harness.requests();
    assert!(
        requests
            .iter()
            .any(|request| request.contains("/api/session/ses_fake/prompt"))
    );
    assert!(
        requests
            .iter()
            .any(|request| request.contains("permission/per_1/reply"))
    );
    assert!(requests.iter().any(|request| request.contains("interrupt")));
    assert!(
        requests
            .iter()
            .any(|request| request.contains("\"decision\":\"reject\""))
    );
    assert!(
        requests
            .iter()
            .any(|request| request.contains("/api/session/ses_fake/model"))
    );
    assert!(
        requests
            .iter()
            .any(|request| request.contains("/api/event"))
    );
}

#[tokio::test]
async fn chat_models_are_listed_selected_and_applied() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let harness = FakeHarness::start();
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    let authorized = [("cookie", cookie.as_str()), ("x-csrf-token", csrf.as_str())];

    let configured = send(
        &state,
        "PUT",
        "/api/chat/config",
        &authorized,
        Some(json!({ "harness_url": harness.url() })),
    )
    .await;
    assert_eq!(configured.status, StatusCode::OK, "{:?}", configured.body);

    let initial = send(&state, "GET", "/api/chat/model", &authorized, None).await;
    assert_eq!(initial.status, StatusCode::OK, "{:?}", initial.body);
    let initial_models = initial.body["models"].as_array().expect("modelos");
    assert_eq!(initial_models.len(), 3);
    assert!(initial_models.iter().any(|model| model["id"] == "gpt-test"));
    assert_eq!(initial.body["selected"], Value::Null);

    let selected = send(
        &state,
        "PUT",
        "/api/chat/model",
        &authorized,
        Some(json!({ "model": { "id": "gpt-test", "provider_id": "openai" } })),
    )
    .await;
    assert_eq!(
        selected.status,
        StatusCode::NO_CONTENT,
        "{:?}",
        selected.body
    );

    let saved_key = send(
        &state,
        "POST",
        "/api/agent/auth/api-key",
        &authorized,
        Some(json!({ "provider": "openai", "api_key": "sk-teste" })),
    )
    .await;
    assert_eq!(
        saved_key.status,
        StatusCode::NO_CONTENT,
        "{:?}",
        saved_key.body
    );

    let filtered = send(&state, "GET", "/api/chat/model", &authorized, None).await;
    assert_eq!(filtered.status, StatusCode::OK, "{:?}", filtered.body);
    let models = filtered.body["models"].as_array().expect("modelos");
    assert_eq!(
        models.len(),
        1,
        "só o provedor conectado deve aparecer: {:?}",
        filtered.body
    );
    assert_eq!(models[0]["id"], "gpt-test");
    assert_eq!(models[0]["provider_id"], "openai");
    assert_eq!(filtered.body["selected"]["id"], "gpt-test");
    assert_eq!(filtered.body["selected"]["provider_id"], "openai");

    let unavailable = send(
        &state,
        "PUT",
        "/api/chat/model",
        &authorized,
        Some(json!({ "model": { "id": "claude-test", "provider_id": "anthropic" } })),
    )
    .await;
    assert_eq!(unavailable.status, StatusCode::BAD_REQUEST);
    assert_eq!(unavailable.body["code"], "requisicao_invalida");
    assert!(
        unavailable.body["error"]
            .as_str()
            .is_some_and(|text| text.contains("não está disponível"))
    );

    let created = send(
        &state,
        "POST",
        "/api/chat/session",
        &authorized,
        Some(json!({ "root": "dados", "path": "" })),
    )
    .await;
    assert_eq!(created.status, StatusCode::OK, "{:?}", created.body);
    let create_body = recorded_json(&harness.requests(), "POST", "/api/session");
    assert_eq!(create_body["model"]["id"], "gpt-test");
    assert_eq!(create_body["model"]["providerID"], "openai");

    let streamed = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({ "root": "dados", "path": "", "text": "qual modelo?" })
                .to_string()
                .into_bytes(),
        ),
    )
    .await;
    assert_eq!(streamed.status, StatusCode::OK);
    let model_body = recorded_json(&harness.requests(), "POST", "/api/session/ses_fake/model");
    assert_eq!(model_body["model"]["id"], "gpt-test");
    assert_eq!(model_body["model"]["providerID"], "openai");

    let automatic = send(
        &state,
        "PUT",
        "/api/chat/model",
        &authorized,
        Some(json!({ "model": null })),
    )
    .await;
    assert_eq!(
        automatic.status,
        StatusCode::NO_CONTENT,
        "{:?}",
        automatic.body
    );
    let cleared = send(&state, "GET", "/api/chat/model", &authorized, None).await;
    assert_eq!(cleared.status, StatusCode::OK);
    assert_eq!(cleared.body["selected"], Value::Null);
}

#[tokio::test]
async fn chat_accepts_images_and_rejects_invalid_attachments() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let harness = FakeHarness::start();
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);
    let authorized = [("cookie", cookie.as_str()), ("x-csrf-token", csrf.as_str())];

    let configured = send(
        &state,
        "PUT",
        "/api/chat/config",
        &authorized,
        Some(json!({ "harness_url": harness.url() })),
    )
    .await;
    assert_eq!(configured.status, StatusCode::OK, "{:?}", configured.body);

    let too_many = send(
        &state,
        "POST",
        "/api/chat/send",
        &authorized,
        Some(json!({
            "root": "dados",
            "path": "",
            "text": "fotos",
            "files": vec![json!({"name": "a.png", "mime": "image/png", "data": "YWJj"}); 5],
        })),
    )
    .await;
    assert_eq!(too_many.status, StatusCode::BAD_REQUEST);
    assert!(
        too_many.body["error"]
            .as_str()
            .is_some_and(|text| text.contains("no máximo 4 imagens"))
    );

    let bad_mime = send(
        &state,
        "POST",
        "/api/chat/send",
        &authorized,
        Some(json!({
            "root": "dados",
            "path": "",
            "text": "arquivo",
            "files": [{ "name": "a.svg", "mime": "image/svg+xml", "data": "YWJj" }],
        })),
    )
    .await;
    assert_eq!(bad_mime.status, StatusCode::BAD_REQUEST);
    assert!(
        bad_mime.body["error"]
            .as_str()
            .is_some_and(|text| text.contains("precisa ser uma imagem"))
    );

    let empty = send(
        &state,
        "POST",
        "/api/chat/send",
        &authorized,
        Some(json!({ "root": "dados", "path": "", "text": "  " })),
    )
    .await;
    assert_eq!(empty.status, StatusCode::BAD_REQUEST);
    assert!(
        empty.body["error"]
            .as_str()
            .is_some_and(|text| text.contains("escreva uma mensagem"))
    );

    let streamed = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({
                "root": "dados",
                "path": "",
                "text": "olhe esta foto",
                "files": [{ "name": "foto.png", "mime": "image/png", "data": "YWJj" }],
            })
            .to_string()
            .into_bytes(),
        ),
    )
    .await;
    assert_eq!(streamed.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&streamed.body).contains("\"event\":\"done\""));

    let prompt = recorded_json(&harness.requests(), "POST", "/api/session/ses_fake/prompt");
    assert_eq!(prompt["text"], "olhe esta foto");
    assert_eq!(prompt["files"][0]["name"], "foto.png");
    assert_eq!(prompt["files"][0]["uri"], "data:image/png;base64,YWJj");

    let history = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=",
        &authorized,
        None,
    )
    .await;
    assert_eq!(history.status, StatusCode::OK, "{:?}", history.body);
    let user = history.body["messages"]
        .as_array()
        .expect("mensagens")
        .iter()
        .rev()
        .find(|message| message["role"] == "user")
        .expect("mensagem do usuário");
    assert_eq!(user["content"], "olhe esta foto");
    assert_eq!(user["attachments"][0]["name"], "foto.png");
    assert_eq!(user["attachments"][0]["mime"], "image/png");
    assert_eq!(user["attachments"][0]["size"], 3);

    let image_only = send_raw(
        &state,
        "POST",
        "/api/chat/send",
        &[
            ("cookie", &cookie),
            ("x-csrf-token", &csrf),
            ("content-type", "application/json"),
        ],
        Some(
            json!({
                "root": "dados",
                "path": "",
                "text": "",
                "files": [{ "name": "sem_texto.png", "mime": "image/png", "data": "YWJj" }],
            })
            .to_string()
            .into_bytes(),
        ),
    )
    .await;
    assert_eq!(image_only.status, StatusCode::OK);
    let prompt_only = recorded_json(&harness.requests(), "POST", "/api/session/ses_fake/prompt");
    assert_eq!(prompt_only["text"], "");
    assert_eq!(prompt_only["files"][0]["name"], "sem_texto.png");
    let history = send(
        &state,
        "GET",
        "/api/chat/session?root=dados&path=",
        &authorized,
        None,
    )
    .await;
    assert_eq!(history.status, StatusCode::OK, "{:?}", history.body);
    let last_user = history.body["messages"]
        .as_array()
        .expect("mensagens")
        .iter()
        .rev()
        .find(|message| message["role"] == "user")
        .expect("mensagem do usuário");
    assert_eq!(last_user["content"], "");
    assert_eq!(last_user["attachments"][0]["name"], "sem_texto.png");
}

#[tokio::test]
async fn chat_reports_harness_offline() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let configured = send(
        &state,
        "PUT",
        "/api/chat/config",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "harness_url": "http://127.0.0.1:1" })),
    )
    .await;
    assert_eq!(configured.status, StatusCode::OK);
    assert!(configured.body["last_error"].as_str().is_some());
}

#[tokio::test]
async fn agent_status_requires_session_and_reports_defaults() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = chat_state(root.path(), data.path());

    let anonymous = send(&state, "GET", "/api/agent/status?root=dados", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let status = send(
        &state,
        "GET",
        "/api/agent/status?root=dados",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status.status, StatusCode::OK, "{:?}", status.body);
    assert_eq!(status.body["harness_url"], agent::HARNESS_URL);
    assert_eq!(status.body["mcp_installed"], false);
    assert_eq!(status.body["mcp_configured"], false);
    assert_eq!(status.body["configured"], false);
    assert_eq!(status.body["authenticated"], false);
}

#[tokio::test]
async fn agent_auth_lists_methods_saves_key_and_forwards_oauth() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let harness = FakeHarness::start();
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let configured = send(
        &state,
        "PUT",
        "/api/chat/config",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "harness_url": harness.url() })),
    )
    .await;
    assert_eq!(configured.status, StatusCode::OK, "{:?}", configured.body);

    let initial = send(
        &state,
        "GET",
        "/api/agent/auth",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(initial.status, StatusCode::OK, "{:?}", initial.body);
    assert_eq!(initial.body["authenticated"], false);
    assert_eq!(initial.body["credentials"], json!([]));
    assert_eq!(
        initial.body["methods"]["openai"].as_array().map(Vec::len),
        Some(2)
    );

    let saved = send(
        &state,
        "POST",
        "/api/agent/auth/api-key",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({
            "provider": "openai",
            "api_key": "sk-teste",
            "metadata": { "region": "br" }
        })),
    )
    .await;
    assert_eq!(saved.status, StatusCode::NO_CONTENT, "{:?}", saved.body);

    let after = send(
        &state,
        "GET",
        "/api/agent/auth",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::OK, "{:?}", after.body);
    assert_eq!(after.body["authenticated"], true);
    assert_eq!(after.body["credentials"], json!(["openai"]));

    let started = send(
        &state,
        "POST",
        "/api/agent/auth/oauth/authorize",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "provider": "openai", "method": 1, "inputs": {} })),
    )
    .await;
    assert_eq!(started.status, StatusCode::OK, "{:?}", started.body);
    assert_eq!(started.body["url"], "https://auth.example.test/login");
    assert_eq!(started.body["method"], "auto");
    assert_eq!(
        started.body["instructions"],
        "Informe o código 1234 no site."
    );

    let finished = send(
        &state,
        "POST",
        "/api/agent/auth/oauth/callback",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "provider": "openai", "method": 1, "code": "code-123" })),
    )
    .await;
    assert_eq!(
        finished.status,
        StatusCode::NO_CONTENT,
        "{:?}",
        finished.body
    );

    let invalid = send(
        &state,
        "POST",
        "/api/agent/auth/api-key",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "provider": "../fora", "api_key": "sk-teste" })),
    )
    .await;
    assert_eq!(
        invalid.status,
        StatusCode::BAD_REQUEST,
        "{:?}",
        invalid.body
    );

    let requests = harness.requests();
    assert!(
        requests.iter().any(
            |request| request.contains("POST /api/integration/openai/connect/key")
                && request.contains("\"key\":\"sk-teste\"")
        ),
        "credencial precisa chegar ao harness: {requests:?}"
    );
    assert!(
        requests.iter().any(|request| request
            .contains("POST /api/integration/openai/connect/oauth")
            && request.contains("\"methodID\":\"chatgpt-headless\"")),
        "oauth authorize precisa chegar ao harness: {requests:?}"
    );
    assert!(
        requests.iter().any(|request| request
            .contains("POST /api/integration/openai/connect/oauth/con_fake/complete")
            && request.contains("\"code\":\"code-123\"")),
        "oauth complete precisa chegar ao harness: {requests:?}"
    );
    assert!(
        requests
            .iter()
            .any(|request| request.contains("GET /api/integration/openai/connect/oauth/con_fake"))
    );

    let unsupported = send(
        &state,
        "POST",
        "/api/agent/auth/api-key",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "provider": "google", "api_key": "sk-teste" })),
    )
    .await;
    assert_eq!(
        unsupported.status,
        StatusCode::BAD_REQUEST,
        "{:?}",
        unsupported.body
    );
}

#[tokio::test]
async fn agent_mcp_install_writes_scoped_token_and_harness_config() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let binary_directory = data.path().join(".opencode/bin");
    fs::create_dir_all(&binary_directory).expect("pasta do binário");
    let binary = binary_directory.join("opencode");
    fs::write(&binary, b"#!/bin/sh\nexit 0\n").expect("binário falso");
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).expect("executável");

    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let started = send(
        &state,
        "POST",
        "/api/agent/mcp/install",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "root": "dados" })),
    )
    .await;
    assert_eq!(started.status, StatusCode::ACCEPTED, "{:?}", started.body);
    assert_eq!(started.body["phase"], "working");

    let mut status = started;
    for _ in 0..100 {
        if status.body["phase"] != "working" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        status = send(
            &state,
            "GET",
            "/api/agent/status?root=dados",
            &[("cookie", &cookie)],
            None,
        )
        .await;
    }
    assert_eq!(status.body["phase"], "idle", "{:?}", status.body);
    assert_eq!(status.body["mcp_installed"], true);
    assert_eq!(status.body["mcp_configured"], true);

    let config_path = data.path().join(".config/opencode/opencode.json");
    let raw = fs::read_to_string(&config_path).expect("config do harness");
    let config: Value = serde_json::from_str(&raw).expect("config JSON");
    assert_eq!(config["mcp"]["servers"]["cais"]["type"], "local");
    assert_eq!(config["mcp"]["servers"]["cais"]["command"][1], "mcp");
    assert_eq!(
        config["mcp"]["servers"]["cais"]["command"][2],
        "--token-file"
    );

    let token_path = config["mcp"]["servers"]["cais"]["command"][3]
        .as_str()
        .expect("caminho do token");
    let token = fs::read_to_string(token_path).expect("token");
    assert!(token.starts_with("cais_mcp_"));
    let mode = fs::metadata(token_path)
        .expect("metadados do token")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);

    let tokens = db::list_mcp_tokens(&state.db()).expect("tokens");
    assert_eq!(tokens.len(), 1);
    assert_eq!(tokens[0].roots, vec!["dados".to_string()]);
}

#[tokio::test]
async fn agent_mcp_install_rejects_unknown_root() {
    let root = tempdir().expect("raiz");
    let data = tempdir().expect("dados");
    let state = chat_state(root.path(), data.path());
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let reply = send(
        &state,
        "POST",
        "/api/agent/mcp/install",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "root": "fora" })),
    )
    .await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn mcp_denied_globs_follow_symlinks_and_ancestors() {
    let root = tempdir().expect("raiz");
    fs::write(root.path().join(".env"), b"SEGREDO-SYMLINK").expect("env");
    symlink(root.path().join(".env"), root.path().join("notes.txt")).expect("symlink final");
    fs::create_dir(root.path().join("secrets")).expect("segredos");
    fs::write(root.path().join("secrets/key.txt"), b"CHAVE").expect("chave");
    symlink(root.path().join("secrets"), root.path().join("public")).expect("symlink pasta");

    let state = state_with_root(root.path(), false);

    let (_, token) = issue_mcp_token(&state, &["read", "write"], &["**/.env"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();
    let hidden = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "notes.txt" }),
    );
    assert_eq!(hidden.code, Some("caminho_negado"));
    let write_hidden = call_mcp(
        &state,
        &token,
        &rate,
        "fs_write",
        json!({ "root": "dados", "path": "notes.txt", "content": "PWNED", "if_match": "sha256:0" }),
    );
    assert_eq!(write_hidden.code, Some("caminho_negado"));
    assert_eq!(
        fs::read(root.path().join(".env")).expect("env"),
        b"SEGREDO-SYMLINK"
    );

    let (_, token) = issue_mcp_token(&state, &["read", "write"], &["secrets/**"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();
    let list = call_mcp(
        &state,
        &token,
        &rate,
        "fs_list",
        json!({ "root": "dados", "path": "public" }),
    );
    assert_eq!(list.code, Some("caminho_negado"));
    let read = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "public/key.txt" }),
    );
    assert_eq!(read.code, Some("caminho_negado"));
    let mkdir = call_mcp(
        &state,
        &token,
        &rate,
        "fs_mkdir",
        json!({ "root": "dados", "path": "public/nova" }),
    );
    assert_eq!(mkdir.code, Some("caminho_negado"));
    let delete = call_mcp(
        &state,
        &token,
        &rate,
        "fs_delete",
        json!({ "root": "dados", "path": "public/key.txt" }),
    );
    assert_eq!(delete.code, Some("caminho_negado"));
    assert!(root.path().join("secrets/key.txt").is_file());

    let (_, token) = issue_mcp_token(&state, &["read", "write"], &["secrets/*"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();
    let moved = call_mcp(
        &state,
        &token,
        &rate,
        "fs_move",
        json!({
            "from_root": "dados",
            "from_path": "secrets",
            "to_root": "dados",
            "to_path": "public2"
        }),
    );
    assert_eq!(moved.code, Some("caminho_negado"));
    let removed = call_mcp(
        &state,
        &token,
        &rate,
        "fs_delete",
        json!({ "root": "dados", "path": "secrets" }),
    );
    assert_eq!(removed.code, Some("caminho_negado"));
    assert!(root.path().join("secrets/key.txt").is_file());

    let (_, token) = issue_mcp_token(&state, &["read"], &["secrets"], 4096, 60);
    let rate = mcp::McpRateLimiter::default();
    let child = call_mcp(
        &state,
        &token,
        &rate,
        "fs_read",
        json!({ "root": "dados", "path": "secrets/key.txt" }),
    );
    assert_eq!(child.code, Some("caminho_negado"));
}

#[tokio::test]
async fn mcp_search_respects_token_byte_limit() {
    let root = tempdir().expect("raiz");
    let mut content = vec![b'a'; 4096];
    content.extend_from_slice(b"FUNDO-NEGADO");
    fs::write(root.path().join("grande.txt"), &content).expect("arquivo");
    let state = state_with_root(root.path(), false);
    let (_, token) = issue_mcp_token(&state, &["read"], &[], 1024, 60);
    let rate = mcp::McpRateLimiter::default();

    let search = call_mcp(
        &state,
        &token,
        &rate,
        "fs_search",
        json!({ "root": "dados", "query": "FUNDO-NEGADO", "mode": "content" }),
    );
    assert!(!search.is_error, "{:?}", search.payload);
    assert!(
        search.payload["items"]
            .as_array()
            .expect("itens")
            .is_empty(),
        "busca não pode ler além do limite de bytes do token"
    );
}

#[tokio::test]
async fn settings_roots_allow_absolute_folders_root_and_persist() {
    let root = tempdir().expect("raiz");
    let extra = tempdir().expect("extra");
    let data = tempdir().expect("dados");
    fs::write(extra.path().join("novo.txt"), b"novo").expect("arquivo extra");
    let canonical = fs::canonicalize(root.path()).expect("raiz canônica");
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: data.path().to_path_buf(),
        roots: vec![RootConfig {
            name: "dados".to_string(),
            path: canonical.clone(),
            read_only: false,
        }],
        ..Config::default()
    };
    let state = AppState::from_config(config.clone()).expect("estado em arquivo");
    let cookies = setup_admin(&state).await;
    let cookie = cookies_to_header(&cookies);
    let csrf = csrf_cookie(&cookies);

    let anonymous = send(&state, "GET", "/api/settings/roots", &[], None).await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED);

    let initial = send(
        &state,
        "GET",
        "/api/settings/roots",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(initial.status, StatusCode::OK, "{:?}", initial.body);
    assert_eq!(initial.body["roots"][0]["name"], "dados");
    assert_eq!(
        initial.body["roots"][0]["path"],
        canonical.to_string_lossy().as_ref()
    );
    assert_eq!(initial.body["roots"][0]["read_only"], false);

    let created = send(
        &state,
        "POST",
        "/api/settings/roots",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "name": "extra", "path": extra.path(), "read_only": false })),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    assert_eq!(created.body["roots"].as_array().map(Vec::len), Some(2));

    let page = send(
        &state,
        "GET",
        "/api/roots/extra/entries?path=&limit=10",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(page.status, StatusCode::OK, "{:?}", page.body);
    assert_eq!(page.body["entries"][0]["name"], "novo.txt");

    let slash = send(
        &state,
        "POST",
        "/api/settings/roots",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "name": "sistema", "path": "/" })),
    )
    .await;
    assert_eq!(slash.status, StatusCode::CREATED, "{:?}", slash.body);
    assert_eq!(slash.body["roots"][2]["path"], "/");
    assert_eq!(slash.body["roots"][2]["read_only"], false);

    let root_page = send(
        &state,
        "GET",
        "/api/roots/sistema/entries?path=&limit=5",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(root_page.status, StatusCode::OK, "{:?}", root_page.body);
    assert!(
        !root_page.body["entries"]
            .as_array()
            .expect("entradas da raiz")
            .is_empty()
    );

    let denied = send(
        &state,
        "PUT",
        "/api/settings/roots/extra",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "read_only": true })),
    )
    .await;
    assert_eq!(denied.status, StatusCode::OK, "{:?}", denied.body);
    assert_eq!(denied.body["roots"][1]["read_only"], true);

    let missing = send(
        &state,
        "POST",
        "/api/settings/roots",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        Some(json!({ "name": "sumiu", "path": "/caminho/que/nao/existe" })),
    )
    .await;
    assert_eq!(missing.status, StatusCode::BAD_REQUEST);

    let removed = send(
        &state,
        "DELETE",
        "/api/settings/roots/sistema",
        &[("cookie", &cookie), ("x-csrf-token", &csrf)],
        None,
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);

    drop(state);
    let reopened = AppState::from_config(config).expect("reabrir estado");
    let names = reopened
        .roots_snapshot()
        .into_iter()
        .map(|item| item.name)
        .collect::<Vec<_>>();
    assert_eq!(names, vec!["dados".to_string(), "extra".to_string()]);
    let extra_root = reopened
        .roots_snapshot()
        .into_iter()
        .find(|item| item.name == "extra")
        .expect("raiz extra persistida");
    assert!(extra_root.read_only);
}

async fn device_login(
    state: &AppState,
    device_id: Option<&str>,
    name: &str,
    push_token: Option<&str>,
) -> (String, String) {
    let mut body = json!({
        "username": "admin",
        "password": PASSWORD,
        "name": name,
        "platform": "android",
        "app_version": "0.1.6",
    });
    if let Some(device_id) = device_id {
        body["device_id"] = json!(device_id);
    }
    if let Some(token) = push_token {
        body["push_token"] = json!(token);
    }
    let reply = send(state, "POST", "/api/auth/device-login", &[], Some(body)).await;
    assert_eq!(reply.status, StatusCode::OK, "{:?}", reply.body);
    let token = reply.body["token"].as_str().expect("token").to_string();
    let id = reply.body["device"]["id"].as_str().expect("id").to_string();
    assert_eq!(reply.body["device"]["current"], true);
    (token, id)
}

#[tokio::test]
async fn device_login_creates_scoped_token_and_lists_devices() {
    let state = test_state();
    setup_admin(&state).await;
    let (token_a, id_a) = device_login(&state, Some("aparelho-a-123"), "Celular", None).await;
    let (token_b, id_b) = device_login(&state, Some("aparelho-b-123"), "Notebook", None).await;
    assert_ne!(token_a, token_b);
    assert_ne!(id_a, id_b);
    assert!(token_a.starts_with("cais_dt_"));

    {
        let connection = state.db();
        let stored: String = connection
            .query_row(
                "SELECT token_hash FROM devices WHERE id = ?1",
                [&id_a],
                |row| row.get(0),
            )
            .expect("hash do aparelho");
        assert_ne!(stored, token_a);
        assert_eq!(stored, auth::hash_token(&token_a));
    }

    let listed = send(
        &state,
        "GET",
        "/api/devices",
        &[("authorization", &format!("Bearer {token_a}"))],
        None,
    )
    .await;
    assert_eq!(listed.status, StatusCode::OK, "{:?}", listed.body);
    let devices = listed.body["devices"].as_array().expect("lista");
    assert_eq!(devices.len(), 2);
    let current = devices
        .iter()
        .find(|device| device["current"] == true)
        .expect("aparelho atual");
    assert_eq!(current["id"], id_a);
    assert_eq!(
        devices
            .iter()
            .filter(|device| device["current"] == true)
            .count(),
        1
    );
    assert!(devices.iter().any(|device| device["id"] == id_b));

    let updated = send(
        &state,
        "PATCH",
        "/api/devices/me",
        &[("authorization", &format!("Bearer {token_a}"))],
        Some(json!({ "name": "Meu celular", "push_token": "ExpoPushToken[abc]" })),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{:?}", updated.body);
    assert_eq!(updated.body["name"], "Meu celular");
    assert_eq!(updated.body["push_enabled"], true);

    let no_auth = send(&state, "GET", "/api/devices", &[], None).await;
    assert_eq!(no_auth.status, StatusCode::UNAUTHORIZED);

    let bad_token = send(
        &state,
        "GET",
        "/api/devices",
        &[("authorization", "Bearer token-invalido")],
        None,
    )
    .await;
    assert_eq!(bad_token.status, StatusCode::UNAUTHORIZED);

    let revoked = send(
        &state,
        "DELETE",
        "/api/devices/me",
        &[("authorization", &format!("Bearer {token_a}"))],
        None,
    )
    .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT);
    let after = send(
        &state,
        "GET",
        "/api/devices",
        &[("authorization", &format!("Bearer {token_a}"))],
        None,
    )
    .await;
    assert_eq!(after.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn device_transfer_uploads_downloads_acks_and_cleans_blob() {
    let dir = tempdir().expect("data_dir");
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: dir.path().to_path_buf(),
        push_enabled: false,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    setup_admin(&state).await;
    let (token_a, _) = device_login(&state, Some("aparelho-a-123"), "Celular", None).await;
    let (token_b, id_b) = device_login(&state, Some("aparelho-b-123"), "Notebook", None).await;
    let bearer_a = format!("Bearer {token_a}");
    let bearer_b = format!("Bearer {token_b}");

    let created = send(
        &state,
        "POST",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        Some(json!({
            "target_device_id": id_b,
            "file_name": "../fotos/relatório 2026.pdf",
            "size": 11,
            "mime_type": "application/pdf",
        })),
    )
    .await;
    assert_eq!(created.status, StatusCode::CREATED, "{:?}", created.body);
    let id = created.body["transfer"]["id"]
        .as_str()
        .expect("id")
        .to_string();
    assert_eq!(created.body["transfer"]["file_name"], "relatório 2026.pdf");
    assert_eq!(created.body["transfer"]["status"], "uploading");
    assert_eq!(created.body["transfer"]["role"], "sent");

    let wrong_offset = send_raw(
        &state,
        "PUT",
        &format!("/api/share/transfers/{id}"),
        &[
            ("authorization", bearer_a.as_str()),
            ("upload-offset", "4"),
            ("content-type", "application/octet-stream"),
        ],
        Some(b"hello".to_vec()),
    )
    .await;
    assert_eq!(wrong_offset.status, StatusCode::CONFLICT);
    let body: Value = serde_json::from_slice(&wrong_offset.body).unwrap_or(Value::Null);
    assert_eq!(body["offset"], 0);

    let first = send_raw(
        &state,
        "PUT",
        &format!("/api/share/transfers/{id}"),
        &[
            ("authorization", bearer_a.as_str()),
            ("upload-offset", "0"),
            ("content-type", "application/octet-stream"),
        ],
        Some(b"hello ".to_vec()),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK);
    let first_body: Value = serde_json::from_slice(&first.body).expect("json");
    assert_eq!(first_body["transfer"]["offset"], 6);

    let status = send(
        &state,
        "GET",
        &format!("/api/share/transfers/{id}"),
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(status.body["transfer"]["offset"], 6);

    let resume = send_raw(
        &state,
        "PUT",
        &format!("/api/share/transfers/{id}"),
        &[
            ("authorization", bearer_a.as_str()),
            ("upload-offset", "6"),
            ("content-type", "application/octet-stream"),
        ],
        Some(b"world".to_vec()),
    )
    .await;
    assert_eq!(resume.status, StatusCode::OK);
    let resume_body: Value = serde_json::from_slice(&resume.body).expect("json");
    assert_eq!(resume_body["transfer"]["offset"], 11);

    let complete = send(
        &state,
        "POST",
        &format!("/api/share/transfers/{id}/complete"),
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(complete.status, StatusCode::OK, "{:?}", complete.body);
    assert_eq!(complete.body["transfer"]["status"], "ready");

    let inbox_b = send(
        &state,
        "GET",
        "/api/share/transfers/inbox",
        &[("authorization", &bearer_b)],
        None,
    )
    .await;
    assert_eq!(inbox_b.status, StatusCode::OK);
    assert_eq!(inbox_b.body["transfers"].as_array().unwrap().len(), 1);
    assert_eq!(inbox_b.body["transfers"][0]["role"], "received");

    let inbox_a = send(
        &state,
        "GET",
        "/api/share/transfers/inbox",
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(inbox_a.status, StatusCode::OK);
    assert!(inbox_a.body["transfers"].as_array().unwrap().is_empty());

    let sender_download = send_raw(
        &state,
        "GET",
        &format!("/api/share/transfers/{id}/download"),
        &[("authorization", bearer_a.as_str())],
        None,
    )
    .await;
    assert_eq!(sender_download.status, StatusCode::NOT_FOUND);

    let download = send_raw(
        &state,
        "GET",
        &format!("/api/share/transfers/{id}/download"),
        &[("authorization", bearer_b.as_str())],
        None,
    )
    .await;
    assert_eq!(download.status, StatusCode::OK);
    assert_eq!(download.body, b"hello world");
    assert_eq!(
        download
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok()),
        Some("application/pdf")
    );
    assert_eq!(
        download
            .headers
            .get(header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok()),
        Some("attachment; filename=\"relat_rio 2026.pdf\"")
    );

    let blob = share::blob_path(&state.runtime_config(), &id).expect("blob");
    assert!(blob.is_file());

    let ack = send(
        &state,
        "POST",
        &format!("/api/share/transfers/{id}/ack"),
        &[("authorization", &bearer_b)],
        None,
    )
    .await;
    assert_eq!(ack.status, StatusCode::OK, "{:?}", ack.body);
    assert_eq!(ack.body["transfer"]["status"], "received");
    assert!(!blob.exists(), "ack remove o blob do servidor");

    let inbox_after = send(
        &state,
        "GET",
        "/api/share/transfers/inbox",
        &[("authorization", &bearer_b)],
        None,
    )
    .await;
    assert!(inbox_after.body["transfers"].as_array().unwrap().is_empty());

    let sender_inbox = send(
        &state,
        "GET",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(sender_inbox.status, StatusCode::OK);
    assert_eq!(sender_inbox.body["transfers"][0]["status"], "received");

    drop(state);
    drop(dir);
}

#[tokio::test]
async fn transfer_validation_expiry_and_cancel() {
    let dir = tempdir().expect("data_dir");
    let config = Config {
        cookie_secure: CookieSecure::Never,
        data_dir: dir.path().to_path_buf(),
        push_enabled: false,
        transfer_retention_hours: 1,
        ..Config::default()
    };
    let state = AppState::new(config, db::open_in_memory().expect("banco"));
    setup_admin(&state).await;
    let (token_a, id_a) = device_login(&state, Some("aparelho-a-123"), "Celular", None).await;
    let (_, id_b) = device_login(&state, Some("aparelho-b-123"), "Notebook", None).await;
    let bearer_a = format!("Bearer {token_a}");

    let same = send(
        &state,
        "POST",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        Some(json!({
            "target_device_id": id_a,
            "file_name": "a.txt",
            "size": 1,
        })),
    )
    .await;
    assert_eq!(same.status, StatusCode::BAD_REQUEST);

    let too_big = send(
        &state,
        "POST",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        Some(json!({
            "target_device_id": id_b,
            "file_name": "a.txt",
            "size": 20 * 1024 * 1024 * 1024_u64,
        })),
    )
    .await;
    assert_eq!(too_big.status, StatusCode::PAYLOAD_TOO_LARGE);

    let created = send(
        &state,
        "POST",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        Some(json!({
            "target_device_id": id_b,
            "file_name": "nota.txt",
            "size": 3,
        })),
    )
    .await;
    let id = created.body["transfer"]["id"].as_str().unwrap().to_string();

    let canceled = send(
        &state,
        "DELETE",
        &format!("/api/share/transfers/{id}"),
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(canceled.status, StatusCode::NO_CONTENT);
    let status = send(
        &state,
        "GET",
        &format!("/api/share/transfers/{id}"),
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(status.body["transfer"]["status"], "canceled");

    let created_2 = send(
        &state,
        "POST",
        "/api/share/transfers",
        &[("authorization", &bearer_a)],
        Some(json!({
            "target_device_id": id_b,
            "file_name": "expira.txt",
            "size": 3,
        })),
    )
    .await;
    let id_2 = created_2.body["transfer"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    {
        let connection = state.db();
        connection
            .execute(
                "UPDATE share_transfers SET expires_at_ms = 1 WHERE id = ?1",
                [&id_2],
            )
            .expect("expira");
    }
    let expired_chunk = send_raw(
        &state,
        "PUT",
        &format!("/api/share/transfers/{id_2}"),
        &[("authorization", bearer_a.as_str()), ("upload-offset", "0")],
        Some(b"abc".to_vec()),
    )
    .await;
    assert_eq!(expired_chunk.status, StatusCode::GONE);

    let removed = {
        let connection = state.db();
        share::purge_expired_transfers(&connection, dir.path(), db::now_ms())
    };
    assert!(removed >= 1, "remove a transferência expirada");
    let missing = send(
        &state,
        "GET",
        &format!("/api/share/transfers/{id_2}"),
        &[("authorization", &bearer_a)],
        None,
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);
}
