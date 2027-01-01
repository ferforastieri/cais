//! Origens privadas são definidas no TOML pelo operador. A API nunca recebe caminhos ou URLs.
pub mod backup;
mod immich;
mod metadata;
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
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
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
    pub immich: Option<Remote>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Remote {
    pub origin: String,
    pub prefix: String,
    pub user: String,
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
                serde_json::to_vec(&(self.owner, &self.path, &self.immich)).expect("origem TOML")
            )
        )
    }
}
fn intersects(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}
pub fn overlaps(c: &Config, path: &Path) -> bool {
    c.photo_sources.iter().any(|s| intersects(&s.path, path))
}
pub fn validate(c: &Config) -> Result<()> {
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
                || (s.immich.is_none()
                    && !c.photo_sources[..i]
                        .iter()
                        .any(|o| o.backup && o.owner == s.owner)),
            "destino de backup inválido"
        );
        if let Some(r) = &s.immich {
            immich::validate(r)?;
        }
    }
    Ok(())
}
pub fn reconcile(state: &AppState) -> Result<()> {
    {
        let db = state.db();
        let tx = db.unchecked_transaction()?;
        // Vincule as chaves legadas antes de aceitar a remoção de qualquer configuração remota.
        for src in &state.config.photo_sources {
            let key = src.key();
            let remote = src.immich.as_ref().map(|_| src.legacy());
            tx.execute(
                "INSERT OR IGNORE INTO photo_control(source,remote) VALUES(?,?)",
                params![key, remote],
            )?;
            let (prior, done): (Option<String>, bool) = tx.query_row(
                "SELECT remote,finalized FROM photo_control WHERE source=?",
                [&key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(
                done || prior == remote,
                "restaure a configuração da origem e finalize a migração antes de retirar o Immich"
            );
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
        tx.commit()?;
    }
    let keys: Vec<_> = state.config.photo_sources.iter().map(Source::key).collect();
    state.db().execute("UPDATE photos SET visible=0 WHERE visible=1 AND source NOT IN (SELECT value FROM json_each(?))",[json!(keys).to_string()])?;
    Ok(())
}

#[derive(Default, Clone, Serialize)]
pub struct Progress {
    name: String,
    phase: String,
    processed: usize,
    updated: usize,
    skipped: usize,
    errors: usize,
    matched: usize,
    unmatched: usize,
    #[serde(skip)]
    stop: Arc<AtomicBool>,
}
pub type Scans = HashMap<i64, Progress>;
fn publish(state: &AppState, user: i64, p: &Progress) {
    state.scans.lock().unwrap().insert(user, p.clone());
}
pub async fn status(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
) -> Result<Response, ApiError> {
    let mut sources = vec![];
    {
        let db = state.db();
        for s in state
            .config
            .photo_sources
            .iter()
            .filter(|s| s.owner == user.user_id && !s.backup)
        {
            let value=db.query_row("SELECT finalized,ready,(SELECT count(*) FROM photos WHERE source=?1 AND visible=0),
              (SELECT json_object('id',id,'path',path) FROM photos JOIN photo_review ON photo=id WHERE source=?1 AND approved=0 ORDER BY id LIMIT 1)
              FROM photo_control WHERE source=?1",[s.key()],|r|{
                let done:bool=r.get(0)?;
                let pending:Option<String>=r.get(3)?;
                Ok(json!({"name":s.name,"immich":s.immich.is_some()&&!done,"done":done,"ready":r.get::<_,bool>(1)?,"hidden":r.get::<_,i64>(2)?,"pending":pending.and_then(|p|serde_json::from_str::<Value>(&p).ok())}))
            }).map_err(ApiError::database)?;
            sources.push(value);
        }
    }
    let jobs = state.scans.lock().unwrap();
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(json!({"sources":sources,"job":jobs.get(&user.user_id)})),
    )
        .into_response())
}
pub async fn cancel(State(state): State<AppState>, AuthSession(user): AuthSession) -> StatusCode {
    if let Some(p) = state.scans.lock().unwrap().get(&user.user_id) {
        p.stop.store(true, Ordering::Relaxed);
    }
    StatusCode::NO_CONTENT
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    name: String,
    key: Option<String>,
    finish: Option<bool>,
    review: Option<i64>,
    approve: Option<bool>,
}
pub async fn start(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Json(body): Json<Request>,
) -> Result<StatusCode, ApiError> {
    let src = state
        .config
        .photo_sources
        .iter()
        .find(|s| s.owner == user.user_id && !s.backup && s.name == body.name)
        .cloned()
        .ok_or_else(ApiError::not_found)?;
    if body.key.as_ref().is_some_and(|k| {
        src.immich.is_none()
            || k.is_empty()
            || k.len() > 512
            || !k.bytes().all(|b| b.is_ascii_graphic())
    }) {
        return Err(ApiError::bad_request("Chave inválida"));
    }
    let mut p = Progress {
        name: src.name.clone(),
        phase: "indexando".into(),
        ..Default::default()
    };
    {
        let mut jobs = state.scans.lock().unwrap();
        if jobs
            .values()
            .any(|j| matches!(j.phase.as_str(), "indexando" | "sincronizando"))
        {
            return Err(ApiError::conflict("Já existe uma indexação em andamento"));
        }
        let db = state.db();
        let key = src.key();
        let (done, ready): (bool, bool) = db
            .query_row(
                "SELECT finalized,ready FROM photo_control WHERE source=?",
                [&key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(ApiError::database)?;
        if body.finish == Some(true) {
            if !done && (!ready || src.immich.is_none()) {
                return Err(ApiError::conflict(
                    "Confira a importação antes de finalizar",
                ));
            }
            db.execute("UPDATE photo_control SET finalized=1 WHERE source=?", [key])
                .map_err(ApiError::database)?;
            return Ok(StatusCode::NO_CONTENT);
        }
        if let Some(id) = body.review {
            if body.approve.is_none() || !done {
                return Err(ApiError::bad_request("Decisão inválida"));
            }
            if body.approve == Some(true) {
                let (path,expected):(String,String)=db.query_row("SELECT path,stamp FROM photos JOIN photo_review ON photo=id WHERE source=? AND id=? AND approved=0",params![key,id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(ApiError::database)?.ok_or_else(ApiError::not_found)?;
                let dir = root(&src).map_err(|_| ApiError::not_found())?;
                let file =
                    open(&dir, Path::new(&path), false).map_err(|_| ApiError::not_found())?;
                if fingerprint(&file, &sidecar(&dir, &path)).ok() != Some(expected) {
                    return Err(ApiError::conflict("Original alterado. Indexe novamente."));
                }
            }
            let tx = db.unchecked_transaction().map_err(ApiError::database)?;
            let changed=tx.execute("UPDATE photo_review SET approved=? WHERE photo=? AND approved=0 AND photo IN (SELECT id FROM photos WHERE source=?)",params![if body.approve==Some(true){1}else{-1},id,key]).map_err(ApiError::database)?;
            if changed != 1 {
                return Err(ApiError::not_found());
            }
            tx.execute(
                "UPDATE photos SET visible=? WHERE id=?",
                params![body.approve == Some(true), id],
            )
            .map_err(ApiError::database)?;
            tx.commit().map_err(ApiError::database)?;
            return Ok(StatusCode::NO_CONTENT);
        }
        if done && body.key.is_some() {
            return Err(ApiError::conflict("Origem finalizada"));
        }
        db.execute("UPDATE photo_control SET ready=0 WHERE source=?", [key])
            .map_err(ApiError::database)?;
        jobs.insert(src.owner, p.clone());
    }
    tokio::task::spawn_blocking(move || {
        let result = scan(&state, &src, &mut p, body.key.as_deref());
        p.phase = if p.stop.load(Ordering::Relaxed) {
            "interrompido"
        } else if let Err(e) = result {
            p.errors += 1;
            if e.to_string() == "pasta" {
                "pasta indisponível"
            } else {
                "falha"
            }
        } else {
            "concluído"
        }
        .into();
        publish(&state, src.owner, &p);
    });
    Ok(StatusCode::NO_CONTENT)
}

fn root(src: &Source) -> Result<File> {
    use rustix::fs::*;
    Ok(openat2(
        CWD,
        &src.path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
        ResolveFlags::NO_SYMLINKS,
    )?
    .into())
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
    let file: File = openat2(
        root,
        path,
        flags,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
    )?
    .into();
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
    meta: Option<Value>,
}
struct Scan<'a> {
    state: &'a AppState,
    src: &'a Source,
    key: String,
    root: File,
    managed: bool,
    generation: String,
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
        let old: HashMap<String, String> = {
            let db = self.state.db();
            db.prepare(
                "SELECT path,stamp FROM photos WHERE owner=? AND source=?
                        AND path IN (SELECT value FROM json_each(?))",
            )?
            .query_map(
                params![self.src.owner, self.key, json!(paths).to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?
            .collect::<rusqlite::Result<_>>()?
        };
        for e in &mut self.batch {
            ensure!(!self.p.stop.load(Ordering::Relaxed), "cancelado");
            if old.get(&e.path) == Some(&e.stamp) {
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
            e.meta = Some(metadata::read(file, side, modified, e.video));
        }
        {
            let db = self.state.db();
            let tx = db.unchecked_transaction()?;
            {
                let mut save = tx.prepare(
                    "INSERT INTO photos(owner,source,path,stamp,video,taken,metadata,visible,seen)
                     VALUES(?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(owner,source,path) DO UPDATE SET stamp=excluded.stamp,
                     video=excluded.video,taken=excluded.taken,metadata=excluded.metadata,
                     visible=excluded.visible,seen=excluded.seen,remote_id=NULL",
                )?;
                let mut unlink =
                    tx.prepare("DELETE FROM photos WHERE owner=? AND source=? AND path=?")?;
                let mut touch=tx.prepare("UPDATE photos SET seen=?1,visible=CASE WHEN ?2 OR remote_id IS NOT NULL OR EXISTS(SELECT 1 FROM photo_review WHERE photo=photos.id AND approved=1) THEN 1 ELSE 0 END WHERE owner=?3 AND source=?4 AND path=?5")?;
                for e in self.batch.drain(..) {
                    if let Some(m) = e.meta {
                        // Uma substituição no mesmo caminho não herda os álbuns do arquivo anterior.
                        if old.get(&e.path).is_some_and(|stamp| {
                            stamp.split('|').next() != e.stamp.split('|').next()
                        }) {
                            unlink.execute(params![self.src.owner, self.key, e.path])?;
                        }
                        let review = self.managed
                            && old.get(&e.path).is_none_or(|stamp| {
                                stamp.split('|').next() != e.stamp.split('|').next()
                            });
                        if self.managed && !review {
                            tx.execute(
                                "UPDATE photos SET seen=?,stamp=? WHERE source=? AND path=?",
                                params![self.generation, e.stamp, self.key, e.path],
                            )?;
                            continue;
                        }
                        save.execute(params![
                            self.src.owner,
                            self.key,
                            e.path,
                            e.stamp,
                            e.video,
                            m["taken"].as_str(),
                            m.to_string(),
                            self.src.immich.is_none() && !self.managed,
                            self.generation
                        ])?;
                        if review {
                            tx.execute(
                                "INSERT INTO photo_review(photo) VALUES(?)",
                                [tx.last_insert_rowid()],
                            )?;
                        }
                        self.p.updated += 1;
                    } else if old.get(&e.path) == Some(&e.stamp) {
                        touch.execute(params![
                            self.generation,
                            self.src.immich.is_none() && !self.managed,
                            self.src.owner,
                            self.key,
                            e.path
                        ])?;
                    }
                    self.p.processed += 1;
                }
            }
            tx.commit()?;
        }
        publish(self.state, self.src.owner, self.p);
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
            let video = matches!(ext.as_str(), "mp4" | "mov" | "webm" | "m4v");
            if !kind.is_file()
                || !(video
                    || matches!(
                        ext.as_str(),
                        "jpeg" | "jpg" | "png" | "webp" | "gif" | "heic" | "heif" | "avif"
                    ))
            {
                self.p.skipped += 1;
                continue;
            }
            let Ok(file) = open(&self.root, &child, false) else {
                self.p.skipped += 1;
                continue;
            };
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
fn scan(state: &AppState, src: &Source, p: &mut Progress, token: Option<&str>) -> Result<()> {
    let mut scan = Scan {
        state,
        src,
        managed: state.db().query_row(
            "SELECT finalized FROM photo_control WHERE source=?",
            [src.key()],
            |r| r.get(0),
        )?,
        key: src.key(),
        root: root(src).context("pasta")?,
        generation: uuid::Uuid::new_v4().to_string(),
        p,
        batch: Vec::with_capacity(64),
    };
    scan.walk(Path::new(""), 0)?;
    scan.flush()?;
    ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
    state.db().execute(
        "UPDATE photos SET visible=0 WHERE owner=? AND source=? AND seen<>?",
        params![src.owner, scan.key, scan.generation],
    )?;
    if let (Some(remote), Some(token)) = (&src.immich, token) {
        scan.p.phase = "sincronizando".into();
        publish(state, src.owner, scan.p);
        ensure!(!scan.managed, "finalizado");
        immich::sync(&mut scan, remote, token)?;
        if scan.p.errors == 0 && scan.p.matched > 0 {
            state.db().execute(
                "UPDATE photo_control SET ready=1 WHERE source=?",
                [&scan.key],
            )?;
        }
    }
    scan.p.unmatched = state.db().query_row(
        "SELECT count(*) FROM photos WHERE owner=? AND source=? AND seen=? AND visible=0",
        params![src.owner, scan.key, scan.generation],
        |r| r.get::<_, i64>(0).map(|n| n as usize),
    )?;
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
    let source = state
        .config
        .photo_sources
        .iter()
        .find(|s| s.owner == owner && s.key() == key)
        .ok_or_else(ApiError::not_found)?;
    let dir = root(source).map_err(|_| ApiError::not_found())?;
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancel_rescan_and_replacement_are_private() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let src = Source {
            backup: false,
            name: "HD".into(),
            owner: 1,
            path: dir.path().into(),
            immich: None,
        };
        let config = Config {
            photo_sources: vec![src.clone()],
            ..Config::default()
        };
        let state = AppState::new(config, crate::db::open_in_memory()?);
        state.db().execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'user','x',0);
           INSERT INTO albums(owner,title) VALUES(1,'Antes');",
        )?;
        reconcile(&state)?;
        let image = src.path.join("photo.jpg");
        std::fs::write(&image, b"old")?;
        let mut p = Progress::default();
        p.stop.store(true, Ordering::Relaxed);
        assert!(scan(&state, &src, &mut p, None).is_err());
        scan(&state, &src, &mut Progress::default(), None)?;
        state.db().execute(
            "INSERT INTO album_items(owner,album,photo) VALUES(1,1,1)",
            [],
        )?;
        std::fs::write(&image, b"replaced")?;
        assert!(authorized(&state, 1, 1).is_err());
        scan(&state, &src, &mut Progress::default(), None)?;
        assert_eq!(
            state
                .db()
                .query_row("SELECT count(*) FROM album_items", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        assert!(overlaps(&state.config, &src.path.join("private")));
        assert!(overlaps(&state.config, src.path.parent().unwrap()));
        for origin in [
            "https://example.org",
            "http://10.0.0.1/path",
            "http://169.254.169.254",
            "http://10.0.0.1@127.0.0.1",
        ] {
            assert!(
                immich::validate(&Remote {
                    origin: origin.into(),
                    prefix: "/data".into(),
                    user: "me".into()
                })
                .is_err()
            );
        }
        Ok(())
    }
}
