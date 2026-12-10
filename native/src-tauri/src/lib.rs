use std::time::Duration;

use serde::Serialize;
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Url, WebviewWindow};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_HEALTH_BYTES: usize = 64 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct ServerInfo {
    pub base_url: String,
    pub version: String,
    pub commit: String,
    pub setup_required: bool,
}

fn normalize_server_url(input: &str) -> Result<Url, String> {
    let mut url = Url::parse(input.trim())
        .map_err(|_| "Endereço inválido. Use algo como https://cais.exemplo.com".to_string())?;

    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "Não coloque usuário ou senha no endereço; o login é feito na tela do Cais."
                .to_string(),
        );
    }

    match url.scheme() {
        "https" => {}
        "http" if is_loopback(url.host_str()) => {}
        _ => {
            return Err(
                "Use HTTPS. HTTP só é aceito para localhost em desenvolvimento.".to_string(),
            );
        }
    }

    if url.query().is_some() || url.fragment().is_some() {
        return Err("O endereço do servidor não pode ter parâmetros nem fragmento.".to_string());
    }

    if url.path() != "/" && !url.path().is_empty() {
        return Err("Informe a raiz do servidor, sem subpasta.".to_string());
    }

    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn is_loopback(host: Option<&str>) -> bool {
    matches!(
        host.map(str::to_ascii_lowercase).as_deref(),
        Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
    )
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Não foi possível preparar a conexão de teste.".to_string())
}

async fn fetch_bytes(client: &reqwest::Client, url: Url) -> Result<(u16, Vec<u8>), String> {
    let mut response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| "O servidor não respondeu. Confira o endereço, a rede e o TLS.".to_string())?;

    let status = response.status().as_u16();
    if response
        .content_length()
        .is_some_and(|length| length > MAX_HEALTH_BYTES as u64)
    {
        return Err("A resposta do servidor é grande demais para um teste de conexão.".to_string());
    }

    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "A resposta do servidor não pôde ser lida.".to_string())?
    {
        if body.len() + chunk.len() > MAX_HEALTH_BYTES {
            return Err(
                "A resposta do servidor é grande demais para um teste de conexão.".to_string(),
            );
        }
        body.extend_from_slice(&chunk);
    }

    Ok((status, body))
}

async fn check_health(client: &reqwest::Client, base: &Url) -> Result<(String, String), String> {
    let health_url = base
        .join("health")
        .map_err(|_| "Endereço de saúde inválido.".to_string())?;
    let (status, body) = fetch_bytes(client, health_url).await?;
    if status != 200 {
        return Err(format!(
            "O servidor respondeu HTTP {status} em /health; confira se é o Cais certo."
        ));
    }

    let payload: serde_json::Value = serde_json::from_slice(&body)
        .map_err(|_| "O /health não devolveu JSON do Cais.".to_string())?;
    if payload.get("status").and_then(|value| value.as_str()) != Some("ok") {
        return Err("O /health respondeu, mas não é um servidor Cais saudável.".to_string());
    }

    let version = payload
        .get("version")
        .and_then(|value| value.as_str())
        .unwrap_or("desconhecida")
        .to_string();
    let commit = payload
        .get("commit")
        .and_then(|value| value.as_str())
        .unwrap_or("desconhecido")
        .to_string();

    Ok((version, commit))
}

async fn setup_required(client: &reqwest::Client, base: &Url) -> bool {
    let Ok(url) = base.join("api/setup/status") else {
        return false;
    };
    let Ok((status, body)) = fetch_bytes(client, url).await else {
        return false;
    };
    if status != 200 {
        return false;
    }

    serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .and_then(|payload| payload.get("needs_setup").and_then(|value| value.as_bool()))
        .unwrap_or(false)
}

#[tauri::command]
async fn test_server(url: String) -> Result<ServerInfo, String> {
    let base = normalize_server_url(&url)?;
    let http = client()?;
    let (version, commit) = check_health(&http, &base).await?;
    let setup_required = setup_required(&http, &base).await;

    Ok(ServerInfo {
        base_url: base.to_string(),
        version,
        commit,
        setup_required,
    })
}

#[tauri::command]
async fn open_server(window: WebviewWindow, url: String) -> Result<ServerInfo, String> {
    let info = test_server(url).await?;
    let target = Url::parse(&info.base_url).map_err(|_| "Endereço inválido.".to_string())?;
    window
        .navigate(target)
        .map_err(|_| "O app não conseguiu abrir o servidor.".to_string())?;
    Ok(info)
}

fn is_local_ui(url: &Url) -> bool {
    let host = url.host_str();
    match url.scheme() {
        "tauri" => matches!(host, Some("localhost" | "tauri.localhost")),
        "http" => host == Some("tauri.localhost") && matches!(url.port(), None | Some(80)),
        "https" => host == Some("tauri.localhost") && matches!(url.port(), None | Some(443)),
        _ => false,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .on_permission_request(|webview, kind| {
            // Câmera e microfone só na tela local do QR; a página remota do
            // Cais nunca recebe captura de mídia pelo WebView.
            if matches!(kind, PermissionKind::Camera | PermissionKind::Microphone) {
                let local = webview.url().map(|url| is_local_ui(&url)).unwrap_or(false);
                if !local {
                    return PermissionResponse::Deny;
                }
            }
            PermissionResponse::Default
        })
        .invoke_handler(tauri::generate_handler![test_server, open_server])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Cais");
}
