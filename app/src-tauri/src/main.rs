#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod update_artifact;
mod windows_update;

use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use tauri::{
    State, WebviewUrl, WebviewWindowBuilder,
    ipc::{InvokeBody, Request, Response},
};
use tempfile::NamedTempFile;

const MAX_CHUNK: usize = 4 * 1024 * 1024;

#[derive(serde::Serialize)]
struct Entry {
    name: String,
    path: String,
    directory: bool,
    size: u64,
    modified_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    free: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u64>,
}

#[derive(Default)]
struct Downloads(Mutex<HashMap<String, (PathBuf, NamedTempFile)>>);

#[derive(Default)]
struct DownloadFolders(Mutex<HashMap<String, (PathBuf, NamedTempFile)>>);

fn io_error(error: std::io::Error) -> String {
    error.to_string()
}

fn local_path(raw: &str) -> Result<PathBuf, String> {
    use std::path::{Component, Prefix};
    let path = PathBuf::from(raw);
    if !path.has_root()
        || !matches!(path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir)
                || matches!(component, Component::Normal(part) if part.to_string_lossy().contains(':')))
    {
        return Err("Escolha um caminho em uma unidade local.".into());
    }
    Ok(path)
}

#[tauri::command]
async fn list_local(path: Option<String>) -> Result<Vec<Entry>, String> {
    let Some(path) = path else {
        let drives = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
        return Ok((0..26)
            .filter(|index| drives & (1 << index) != 0)
            .filter_map(|index| {
                use windows_sys::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW};
                let name = format!("{}:", char::from(b'A' + index));
                let path = format!("{name}\\");
                let wide: Vec<u16> = path.encode_utf16().chain([0]).collect();
                // Removable, fixed, optical and RAM disks are local.
                if !matches!(unsafe { GetDriveTypeW(wide.as_ptr()) }, 2 | 3 | 5 | 6) {
                    return None;
                }
                let (mut free, mut total) = (0, 0);
                let accessible = unsafe {
                    GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, std::ptr::null_mut())
                };
                (accessible != 0 && total > 0).then_some(Entry {
                    name,
                    path,
                    directory: true,
                    size: 0,
                    modified_ms: None,
                    free: Some(free),
                    total: Some(total),
                })
            })
            .collect());
    };
    let mut entries = Vec::new();
    for child in fs::read_dir(local_path(&path)?).map_err(io_error)? {
        let child = child.map_err(io_error)?;
        let Ok(metadata) = child.metadata() else {
            continue;
        };
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & REPARSE_POINT != 0 {
            continue;
        }
        let path = child.path();
        let Some(path) = path.to_str() else { continue };
        entries.push(Entry {
            name: child.file_name().to_string_lossy().into_owned(),
            path: path.into(),
            directory: metadata.is_dir(),
            size: metadata.len(),
            modified_ms: metadata.modified().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64),
            free: None,
            total: None,
        });
    }
    Ok(entries)
}

