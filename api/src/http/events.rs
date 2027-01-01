use std::{convert::Infallible, io, path::Path as FsPath, time::Duration};

use axum::{
    extract::{Path, Query, State},
    http::HeaderValue,
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
};
use futures_util::stream;
use notify::{Event as NotifyEvent, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Deserialize;
use tokio::sync::{broadcast, mpsc};

use crate::{
    AppState,
    auth::AuthSession,
    filesystem::{self, ResolvedDirectory},
    http::{error::ApiError, files::map_browse_error},
};

/// Query da assinatura de eventos.
#[derive(Debug, Deserialize)]
pub struct EventsQuery {
    pub path: Option<String>,
}

/// Assina mudanças do diretório via SSE.
///
/// Cada conexão tem um watcher não recursivo e um limite por sessão. O stream
/// termina quando o cliente cai, quando o watcher falha, quando a raiz some ou
/// quando a sessão é revogada; o logout derruba os streams da sessão na hora.
pub async fn stream(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<EventsQuery>,
    AuthSession(session): AuthSession,
) -> Result<Response, ApiError> {
    let config = state.files_matching(&session, Some(root.clone())).await?;
    let root_name = root.clone();
    let path = query.path.unwrap_or_default();
    let resolved = tokio::task::spawn_blocking(move || {
        filesystem::resolve_directory(&config, &root_name, &path)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "falha na tarefa de resolução do diretório");
        ApiError::internal()
    })?
    .map_err(map_browse_error)?;

    let session_id = session.id;
    let Some((slot, cancel)) = state.sse_slot(session_id) else {
        return Err(ApiError::too_many_streams());
    };

    let (event_tx, event_rx) = mpsc::channel(32);
    let (notify_tx, notify_rx) = mpsc::channel(64);

    let mut watcher = notify::recommended_watcher(move |event| {
        let _ = notify_tx.try_send(event);
    })
    .map_err(|error| {
        tracing::warn!(%error, "não foi possível iniciar o watcher de diretório");
        ApiError::internal()
    })?;

    watcher
        .watch(&resolved.canonical, RecursiveMode::NonRecursive)
        .map_err(|error| {
            tracing::warn!(%error, "não foi possível observar o diretório");
            ApiError::path_not_found()
        })?;

    let stream_state = state.clone();
    tokio::spawn(async move {
        let _slot = slot;
        run_stream(
            stream_state,
            (session_id, Some(session)),
            watcher,
            notify_rx,
            event_tx,
            resolved,
            cancel,
        )
        .await;
    });

    let stream = stream::unfold(event_rx, |mut receiver| async move {
        receiver.recv().await.map(|item| (item, receiver))
    });

    let mut response = Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response();
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));

    Ok(response)
}

async fn run_stream(
    state: AppState,
    (session_id, session): (i64, Option<crate::auth::Session>),
    _watcher: RecommendedWatcher,
    mut incoming: mpsc::Receiver<notify::Result<NotifyEvent>>,
    outgoing: mpsc::Sender<Result<Event, Infallible>>,
    resolved: ResolvedDirectory,
    mut cancel: broadcast::Receiver<()>,
) {
    let allowed = || async {
        let Some(s) = session.as_ref() else {
            return true;
        };
        state
            .files_matching(s, Some(resolved.root_name.clone()))
            .await
            .is_ok_and(|c| {
                c.roots
                    .iter()
                    .any(|r| r.name == resolved.root_name && r.path == resolved.root_path)
            })
    };
    let mut root_check = tokio::time::interval(Duration::from_secs(2));
    root_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = cancel.recv() => {
                send_session_ended(&outgoing).await;
                break;
            }
            event = incoming.recv() => {
                let Some(event) = event else {
                    break;
                };

                match event {
                    Ok(event) => {
                        let Some(kind) = change_kind(&event.kind) else {
                            continue;
                        };
                        let mut watched_removed = false;

                        for path in &event.paths {
                            if path == &resolved.canonical && matches!(event.kind, EventKind::Remove(_)) {
                                watched_removed = true;
                                continue;
                            }

                            if path != &resolved.canonical && !path.starts_with(&resolved.canonical) {
                                continue;
                            }

                            let Some(relative) = relative_path(&resolved.root_path, path) else {
                                continue;
                            };
                            if relative
                                .split('/')
                                .any(|part| part == crate::operations::RESERVED_TRASH_DIR)
                            {
                                continue;
                            }
                            let name = path
                                .file_name()
                                .map(|value| value.to_string_lossy().into_owned())
                                .unwrap_or_default();
                            let data = serde_json::json!({
                                "kind": kind,
                                "path": relative,
                                "name": name,
                            })
                            .to_string();

                            if !allowed().await || !state.session_is_active(session_id) {
                                send_session_ended(&outgoing).await;
                                return;
                            }

                            if outgoing
                                .send(Ok(Event::default().event("change").data(data)))
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }

                        if watched_removed {
                            send_root_removed(&outgoing, &resolved.root_name).await;
                            break;
                        }
                    }
                    Err(error) => {
                        let root_gone = matches!(
                            std::fs::metadata(&resolved.root_path),
                            Err(error) if error.kind() == io::ErrorKind::NotFound
                        );

                        if root_gone {
                            send_root_removed(&outgoing, &resolved.root_name).await;
                        } else {
                            tracing::warn!(%error, "erro no watcher de diretório");
                            let _ = outgoing
                                .send(Ok(Event::default().event("error").data("{}")))
                                .await;
                        }
                        break;
                    }
                }
            }
            _ = root_check.tick() => {
                if !allowed().await || !state.session_is_active(session_id) {
                    send_session_ended(&outgoing).await;
                    break;
                }

                match std::fs::metadata(&resolved.root_path) {
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        send_root_removed(&outgoing, &resolved.root_name).await;
                        break;
                    }
                    Err(_) => {}
                }
            }
            _ = outgoing.closed() => {
                break;
            }
        }
    }
}

