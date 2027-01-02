//! Origens privadas são definidas no TOML pelo operador. A API nunca recebe caminhos ou URLs.
pub mod backup;
mod metadata;
pub(crate) mod monitor;
use crate::{
    AppState,
    auth::AuthSession,
    config::Config,
    http::{content, error::ApiError},
    thumbnails,
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json,
    extract::{Path as Route, State},
    http::{HeaderMap, Method, header},
    response::{IntoResponse, Response},
};
pub use monitor::monitor;
use monitor::{root, sources};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::SystemTime,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub name: String,
    pub owner: i64,
    pub path: PathBuf,
    #[serde(default)]
    pub backup: bool,
}
impl Source {
    fn key(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(self.owner, &self.path, self.backup)).expect("origem")
            )
        )
    }
    fn legacy(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(self.owner, &self.path, Option::<()>::None))
                    .expect("origem TOML")
            )
        )
    }
}
fn intersects(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}
pub fn overlaps(c: &Config, path: &Path) -> bool {
    c.photo_root.as_ref().is_some_and(|p| intersects(p, path))
        || c.photo_sources.iter().any(|s| intersects(&s.path, path))
}
pub fn validate(c: &Config) -> Result<()> {
    if let Some(path) = &c.photo_root {
        ensure!(
            path.is_absolute()
                && path.parent().is_some()
                && !path
                    .components()
                    .any(|v| v == std::path::Component::ParentDir)
                && !intersects(path, &c.data_dir)
                && !c.roots.iter().any(|r| intersects(path, &r.path))
                && !c.photo_sources.iter().any(|s| intersects(path, &s.path)),
            "raiz privada inválida"
        );
        if let Ok(real) = path.canonicalize() {
            ensure!(real == *path, "use caminho físico");
        }
    }
    for (i, s) in c.photo_sources.iter().enumerate() {
        ensure!(
            s.owner > 0
                && !s.name.trim().is_empty()
                && s.name.len() <= 80
                && s.path.is_absolute()
                && s.path.parent().is_some()
                && !s
                    .path
                    .components()
                    .any(|v| v == std::path::Component::ParentDir),
            "origem privada inválida"
        );
        if let Ok(path) = s.path.canonicalize() {
            ensure!(path == s.path, "use caminho físico na origem privada");
        }
        ensure!(
            !intersects(&c.data_dir, &s.path)
                && !c.roots.iter().any(|r| intersects(&r.path, &s.path))
                && !c.photo_sources[..i]
                    .iter()
                    .any(|o| o.name == s.name || intersects(&o.path, &s.path)),
            "origens privadas exigem diretórios e nomes exclusivos"
        );
        ensure!(
            !s.backup
                || (!c.photo_sources[..i]
                    .iter()
                    .any(|o| o.backup && o.owner == s.owner)),
            "destino de backup inválido"
        );
    }
    Ok(())
}
pub fn reconcile(state: &AppState) -> Result<()> {
    let configured = monitor::all(state)?;
    {
        let db = state.db();
        let tx = db.unchecked_transaction()?;
        // Preserve a identidade das origens das versões anteriores.
        let mut keys = Vec::new();
        for src in configured {
            let key = src.key();
            keys.push(key.clone());
            tx.execute(
                "INSERT OR IGNORE INTO photo_control(source) VALUES(?)",
                [&key],
            )?;
            if !src.backup {
                tx.execute(
                    "UPDATE photos SET source=? WHERE source=?",
                    params![key, src.legacy()],
                )?;
            }
        }
        let orphan:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM photos WHERE source NOT IN (SELECT source FROM photo_control))",[],|r|r.get(0))?;
        ensure!(
            !orphan,
            "restaure as origens da revisão anterior para atualizar o catálogo"
        );
        tx.execute("UPDATE photos SET visible=0 WHERE visible=1 AND source NOT IN (SELECT value FROM json_each(?))",[json!(keys).to_string()])?;
        tx.commit()?;
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Progress {
    processed: usize,
    pub(crate) updated: usize,
    skipped: usize,
    errors: usize,
    stop: Arc<AtomicBool>,
}
fn indexable(db: &rusqlite::Connection, src: &Source) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM photo_control WHERE source=? AND remote IS NULL AND finalized=0
        AND NOT EXISTS(SELECT 1 FROM photos p WHERE p.source=photo_control.source AND p.visible=0 AND p.seen!='missing')
        AND NOT EXISTS(SELECT 1 FROM photos p JOIN photo_review r ON r.photo=p.id WHERE p.source=photo_control.source))",
        [src.key()], |r|r.get(0))
}
fn physical(path: &Path) -> Result<File> {
    use rustix::fs::*;
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
    match openat2(CWD, path, flags, Mode::empty(), ResolveFlags::NO_SYMLINKS) {
        Err(rustix::io::Errno::NOSYS) => walk_descriptors(None, path, flags),
        result => Ok(result?.into()),
    }
}