#[tauri::command]
async fn read_local(path: String, offset: u64, length: usize) -> Result<Response, String> {
    if length > MAX_CHUNK {
        return Err("Bloco maior que o limite.".into());
    }
    let mut file = File::open(local_path(&path)?).map_err(io_error)?;
    if !file.metadata().map_err(io_error)?.is_file() {
        return Err("O caminho não é um arquivo.".into());
    }
    file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
    let mut bytes = vec![0; length];
    file.read_exact(&mut bytes).map_err(io_error)?;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn choose_destination(
    name: String,
    downloads: State<'_, Downloads>,
) -> Result<Option<String>, String> {
    let name = Path::new(&name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("arquivo");
    let Some(path) = rfd::AsyncFileDialog::new()
        .set_file_name(name)
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let path = local_path(path.path().to_str().ok_or("Caminho inválido.")?)?;
    reserve_destination(path, &downloads).map(Some)
}

fn reserve_destination(path: PathBuf, downloads: &Downloads) -> Result<String, String> {
    if path.exists() {
        return Err("Já existe um arquivo com esse nome. Escolha outro destino.".into());
    }
    let temporary =
        NamedTempFile::new_in(path.parent().ok_or("Pasta inválida.")?).map_err(io_error)?;
    let ticket = temporary
        .path()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    downloads
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .insert(ticket.clone(), (path, temporary));
    Ok(ticket)
}

#[tauri::command]
async fn choose_backup_folder() -> Result<Option<String>,String> {
    let Some(folder)=rfd::AsyncFileDialog::new().pick_folder().await else{return Ok(None)};
    let path=folder.path().to_str().ok_or("Pasta inválida.")?;
    local_path(path)?;
    Ok(Some(path.into()))
}

#[tauri::command]
async fn choose_download_folder(
    folders: State<'_, DownloadFolders>,
) -> Result<Option<String>, String> {
    let Some(folder) = rfd::AsyncFileDialog::new().pick_folder().await else {
        return Ok(None);
    };
    let path = local_path(folder.path().to_str().ok_or("Pasta inválida.")?)?;
    let handle = NamedTempFile::new().map_err(io_error)?;
    let ticket = handle
        .path()
        .file_name()
        .ok_or("Destino inválido.")?
        .to_string_lossy()
        .into_owned();
    folders
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .insert(ticket.clone(), (path, handle));
    Ok(Some(ticket))
}

#[tauri::command]
fn reserve_download_file(
    folder: String,
    name: String,
    folders: State<'_, DownloadFolders>,
    downloads: State<'_, Downloads>,
) -> Result<String, String> {
    let folders = folders.0.lock().map_err(|error| error.to_string())?;
    let (path, _) = folders.get(&folder).ok_or("Destino encerrado.")?;
    let name = Path::new(&name);
    if name.file_name() != Some(name.as_os_str()) || name.to_string_lossy().contains(':') {
        return Err("Nome de arquivo inválido.".into());
    }
    reserve_destination(path.join(name), &downloads)
}

#[tauri::command]
fn release_download_folder(
    folder: String,
    folders: State<'_, DownloadFolders>,
) -> Result<(), String> {
    folders
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&folder);
    Ok(())
}

#[tauri::command]
async fn write_download(
    request: Request<'_>,
    downloads: State<'_, Downloads>,
) -> Result<(), String> {
    let ticket = request
        .headers()
        .get("x-cais-download")
        .and_then(|value| value.to_str().ok())
        .ok_or("Destino ausente.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Bloco inválido.".into());
    };
    if bytes.len() > MAX_CHUNK {
        return Err("Bloco maior que o limite.".into());
    }
    let mut active = downloads.0.lock().map_err(|error| error.to_string())?;
    let (_, temporary) = active.get_mut(ticket).ok_or("Destino encerrado.")?;
    temporary.write_all(bytes).map_err(io_error)
}

#[tauri::command]
async fn finish_download(ticket: String, downloads: State<'_, Downloads>) -> Result<(), String> {
    let (path, temporary) = downloads
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&ticket)
        .ok_or("Destino encerrado.")?;
    temporary.as_file().sync_all().map_err(io_error)?;
    temporary
        .persist_noclobber(path)
        .map_err(|error| io_error(error.error))?;
    Ok(())
}

#[tauri::command]
async fn discard_download(ticket: String, downloads: State<'_, Downloads>) -> Result<(), String> {
    downloads
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&ticket);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Downloads::default())
        .manage(windows_update::UpdateState::default())
        .manage(DownloadFolders::default())
        .invoke_handler(tauri::generate_handler![
            list_local,
            read_local,
            choose_destination,
            choose_backup_folder,
            choose_download_folder,
            reserve_download_file,
            release_download_folder,
            write_download,
            finish_download,
            discard_download,
            windows_update::check_windows_update,
            windows_update::install_windows_update
        ])
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Cais")
                .on_navigation(|url| {
                    url.scheme() == "http"
                        && url.host_str() == Some("tauri.localhost")
                        && url.port().is_none()
                        && url.username().is_empty()
                        && url.password().is_none()
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("start Cais");
}