async fn send_session_ended(outgoing: &mpsc::Sender<Result<Event, Infallible>>) {
    let _ = outgoing
        .send(Ok(Event::default().event("session_ended").data("{}")))
        .await;
}

async fn send_root_removed(outgoing: &mpsc::Sender<Result<Event, Infallible>>, root_name: &str) {
    let data = serde_json::json!({ "root": root_name }).to_string();
    let _ = outgoing
        .send(Ok(Event::default().event("root_removed").data(data)))
        .await;
}

fn change_kind(kind: &EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("create"),
        EventKind::Modify(_) => Some("modify"),
        EventKind::Remove(_) => Some("remove"),
        _ => None,
    }
}

fn relative_path(root: &FsPath, path: &FsPath) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;

    Some(
        relative
            .components()
            .map(|component| component.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        AppState, auth,
        config::{Config, RootConfig},
        db,
        filesystem::resolve_directory,
    };
    use std::{fs, time::Duration};
    use tempfile::tempdir;

    #[tokio::test]
    async fn closes_the_stream_when_the_root_is_removed() {
        let root = tempdir().expect("raiz");
        let canonical = fs::canonicalize(root.path()).expect("raiz canônica");
        let config = Config {
            roots: vec![RootConfig {
                name: "dados".to_string(),
                path: canonical.clone(),
                read_only: false,
                cross_mounts: false,
            }],
            ..Config::default()
        };
        let state = AppState::new(config, db::open_in_memory().expect("banco"));
        let resolved = resolve_directory(&state.config, "dados", "").expect("diretório resolvido");
        {
            let connection = state.db();
            connection
                .execute(
                    "INSERT INTO users (id, username, password_hash, role, created_at)
                     VALUES (1, 'teste', 'hash', 'admin', 0)",
                    [],
                )
                .expect("usuário");
            connection
                .execute(
                    "INSERT INTO sessions (id, token_hash, csrf_hash, user_id, created_at, expires_at)
                     VALUES (1, 'token', 'csrf', 1, 0, ?1)",
                    [auth::now_seconds() + 3600],
                )
                .expect("sessão");
        }

        let (notify_tx, notify_rx) = mpsc::channel(8);
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = notify_tx.try_send(event);
        })
        .expect("watcher");
        watcher
            .watch(&canonical, RecursiveMode::NonRecursive)
            .expect("observa raiz");

        let (event_tx, mut event_rx) = mpsc::channel(8);
        let (_cancel_tx, cancel_rx) = broadcast::channel(1);
        let task = tokio::spawn(run_stream(
            state,
            (1, None),
            watcher,
            notify_rx,
            event_tx,
            resolved,
            cancel_rx,
        ));

        fs::remove_dir_all(root.path()).expect("remove raiz");

        let closed = tokio::time::timeout(Duration::from_secs(5), async {
            while event_rx.recv().await.is_some() {}
        })
        .await;

        assert!(
            closed.is_ok(),
            "o stream deveria fechar após remover a raiz"
        );
        assert!(task.await.is_ok());
    }
}
