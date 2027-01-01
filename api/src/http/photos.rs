use crate::{AppState, auth::AuthSession, http::error::ApiError};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{StatusCode, header},
};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct NewAlbum {
    title: String,
}

pub async fn create(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Json(body): Json<NewAlbum>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let title = body.title.trim();
    if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
        return Err(ApiError::bad_request("Título inválido"));
    }
    let db = state.db();
    let id = db
        .query_row(
            "INSERT INTO albums(owner,title,folded) VALUES(?,?,?) RETURNING id",
            params![user.user_id, title, title.to_lowercase()],
            |r| r.get::<_, i64>(0),
        )
        .map_err(ApiError::database)?;
    Ok((StatusCode::CREATED, Json(json!({"id":id}))))
}

fn access(
    db: &Connection,
    owner: i64,
    album: i64,
    reader: i64,
    grant: bool,
) -> Result<StatusCode, ApiError> {
    let tx = db.unchecked_transaction().map_err(ApiError::database)?;
    let allowed = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM albums a JOIN users u ON u.id=?
         WHERE a.id=? AND a.owner=?)",
            params![reader, album, owner],
            |r| r.get::<_, bool>(0),
        )
        .map_err(ApiError::database)?;
    if reader == owner || !allowed {
        return Err(ApiError::not_found());
    }
    tx.execute(
        if grant {
            "INSERT INTO album_readers(album,reader) VALUES(?,?) ON CONFLICT DO NOTHING"
        } else {
            "DELETE FROM album_readers WHERE album=? AND reader=?"
        },
        [album, reader],
    )
    .map_err(ApiError::database)?;
    tx.commit().map_err(ApiError::database)?;
    if !grant {
        crate::thumbnails::invalidate_catalog();
    }
    Ok(StatusCode::NO_CONTENT)
}

pub async fn grant(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path((album, reader)): Path<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    access(&state.db(), user.user_id, album, reader, true)
}
pub async fn revoke(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path((album, reader)): Path<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    access(&state.db(), user.user_id, album, reader, false)
}

