use std::net::SocketAddr;

use axum::http::{HeaderMap, HeaderValue, header};

use crate::config::{self, Config, CookieSecure};

pub const SESSION_COOKIE: &str = "cais_session";
pub const CSRF_COOKIE: &str = "cais_csrf";
pub const CSRF_HEADER: &str = "x-csrf-token";

/// Lê um cookie pelo nome. Valores malformados são ignorados.
pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for header in headers.get_all(header::COOKIE) {
        let Ok(raw) = header.to_str() else {
            continue;
        };

        for part in raw.split(';') {
            let Some((key, value)) = part.trim().split_once('=') else {
                continue;
            };

            if key.trim() == name {
                let value = value.trim().trim_matches('"');
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
    }

    None
}

pub fn session_cookie(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, SESSION_COOKIE)
}

pub fn csrf_cookie(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, CSRF_COOKIE)
}

/// Cabeçalhos de proxy só valem quando o peer direto está em `trusted_proxies`.
///
/// Lista vazia e `trust_proxy = false` são fail closed. Quando o proxy está
/// ligado e o peer não é confiável, o cabeçalho é ignorado com aviso no log.
pub fn forwarded_headers_trusted(config: &Config, peer: SocketAddr, headers: &HeaderMap) -> bool {
    if !config.trust_proxy {
        return false;
    }

    let address = config::normalize_ip(peer.ip());
    if config.is_trusted_proxy(address) {
        return true;
    }

    if headers.contains_key("x-forwarded-for") || headers.contains_key("x-forwarded-proto") {
        tracing::warn!(
            peer = %address,
            "cabeçalhos de proxy ignorados: peer fora de trusted_proxies"
        );
    }

    false
}

/// `Secure` efetivo para esta requisição, conforme configuração e proxy.
pub fn request_is_secure(headers: &HeaderMap, peer: SocketAddr, config: &Config) -> bool {
    match config.cookie_secure {
        CookieSecure::Always => true,
        CookieSecure::Never => false,
        CookieSecure::Auto => {
            if !forwarded_headers_trusted(config, peer, headers) {
                return false;
            }

            headers
                .get("x-forwarded-proto")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(',').next())
                .map(|value| value.trim().eq_ignore_ascii_case("https"))
                .unwrap_or(false)
        }
    }
}

/// Adiciona o cookie de sessão. `HttpOnly` impede leitura por JavaScript.
pub fn set_session_cookie(headers: &mut HeaderMap, token: &str, max_age: i64, secure: bool) {
    append_cookie(
        headers,
        format!(
            "{SESSION_COOKIE}={token}; Path=/; SameSite=Lax; Max-Age={max_age}; HttpOnly{}",
            secure_suffix(secure)
        ),
    );
}

/// Adiciona o cookie CSRF. Ele é legível pelo front da mesma origem.
pub fn set_csrf_cookie(headers: &mut HeaderMap, token: &str, max_age: i64, secure: bool) {
    append_cookie(
        headers,
        format!(
            "{CSRF_COOKIE}={token}; Path=/; SameSite=Lax; Max-Age={max_age}{}",
            secure_suffix(secure)
        ),
    );
}

/// Remove os dois cookies de autenticação no navegador.
pub fn clear_auth_cookies(headers: &mut HeaderMap, secure: bool) {
    append_cookie(
        headers,
        format!(
            "{SESSION_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0; HttpOnly{}",
            secure_suffix(secure)
        ),
    );
    append_cookie(
        headers,
        format!(
            "{CSRF_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0{}",
            secure_suffix(secure)
        ),
    );
}

fn secure_suffix(secure: bool) -> &'static str {
    if secure { "; Secure" } else { "" }
}

fn append_cookie(headers: &mut HeaderMap, cookie: String) {
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        headers.append(header::SET_COOKIE, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{CookieSecure, LogFormat};
    use std::path::PathBuf;

    fn config(cookie_secure: CookieSecure, trust_proxy: bool) -> Config {
        Config {
            cookie_secure,
            trust_proxy,
            trusted_proxies: if trust_proxy {
                vec!["127.0.0.1/32".to_string()]
            } else {
                Vec::new()
            },
            data_dir: PathBuf::from("storage"),
            log_format: LogFormat::Text,
            ..Config::default()
        }
    }

    fn peer(address: &str) -> SocketAddr {
        format!("{address}:40000")
            .parse()
            .expect("peer de teste válido")
    }

    #[test]
    fn reads_cookies_from_multiple_headers() {
        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, HeaderValue::from_static("outro=1"));
        headers.append(
            header::COOKIE,
            HeaderValue::from_static("cais_session=abc; cais_csrf=def"),
        );

        assert_eq!(session_cookie(&headers).as_deref(), Some("abc"));
        assert_eq!(csrf_cookie(&headers).as_deref(), Some("def"));
        assert_eq!(cookie_value(&headers, "nao-existe"), None);
    }

    #[test]
    fn secure_cookie_respects_policy_and_trusted_proxy() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));

        assert!(!request_is_secure(
            &headers,
            peer("127.0.0.1"),
            &config(CookieSecure::Auto, false)
        ));
        assert!(request_is_secure(
            &headers,
            peer("127.0.0.1"),
            &config(CookieSecure::Auto, true)
        ));
        assert!(!request_is_secure(
            &headers,
            peer("192.0.2.1"),
            &config(CookieSecure::Auto, true)
        ));
        assert!(request_is_secure(
            &headers,
            peer("192.0.2.1"),
            &config(CookieSecure::Always, false)
        ));
        assert!(!request_is_secure(
            &headers,
            peer("127.0.0.1"),
            &config(CookieSecure::Never, true)
        ));
    }

    #[test]
    fn forwarded_headers_need_a_peer_inside_trusted_proxies() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));

        assert!(forwarded_headers_trusted(
            &config(CookieSecure::Auto, true),
            peer("127.0.0.1"),
            &headers
        ));
        assert!(!forwarded_headers_trusted(
            &config(CookieSecure::Auto, true),
            peer("192.0.2.1"),
            &headers
        ));

        let empty = Config {
            trust_proxy: true,
            trusted_proxies: Vec::new(),
            cookie_secure: CookieSecure::Auto,
            ..Config::default()
        };
        assert!(!forwarded_headers_trusted(
            &empty,
            peer("127.0.0.1"),
            &headers
        ));
        assert!(!request_is_secure(&headers, peer("127.0.0.1"), &empty));
    }

    #[test]
    fn session_cookie_is_http_only_and_csrf_is_readable() {
        let mut headers = HeaderMap::new();
        set_session_cookie(&mut headers, "sessao", 60, true);
        set_csrf_cookie(&mut headers, "csrf", 60, true);

        let values: Vec<&str> = headers
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect();

        assert!(values[0].contains("HttpOnly"));
        assert!(values[0].contains("Secure"));
        assert!(values[0].contains("SameSite=Lax"));
        assert!(!values[1].contains("HttpOnly"));
        assert!(values[1].contains("Secure"));
    }
}