// RestrictSUIDSGID pode ocultar openat2. O_PATH não ativa dispositivos
// nem bloqueia em FIFOs. Só reabrimos o descritor depois de validar o alvo.
fn walk_descriptors(root: Option<&File>, path: &Path, flags: rustix::fs::OFlags) -> Result<File> {
    use rustix::fs::*;
    use std::{os::fd::AsRawFd, path::Component};

    fn mount(file: &File) -> Result<u64> {
        let info = statx(file, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID)?;
        ensure!(
            info.stx_mask & StatxFlags::MNT_ID.bits() != 0,
            "montagem desconhecida"
        );
        Ok(info.stx_mnt_id)
    }
    let proc_fd = |file: &File| format!("/proc/self/fd/{}", file.as_raw_fd());
    let lookup = OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let mut current;
    let (mut parent, relative, expected, boundary) = match root {
        Some(base) => {
            ensure!(
                !path.as_os_str().is_empty() && path.is_relative(),
                "caminho inválido"
            );
            (
                base,
                path,
                std::fs::read_link(proc_fd(base))?.join(path),
                Some(mount(base)?),
            )
        }
        None => {
            current = File::from(openat(CWD, "/", lookup | OFlags::DIRECTORY, Mode::empty())?);
            (&current, path.strip_prefix("/")?, path.to_owned(), None)
        }
    };
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let name = match part {
            Component::Normal(name) => name,
            Component::CurDir => continue,
            _ => anyhow::bail!("componente inválido"),
        };
        let directory = parts.peek().is_some() || flags.contains(OFlags::DIRECTORY);
        let options = if directory {
            lookup | OFlags::DIRECTORY
        } else {
            lookup
        };
        current = File::from(openat(parent, name, options, Mode::empty())?);
        if let Some(id) = boundary {
            ensure!(mount(&current)? == id, "submontagem");
        }
        parent = &current;
    }
    if !flags.contains(OFlags::DIRECTORY) {
        let meta = parent.metadata()?;
        ensure!(meta.is_file() && meta.nlink() == 1, "arquivo inválido");
    }
    // Uma pasta intermediária pode ter sido movida durante a descida.
    let fd = proc_fd(parent);
    ensure!(std::fs::read_link(&fd)? == expected, "caminho alterado");
    Ok(openat(CWD, fd, flags, Mode::empty())?.into())
}
fn open(root: &File, path: &Path, dir: bool) -> Result<File> {
    use rustix::fs::*;
    let flags = OFlags::RDONLY
        | OFlags::CLOEXEC
        | OFlags::NONBLOCK
        | if dir {
            OFlags::DIRECTORY
        } else {
            OFlags::empty()
        };
    let file: File = match openat2(
        root,
        path,
        flags,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
    ) {
        Err(rustix::io::Errno::NOSYS) => walk_descriptors(Some(root), path, flags)?,
        result => result?.into(),
    };
    let m = file.metadata()?;
    ensure!(dir || (m.is_file() && m.nlink() == 1), "arquivo inválido");
    Ok(file)
}
fn stamp(file: &File) -> Result<String> {
    let m = file.metadata()?;
    Ok(format!(
        "{}:{}:{}:{}:{}:{}",
        m.dev(),
        m.ino(),
        m.len(),
        m.ctime(),
        m.ctime_nsec(),
        m.mtime_nsec()
    ))
}
struct Entry {
    path: String,
    stamp: String,
    video: bool,
    meta: Option<(Value, String)>,
}
struct Scan<'a> {
    state: &'a AppState,
    src: &'a Source,
    key: String,
    root: File,
    p: &'a mut Progress,
    batch: Vec<Entry>,
}
impl Scan<'_> {
    fn flush(&mut self) -> Result<()> {
        if self.batch.is_empty() {
            return Ok(());
        }
        // Consulta uma vez por lote. Arquivos inalterados não passam pelo decodificador.
        let paths: Vec<_> = self.batch.iter().map(|e| &e.path).collect();
        let paths = serde_json::to_string(&paths)?;
        let old: HashMap<String, (String, Option<String>)> = {
            let db = self.state.db();
            db.prepare(
                "SELECT path,stamp,h.digest FROM photos p LEFT JOIN photo_hash h ON h.photo=p.id WHERE owner=? AND source=?
                        AND path IN (SELECT value FROM json_each(?))",
            )?
            .query_map(params![self.src.owner, self.key, paths], |r| {
                Ok((r.get(0)?, (r.get(1)?,r.get(2)?)))
            })?
            .collect::<rusqlite::Result<_>>()?
        };
        for e in &mut self.batch {
            ensure!(!self.p.stop.load(Ordering::Relaxed), "cancelado");
            if old.get(&e.path).is_some_and(|(stamp, _)| stamp == &e.stamp) {
                continue;
            }
            let Ok(file) = open(&self.root, Path::new(&e.path), false) else {
                self.p.errors += 1;
                continue;
            };
            let side = sidecar(&self.root, &e.path);
            if fingerprint(&file, &side)? != e.stamp {
                self.p.errors += 1;
                continue;
            }
            let modified = file
                .metadata()?
                .modified()
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let mut file = file;
            let hash = backup::digest(&mut file)?;
            std::io::Seek::rewind(&mut file)?;
            let meta = metadata::read(file, side, modified, e.video);
            let check = open(&self.root, Path::new(&e.path), false)?;
            if fingerprint(&check, &sidecar(&self.root, &e.path))? != e.stamp {
                self.p.errors += 1;
                continue;
            }
            e.meta = Some((meta, hash));
        }
        {
            let db = self.state.db();
            let tx = db.unchecked_transaction()?;
            tx.execute(
                "INSERT OR IGNORE INTO inventory SELECT value FROM json_each(?)",
                [paths],
            )?;
            {
                let mut save = tx.prepare(
                    "INSERT INTO photos(owner,source,path,stamp,video,taken,metadata,visible,seen)
                     VALUES(?,?,?,?,?,?,?,?,'local')
                     ON CONFLICT(owner,source,path) DO UPDATE SET stamp=excluded.stamp,
                     video=excluded.video,taken=excluded.taken,metadata=excluded.metadata,
                     visible=excluded.visible,seen=excluded.seen,remote_id=NULL",
                )?;
                let mut unlink =
                    tx.prepare("DELETE FROM photos WHERE owner=? AND source=? AND path=?")?;
                let mut touch = tx.prepare(
                    "UPDATE photos SET visible=1 WHERE owner=? AND source=? AND path=? AND visible=0 AND seen='missing'",
                )?;
                for e in self.batch.drain(..) {
                    if let Some((m, hash)) = e.meta {
                        // Uma substituição no mesmo caminho não herda os álbuns do arquivo anterior.
                        if old.get(&e.path).is_some_and(|(stamp, digest)| {
                            // chmod e utime alteram o stamp, mas não a identidade nem os bytes.
                            let same_file = stamp.split(':').take(3).eq(e.stamp.split(':').take(3));
                            stamp.split('|').next() != e.stamp.split('|').next()
                                && !(same_file && digest.as_ref() == Some(&hash))
                        }) {
                            unlink.execute(params![self.src.owner, self.key, e.path])?;
                        }
                        if !old.contains_key(&e.path) {
                            // Um rename altera ctime. Só reutilize o ID se o caminho antigo sumiu.
                            let prefix = e.stamp.split(':').take(3).collect::<Vec<_>>().join(":");
                            let prior:Option<(i64,String,String)>=tx.query_row("SELECT id,path,stamp FROM photos WHERE owner=? AND source=? AND stamp GLOB ? AND visible=1 AND EXISTS(SELECT 1 FROM photo_hash WHERE photo=photos.id AND digest=?) LIMIT 1",params![self.src.owner,self.key,format!("{prefix}:*"),hash],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
                            if let Some((id, path, stamp)) = prior
                                && stamp.split(':').nth(5) == e.stamp.split(':').nth(5)
                                && open(&self.root, Path::new(&path), false)
                                    .err()
                                    .and_then(|e| e.downcast::<rustix::io::Errno>().ok())
                                    == Some(rustix::io::Errno::NOENT)
                            {
                                tx.execute(
                                    "UPDATE photos SET path=? WHERE id=?",
                                    params![e.path, id],
                                )?;
                            }
                        }
                        save.execute(params![
                            self.src.owner,
                            self.key,
                            e.path,
                            e.stamp,
                            e.video,
                            m["taken"].as_str(),
                            m.to_string(),
                            true
                        ])?;
                        tx.execute("INSERT OR REPLACE INTO photo_hash SELECT id,? FROM photos WHERE owner=? AND source=? AND path=?",params![hash,self.src.owner,self.key,e.path])?;
                        self.p.updated += 1;
                    } else if old.get(&e.path).is_some_and(|(stamp, _)| stamp == &e.stamp) {
                        touch.execute(params![self.src.owner, self.key, e.path])?;
                    }
                    self.p.processed += 1;
                }
            }
            tx.commit()?;
        }

        Ok(())
    }
    fn walk(&mut self, path: &Path, depth: usize) -> Result<()> {
        use std::os::fd::AsRawFd;
        ensure!(depth < 48, "pasta profunda");
        let dir = open(
            &self.root,
            if depth == 0 { Path::new(".") } else { path },
            true,
        )?;
        for entry in std::fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))? {
            ensure!(!self.p.stop.load(Ordering::Relaxed), "cancelado");
            let Ok(entry) = entry else {
                self.p.errors += 1;
                continue;
            };
            let Ok(name) = entry.file_name().into_string() else {
                self.p.skipped += 1;
                continue;
            };
            if name.starts_with('.')
                || name.chars().any(char::is_control)
                || matches!(
                    name.to_ascii_lowercase().as_str(),
                    "thumbs"
                        | "thumbnails"
                        | "encoded-video"
                        | "backups"
                        | "backup"
                        | "profile"
                        | "trash"
                        | "@eadir"
                        | "derivatives"
                        | "lost+found"
                )
            {
                self.p.skipped += 1;
                continue;
            }
            let child = path.join(name);
            let Ok(kind) = entry.file_type() else {
                self.p.errors += 1;
                continue;
            };
            if kind.is_dir() {
                if let Err(err) = self.walk(&child, depth + 1) {
                    if err.downcast_ref::<rustix::io::Errno>().is_some() {
                        self.p.errors += 1;
                    } else {
                        return Err(err);
                    }
                }
                continue;
            }
            let ext = child
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let Some(video) = media_video(&ext).filter(|_| kind.is_file()) else {
                self.p.skipped += 1;
                continue;
            };
            let Ok(file) = open(&self.root, &child, false) else {
                self.p.errors += 1;
                continue;
            };
            if file.metadata()?.len() == 0 {
                self.p.errors += 1;
                continue;
            }
            let path = child.to_string_lossy().into_owned();
            let stamp = fingerprint(&file, &sidecar(&self.root, &path))?;
            self.batch.push(Entry {
                path,
                stamp,
                video,
                meta: None,
            });
            if self.batch.len() == 64 {
                self.flush()?;
            }
        }
        Ok(())
    }
}
fn sidecar(root: &File, path: &str) -> Option<File> {
    open(root, Path::new(&format!("{path}.xmp")), false)
        .or_else(|_| open(root, &Path::new(path).with_extension("xmp"), false))
        .ok()
}
fn fingerprint(file: &File, side: &Option<File>) -> Result<String> {
    Ok(format!(
        "{}|{}",
        stamp(file)?,
        side.as_ref().map(stamp).transpose()?.unwrap_or_default()
    ))
}
pub(crate) fn scan(state: &AppState, src: &Source, p: &mut Progress) -> Result<()> {
    let mut scan = Scan {
        state,
        src,
        key: src.key(),
        root: root(state, src).context("pasta")?,
        p,
        batch: Vec::with_capacity(64),
    };
    // Um único inventário por processo. A tabela temporária evita regravar a biblioteca estável.
    let limit: i64 = {
        let db = state.db();
        db.execute_batch("DROP TABLE IF EXISTS temp.inventory; CREATE TEMP TABLE inventory(path TEXT PRIMARY KEY) WITHOUT ROWID;")?;
        db.query_row("SELECT coalesce(max(id),0) FROM photos", [], |r| r.get(0))?
    };
    scan.walk(Path::new(""), 0)?;
    scan.flush()?;
    ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
    ensure!(scan.p.errors == 0, "leitura parcial");
    root(state, src)?;
    let mut after = 0;
    while after < limit {
        let db = state.db();
        let batch:Option<i64>=db.query_row("SELECT max(id) FROM (SELECT id FROM photos WHERE owner=? AND source=? AND visible=1 AND id>? AND id<=? ORDER BY id LIMIT 256)",params![src.owner,scan.key,after,limit],|r|r.get(0))?;
        let Some(end) = batch else { break };
        db.execute(
            "UPDATE photos SET visible=0,seen='missing' WHERE owner=? AND source=? AND visible=1
            AND id>? AND id<=? AND path NOT IN (SELECT path FROM inventory)",
            params![src.owner, scan.key, after, end],
        )?;
        after = end;
    }
    state.db().execute_batch("DROP TABLE temp.inventory")?;
    Ok(())
}

