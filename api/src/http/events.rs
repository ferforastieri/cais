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
use tokio::sync::mpsc;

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
/// termina quando o cliente cai, quando o watcher falha ou quando a raiz some.
pub async fn stream(
    State(state): State<AppState>,
    Path(root): Path<String>,
    Query(query): Query<EventsQuery>,
    AuthSession(session): AuthSession,
) -> Result<Response, ApiError> {
    let resolved = filesystem::resolve_directory(
        &state.config,
        &root,
        query.path.as_deref().unwrap_or_default(),
    )
    .map_err(map_browse_error)?;

    let slot = state
        .sse_slot(session.id)
        .ok_or_else(ApiError::too_many_streams)?;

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

    tokio::spawn(async move {
        let _slot = slot;
        run_stream(watcher, notify_rx, event_tx, resolved).await;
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
    _watcher: RecommendedWatcher,
    mut incoming: mpsc::Receiver<notify::Result<NotifyEvent>>,
    outgoing: mpsc::Sender<Result<Event, Infallible>>,
    resolved: ResolvedDirectory,
) {
    let mut root_check = tokio::time::interval(Duration::from_secs(2));
    root_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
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
                            }

                            if path != &resolved.canonical && !path.starts_with(&resolved.canonical) {
                                continue;
                            }

                            let Some(relative) = relative_path(&resolved.root_path, path) else {
                                continue;
                            };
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

                            if outgoing
                                .send(Ok(Event::default().event("change").data(data)))
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }

                        if watched_removed {
                            break;
                        }
                    }
                    Err(error) => {
                        tracing::warn!(%error, "erro no watcher de diretório");
                        let _ = outgoing
                            .send(Ok(Event::default().event("error").data("{}")))
                            .await;
                        break;
                    }
                }
            }
            _ = root_check.tick() => {
                match std::fs::metadata(&resolved.root_path) {
                    Ok(_) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        let data = serde_json::json!({ "root": resolved.root_name }).to_string();
                        let _ = outgoing
                            .send(Ok(Event::default().event("root_removed").data(data)))
                            .await;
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
        config::{Config, RootConfig},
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
            }],
            ..Config::default()
        };
        let resolved = resolve_directory(&config, "dados", "").expect("diretório resolvido");

        let (notify_tx, notify_rx) = mpsc::channel(8);
        let mut watcher = notify::recommended_watcher(move |event| {
            let _ = notify_tx.try_send(event);
        })
        .expect("watcher");
        watcher
            .watch(&canonical, RecursiveMode::NonRecursive)
            .expect("observa raiz");

        let (event_tx, mut event_rx) = mpsc::channel(8);
        let task = tokio::spawn(run_stream(watcher, notify_rx, event_tx, resolved));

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
