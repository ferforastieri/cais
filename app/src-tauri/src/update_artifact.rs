use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
    time::{Duration, Instant},
};

use ed25519_dalek::{Signature, VerifyingKey};
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tempfile::Builder;

pub const INSTALLER: &str = "cais-windows-x64-setup.exe";
pub const MANIFEST: &str = "update-windows-x64.json";
pub const SIGNATURE: &str = "update-windows-x64.json.sig";
pub const MAX_SIZE: u64 = 256 * 1024 * 1024;

pub fn asset_url(tag: &str, name: &str) -> String {
    format!("https://github.com/ferforastieri/cais/releases/download/{tag}/{name}")
}

pub fn stable_version(raw: &str) -> Result<Version, &'static str> {
    let version = Version::parse(raw).map_err(|_| "Versão inválida.")?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return Err("A versão não é estável.");
    }
    Ok(version)
}

#[derive(Default)]
pub struct CheckWindow {
    success: Option<Instant>,
    attempt: Option<Instant>,
}

impl CheckWindow {
    pub fn begin(&mut self, now: Instant, retry: bool) -> bool {
        let cooling_down = self
            .success
            .is_some_and(|time| now - time < Duration::from_secs(6 * 3600));
        let recent_failure = !retry
            && self
                .attempt
                .is_some_and(|time| now - time < Duration::from_secs(60));
        if cooling_down || recent_failure {
            return false;
        }
        self.attempt = Some(now);
        true
    }

    pub fn complete(&mut self, now: Instant) {
        self.success = Some(now);
    }

    pub fn invalidate(&mut self) {
        self.success = None;
        self.attempt = None;
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    schema: u8,
    platform: String,
    architecture: String,
    version: String,
    pub url: String,
    size: u64,
    sha256: String,
}

impl Artifact {
    pub fn verified(
        bytes: &[u8],
        signature: &str,
        key: &VerifyingKey,
        current: &Version,
        tag: &str,
    ) -> Result<Self, &'static str> {
        let signature = hex::decode(signature.trim()).map_err(|_| "Assinatura inválida.")?;
        let signature = Signature::from_slice(&signature).map_err(|_| "Assinatura inválida.")?;
        key.verify_strict(bytes, &signature)
            .map_err(|_| "Assinatura inválida.")?;
        let artifact: Self = serde_json::from_slice(bytes).map_err(|_| "Manifesto inválido.")?;
        if artifact.schema != 1
            || artifact.platform != "windows"
            || artifact.architecture != "x86_64"
            || stable_version(&artifact.version)? <= *current
            || tag.strip_prefix('v') != Some(&artifact.version)
            || artifact.url != asset_url(tag, INSTALLER)
            || artifact.size == 0
            || artifact.size > MAX_SIZE
            || hex::decode(&artifact.sha256).map_or(true, |hash| hash.len() != 32)
        {
            return Err("Manifesto incompatível com esta atualização.");
        }
        Ok(artifact)
    }

