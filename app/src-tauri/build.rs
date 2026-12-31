fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "list_local",
            "read_local",
            "choose_destination",
            "choose_download_folder",
            "reserve_download_file",
            "release_download_folder",
            "write_download",
            "finish_download",
            "discard_download",
        ]),
    ))
    .expect("build Tauri configuration");
}
