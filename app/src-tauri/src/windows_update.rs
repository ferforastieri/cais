use std::{
    fs::OpenOptions,
    io::Read,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};

use ed25519_dalek::VerifyingKey;
use reqwest::{
    Url,
    blocking::{Client, Response},
    redirect::Policy,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, ipc::Channel};

use crate::update_artifact::{
    Artifact, CheckWindow, INSTALLER, MANIFEST, SIGNATURE, asset_url, stable_version,
};

const PUBLIC_KEY: &str = "cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399";
const LATEST: &str = "https://api.github.com/repos/ferforastieri/cais/releases/latest";

#[derive(Default)]
pub struct UpdateState(Mutex<Updater>);

#[derive(Default)]
struct Updater {
    window: CheckWindow,
    ready: Option<(String, Artifact)>,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    Downloading,
    Ready { version: String },
    Idle,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
}

impl Updater {
    fn check(
        &mut self,
        current: &str,
        cache: &Path,
        retry: bool,
        progress: Channel<Status>,
    ) -> Result<Status, String> {
        if !self.window.begin(Instant::now(), retry) {
            return Ok(self.status());
        }
        self.ready = None;
        let current = stable_version(current)?;
        let client = Client::builder()
            .user_agent("Cais-Windows")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(300))
            .redirect(Policy::custom(|attempt| {
                let url = attempt.url();
                if attempt.previous().len() == 1
                    && attempt.previous()[0].host_str() == Some("github.com")
                    && secure_asset_redirect(url)
                {
                    attempt.follow()
                } else {
                    attempt.error("Redirecionamento de atualização inválido")
                }
            }))
            .build()
            .map_err(|_| "Não foi possível iniciar a consulta de atualização.")?;
        let release: Release =
            serde_json::from_slice(&bounded(fetch(&client, LATEST)?, 1024 * 1024)?)
                .map_err(|_| "Resposta de atualização inválida.")?;
        let tag = release.tag_name;
        let version = if release.draft || release.prerelease {
            current.clone()
        } else {
            stable_version(tag.strip_prefix('v').ok_or("Tag inválida.")?)?
        };
        if version > current {
            let manifest = bounded(fetch(&client, &asset_url(&tag, MANIFEST))?, 8192)?;
            let signature = bounded(fetch(&client, &asset_url(&tag, SIGNATURE))?, 256)?;
            let key = hex::decode(PUBLIC_KEY).expect("fixed public key");
            let key = VerifyingKey::from_bytes(&key.try_into().expect("32-byte public key"))
                .expect("valid public key");
            let artifact = Artifact::verified(
                &manifest,
                std::str::from_utf8(&signature).map_err(|_| "Assinatura inválida.")?,
                &key,
                &current,
                &tag,
            )?;
            artifact.stage(cache, || {
                let _ = progress.send(Status::Downloading);
                fetch(&client, &artifact.url)
            })?;
            self.ready = Some((version.to_string(), artifact));
        }
        self.window.complete(Instant::now());
        Ok(self.status())
    }

    fn status(&self) -> Status {
        self.ready
            .as_ref()
            .map_or(Status::Idle, |(version, _)| Status::Ready {
                version: version.clone(),
            })
    }
}

fn secure_asset_redirect(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some("release-assets.githubusercontent.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn fetch(client: &Client, url: &str) -> Result<Response, &'static str> {
    let mut request = client.get(url);
    if !url.ends_with(INSTALLER) {
        request = request.timeout(Duration::from_secs(15));
    }
    request
        .send()
        .and_then(Response::error_for_status)
        .map_err(|_| "Não foi possível consultar ou baixar a atualização.")
}

fn bounded(response: Response, limit: u64) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    response
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Leitura da atualização falhou.")?;
    if bytes.len() as u64 > limit {
        return Err("Resposta da atualização acima do limite.");
    }
    Ok(bytes)
}

fn cache(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("windows-update"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn check_windows_update(
    app: AppHandle,
    retry: bool,
    progress: Channel<Status>,
) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<UpdateState>();
        let Ok(mut updater) = state.0.try_lock() else {
            return Ok(Status::Idle);
        };
        updater.check(
            &app.package_info().version.to_string(),
            &cache(&app)?,
            retry,
            progress,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn install_windows_update(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<UpdateState>();
        let mut updater = state
            .0
            .try_lock()
            .map_err(|_| "Atualização em andamento.")?;
        let (_, artifact) = updater.ready.as_ref().ok_or("Sem atualização pronta.")?;
        let path = cache(&app)?.join(INSTALLER);
        // FILE_SHARE_READ blocks concurrent writes and replacement during verification and launch.
        let verified = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .ok()
            .filter(|file| artifact.verify_file(file).is_ok());
        let Some(_verified) = verified else {
            updater.ready = None;
            updater.window.invalidate();
            return Err("O instalador precisa ser baixado novamente.".into());
        };
        if !app
            .state::<crate::Downloads>()
            .0
            .lock()
            .map_err(|error| error.to_string())?
            .is_empty()
        {
            return Err("Aguarde os downloads antes de instalar.".into());
        }
        // No silent flags. NSIS presents its own installation and cancellation UI.
        let mut child = Command::new(&path)
            .spawn()
            .map_err(|_| "Não foi possível abrir o instalador.")?;
        let status = child
            .wait()
            .map_err(|_| "Não foi possível acompanhar o instalador.")?;
        if status.success() || status.code() == Some(1) {
            return Ok(());
        }
        Err("O instalador foi encerrado com erro.".into())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_official_https_asset_redirects() {
        for url in [
            "http://release-assets.githubusercontent.com/a",
            "https://release-assets.githubusercontent.com.example.com/a",
            "https://release-assets.githubusercontent.com:8443/a",
            "https://user@release-assets.githubusercontent.com/a",
        ] {
            assert!(!secure_asset_redirect(&Url::parse(url).unwrap()));
        }
        assert!(secure_asset_redirect(
            &Url::parse("https://release-assets.githubusercontent.com/a").unwrap()
        ));
    }
}