    pub fn copy_verified(
        &self,
        reader: impl Read,
        mut output: impl Write,
    ) -> Result<(), &'static str> {
        let mut reader = reader.take(self.size + 1);
        let mut digest = Sha256::new();
        let mut block = [0; 64 * 1024];
        let mut remaining = self.size;
        loop {
            let size = reader
                .read(&mut block)
                .map_err(|_| "Leitura da atualização falhou.")?;
            if size == 0 {
                break;
            }
            remaining = remaining
                .checked_sub(size as u64)
                .ok_or("Instalador maior que o previsto.")?;
            digest.update(&block[..size]);
            output
                .write_all(&block[..size])
                .map_err(|_| "Gravação da atualização falhou.")?;
        }
        if remaining != 0 || !hex::encode(digest.finalize()).eq_ignore_ascii_case(&self.sha256) {
            return Err("Instalador incompleto ou adulterado.");
        }
        Ok(())
    }

    pub fn stage<R: Read>(
        &self,
        cache: &Path,
        download: impl FnOnce() -> Result<R, &'static str>,
    ) -> Result<(), &'static str> {
        let destination = cache.join(INSTALLER);
        if File::open(&destination).is_ok_and(|file| self.verify_file(file).is_ok()) {
            return Ok(());
        }
        fs::create_dir_all(cache).map_err(|_| "Cache da atualização indisponível.")?;
        // If a previous process was interrupted, reclaim stale files without disturbing
        // any download that can still be running (the network timeout is five minutes).
        if let Ok(entries) = fs::read_dir(cache) {
            for entry in entries.flatten() {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("update-part-")
                    && entry
                        .metadata()
                        .and_then(|metadata| metadata.modified())
                        .is_ok_and(|modified| {
                            modified
                                .elapsed()
                                .is_ok_and(|age| age > Duration::from_secs(3600))
                        })
                {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        let mut temporary = Builder::new()
            .prefix("update-part-")
            .tempfile_in(cache)
            .map_err(|_| "Cache da atualização indisponível.")?;
        self.copy_verified(download()?, &mut temporary)?;
        temporary
            .as_file()
            .sync_all()
            .map_err(|_| "Gravação da atualização falhou.")?;
        temporary
            .persist(destination)
            .map_err(|_| "Gravação da atualização falhou.")?;
        Ok(())
    }

    pub fn verify_file(&self, reader: impl Read) -> Result<(), &'static str> {
        self.copy_verified(reader, io::sink())
    }
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    use super::*;

    #[test]
    fn checks_again_after_six_hours_and_allows_explicit_retry_after_failure() {
        let now = Instant::now();
        let mut window = CheckWindow::default();
        assert!(window.begin(now, false));
        assert!(!window.begin(now + Duration::from_secs(59), false));
        assert!(window.begin(now + Duration::from_secs(59), true));
        let completed = now + Duration::from_secs(60);
        window.complete(completed);
        assert!(!window.begin(completed + Duration::from_secs(21599), true));
        assert!(window.begin(completed + Duration::from_secs(21600), false));
        window.invalidate();
        assert!(window.begin(completed + Duration::from_secs(21600), true));
    }

    #[test]
    fn binds_signed_metadata_to_release_and_verifies_stream() {
        let key = SigningKey::from_bytes(&[42; 32]);
        let current = stable_version("1.0.10").unwrap();
        let tag = "v1.0.11";
        let data = b"installer";
        let mut manifest = json!({
            "schema": 1, "platform": "windows", "architecture": "x86_64",
            "version": "1.0.11", "url": asset_url(tag, INSTALLER),
            "size": data.len(), "sha256": hex::encode(Sha256::digest(data)),
        });
        let validate = |value: &serde_json::Value, tag| {
            let bytes = serde_json::to_vec(value).unwrap();
            let sig = hex::encode(key.sign(&bytes).to_bytes());
            Artifact::verified(&bytes, &sig, &key.verifying_key(), &current, tag)
        };
        let artifact = validate(&manifest, tag).unwrap();
        let mut saved = Vec::new();
        artifact.copy_verified(data.as_slice(), &mut saved).unwrap();
        assert_eq!(saved, data);
        let cache = tempfile::tempdir().unwrap();
        assert!(
            artifact
                .stage::<&[u8]>(cache.path(), || Err("offline"))
                .is_err()
        );
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 0);
        assert!(artifact.stage(cache.path(), || Ok(&data[..2])).is_err());
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 0);
        artifact
            .stage(cache.path(), || Ok(data.as_slice()))
            .unwrap();
        artifact
            .stage::<&[u8]>(cache.path(), || panic!("cache hit"))
            .unwrap();
        fs::write(cache.path().join(INSTALLER), b"tampered!").unwrap();
        artifact
            .stage(cache.path(), || Ok(data.as_slice()))
            .unwrap();
        assert_eq!(fs::read(cache.path().join(INSTALLER)).unwrap(), data);
        for invalid in [b"installe".as_slice(), b"installers", b"InstalleR"] {
            assert!(artifact.verify_file(invalid).is_err());
        }
        let bytes = serde_json::to_vec(&manifest).unwrap();
        assert!(Artifact::verified(&bytes, "", &key.verifying_key(), &current, tag).is_err());
        let sig = hex::encode(key.sign(b"changed metadata").to_bytes());
        assert!(Artifact::verified(&bytes, &sig, &key.verifying_key(), &current, tag).is_err());
        assert!(validate(&manifest, "v1.0.12").is_err());
        for (field, invalid) in [
            ("platform", "linux"),
            ("architecture", "aarch64"),
            ("url", "https://example.org/setup.exe"),
            ("version", "1.0.10"),
        ] {
            let original = std::mem::replace(&mut manifest[field], json!(invalid));
            assert!(validate(&manifest, tag).is_err(), "{field}");
            manifest[field] = original;
        }
        assert!(stable_version("1.0.11-rc.1").is_err());
    }
}
