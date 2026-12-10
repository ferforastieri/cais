use std::{env, fs, path::Path, process::Command};

const PLACEHOLDER_MARKER: &str = "Front não construído";

fn main() {
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-changed=../web/dist");
    watch_git_refs();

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

    // `cargo test` em clone limpo precisa compilar antes do build da web. Em
    // debug, um placeholder permite isso; o teste de assets recusa o
    // placeholder. Em release, o build falha para nunca publicar front vazio.
    let dist = Path::new("../web/dist");
    let index = dist.join("index.html");
    let profile = env::var("PROFILE").unwrap_or_default();

    if !index.is_file() {
        if profile == "release" {
            panic!("web/dist/index.html ausente: rode `npm run build` antes do release");
        }

        let _ = fs::create_dir_all(dist);
        let placeholder = "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\">\
<title>Cais</title></head><body><p>Front não construído. Rode npm run build.</p></body></html>";
        let _ = fs::write(index, placeholder);
    } else if profile == "release" {
        let contents = fs::read_to_string(&index).unwrap_or_default();
        if contents.contains(PLACEHOLDER_MARKER) || !contents.contains("id=\"root\"") {
            panic!(
                "web/dist/index.html é placeholder ou não é um build do Vite: rode `npm run build` antes do release"
            );
        }
    }
}

/// Commits mudam a ref da branch, não o conteúdo de `.git/HEAD`. Observar os
/// arquivos de ref evita que um build incremental mantenha o hash antigo no
/// `/health`.
fn watch_git_refs() {
    let git = Path::new("../.git");

    for directory in ["refs/heads", "refs/tags"] {
        watch_tree(&git.join(directory));
    }

    for file in ["packed-refs", "logs/HEAD"] {
        let path = git.join(file);
        if path.is_file() {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}

fn watch_tree(directory: &Path) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            watch_tree(&path);
        } else {
            println!("cargo:rerun-if-changed={}", path.display());
        }
    }
}