fn authorized(
    state: &AppState,
    user: i64,
    id: i64,
) -> Result<(File, String, String, Value), ApiError> {
    let row=state.db().query_row("SELECT source,path,stamp,metadata,owner FROM photos p WHERE id=?1 AND visible=1 AND
 (owner=?2 OR EXISTS(SELECT 1 FROM album_items i JOIN album_readers r ON r.album=i.album WHERE i.photo=p.id AND r.reader=?2))",
 [id,user],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,i64>(4)?))).optional().map_err(ApiError::database)?.ok_or_else(ApiError::not_found)?;
    let (key, path, expected, meta, owner) = row;
    let available = sources(&state.config, owner);
    let source = available
        .iter()
        .find(|s| s.owner == owner && s.key() == key)
        .ok_or_else(ApiError::not_found)?;
    let dir = root(state, source).map_err(|_| ApiError::not_found())?;
    let file = open(&dir, Path::new(&path), false).map_err(|_| ApiError::not_found())?;
    if fingerprint(&file, &sidecar(&dir, &path)).ok() != Some(expected.clone()) {
        return Err(ApiError::not_found());
    }
    let mut metadata: Value = serde_json::from_str(&meta).map_err(|_| ApiError::internal())?;
    metadata["size"] = json!(file.metadata().map_err(|_| ApiError::not_found())?.len());
    if metadata["originalFileName"].is_null() {
        metadata["originalFileName"] = json!(Path::new(&path).file_name().and_then(|s| s.to_str()));
    }
    Ok((
        file,
        path,
        format!("catalog/{key}/{id}/{expected}"),
        metadata,
    ))
}
pub async fn media(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Route((id, kind)): Route<(i64, String)>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let permit = if kind == "thumbnail" {
        Some(thumbnails::permit().await)
    } else {
        None
    };
    let (mut file, path, key, meta) =
        tokio::task::spawn_blocking(move || authorized(&state, user.user_id, id))
            .await
            .map_err(|_| ApiError::internal())??;
    let mut response = match kind.as_str() {
        "details" => Json(meta).into_response(),
        "original" => content::stream_file(file, &path, method, headers).await?,
        "thumbnail" => {
            let thumb = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let m = file.metadata().map_err(|_| ApiError::not_found())?;
                thumbnails::generate(&mut file, key.into(), m.len(), m.modified().ok(), 256)
                    .map_err(|_| ApiError::not_found())
            })
            .await
            .map_err(|_| ApiError::internal())??;
            (
                [(header::CONTENT_TYPE, "image/webp")],
                thumb.bytes.as_ref().clone(),
            )
                .into_response()
        }
        _ => return Err(ApiError::not_found()),
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

