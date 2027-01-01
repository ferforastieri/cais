use super::*;
use std::{io::Read, net::IpAddr, time::Duration};

pub(super) fn validate(remote: &Remote) -> Result<()> {
    let url = url::Url::parse(&remote.origin)?;
    let ip = url
        .host_str()
        .context("IP ausente")?
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()?;
    ensure!(
        ip.is_loopback()
            || matches!(ip,IpAddr::V4(v) if v.is_private())
            || matches!(ip,IpAddr::V6(v) if v.is_unique_local()),
        "use IP privado explícito"
    );
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.origin().ascii_serialization() == remote.origin
            && !remote.user.is_empty(),
        "origem Immich inválida"
    );
    ensure!(
        remote.prefix.starts_with('/')
            && !remote.prefix.ends_with('/')
            && !remote
                .prefix
                .split('/')
                .skip(1)
                .any(|p| matches!(p, "" | "." | "..")),
        "prefixo remoto inválido"
    );
    Ok(())
}
struct Client<'a> {
    agent: ureq::Agent,
    remote: &'a Remote,
    key: &'a str,
}
impl Client<'_> {
    fn call(&self, path: &str, body: Option<Value>) -> Result<Value> {
        let url = format!("{}/api/{path}", self.remote.origin);
        let req = self
            .agent
            .request(if body.is_some() { "POST" } else { "GET" }, &url)
            .set("x-api-key", self.key);
        // ureq 2 registra o preâmbulo em debug e não reconhece x-api-key
        // como sensível. Suprima a telemetria só nesta chamada síncrona.
        let res = tracing::subscriber::with_default(
            tracing::subscriber::NoSubscriber::default(),
            || {
                match body {
                    Some(v) => req.send_json(v),
                    None => req.call(),
                }
                .map_err(|_| anyhow::anyhow!("Immich indisponível"))
            },
        )?;
        ensure!(res.status() == 200, "resposta recusada");
        let mut buf = Vec::new();
        res.into_reader().take(4_194_305).read_to_end(&mut buf)?;
        ensure!(buf.len() <= 4_194_304, "resposta grande");
        Ok(serde_json::from_slice(&buf)?)
    }
    fn pages(&self, scan: &mut Scan<'_>, remote_album: Option<&str>) -> Result<()> {
        let mut page = 1u64;
        let mut cursor = None;
        loop {
            ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
            let mut body =
                json!({"size":64,"visibility":"timeline","withExif":true,"withDeleted":false});
            let album = remote_album;
            if let Some(id) = remote_album {
                body["albumIds"] = json!([id]);
            }
            if let Some(c) = cursor.take() {
                body["cursor"] = c;
            } else {
                body["page"] = json!(page);
            }
            let response = self.call("search/metadata", Some(body))?;
            let assets = &response["assets"];
            let items = assets["items"].as_array().context("página inválida")?;
            ensure!(
                items.len() <= 64 && !scan.p.stop.load(Ordering::Relaxed),
                "página excedida ou cancelada"
            );
            {
                let mut batch = Vec::new();
                let mut denied = Vec::new();
                for a in items {
                    let Some(path) = a["originalPath"]
                        .as_str()
                        .and_then(|p| p.strip_prefix(self.remote.prefix.as_str()))
                        .and_then(|s| s.strip_prefix('/'))
                        .filter(|p| !p.split('/').any(|part| matches!(part, "." | ".." | "")))
                    else {
                        if album.is_none() {
                            scan.p.skipped += 1;
                        }
                        continue;
                    };
                    if a["ownerId"] != self.remote.user
                        || a["visibility"] != "timeline"
                        || a["isTrashed"] != false
                        || a["isArchived"] != false
                        || a["isOffline"] != false
                    {
                        if album.is_none() {
                            scan.p.skipped += 1;
                        }
                        // Uma negativa explícita prevalece mesmo se a próxima página falhar.
                        denied.push(path);
                        continue;
                    }
                    let id = a["id"].as_str().context("id ausente")?;
                    let mut m = json!({"originalFileName":a["originalFileName"],"duration":a["duration"],"width":a["width"],"height":a["height"]});
                    for k in [
                        "city",
                        "country",
                        "state",
                        "timeZone",
                        "latitude",
                        "longitude",
                        "model",
                        "description",
                        "make",
                        "lensModel",
                        "dateTimeOriginal",
                        "rating",
                    ] {
                        if !a["exifInfo"][k].is_null() {
                            m[k] = a["exifInfo"][k].clone();
                        }
                    }
                    if let Some(t) = a["localDateTime"].as_str().and_then(metadata::date) {
                        m["taken"] = json!(t);
                        m["dateSource"] = json!("Immich");
                    }
                    batch.push(json!({"path":path,"id":id,"meta":m}));
                }
                let data = json!(batch).to_string();
                let db = scan.state.db();
                let tx = db.unchecked_transaction()?;
                if !denied.is_empty() {
                    tx.execute("UPDATE photos SET visible=0,remote_id=NULL WHERE owner=? AND source=? AND path IN (SELECT value FROM json_each(?))",params![scan.src.owner,scan.key,json!(denied).to_string()])?;
                    tx.execute(
                        "INSERT OR IGNORE INTO sync_denied SELECT value FROM json_each(?)",
                        [json!(denied).to_string()],
                    )?;
                }
                let count = if let Some(album) = album {
                    tx.execute("INSERT OR IGNORE INTO sync_links SELECT ?1,p.id FROM json_each(?2) j
                       CROSS JOIN sync_media p ON p.path=j.value->>'path' AND p.remote=j.value->>'id'",params![album,data])?
                } else {
                    tx.execute(
                        "INSERT OR IGNORE INTO sync_media
                        SELECT p.id,p.path,j.value->>'id',j.value->'meta'
                        FROM json_each(?1) j CROSS JOIN photos p ON p.owner=?2 AND p.source=?3
                        AND p.path=j.value->>'path' AND p.seen=?4",
                        params![data, scan.src.owner, scan.key, scan.generation],
                    )?
                };
                if album.is_none() {
                    scan.p.matched += count;
                    scan.p.skipped += batch.len().saturating_sub(count);
                }
                tx.commit()?;
            }
            publish(scan.state, scan.src.owner, scan.p);
            page += 1;
            ensure!(page < 1_000_000, "paginação inválida");
            if let Some(c) = assets["nextCursor"].as_str().filter(|c| !c.is_empty()) {
                cursor = Some(json!(c));
            } else if assets["nextPage"].is_null() {
                break;
            } else {
                ensure!(
                    assets["nextPage"]
                        .as_str()
                        .and_then(|v| v.parse().ok())
                        .or(assets["nextPage"].as_u64())
                        == Some(page),
                    "página inválida"
                );
            }
        }
        Ok(())
    }
}
pub(super) fn sync(scan: &mut Scan<'_>, remote: &Remote, key: &str) -> Result<()> {
    validate(remote)?;
    let client = Client {
        agent: ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout(Duration::from_secs(20))
            .build(),
        remote,
        key,
    };
    ensure!(
        client.call("users/me", None)?["id"] == remote.user,
        "conta incorreta"
    );
    ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
    // Uma única varredura ativa. Nenhuma transação fica aberta durante HTTP.
    let clear = "DROP TABLE IF EXISTS temp.sync_media;
                 DROP TABLE IF EXISTS temp.sync_links;
                 DROP TABLE IF EXISTS temp.sync_denied;
                 DROP TABLE IF EXISTS temp.sync_albums;";
    scan.state.db().execute_batch(clear)?;
    scan.state.db().execute_batch("
        CREATE TEMP TABLE sync_media(id INTEGER PRIMARY KEY,path TEXT UNIQUE,remote TEXT,meta TEXT);
        CREATE TEMP TABLE sync_links(album TEXT,photo INTEGER,PRIMARY KEY(album,photo));
        CREATE TEMP TABLE sync_denied(path TEXT PRIMARY KEY);
        CREATE TEMP TABLE sync_albums(remote TEXT PRIMARY KEY,origin TEXT,title TEXT,folded TEXT,description TEXT,cover TEXT);")?;
    let result = collect_and_publish(scan, remote, &client);
    scan.state.db().execute_batch(clear)?;
    result
}
fn collect_and_publish(scan: &mut Scan<'_>, remote: &Remote, client: &Client<'_>) -> Result<()> {
    client.pages(scan, None)?;
    let albums = client.call("albums", None)?;
    for a in albums.as_array().context("álbuns inválidos")? {
        ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
        let owned = if let Some(id) = a["ownerId"].as_str() {
            id == remote.user
        } else {
            a["albumUsers"].as_array().is_some_and(|users| {
                users
                    .iter()
                    .any(|v| v["role"] == "owner" && v["user"]["id"] == remote.user)
            })
        };
        if !owned {
            scan.p.skipped += 1;
            continue;
        }
        let title = a["albumName"].as_str().context("título ausente")?.trim();
        if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
            scan.p.skipped += 1;
            continue;
        }
        let id = a["id"].as_str().context("id ausente")?;
        let origin = format!("{}:{}:{}", remote.origin, remote.user, id);
        scan.state.db().execute(
            "INSERT INTO sync_albums VALUES(?,?,?,?,?,?)",
            params![
                id,
                origin,
                title,
                title.to_lowercase(),
                a["description"].as_str(),
                a["albumThumbnailAssetId"].as_str()
            ],
        )?;
        client.pages(scan, Some(id))?;
    }
    ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
    let db = scan.state.db();
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM sync_media WHERE path IN (SELECT path FROM sync_denied)",
        [],
    )?;
    tx.execute(
        "UPDATE photos SET visible=0,remote_id=NULL WHERE owner=? AND source=?
        AND id NOT IN (SELECT id FROM sync_media)",
        params![scan.src.owner, scan.key],
    )?;
    // Limite também os valores intermediários materializados pelo UPDATE FROM.
    let mut after = 0i64;
    let mut matched = 0;
    loop {
        ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
        let last: Option<i64> = tx.query_row(
            "SELECT max(id) FROM (SELECT id FROM sync_media WHERE id>? ORDER BY id LIMIT 64)",
            [after],
            |r| r.get(0),
        )?;
        let Some(last) = last else { break };
        matched += tx.execute(
            "UPDATE photos AS p SET remote_id=m.remote,visible=1,
            metadata=json_patch(p.metadata,m.meta),taken=coalesce(m.meta->>'taken',p.taken)
            FROM sync_media m WHERE m.id>? AND m.id<=? AND p.id=m.id",
            [after, last],
        )?;
        after = last;
    }
    scan.p.matched = matched;
    tx.execute("INSERT INTO albums(owner,title,folded,origin,description)
        SELECT ?,title,folded,origin,description FROM sync_albums WHERE true
        ON CONFLICT(owner,origin) DO UPDATE SET title=excluded.title,folded=excluded.folded,description=excluded.description",[scan.src.owner])?;
    tx.execute(
        "INSERT OR IGNORE INTO album_items(owner,album,photo)
        SELECT a.owner,a.id,m.id FROM sync_links l JOIN sync_media m ON m.id=l.photo
        JOIN sync_albums s ON s.remote=l.album JOIN albums a ON a.origin=s.origin AND a.owner=?",
        [scan.src.owner],
    )?;
    tx.execute(
        "UPDATE albums AS a SET cover=m.id FROM sync_albums s JOIN sync_links l ON s.remote=l.album
        JOIN sync_media m ON m.id=l.photo AND m.remote=s.cover
        WHERE a.origin=s.origin AND a.owner=?",
        [scan.src.owner],
    )?;
    ensure!(!scan.p.stop.load(Ordering::Relaxed), "cancelado");
    tx.commit()?;
    Ok(())
}
