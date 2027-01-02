use super::*;
use axum::{body::Bytes, extract::Query};
use rustix::fs::{Mode, OFlags, RenameFlags, openat, renameat_with};
use std::io::{Read, Seek, Write};

pub async fn info(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(
            json!({"owner":user.user_id,"enabled":sources(&state.config,user.user_id).iter().find(|s|s.backup).is_some_and(|s|writable(&state,s))}),
        ),
    )
}
fn writable(state: &AppState, src: &Source) -> bool {
    root(state, src).is_ok_and(|dir| {
        rustix::fs::accessat(
            &dir,
            ".",
            rustix::fs::Access::WRITE_OK,
            rustix::fs::AtFlags::EACCESS,
        )
        .is_ok()
    })
}
#[derive(Deserialize)]
pub struct Part {
    owner: i64,
    digest: String,
    size: u64,
    offset: u64,
    ext: String,
    modified: Option<u64>,
}
static WRITER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
pub async fn chunk(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Query(mut q): Query<Part>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let src = sources(&state.config, user.user_id)
        .iter()
        .find(|s| s.backup && s.owner == user.user_id && q.owner == user.user_id)
        .cloned()
        .ok_or_else(ApiError::not_found)?;
    q.ext.make_ascii_lowercase();
    if q.digest.len() != 64
        || !q
            .digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        || q.size == 0
        || q.size > 1 << 40
        || body.len() > 1024 * 1024
        || q.offset.saturating_add(body.len() as u64) > q.size
        || super::media_video(&q.ext).is_none()
    {
        return Err(ApiError::bad_request("Parte inválida"));
    }
    let permit = WRITER
        .try_acquire()
        .map_err(|_| ApiError::conflict("Backup ocupado. Tente novamente."))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        store(&state, &src, q, body).map(Json).map_err(|e| {
            if !writable(&state, &src) {
                return ApiError::not_found();
            }
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.raw_os_error() == Some(28))
            {
                ApiError::no_space(1, 0)
            } else {
                ApiError::conflict("Confira o HD, as permissões e a integridade da mídia")
            }
        })
    })
    .await
    .map_err(|_| ApiError::internal())?
}
pub(super) fn digest(file: &mut File) -> Result<String> {
    file.rewind()?;
    let mut hash = Sha256::new();
    std::io::copy(file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
fn duplicate(state: &AppState, q: &Part) -> Result<bool> {
    let available = sources(&state.config, q.owner);
    let mut after = 0;
    loop {
        let rows = {
            let db = state.db();
            db.prepare(r#"SELECT p.id,source,path,stamp,h.digest FROM photos p LEFT JOIN photo_hash h ON h.photo=p.id
                WHERE owner=? AND visible=1 AND p.id>? AND CAST(json_extract('["' || replace(stamp,':','","') || '"]','$[2]') AS INTEGER)=?
                AND (h.digest=? OR h.digest IS NULL) ORDER BY p.id LIMIT 64"#)?
                .query_map(params![q.owner,after,q.size as i64,q.digest],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?
        };
        if rows.is_empty() {
            return Ok(false);
        }
        for (id, key, path, expected, cached) in rows {
            after = id;
            let Some(src) = available
                .iter()
                .find(|s| s.owner == q.owner && s.key() == key)
            else {
                continue;
            };
            let Ok(dir) = root(state, src) else { continue };
            let Ok(mut file) = open(&dir, Path::new(&path), false) else {
                continue;
            };
            if file.metadata()?.len() != q.size
                || fingerprint(&file, &sidecar(&dir, &path))? != expected
            {
                continue;
            }
            if cached.is_some() {
                return Ok(true);
            }
            let hash = digest(&mut file)?;
            if fingerprint(&file, &sidecar(&dir, &path))? != expected {
                continue;
            }
            let n=state.db().execute("INSERT OR REPLACE INTO photo_hash SELECT id,? FROM photos WHERE id=? AND visible=1 AND stamp=?",params![hash,id,expected])?;
            if n == 1 && hash == q.digest {
                return Ok(true);
            }
        }
    }
}
fn store(state: &AppState, src: &Source, q: Part, body: Bytes) -> Result<Value> {
    let dir = root(state, src)?;
    let saved = json!({"offset":q.size,"saved":true});
    if (body.is_empty() || q.offset == 0) && duplicate(state, &q)? {
        return Ok(saved);
    }
    let tmp = format!(".{}.part", q.digest);
    let path = format!("{}.{}", q.digest, q.ext);
    if rustix::fs::accessat(
        &dir,
        &path,
        rustix::fs::Access::EXISTS,
        rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
    )
    .is_err()
    {
        let mut file: File = openat(
            &dir,
            &tmp,
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?
        .into();
        let m = file.metadata()?;
        ensure!(m.is_file() && m.nlink() == 1);
        if !body.is_empty() && q.offset == m.len() {
            file.seek(std::io::SeekFrom::End(0))?;
            file.write_all(&body)?;
        }
        let len = file.metadata()?.len();
        if len < q.size {
            return Ok(json!({"offset":len,"saved":false}));
        }
        if len != q.size || digest(&mut file)? != q.digest {
            file.set_len(0)?;
            anyhow::bail!("digest")
        }
        let mut head = [0; 16];
        file.rewind()?;
        let n = file.read(&mut head)?;
        let valid = match q.ext.as_str() {
            "jpg" | "jpeg" => head.starts_with(&[255, 216, 255]),
            "png" => head.starts_with(b"\x89PNG\r\n\x1a\n"),
            "gif" => head.starts_with(b"GIF8"),
            "webp" => &head[8..12] == b"WEBP",
            "bmp" => head.starts_with(b"BM"),
            "tif" | "tiff" => {
                head.starts_with(b"II*\0")
                    || head.starts_with(b"MM\0*")
                    || head.starts_with(b"II+\0")
                    || head.starts_with(b"MM\0+")
            }
            "avi" => head.starts_with(b"RIFF") && &head[8..12] == b"AVI ",
            "wmv" => {
                head == [
                    48, 38, 178, 117, 142, 102, 207, 17, 166, 217, 0, 170, 0, 98, 206, 108,
                ]
            }
            "webm" => head.starts_with(&[26, 69, 223, 163]),
            _ => &head[4..8] == b"ftyp",
        };
        if n < 12 || !valid {
            file.set_len(0)?;
            anyhow::bail!("formato")
        }
        if let Some(ms) = q.modified.filter(|ms| {
            *ms > 0
                && *ms
                    <= SystemTime::now()
                        .duration_since(SystemTime::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64
        }) {
            file.set_modified(SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(ms))?;
        }
        if duplicate(state, &q)? {
            rustix::fs::unlinkat(&dir, &tmp, rustix::fs::AtFlags::empty())?;
            return Ok(saved);
        }
        file.sync_all()?;
        renameat_with(&dir, &tmp, &dir, &path, RenameFlags::NOREPLACE)?;
        dir.sync_all()?;
    }
    let mut file = open(&dir, Path::new(&path), false)?;
    ensure!(file.metadata()?.len() == q.size && digest(&mut file)? == q.digest);
    file.rewind()?;
    let stamp = fingerprint(&file, &None)?;
    let video = super::media_video(&q.ext).ok_or_else(|| anyhow::anyhow!("formato"))?;
    let modified = file.metadata()?.modified()?;
    let meta = metadata::read(file, None, modified, video);
    let db = state.db();
    let tx = db.unchecked_transaction()?;
    let id:i64=tx.query_row("INSERT INTO photos(owner,source,path,stamp,video,taken,metadata,visible) VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(owner,source,path) DO UPDATE SET stamp=excluded.stamp,visible=1 RETURNING id",params![q.owner,src.key(),path,stamp,video,meta["taken"].as_str(),meta.to_string()],|r|r.get(0))?;
    tx.execute(
        "INSERT OR REPLACE INTO photo_hash VALUES(?,?)",
        params![id, q.digest],
    )?;
    tx.commit()?;
    Ok(saved)
}

#[derive(Deserialize)]
pub struct Batch {
    owner: i64,
    digests: Vec<String>,
}
pub async fn check(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Json(batch): Json<Batch>,
) -> Result<Json<Value>, ApiError> {
    if batch.owner != user.user_id
        || !sources(&state.config, user.user_id)
            .iter()
            .any(|s| s.owner == user.user_id && s.backup)
    {
        return Err(ApiError::not_found());
    }
    if batch.digests.len() > 128
        || batch
            .digests
            .iter()
            .any(|d| d.len() != 64 || !d.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(ApiError::bad_request("Lote inválido"));
    }
    tokio::task::spawn_blocking(move ||->Result<Json<Value>> {
        let rows={
            let db=state.db();
            db.prepare("SELECT h.digest,p.source,p.path,p.stamp FROM photo_hash h JOIN photos p ON p.id=h.photo WHERE h.digest IN (SELECT value FROM json_each(?)) AND p.owner=? AND p.visible=1 GROUP BY h.digest")?
            .query_map(params![serde_json::to_string(&batch.digests)?,batch.owner],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut saved=Vec::new();let available=sources(&state.config,batch.owner);
        for (digest,key,path,stamp) in rows {
            let Some(src)=available.iter().find(|s|s.owner==batch.owner && s.key()==key) else {continue};
            let Ok(dir)=root(&state,src) else {continue};
            let Ok(file)=open(&dir,Path::new(&path),false) else {continue};
            if fingerprint(&file,&sidecar(&dir,&path))?==stamp {saved.push(digest)}
        }
        Ok(Json(json!(saved)))
    }).await.map_err(|_|ApiError::internal())?.map_err(|_|ApiError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn original_arrives_between_backup_chunks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let state = AppState::new(
            Config {
                photo_root: Some(dir.path().into()),
                ..Default::default()
            },
            crate::db::open_in_memory()?,
        );
        state.db().execute_batch("INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'one','x',0),(2,'two','x',0)")?;
        reconcile(&state)?;
        monitor::cycle(&state)?;
        let data = b"\x89PNG\r\n\x1a\nsynthetic image";
        let part = |owner, offset| Part {
            owner,
            digest: format!("{:x}", Sha256::digest(data)),
            ext: "png".into(),
            offset,
            size: data.len() as u64,
            modified: None,
        };
        let one = &sources(&state.config, 1)[0];
        let two = &sources(&state.config, 2)[0];
        assert!(writable(&state, one) && writable(&state, two));
        assert_eq!(
            store(&state, one, part(1, 0), Bytes::from_static(&data[..8]))?["offset"],
            8
        );
        std::fs::write(one.path.join("original.png"), data)?;
        monitor::cycle(&state)?;
        assert_eq!(
            store(&state, one, part(1, 8), Bytes::from_static(&data[8..]))?["saved"],
            true
        );
        assert_eq!(std::fs::read_dir(&one.path)?.count(), 1);
        assert_eq!(
            store(&state, two, part(2, 0), Bytes::new())?["saved"],
            false
        );
        assert_eq!(
            store(&state, two, part(2, 0), Bytes::from_static(data))?["saved"],
            true
        );
        let saved = std::fs::read_dir(&two.path)?.next().context("backup")??;
        assert_eq!(std::fs::read(saved.path())?, data);
        state
            .db()
            .execute("UPDATE photos SET archived=1 WHERE owner=2", [])?;
        assert_eq!(store(&state, two, part(2, 0), Bytes::new())?["saved"], true);
        monitor::cycle(&state)?;
        assert!(
            state
                .db()
                .query_row("SELECT archived FROM photos WHERE owner=2", [], |r| r
                    .get::<_, bool>(0))?
        );

        assert_eq!(
            state
                .db()
                .query_row("SELECT count(*) FROM photos WHERE visible=1", [], |r| r
                    .get::<_, i64>(0))?,
            2
        );
        for (ext, header, video) in [
            ("bmp", &b"BM"[..], false),
            ("tiff", b"II*\0", false),
            ("tif", b"MM\0*", false),
            ("avi", b"RIFF0000AVI ", true),
            (
                "wmv",
                &[
                    48, 38, 178, 117, 142, 102, 207, 17, 166, 217, 0, 170, 0, 98, 206, 108,
                ],
                true,
            ),
        ] {
            let bytes = [header, b"synthetic fixture"].concat();
            let q = Part {
                ext: ext.into(),
                digest: format!("{:x}", Sha256::digest(&bytes)),
                size: bytes.len() as u64,
                ..part(1, 0)
            };
            assert_eq!(
                store(&state, one, q, Bytes::from(bytes.clone()))?["saved"],
                true
            );
            monitor::cycle(&state)?;
            let (path, kind): (String, bool) = state.db().query_row(
                "SELECT path,video FROM photos WHERE owner=1 AND visible=1 AND path LIKE ?",
                [format!("%.{ext}")],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(kind, video);
            assert_eq!(std::fs::read(one.path.join(path))?, bytes);
        }
        Ok(())
    }
}