fn link(db: &Connection, owner: i64, album: i64, ids: &[i64]) -> Result<StatusCode, ApiError> {
    if ids.is_empty() || ids.len() > 500 {
        return Err(ApiError::bad_request("Selecione de 1 a 500 itens"));
    }
    let tx = db.unchecked_transaction().map_err(ApiError::database)?;
    let batch = json!(ids).to_string();
    let count = tx.execute("INSERT INTO album_items(owner,album,photo)
SELECT a.owner,a.id,p.id FROM albums a JOIN photos p ON p.owner=a.owner JOIN json_each(?) j ON p.id=j.value WHERE a.id=? AND a.owner=? AND p.visible=1
ON CONFLICT(album,photo) DO UPDATE SET owner=excluded.owner",params![batch,album,owner]).map_err(ApiError::database)?;
    if count != ids.len() {
        return Err(ApiError::not_found());
    }
    tx.commit().map_err(ApiError::database)?;
    Ok(StatusCode::NO_CONTENT)
}
pub async fn add(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path(album): Path<i64>,
    Json(ids): Json<Vec<i64>>,
) -> Result<StatusCode, ApiError> {
    link(&state.db(), user.user_id, album, &ids)
}

type Page = ([(header::HeaderName, &'static str); 1], Json<Vec<Value>>);
fn private(rows: Vec<Value>) -> Page {
    ([(header::CACHE_CONTROL, "private, no-store")], Json(rows))
}
#[derive(Deserialize, Default)]
pub struct Filter {
    q: Option<String>,
    scope: Option<String>,
    title: Option<String>,
    after: Option<i64>,
    #[serde(default)]
    desc: bool,
}

fn albums(db: &Connection, user: i64, f: Filter) -> rusqlite::Result<Vec<Value>> {
    let (cmp, order) = if f.desc { ("<", "DESC") } else { (">", "ASC") };
    let mut stmt = db.prepare(&format!("WITH page AS MATERIALIZED (
        SELECT a.* FROM album_access v JOIN albums a ON a.id=v.album
        WHERE v.viewer=?1 AND (?2='all' OR (?2='mine' AND a.owner=?1) OR (?2='shared' AND a.owner<>?1))
        AND instr(a.folded,?3)>0 AND (?4 IS NULL OR (a.folded,a.id) {cmp} (?4,?5))
        ORDER BY a.folded {order},a.id {order} LIMIT 50)
        SELECT a.id,a.title,a.owner,u.username,
        (SELECT count(*) FROM album_items i JOIN photos p ON p.id=i.photo WHERE i.album=a.id AND p.visible=1),
        coalesce((SELECT i.photo FROM album_items i JOIN photos p ON p.id=i.photo WHERE i.album=a.id AND i.photo=a.cover AND p.visible=1),(SELECT i.photo FROM album_items i JOIN photos p ON p.id=i.photo WHERE i.album=a.id AND p.visible=1 ORDER BY i.photo DESC LIMIT 1)),
        a.description,CASE WHEN a.owner=?1 THEN (SELECT json_group_array(reader) FROM album_readers WHERE album=a.id) ELSE '[]' END
        FROM page a JOIN users u ON u.id=a.owner ORDER BY a.folded {order},a.id {order}"))?;
    let scope = f.scope.as_deref().unwrap_or("all");
    stmt.query_map(
        params![
            user,
            scope,
            f.q.unwrap_or_default().to_lowercase(),
            f.title.map(|v| v.to_lowercase()),
            f.after
        ],
        |r| {
            Ok(json!({
                "id": r.get::<_,i64>(0)?,
                "title": r.get::<_,String>(1)?,
                "mine": r.get::<_,i64>(2)? == user,
                "owner": r.get::<_,String>(3)?,
                "count": r.get::<_,i64>(4)?,
                "readers":serde_json::from_str::<Vec<i64>>(&r.get::<_,String>(7)?).unwrap_or_default(),
                "description":r.get::<_,Option<String>>(6)?,
                "cover": r.get::<_,Option<i64>>(5)?
            }))
        },
    )?
    .collect()
}
pub async fn list(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Query(f): Query<Filter>,
) -> Result<Page, ApiError> {
    if !matches!(f.scope.as_deref(), None | Some("all" | "mine" | "shared"))
        || f.title.is_some() != f.after.is_some()
        || f.after.is_some_and(|id| id <= 0)
        || f.title
            .as_ref()
            .is_some_and(|t| t.trim().is_empty() || t.len() > 256)
    {
        return Err(ApiError::bad_request("Filtro ou cursor inválido"));
    }
    albums(&state.db(), user.user_id, f)
        .map(private)
        .map_err(ApiError::database)
}

fn contents(
    db: &Connection,
    user: i64,
    album: i64,
    after: Option<i64>,
) -> rusqlite::Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT p.id,p.taken,p.video,CASE WHEN p.owner=v.viewer THEN p.archived END,CASE WHEN p.owner=v.viewer THEN h.digest END FROM album_access v JOIN album_items i ON i.album=v.album JOIN photos p ON p.id=i.photo LEFT JOIN photo_hash h ON h.photo=p.id WHERE v.viewer=? AND v.album=? AND p.visible=1 AND i.photo<? ORDER BY i.photo DESC LIMIT 100")?;
    stmt.query_map([user, album, after.unwrap_or(i64::MAX)], |r| {
        let mut item=json!({"id":r.get::<_,i64>(0)?,"taken":r.get::<_,String>(1)?,"video":r.get::<_,bool>(2)?});
        if let Some(archived)=r.get::<_,Option<bool>>(3)? {item["archived"]=json!(archived);}
        if let Some(hash)=r.get::<_,Option<String>>(4)? {item["digest"]=json!(hash);}
        Ok(item)
    })?
    .collect()
}
pub async fn items(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path(album): Path<i64>,
    Query(f): Query<Filter>,
) -> Result<Page, ApiError> {
    contents(&state.db(), user.user_id, album, f.after)
        .map(private)
        .map_err(ApiError::database)
}

#[derive(Deserialize, Default)]
pub struct Timeline {
    #[serde(default)]
    include_archived: bool,
    taken: Option<String>,
    after: Option<i64>,
}

fn timeline(db: &Connection, user: i64, cursor: Timeline) -> rusqlite::Result<Vec<Value>> {
    let filter = if cursor.include_archived {
        ""
    } else {
        "AND archived=0"
    };
    let mut stmt = db.prepare(&format!(
        "SELECT page.id,page.taken,page.video,h.digest,page.archived FROM (
           SELECT id,taken,video,archived FROM photos WHERE owner=?1 AND visible=1 {filter} AND taken=?2 AND id<?3
           UNION ALL
           SELECT id,taken,video,archived FROM photos WHERE owner=?1 AND visible=1 {filter} AND taken<?2
           ORDER BY taken DESC,id DESC LIMIT 100
         ) page LEFT JOIN photo_hash h ON h.photo=page.id
         ORDER BY page.taken DESC,page.id DESC"
    ))?;
    let taken = cursor.taken.as_deref().unwrap_or("\u{10ffff}");
    stmt.query_map(
        params![user, taken, cursor.after.unwrap_or(i64::MAX)],
        |r| {
            let mut photo = json!({
                "id": r.get::<_, i64>(0)?,
                "taken": r.get::<_, String>(1)?,
                "video": r.get::<_, bool>(2)?, "archived":r.get::<_,bool>(4)?
            });
            if let Some(digest) = r.get::<_, Option<String>>(3)? {
                photo["digest"] = Value::String(digest);
            }
            Ok(photo)
        },
    )?
    .collect()
}

pub async fn photos(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Query(cursor): Query<Timeline>,
) -> Result<Page, ApiError> {
    if cursor.taken.is_some() != cursor.after.is_some()
        || cursor.after.is_some_and(|id| id <= 0)
        || cursor
            .taken
            .as_ref()
            .is_some_and(|t| chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%dT%H:%M:%S").is_err())
    {
        return Err(ApiError::bad_request("Cursor inválido"));
    }
    timeline(&state.db(), user.user_id, cursor)
        .map(private)
        .map_err(ApiError::database)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Archive {
    archived: bool,
}
pub async fn archive(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path(id): Path<i64>,
    Json(change): Json<Archive>,
) -> Result<StatusCode, ApiError> {
    let changed = state
        .db()
        .execute(
            "UPDATE photos SET archived=? WHERE id=? AND owner=? AND visible=1",
            params![change.archived, id, user.user_id],
        )
        .map_err(ApiError::database)?;
    if changed == 0 {
        return Err(ApiError::not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct Selection {
    #[serde(default)]
    include_archived: bool,
    days: Vec<String>,
    ids: Vec<i64>,
    except: Vec<i64>,
}

fn select_days(
    db: &Connection,
    user: i64,
    album: i64,
    selection: Selection,
) -> Result<StatusCode, ApiError> {
    if selection.days.len() > 366
        || selection.ids.len() + selection.except.len() > 500
        || selection
            .days
            .iter()
            .any(|d| d.len() != 10 || chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_err())
    {
        return Err(ApiError::bad_request("Seleção inválida"));
    }
    let tx = db.unchecked_transaction().map_err(ApiError::database)?;
    if !tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM albums WHERE id=? AND owner=?)",
            [album, user],
            |r| r.get::<_, bool>(0),
        )
        .map_err(ApiError::database)?
    {
        return Err(ApiError::not_found());
    }
    let except = json!(selection.except).to_string();
    tx.execute(
        "INSERT OR IGNORE INTO album_items(owner,album,photo)
        SELECT p.owner,?1,p.id FROM json_each(?3) d CROSS JOIN photos p
        WHERE p.owner=?2 AND p.visible=1 AND p.taken>=d.value AND p.taken<d.value||'Z'
        AND (?5 OR p.archived=0) AND p.id NOT IN (SELECT value FROM json_each(?4))",
        params![
            album,
            user,
            json!(selection.days).to_string(),
            except,
            selection.include_archived
        ],
    )
    .map_err(ApiError::database)?;
    tx.execute("INSERT OR IGNORE INTO album_items(owner,album,photo)
        SELECT owner,?,id FROM photos WHERE owner=? AND visible=1 AND id IN (SELECT value FROM json_each(?)) AND (? OR archived=0)",params![album,user,json!(selection.ids).to_string(),selection.include_archived]).map_err(ApiError::database)?;
    tx.commit().map_err(ApiError::database)?;
    Ok(StatusCode::NO_CONTENT)
}
pub async fn days(
    State(state): State<AppState>,
    AuthSession(user): AuthSession,
    Path(album): Path<i64>,
    Json(selection): Json<Selection>,
) -> Result<StatusCode, ApiError> {
    select_days(&state.db(), user.user_id, album, selection)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn day_includes_every_page_without_copying_ids_to_client() -> rusqlite::Result<()> {
        let db = crate::db::open_in_memory()?;
        db.execute_batch(
            "INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'owner','x',0);
          INSERT INTO albums(owner,title) VALUES(1,'Dia');
          WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1202)
          INSERT INTO photos(owner,source,path,taken,visible)
          SELECT 1,'a',i||'.jpg','2026-02-03T18:23:02',i<>1202 FROM seq;",
        )?;
        let rows = timeline(&db, 1, Timeline::default())?;
        assert_eq!(rows.len(), 100);
        let next = timeline(
            &db,
            1,
            Timeline {
                include_archived: false,
                taken: Some("2026-02-03T18:23:02".into()),
                after: rows[99]["id"].as_i64(),
            },
        )?;
        assert_eq!(next[0]["id"], 1101);
        for _ in 0..2 {
            select_days(
                &db,
                1,
                1,
                Selection {
                    include_archived: false,
                    days: vec!["2026-02-03".into()],
                    except: vec![1],
                    ids: vec![],
                },
            )
            .unwrap();
        }
        assert_eq!(albums(&db, 1, Filter::default())?[0]["count"], 1200);
        db.execute_batch(
            "UPDATE photos SET archived=1,video=1 WHERE id>3;
        UPDATE photos SET taken='2026-02-02T00:00:00' WHERE id=1;
        INSERT INTO albums(owner,title) VALUES(1,'Padrão'),(1,'Todos');",
        )?;
        let start = std::time::Instant::now();
        for _ in 0..100 {
            let rows = timeline(&db, 1, Timeline::default())?;
            assert_eq!(
                rows.iter()
                    .map(|p| p["id"].as_i64().unwrap())
                    .collect::<Vec<_>>(),
                [3, 2, 1]
            );
        }
        println!(
            "100 páginas esparsas, 1198 arquivados: {:?}",
            start.elapsed()
        );
        let first = timeline(
            &db,
            1,
            Timeline {
                include_archived: true,
                ..Default::default()
            },
        )?;
        assert_eq!(first.len(), 100);
        assert_eq!(first[0]["archived"], true);
        assert_eq!(first[0]["video"], true);
        let second = timeline(
            &db,
            1,
            Timeline {
                include_archived: true,
                taken: Some("2026-02-03T18:23:02".into()),
                after: first[99]["id"].as_i64(),
            },
        )?;
        assert_eq!(second[0]["id"], 1101);
        for (album, include_archived, count) in [(2, false, 2), (3, true, 1200)] {
            select_days(
                &db,
                1,
                album,
                Selection {
                    include_archived,
                    days: vec!["2026-02-03".into()],
                    ids: vec![100],
                    except: vec![],
                },
            )
            .unwrap();
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM album_items WHERE album=?",
                    [album],
                    |r| r.get::<_, i64>(0)
                )?,
                count
            );
        }
        Ok(())
    }
    #[test]
    fn local_grants_survive_restart_and_revoke_independently() -> rusqlite::Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = crate::db::open(&path)?;
        db.execute_batch("INSERT INTO users(id,username,password_hash,created_at) VALUES(1,'one','x',0),(2,'two','x',0);
INSERT INTO albums(owner,title) VALUES(1,'A'),(1,'B'),(2,'C');
INSERT INTO photos(owner,source,path,taken,visible) VALUES(1,'a','x','2026',1),(2,'b','x','2026',1),(1,'a','y','2025',0),(1,'a','z','2024',1);")?;
        assert!(link(&db, 1, 1, &[1, 2]).is_err());
        assert!(link(&db, 1, 1, &[1, 3]).is_err());
        assert!(contents(&db, 1, 1, None)?.is_empty());
        assert_eq!(timeline(&db, 1, Timeline::default())?.len(), 2);
        assert_eq!(timeline(&db, 2, Timeline::default())?.len(), 1);
        let next = timeline(
            &db,
            1,
            Timeline {
                include_archived: false,
                taken: Some("2026".into()),
                after: Some(1),
            },
        )?;
        assert_eq!(
            next,
            vec![json!({"id":4,"taken":"2024","video":false,"archived":false})]
        );
        for album in [1, 2] {
            for _ in 0..2 {
                link(&db, 1, album, &[1]).unwrap();
            }
            assert!(contents(&db, 2, album, None)?.is_empty());
            assert!(access(&db, 2, album, 1, true).is_err());
            access(&db, 1, album, 2, true).unwrap();
            assert!(link(&db, 2, album, &[2]).is_err());
        }
        db.execute("UPDATE photos SET archived=1 WHERE id=1", [])?;
        drop(db);
        let db = crate::db::open(&path)?;
        assert_eq!(contents(&db, 1, 1, None)?[0]["archived"], true);
        assert!(contents(&db, 2, 1, None)?[0].get("archived").is_none());
        assert_eq!(timeline(&db, 1, Timeline::default())?.len(), 1);
        let shared = || {
            albums(
                &db,
                2,
                Filter {
                    scope: Some("shared".into()),
                    ..Default::default()
                },
            )
        };
        let rows = shared()?;
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["count"], 1);
        assert_eq!(rows[0]["cover"], 1);
        access(&db, 1, 1, 2, false).unwrap();
        assert!(contents(&db, 2, 1, None)?.is_empty());
        assert_eq!(contents(&db, 2, 2, None)?.len(), 1);
        db.execute("UPDATE photos SET visible=0 WHERE id=1", [])?;
        assert_eq!(shared()?[0]["count"], 0);
        assert!(shared()?[0]["cover"].is_null());
        access(&db, 1, 2, 2, false).unwrap();
        assert!(shared()?.is_empty());
        Ok(())
    }
}
