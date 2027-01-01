//! Cada concessão é uma raiz virtual. O nome opaco também separa uploads,
//! lixeira e caches entre contas e entre concessões sucessivas.
use crate::{
    AppState,
    auth::{self, AuthSession, Session},
    catalog,
    config::{Config, RootConfig},
    filesystem,
    http::error::ApiError,
    operations::MountTable,
};
use axum::{
    Json,
    extract::{Path, State},
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::os::unix::fs::MetadataExt;

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Folder {
    root: String,
    path: String,
}

pub(super) struct Grant {
    folder: Folder,
    name: String,
    base: String,
    identity: String,
}

fn load(db: &Connection, id: i64, name: Option<&str>) -> rusqlite::Result<Vec<Grant>> {
    db.prepare(
        "SELECT root,path,name,base,identity FROM file_grants WHERE user_id=?1 AND (?2 IS NULL OR name=?2) ORDER BY root,path",
    )?
    .query_map(params![id,name], |r| {
        Ok(Grant {
            folder: Folder {
                root: r.get(0)?,
                path: r.get(1)?,
            },
            name: r.get(2)?,
            base: r.get(3)?,
            identity: r.get(4)?,
        })
    })?
    .collect()
}

fn separate(
    mounts: &MountTable,
    folder: &std::path::Path,
    private: &std::path::Path,
) -> Option<bool> {
    let private = private.canonicalize().ok()?;
    let (a, x) = mounts.volume_path(folder)?;
    let (b, y) = mounts.volume_path(&private)?;
    if a == b && (x.starts_with(&y) || y.starts_with(&x)) {
        return Some(false);
    }
    for (path, other) in [(folder, private.as_path()), (private.as_path(), folder)] {
        let target = other.metadata().ok()?;
        for ancestor in path.ancestors() {
            let m = ancestor.metadata().ok()?;
            if m.dev() == target.dev() && m.ino() == target.ino() {
                return Some(false);
            }
        }
    }
    Some(true)
}

fn resolve(c: &Config, f: &Folder, mounts: &MountTable) -> Option<(RootConfig, String, String)> {
    let parent = c.roots.iter().find(|r| r.name == f.root)?;
    let d = filesystem::resolve_directory(c, &f.root, &f.path).ok()?;
    if d.canonical_relative != f.path
        || d.canonical != parent.path.join(&f.path)
        || f.path
            .split('/')
            .any(|s| s == crate::operations::RESERVED_TRASH_DIR)
        || catalog::overlaps(c, &d.canonical)
        || d.canonical.starts_with(&c.data_dir)
        || c.data_dir.starts_with(&d.canonical)
        || !mounts.isolated(&parent.path, &d.canonical)
    {
        return None;
    }
    for private in std::iter::once(&c.data_dir)
        .chain(c.photo_root.iter())
        .chain(c.photo_sources.iter().map(|s| &s.path))
    {
        if !separate(mounts, &d.canonical, private)? {
            return None;
        }
    }
    let a = parent.path.metadata().ok()?;
    let b = d.canonical.metadata().ok()?;
    let identity = format!("{}:{}:{}:{}", a.dev(), a.ino(), b.dev(), b.ino());
    let mut root = parent.clone();
    root.path = d.canonical;
    root.cross_mounts = false;
    Some((root, parent.path.to_str()?.to_owned(), identity))
}

impl AppState {
    pub(crate) async fn files_for(&self, s: &Session) -> Result<Config, ApiError> {
        self.files_matching(s, None).await
    }
    pub(crate) async fn files_matching(
        &self,
        s: &Session,
        name: Option<String>,
    ) -> Result<Config, ApiError> {
        if s.role == "admin" {
            return Ok(self.runtime_config());
        }
        let state = self.clone();
        let id = s.user_id;
        tokio::task::spawn_blocking(move || state.common_files(id, name.as_deref()))
            .await
            .map_err(|_| ApiError::internal())
    }
    fn common_files(&self, id: i64, name: Option<&str>) -> Config {
        let mut c = self.runtime_config();
        let grants = load(&self.db(), id, name).unwrap_or_else(|e| {
            tracing::error!(%e,"falha ao ler permissões");
            vec![]
        });
        if grants.is_empty() {
            c.roots.clear();
            return c;
        }
        let mounts = MountTable::load();
        c.roots = grants
            .into_iter()
            .filter_map(|g| {
                let (mut root, base, identity) = resolve(&c, &g.folder, &mounts)?;
                if g.base != base || g.identity != identity {
                    return None;
                }
                root.name = g.name;
                Some(root)
            })
            .collect();
        c
    }
}

pub async fn get(
    State(state): State<AppState>,
    AuthSession(s): AuthSession,
    Path(id): Path<i64>,
) -> Result<Json<Vec<Folder>>, ApiError> {
    auth::require_admin(&s)?;
    Ok(Json(
        load(&state.db(), id, None)
            .map_err(ApiError::database)?
            .into_iter()
            .map(|g| g.folder)
            .collect(),
    ))
}

pub async fn update(
    State(state): State<AppState>,
    AuthSession(s): AuthSession,
    Path(id): Path<i64>,
    Json(folders): Json<Vec<Folder>>,
) -> Result<Json<Vec<Folder>>, ApiError> {
    auth::require_admin(&s)?;
    tokio::task::spawn_blocking(move || {
        let selected = validate(&state.runtime_config(), &folders)?;
        let mut db = state.db();
        let tx = db.transaction().map_err(ApiError::database)?;
        let target = auth::find_user_by_id(&tx, id)
            .map_err(ApiError::database)?
            .ok_or_else(ApiError::not_found)?;
        if target.role != "user" || id == s.user_id {
            return Err(ApiError::bad_request("Selecione uma conta comum"));
        }
        save(&tx, id, &selected)?;
        tx.commit().map_err(ApiError::database)?;
        Ok(Json(folders))
    })
    .await
    .map_err(|_| ApiError::internal())?
}

pub(super) fn validate(c: &Config, folders: &[Folder]) -> Result<Vec<Grant>, ApiError> {
    if folders.len() > 64 {
        return Err(ApiError::bad_request("Máximo de 64 pastas"));
    }
    if folders.is_empty() {
        return Ok(vec![]);
    }
    let mounts = MountTable::load();
    let mut paths: Vec<std::path::PathBuf> = Vec::new();
    let mut selected = Vec::new();
    for f in folders {
        let (root, base, identity) = resolve(c, f, &mounts)
            .ok_or_else(|| ApiError::bad_request("Pasta indisponível ou insegura"))?;
        if paths
            .iter()
            .any(|p| p.starts_with(&root.path) || root.path.starts_with(p))
        {
            return Err(ApiError::bad_request("Pastas duplicadas ou sobrepostas"));
        }
        paths.push(root.path);
        let label = if f.path.is_empty() {
            &f.root
        } else {
            f.path.rsplit('/').next().unwrap_or_default()
        };
        let name = format!(
            "{}-{}",
            label.chars().take(47).collect::<String>(),
            &auth::random_token()[..16]
        );
        selected.push(Grant {
            folder: f.clone(),
            base,
            identity,
            name,
        });
    }
    Ok(selected)
}

pub(super) fn save(tx: &Connection, id: i64, selected: &[Grant]) -> Result<(), ApiError> {
    let old = load(tx, id, None).map_err(ApiError::database)?;
    tx.execute("DELETE FROM file_grants WHERE user_id=?", [id])
        .map_err(ApiError::database)?;
    for g in selected {
        let name = &old
            .iter()
            .find(|o| o.folder == g.folder && o.base == g.base && o.identity == g.identity)
            .unwrap_or(g)
            .name;
        let inserted = tx
            .execute(
                "INSERT INTO file_grants(user_id,root,path,name,base,identity)
            SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM app_roots WHERE name=? AND path=?)",
                params![
                    id,
                    g.folder.root,
                    g.folder.path,
                    name,
                    g.base,
                    g.identity,
                    g.folder.root,
                    g.base
                ],
            )
            .map_err(ApiError::database)?;
        if inserted != 1 {
            return Err(ApiError::conflict("Raiz alterada"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bind_subtree_intersects_even_when_common_ancestor_is_hidden() {
        let tmp = tempfile::tempdir().unwrap();
        let private = tmp.path().join("private");
        let visible = tmp.path().join("visible");
        std::fs::create_dir(&private).unwrap();
        std::fs::create_dir(&visible).unwrap();
        for (root, expected) in [
            ("/photos", false),
            ("/photos/child", false),
            ("/", false),
            ("/photos2", true),
        ] {
            let mounts = MountTable::parse(&format!(
                "1 0 8:1 /photos {} rw\n2 0 8:1 {} {} rw",
                private.display(),
                root,
                visible.display()
            ));
            assert_eq!(separate(&mounts, &visible, &private), Some(expected));
        }
    }
}
