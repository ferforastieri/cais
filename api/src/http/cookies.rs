use std::net::{IpAddr, SocketAddr};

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

/// IP do cliente a partir do `X-Forwarded-For`.
///
/// Junta todas as linhas do cabeçalho na ordem de chegada e percorre os hops da
/// direita para a esquerda, que é a ordem em que os proxies anexam o endereço.
/// Descarta os que estão em `trusted_proxies`; o primeiro fora da lista é o
/// cliente, e um valor injetado à esquerda fica de fora. Qualquer linha ou hop
/// inválido cai no peer do socket, que é o único valor não forjável.
pub fn forwarded_client_ip(headers: &HeaderMap, peer: SocketAddr, config: &Config) -> IpAddr {
    let peer_ip = config::normalize_ip(peer.ip());

    if !forwarded_headers_trusted(config, peer, headers) {
        return peer_ip;
    }

    let mut hops = Vec::new();
    for value in headers.get_all("x-forwarded-for") {
        let Ok(line) = value.to_str() else {
            return peer_ip;
        };

        for hop in line.split(',') {
            let Ok(address) = hop.trim().parse::<IpAddr>() else {
                return peer_ip;
            };
            hops.push(config::normalize_ip(address));
        }
    }

    for address in hops.iter().rev() {
        if !config.is_trusted_proxy(*address) {
            return *address;
        }
    }

    peer_ip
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

            // O proxy anexa o esquema real à direita; o último valor não vazio
            // é a visão dele, mesmo que o cliente tenha injetado "http" antes.
            headers
                .get_all("x-forwarded-proto")
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .map(str::trim)
                .rfind(|value| !value.is_empty())
                .is_some_and(|value| value.eq_ignore_ascii_case("https"))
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
    fn forwarded_client_ip_walks_from_right_and_skips_trusted_hops() {
        let config = config(CookieSecure::Always, true);
        let proxy_peer = peer("127.0.0.1");
        let mut headers = HeaderMap::new();

        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("1.2.3.4, 127.0.0.1"),
        );
        assert_eq!(
            forwarded_client_ip(&headers, proxy_peer, &config),
            "1.2.3.4".parse::<IpAddr>().expect("IP válido")
        );

        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("9.9.9.9, 198.51.100.7, 127.0.0.1"),
        );
        assert_eq!(
            forwarded_client_ip(&headers, proxy_peer, &config),
            "198.51.100.7".parse::<IpAddr>().expect("IP válido"),
            "o valor mais à esquerda é forjável pelo cliente"
        );

        headers.insert("x-forwarded-for", HeaderValue::from_static("10.0.0.5"));
        let multi_trusted = Config {
            trust_proxy: true,
            trusted_proxies: vec!["127.0.0.1/32".to_string(), "10.0.0.0/8".to_string()],
            ..Config::default()
        };
        assert_eq!(
            forwarded_client_ip(&headers, proxy_peer, &multi_trusted),
            "127.0.0.1".parse::<IpAddr>().expect("IP válido"),
            "sem hop não confiável, vale o peer do socket"
        );
    }

    #[test]
    fn forwarded_client_ip_joins_every_header_line_in_arrival_order() {
        let config = config(CookieSecure::Always, true);
        let mut headers = HeaderMap::new();
        headers.append("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        headers.append(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.7, 127.0.0.1"),
        );

        assert_eq!(
            forwarded_client_ip(&headers, peer("127.0.0.1"), &config),
            "198.51.100.7".parse::<IpAddr>().expect("IP válido"),
            "todas as linhas entram na cadeia, não só a primeira"
        );
    }

    #[test]
    fn forwarded_client_ip_falls_back_on_invalid_or_untrusted_chain() {
        let config = config(CookieSecure::Always, true);
        let proxy_peer = peer("127.0.0.1");
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static("198.51.100.7, nao-e-ip, 127.0.0.1"),
        );
        assert_eq!(
            forwarded_client_ip(&headers, proxy_peer, &config),
            "127.0.0.1".parse::<IpAddr>().expect("IP válido")
        );

        let mut invalid_lines = HeaderMap::new();
        invalid_lines.append("x-forwarded-for", HeaderValue::from_static("198.51.100.7"));
        invalid_lines.append("x-forwarded-for", HeaderValue::from_static("nao-e-ip"));
        assert_eq!(
            forwarded_client_ip(&invalid_lines, proxy_peer, &config),
            "127.0.0.1".parse::<IpAddr>().expect("IP válido"),
            "qualquer linha inválida é fail closed"
        );

        let untrusted_peer = peer("192.0.2.1");
        headers.insert("x-forwarded-for", HeaderValue::from_static("198.51.100.7"));
        assert_eq!(
            forwarded_client_ip(&headers, untrusted_peer, &config),
            "192.0.2.1".parse::<IpAddr>().expect("IP válido")
        );
    }

    #[test]
    fn forwarded_proto_uses_the_nearest_proxy_value() {
        let config = config(CookieSecure::Auto, true);
        let proxy_peer = peer("127.0.0.1");
        let mut headers = HeaderMap::new();

        headers.insert("x-forwarded-proto", HeaderValue::from_static("http, https"));
        assert!(
            request_is_secure(&headers, proxy_peer, &config),
            "o último valor é a visão do proxy"
        );

        headers.insert("x-forwarded-proto", HeaderValue::from_static("https, http"));
        assert!(
            !request_is_secure(&headers, proxy_peer, &config),
            "o último valor http desliga o Secure"
        );

        headers.insert("x-forwarded-proto", HeaderValue::from_static("https, "));
        assert!(
            request_is_secure(&headers, proxy_peer, &config),
            "valores vazios no fim são ignorados"
        );

        let mut multiple = HeaderMap::new();
        multiple.append("x-forwarded-proto", HeaderValue::from_static("http"));
        multiple.append("x-forwarded-proto", HeaderValue::from_static("https"));
        assert!(request_is_secure(&multiple, proxy_peer, &config));

        multiple.append("x-forwarded-proto", HeaderValue::from_static("http"));
        assert!(!request_is_secure(&multiple, proxy_peer, &config));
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
