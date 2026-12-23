use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

use cais_api::{
    auth,
    db::{self, McpTokenRecord},
};
use tempfile::tempdir;

#[test]
fn stdio_stops_after_token_revocation() {
    let base = tempdir().expect("base");
    let data = base.path().join("data");
    let root = base.path().join("files");
    fs::create_dir_all(&data).expect("data");
    fs::create_dir_all(&root).expect("root");
    fs::write(root.join("nota.txt"), b"segredo stdio").expect("arquivo");

    let config_path = base.path().join("config.toml");
    fs::write(
        &config_path,
        format!(
            "bind = \"127.0.0.1:18788\"\ndata_dir = \"{}\"\ncookie_secure = \"never\"\nallow_insecure_cookies = true\nlog_level = \"error\"\n[[roots]]\nname = \"dados\"\npath = \"{}\"\nread_only = false\n",
            data.display(),
            root.display()
        ),
    )
    .expect("config");

    let database = data.join("cais.sqlite3");
    let connection = db::open(&database).expect("banco");
    let plaintext = "cais_mcp_stdio_revogacao_123";
    let now = db::now_ms();
    let token = McpTokenRecord {
        id: "stdio-token".to_string(),
        name: "stdio".to_string(),
        token_hash: auth::hash_token(plaintext),
        roots: vec!["dados".to_string()],
        operations: vec!["read".to_string()],
        denied_globs: Vec::new(),
        max_bytes: 4096,
        rate_per_minute: 60,
        created_at_ms: now,
        expires_at_ms: now + 60_000,
        last_used_ms: None,
        revoked_at_ms: None,
    };
    db::insert_mcp_token(&connection, &token).expect("token");
    drop(connection);

    let mut child = Command::new(env!("CARGO_BIN_EXE_cais"))
        .arg("mcp")
        .env("CAIS_CONFIG", &config_path)
        .env("CAIS_MCP_TOKEN", plaintext)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("processo");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    writeln!(
        stdin,
        "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{{\"name\":\"fs_read\",\"arguments\":{{\"root\":\"dados\",\"path\":\"nota.txt\"}}}}}}"
    )
    .expect("primeira chamada");
    stdin.flush().expect("flush");
    let mut first = String::new();
    stdout.read_line(&mut first).expect("primeira resposta");
    assert!(first.contains("segredo stdio"), "{first}");

    let connection = db::open(&database).expect("banco");
    assert!(db::revoke_mcp_token(&connection, "stdio-token", db::now_ms()).expect("revoga"));
    drop(connection);

    writeln!(
        stdin,
        "{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{{\"name\":\"fs_read\",\"arguments\":{{\"root\":\"dados\",\"path\":\"nota.txt\"}}}}}}"
    )
    .expect("segunda chamada");
    stdin.flush().expect("flush");
    let mut second = String::new();
    stdout.read_line(&mut second).expect("segunda resposta");
    assert!(second.contains("nao_autenticado"), "{second}");

    let status = child.wait().expect("fim do processo");
    assert!(
        status.success(),
        "o stdio deve encerrar limpo após revogação"
    );
}