fn media_video(ext: &str) -> Option<bool> {
    match ext {
        "mp4" | "mov" | "webm" | "m4v" | "wmv" | "avi" => Some(true),
        "jpeg" | "jpg" | "png" | "webp" | "gif" | "heic" | "heif" | "avif" | "bmp" | "tiff"
        | "tif" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn descriptor_walk_confines_private_files() -> Result<()> {
        use rustix::fs::{Mode, OFlags, mkfifoat};
        use std::{fs, os::unix::fs::symlink};
        let tmp = tempfile::tempdir()?;
        let base = tmp.path();
        let flags = OFlags::RDONLY | OFlags::CLOEXEC;
        let dir = flags | OFlags::DIRECTORY;
        let root = walk_descriptors(None, base, dir)?;
        let read = |path: &str| walk_descriptors(Some(&root), Path::new(path), flags);
        fs::create_dir(base.join("nested"))?;
        fs::write(base.join("nested/photo"), b"photo")?;
        assert_eq!(read("nested/photo")?.metadata()?.len(), 5);
        symlink("nested", base.join("alias"))?;
        symlink("nested/photo", base.join("link"))?;
        mkfifoat(&root, "pipe", Mode::RWXU)?;
        assert!(walk_descriptors(None, &base.join("alias"), dir).is_err());
        for path in [
            "",
            "/etc/passwd",
            "../photo",
            "nested/../nested/photo",
            "alias/photo",
            "link",
            "pipe",
        ] {
            assert!(read(path).is_err(), "{path}");
        }
        fs::hard_link(base.join("nested/photo"), base.join("second"))?;
        assert!(read("nested/photo").is_err());
        let proc = File::open("/proc")?;
        if crate::filesystem::descriptor_mount_id(&proc)?
            != crate::filesystem::descriptor_mount_id(&File::open("/proc/sys")?)?
        {
            assert!(walk_descriptors(Some(&proc), Path::new("sys"), dir).is_err());
        }
        Ok(())
    }

    #[test]
    fn cancel_rescan_and_replacement_are_private() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let src = Source {
            backup: false,
            name: "HD".into(),
            owner: 1,
            path: dir.path().into(),
        };
        let config = Config {
            photo_sources: vec![src.clone()],
            ..Config::default()
        };
        let db_dir = tempfile::tempdir()?;
        let db = db_dir.path().join("catalog.db");
        let state = AppState::new(config.clone(), crate::db::open(&db)?);
        state.db().execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'user','x',0);
           INSERT INTO albums(owner,title) VALUES(1,'Antes');",
        )?;
        reconcile(&state)?;
        let image = src.path.join("photo.jpg");
        std::fs::write(&image, b"old")?;
        std::fs::set_permissions(&image, std::fs::Permissions::from_mode(0o640))?;
        let mut p = Progress::default();
        p.stop.store(true, Ordering::Relaxed);
        assert!(scan(&state, &src, &mut p).is_err());
        scan(&state, &src, &mut Progress::default())?;
        state.db().execute(
            "INSERT INTO album_items(owner,album,photo) VALUES(1,1,1)",
            [],
        )?;
        use std::os::unix::fs::PermissionsExt;
        state.db().execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(2,'reader','x',0);
            INSERT INTO album_readers VALUES(1,2);
            UPDATE albums SET cover=1;
            UPDATE photos SET archived=1;",
        )?;
        let check = |state: &AppState| -> Result<()> {
            scan(state, &src, &mut Progress::default())?;
            let row = state.db().query_row(
                "SELECT p.id,p.archived,a.cover FROM photos p
                 LEFT JOIN album_items i ON i.photo=p.id LEFT JOIN albums a ON a.id=i.album",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, bool>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                    ))
                },
            )?;
            assert_eq!(row, (1, true, Some(1)));
            assert!(authorized(state, 2, 1).is_ok());
            Ok(())
        };
        std::fs::set_permissions(&image, std::fs::Permissions::from_mode(0o600))?;
        check(&state)?;
        drop(state);
        let state = AppState::new(config, crate::db::open(&db)?);
        reconcile(&state)?;
        check(&state)?;
        File::open(&image)?.set_modified(std::time::UNIX_EPOCH)?;
        check(&state)?;
        std::fs::write(&image, b"new")?;
        assert!(authorized(&state, 1, 1).is_err());
        scan(&state, &src, &mut Progress::default())?;
        assert_eq!(
            state
                .db()
                .query_row("SELECT count(*) FROM album_items", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        let replacement =
            state
                .db()
                .query_row("SELECT id FROM photos WHERE archived=0", [], |r| {
                    r.get::<_, i64>(0)
                })?;
        assert_ne!(replacement, 1);
        assert!(authorized(&state, 2, replacement).is_err());
        assert!(overlaps(&state.config, &src.path.join("private")));
        assert!(overlaps(&state.config, src.path.parent().unwrap()));
        Ok(())
    }
}
