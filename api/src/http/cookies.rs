use axum::http::{HeaderMap, HeaderValue, header};

use crate::config::{Config, CookieSecure};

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

/// `Secure` efetivo para esta requisição, conforme configuração e proxy.
pub fn request_is_secure(headers: &HeaderMap, config: &Config) -> bool {
    match config.cookie_secure {
        CookieSecure::Always => true,
        CookieSecure::Never => false,
        CookieSecure::Auto => {
            if !config.trust_proxy {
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
            data_dir: PathBuf::from("storage"),
            log_format: LogFormat::Text,
            ..Config::default()
        }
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
            &config(CookieSecure::Auto, false)
        ));
        assert!(request_is_secure(
            &headers,
            &config(CookieSecure::Auto, true)
        ));
        assert!(request_is_secure(
            &headers,
            &config(CookieSecure::Always, false)
        ));
        assert!(!request_is_secure(
            &headers,
            &config(CookieSecure::Never, true)
        ));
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
