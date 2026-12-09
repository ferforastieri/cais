use std::{fs, path::Path, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../web/dist");

    let commit = Command::new("git")
        .args(["rev-parse", "--short=12", "HEAD"])
        .current_dir("..")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "desconhecido".to_string());

    println!("cargo:rustc-env=CAIS_GIT_COMMIT={commit}");

    // `cargo test` pode rodar antes do build da web em um clone limpo. Um
    // placeholder evita build circular; o `npm run verify` substitui pelo
    // build real antes de compilar o Rust.
    let dist = Path::new("../web/dist");
    if !dist.join("index.html").is_file() {
        let _ = fs::create_dir_all(dist);
        let placeholder = "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\">\
<title>Cais</title></head><body><p>Front não construído. Rode npm run build.</p></body></html>";
        let _ = fs::write(dist.join("index.html"), placeholder);
    }
}
