use super::*;
use notify::{
    EventKind, RecursiveMode, Watcher,
    event::{AccessKind, AccessMode},
};
use rustix::fs::{Mode, mkdirat};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

pub(super) fn sources(c: &Config, owner: i64) -> Vec<Source> {
    let mut list = Vec::new();
    if let Some(base) = &c.photo_root {
        list.push(Source {
            owner,
            path: base.join(owner.to_string()),
            name: format!("Fotos {owner}"),
            backup: true,
        });
    }
    list.extend(c.photo_sources.iter().filter(|s| s.owner == owner).cloned());
    list
}
fn users(state: &AppState) -> Result<Vec<i64>> {
    let db = state.db();
    Ok(db
        .prepare("SELECT id FROM users ORDER BY id")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}
pub(super) fn all(state: &AppState) -> Result<Vec<Source>> {
    let mut list = state.config.photo_sources.clone();
    if state.config.photo_root.is_some() {
        for id in users(state)? {
            list.push(sources(&state.config, id).remove(0));
        }
    }
    Ok(list)
}
fn pin(state: &AppState, path: &Path, file: &File, owner: i64) -> Result<()> {
    let m = file.metadata()?;
    let path = path.to_str().context("caminho inválido")?;
    let db = state.db();
    let identity = (m.dev() as i64, m.ino() as i64, owner);
    let prior = db
        .query_row(
            "SELECT device,inode,owner FROM photo_volumes WHERE path=?",
            [path],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some(pair) = prior {
        ensure!(identity == pair, "volume privado diferente");
    } else {
        db.execute(
            "INSERT INTO photo_volumes VALUES(?,?,?,?)",
            params![path, identity.0, identity.1, owner],
        )?;
    }
    Ok(())
}
pub(super) fn root(state: &AppState, src: &Source) -> Result<File> {
    let dir = if let Some(path) = &state.config.photo_root
        && src.path.starts_with(path)
    {
        let base = physical(path)?;
        pin(state, path, &base, 0)?;
        let name = src.owner.to_string();
        let child = Path::new(&name);
        if !state.db().query_row(
            "SELECT EXISTS(SELECT 1 FROM photo_volumes WHERE path=?)",
            [src.path.to_str().context("pasta")?],
            |r| r.get::<_, bool>(0),
        )? && let Err(e) = mkdirat(&base, child, Mode::RWXU)
        {
            ensure!(e == rustix::io::Errno::EXIST, "pasta privada indisponível");
        }
        open(&base, child, true)?
    } else {
        physical(&src.path)?
    };
    pin(state, &src.path, &dir, src.owner)?;
    Ok(dir)
}

#[cfg(test)]
pub(crate) fn cycle(state: &AppState) -> Result<()> {
    run(state, &[])
}
fn run(state: &AppState, changes: &[PathBuf]) -> Result<()> {
    for src in all(state)? {
        if !changes.is_empty() && !changes.iter().any(|p| intersects(p, &src.path)) {
            continue;
        }
        if !state.db().query_row(
            "SELECT EXISTS(SELECT 1 FROM users WHERE id=?)",
            [src.owner],
            |r| r.get::<_, bool>(0),
        )? {
            continue;
        }
        state.db().execute(
            "INSERT OR IGNORE INTO photo_control(source) VALUES(?)",
            [src.key()],
        )?;
        if !indexable(&state.db(), &src)? {
            continue;
        }
        let mut p = Progress::default();
        let start = Instant::now();
        if let Err(error) = scan(state, &src, &mut p) {
            tracing::warn!(owner=src.owner,%error,"indexação privada incompleta");
        }
        tracing::info!(
            owner = src.owner,
            processed = p.processed,
            updated = p.updated,
            errors = p.errors,
            ms = start.elapsed().as_millis(),
            "catálogo privado"
        );
    }
    Ok(())
}
pub fn monitor(state: AppState) {
    if state.config.photo_root.is_none() && state.config.photo_sources.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let (tx, rx) = mpsc::sync_channel(1);
        let signal = tx.clone();
        // No máximo 64 caminhos. Uma rajada maior pede uma única reconciliação completa.
        let pending = Arc::new(std::sync::Mutex::new(Vec::<PathBuf>::new()));
        let dirty = pending.clone();
        let mut watcher = notify::RecommendedWatcher::new(
            move |event: notify::Result<notify::Event>| {
                if let Ok(e) = &event {
                    if !matches!(
                        e.kind,
                        EventKind::Create(_)
                            | EventKind::Remove(_)
                            | EventKind::Modify(notify::event::ModifyKind::Name(_))
                            | EventKind::Access(AccessKind::Close(AccessMode::Write))
                    ) {
                        return;
                    }
                    if e.paths.iter().all(|p| {
                        p.file_name()
                            .is_some_and(|n| n.as_encoded_bytes().starts_with(b"."))
                    }) {
                        return;
                    }
                }
                let mut paths = dirty.lock().unwrap();
                if let Ok(e) = event
                    && !e.paths.is_empty()
                    && paths.len() + e.paths.len() <= 64
                {
                    paths.extend(e.paths);
                } else {
                    paths.clear();
                    paths.push(PathBuf::from("/"));
                }
                let _ = signal.try_send(());
            },
            notify::Config::default().with_follow_symlinks(false),
        )
        .ok();
        if let Some(w) = watcher.as_mut() {
            for path in state
                .config
                .photo_root
                .iter()
                .chain(state.config.photo_sources.iter().map(|s| &s.path))
            {
                if physical(path).is_err() || w.watch(path, RecursiveMode::Recursive).is_err() {
                    tracing::warn!("observação indisponível, usando reconciliação");
                }
            }
        }
        let latest = || {
            state
                .db()
                .query_row("SELECT coalesce(max(id),0) FROM users", [], |r| {
                    r.get::<_, i64>(0)
                })
        };
        let mut last = latest().ok();
        let mut full = Instant::now();
        let mut changes = Vec::new();
        loop {
            if let Err(error) = run(&state, &changes) {
                tracing::warn!(%error,"catálogo privado indisponível");
            }
            changes.clear();
            loop {
                let event = rx.recv_timeout(Duration::from_secs(5)).is_ok();
                let current = latest().ok();
                if current != last || full.elapsed() >= Duration::from_secs(900) {
                    last = current;
                    full = Instant::now();
                    break;
                }
                if event {
                    std::thread::sleep(Duration::from_millis(1200));
                    let mut paths = pending.lock().unwrap();
                    let _ = rx.try_recv();
                    changes = std::mem::take(&mut *paths);
                    break;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn accounts_moves_partial_reads_and_restarts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let base = tmp.path().join("private");
        fs::create_dir(&base)?;
        let db = tmp.path().join("catalog.db");
        let config = Config {
            photo_root: Some(base.clone()),
            ..Default::default()
        };
        validate(&config)?;
        let state = AppState::new(config.clone(), crate::db::open(&db)?);
        state.db().execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'one','x',0)",
        )?;
        reconcile(&state)?;
        cycle(&state)?;
        let one = base.join("1");
        let two = base.join("2");
        assert_eq!(fs::metadata(&one)?.mode() & 0o777, 0o700);
        state.db().execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(2,'two','x',0)",
        )?;
        cycle(&state)?;
        assert_eq!(fs::metadata(&two)?.mode() & 0o777, 0o700);
        assert_eq!(
            state
                .db()
                .query_row("SELECT count(*) FROM photo_volumes", [], |r| r
                    .get::<_, i64>(0))?,
            3
        );
        fs::write(one.join("a.jpg"), b"first")?;
        fs::write(two.join("a.jpg"), b"other")?;
        fs::write(one.join(".partial.jpg"), b"partial")?;
        symlink(two.join("a.jpg"), one.join("link.jpg"))?;
        cycle(&state)?;
        let id: i64 = state
            .db()
            .query_row("SELECT id FROM photos WHERE owner=1", [], |r| r.get(0))?;
        assert!(authorized(&state, 2, id).is_err());
        assert_eq!(
            state
                .db()
                .query_row("SELECT count(*) FROM photos", [], |r| r.get::<_, i64>(0))?,
            2
        );
        state.db().execute_batch("INSERT INTO albums(owner,title) VALUES(1,'group');INSERT INTO album_readers(album,reader) VALUES(1,2)")?;
        state.db().execute(
            "INSERT INTO album_items(owner,album,photo) VALUES(1,1,?)",
            [id],
        )?;
        state
            .db()
            .execute("UPDATE photos SET archived=1 WHERE id=?", [id])?;
        fs::rename(one.join("a.jpg"), one.join("b.jpg"))?;
        drop(state);
        let state = AppState::new(config, crate::db::open(&db)?);
        reconcile(&state)?;
        cycle(&state)?;
        assert_eq!(
            authorized(&state, 2, id)
                .map_err(|_| anyhow::anyhow!("álbum"))?
                .1,
            "b.jpg"
        );
        assert!(
            state
                .db()
                .query_row("SELECT archived FROM photos WHERE id=?", [id], |r| r
                    .get::<_, bool>(0))?
        );
        fs::write(one.join("b.jpg"), b"replacement")?;
        cycle(&state)?;
        assert!(authorized(&state, 2, id).is_err());
        assert!(
            !state
                .db()
                .query_row("SELECT archived FROM photos WHERE owner=1", [], |r| r
                    .get::<_, bool>(0))?
        );
        let count = || {
            state.db().query_row(
                "SELECT count(*) FROM photos WHERE owner=1 AND visible=1",
                [],
                |r| r.get::<_, i64>(0),
            )
        };
        fs::rename(one.join("b.jpg"), one.join(".removed"))?;
        fs::write(one.join("empty.jpg"), b"")?;
        cycle(&state)?;
        assert_eq!(count()?, 1);
        fs::rename(one.join("empty.jpg"), one.join(".empty"))?;
        cycle(&state)?;
        assert_eq!(count()?, 0);
        fs::rename(&base, tmp.path().join("offline"))?;
        cycle(&state)?;
        fs::create_dir(&base)?;
        cycle(&state)?;
        assert!(!two.exists());
        assert_eq!(
            state.db().query_row(
                "SELECT count(*) FROM photos WHERE owner=2 AND visible=1",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        Ok(())
    }
}
