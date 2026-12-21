//! Comandos de operação instalada: `status`, `doctor` e `uninstall`.
//!
//! Eles não sobem o servidor e não dependem de variáveis de sessão. A ideia é
//! dar ao operador o mesmo tipo de resposta que `systemctl status` e um
//! instalador deixam à mão, sem abrir o banco para escrita.

use std::{
    env,
    ffi::CString,
    fs,
    io::{Read, Write},
    net::{IpAddr, SocketAddr, TcpListener, TcpStream},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Component, Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

use anyhow::{Result, bail};

use crate::{config::Config, db, mcp, update};

/// Onde o instalador coloca o binário e o que o uninstall remove por padrão.
pub const DEFAULT_BINARY: &str = "/usr/local/bin/cais";
/// Estado local: banco, lixeira e temporários.
pub const DEFAULT_DATA_DIR: &str = "/var/lib/cais";
/// Diretório da configuração de produção.
pub const CONFIG_DIR: &str = "/etc/cais";
/// Unit criada pelo instalador.
pub const UNIT_FILE: &str = "/etc/systemd/system/cais.service";
/// Drop-ins de raízes e ajustes locais.
pub const UNIT_DROPIN_DIR: &str = "/etc/systemd/system/cais.service.d";
/// Unit oneshot que aplica a atualização como root.
pub const UPDATE_UNIT_FILE: &str = "/etc/systemd/system/cais-update.service";
/// Timer que dispara a checagem de atualização.
pub const UPDATE_TIMER_FILE: &str = "/etc/systemd/system/cais-update.timer";
/// Nome usado no systemctl.
pub const SERVICE_NAME: &str = "cais";
/// Usuário de serviço criado pelo instalador.
pub const SERVICE_USER: &str = "cais";
/// Abaixo disso o doctor considera o disco em estado crítico.
const DISK_FAIL_BYTES: u64 = 256 * 1024 * 1024;
/// Abaixo disso o doctor avisa, mas não falha.
const DISK_WARN_BYTES: u64 = 1024 * 1024 * 1024;
/// Teto de leitura da resposta de `/health`; evita consumir memória com lixo.
const MAX_HEALTH_RESPONSE: usize = 8 * 1024;
/// Prazo total de uma sonda de saúde, incluindo conexão e leitura.
const HEALTH_DEADLINE: Duration = Duration::from_millis(1000);

/// Imprime a ajuda curta do binário.
pub fn print_help() {
    println!(
        concat!(
            "Cais {}\n\n",
            "Uso:\n",
            "  cais                 inicia o servidor (mesmo que `cais serve`)\n",
            "  cais serve           inicia o servidor\n",
            "  cais status          mostra configuração, serviço, banco e raízes\n",
            "  cais doctor          checa porta, permissões, disco, banco e unit\n",
            "  cais update          checa e instala atualização assinada (root)\n",
            "  cais update --check  só confere o manifesto, sem baixar\n",
            "  cais update status   mostra o último estado da atualização\n",
            "  cais update verify --manifest ARQUIVO\n",
            "  cais update sign --manifest ARQUIVO --key-file CHAVE\n",
            "  cais update keygen --out CHAVE\n",
            "  cais mcp             atende MCP por stdio (token em CAIS_MCP_TOKEN)\n",
            "  cais uninstall       mostra o que seria removido (dry-run)\n",
            "  cais uninstall --yes remove serviço e binário; preserva config e dados\n",
            "  cais uninstall --yes --purge também remove config, dados e usuário\n",
            "  cais --version       mostra versão e commit\n\n",
            "Configuração: CAIS_CONFIG, senão {}/config.toml, senão ./cais.toml.\n",
            "Instalação: ./install.sh --binary ./target/release/cais"
        ),
        env!("CARGO_PKG_VERSION"),
        CONFIG_DIR,
    );
}

/// Versão e commit, sem abrir configuração.
pub fn version() {
    println!(
        "cais {} ({})",
        env!("CARGO_PKG_VERSION"),
        crate::http::health::BUILD_COMMIT
    );
}

/// Comando `cais update`: aplicação como root, assinatura e utilitários.
pub fn update_command(args: &[String]) -> i32 {
    let command = match parse_update_command(args) {
        Ok(command) => command,
        Err(error) => {
            eprintln!("{error}");
            eprintln!(
                "uso: cais update [--force] [--check] | status | verify --manifest ARQUIVO | sign --manifest ARQUIVO --key-file CHAVE [--out ARQUIVO] | keygen --out CHAVE"
            );
            return 2;
        }
    };

    match command {
        UpdateCommand::Run { force, check_only } => {
            if !crate::config::is_root() {
                eprintln!(
                    "[falha] cais update precisa de root para trocar o binário e reiniciar o serviço."
                );
                return 1;
            }

            let config = match Config::load() {
                Ok(config) => config,
                Err(error) => {
                    eprintln!("configuração inválida: {error:#}");
                    return 1;
                }
            };

            match update::run(&config, update::RunOptions { force, check_only }) {
                Ok(outcome) => {
                    report_update_outcome(&outcome);
                    match outcome {
                        update::RunOutcome::RolledBack { .. }
                        | update::RunOutcome::RollbackFailed { .. } => 1,
                        _ => 0,
                    }
                }
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    1
                }
            }
        }
        UpdateCommand::Status => {
            let state = match update::read_state(&update::state_path()) {
                Ok(state) => state,
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    return 1;
                }
            };

            println!("versão atual: {}", env!("CARGO_PKG_VERSION"));
            println!("status: {}", state.last_status);
            println!("última checagem: {}", format_timestamp(state.last_check_ms));
            println!(
                "última tentativa: {}",
                format_timestamp(state.last_attempt_ms)
            );
            println!(
                "última aplicação: {}",
                format_timestamp(state.last_apply_ms)
            );
            if let Some(version) = &state.available_version {
                println!("versão disponível: {version}");
            }
            if let Some(error) = &state.last_error {
                println!("último erro: {error}");
            }
            0
        }
        UpdateCommand::Verify { manifest } => {
            let parsed = match read_manifest(&manifest) {
                Ok(parsed) => parsed,
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    return 1;
                }
            };

            match parsed.verify(update::UPDATE_PUBLIC_KEY_HEX) {
                Ok(()) => {
                    println!(
                        "manifesto válido: {} ({})",
                        parsed.payload.version, parsed.payload.architecture
                    );
                    0
                }
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    1
                }
            }
        }
        UpdateCommand::Sign { manifest, key, out } => {
            let mut parsed = match read_manifest(&manifest) {
                Ok(parsed) => parsed,
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    return 1;
                }
            };

            let public = match update::sign_manifest(&mut parsed, &key) {
                Ok(public) => public,
                Err(error) => {
                    eprintln!("[falha] {}", error.message);
                    return 1;
                }
            };

            let json = match serde_json::to_vec_pretty(&parsed) {
                Ok(json) => json,
                Err(_) => {
                    eprintln!("[falha] não foi possível serializar o manifesto");
                    return 1;
                }
            };

            if let Some(out) = out {
                if fs::write(&out, &json).is_err() {
                    eprintln!("[falha] não foi possível gravar {}", out.display());
                    return 1;
                }
                println!("manifesto assinado: {}", out.display());
            } else {
                println!("{}", String::from_utf8_lossy(&json));
            }
            eprintln!("chave pública: {public}");
            0
        }
        UpdateCommand::Keygen { out } => match update::generate_keypair(&out) {
            Ok(public) => {
                println!("chave privada: {}", out.display());
                println!("chave pública: {public}");
                0
            }
            Err(error) => {
                eprintln!("[falha] {}", error.message);
                1
            }
        },
    }
}

/// Comando `cais mcp`: servidor JSON-RPC por stdio para uso no mesmo host.
pub fn mcp_command(args: &[String]) -> i32 {
    let mut token_file: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--token-file" => {
                let Some(value) = args.get(index + 1) else {
                    eprintln!("--token-file exige um caminho");
                    return 2;
                };
                token_file = Some(PathBuf::from(value));
                index += 2;
            }
            "--help" | "-h" => {
                println!(
                    "uso: cais mcp [--token-file ARQUIVO]\n\
                     O token também pode vir de CAIS_MCP_TOKEN. O modo stdio fala JSON-RPC\n\
                     uma mensagem por linha e não abre porta de rede."
                );
                return 0;
            }
            other => {
                eprintln!("argumento desconhecido: {other}");
                return 2;
            }
        }
    }

    let mut config = match Config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("configuração inválida: {error:#}");
            return 1;
        }
    };
    let connection = match db::open(&config.database_path()) {
        Ok(connection) => connection,
        Err(_) => {
            eprintln!("[falha] não foi possível abrir o banco");
            return 1;
        }
    };
    if let Ok(roots) = db::load_roots(&connection) {
        let initialized = connection
            .query_row(
                "SELECT 1 FROM app_settings WHERE key = 'roots_initialized'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .ok()
            .is_some();
        if initialized {
            config.roots = roots;
        }
    }

    let plaintext = match token_file {
        Some(path) => {
            let metadata = match fs::metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => {
                    eprintln!("[falha] não foi possível ler o arquivo de token");
                    return 1;
                }
            };
            if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
                eprintln!("[falha] o arquivo de token precisa ser um arquivo 0600");
                return 1;
            }
            match fs::read_to_string(&path) {
                Ok(value) => value.trim().to_string(),
                Err(_) => {
                    eprintln!("[falha] não foi possível ler o arquivo de token");
                    return 1;
                }
            }
        }
        None => match env::var("CAIS_MCP_TOKEN") {
            Ok(value) => value.trim().to_string(),
            Err(_) => {
                eprintln!(
                    "[falha] defina CAIS_MCP_TOKEN ou passe --token-file; o token é exibido uma única vez na interface"
                );
                return 1;
            }
        },
    };
    if plaintext.is_empty() {
        eprintln!("[falha] token vazio");
        return 1;
    }

    let token = match mcp::authenticate(&connection, &plaintext, db::now_ms()) {
        Ok(Some(token)) => token,
        Ok(None) => {
            eprintln!("[falha] token inválido, revogado ou expirado");
            return 1;
        }
        Err(_) => {
            eprintln!("[falha] não foi possível validar o token");
            return 1;
        }
    };

    match mcp::run_stdio(config, connection, token) {
        Ok(()) => 0,
        Err(_) => {
            eprintln!("[falha] o modo stdio terminou com erro");
            1
        }
    }
}

enum UpdateCommand {
    Run {
        force: bool,
        check_only: bool,
    },
    Status,
    Verify {
        manifest: PathBuf,
    },
    Sign {
        manifest: PathBuf,
        key: PathBuf,
        out: Option<PathBuf>,
    },
    Keygen {
        out: PathBuf,
    },
}

fn parse_update_command(args: &[String]) -> Result<UpdateCommand, String> {
    match args.first().map(String::as_str) {
        None => Ok(UpdateCommand::Run {
            force: false,
            check_only: false,
        }),
        Some("status") if args.len() == 1 => Ok(UpdateCommand::Status),
        Some("verify") => {
            let manifest = option_value(args, "--manifest")?;
            Ok(UpdateCommand::Verify { manifest })
        }
        Some("sign") => {
            let manifest = option_value(args, "--manifest")?;
            let key = option_value(args, "--key-file")?;
            let out = optional_option_value(args, "--out");
            Ok(UpdateCommand::Sign { manifest, key, out })
        }
        Some("keygen") => {
            let out = option_value(args, "--out")?;
            Ok(UpdateCommand::Keygen { out })
        }
        Some(flag) if flag.starts_with('-') => {
            let mut force = false;
            let mut check_only = false;
            for argument in args {
                match argument.as_str() {
                    "--force" => force = true,
                    "--check" => check_only = true,
                    other => return Err(format!("argumento desconhecido: {other}")),
                }
            }
            Ok(UpdateCommand::Run { force, check_only })
        }
        Some(other) => Err(format!("subcomando desconhecido: {other}")),
    }
}

fn option_value(args: &[String], name: &str) -> Result<PathBuf, String> {
    optional_option_value(args, name).ok_or_else(|| format!("{name} exige um caminho"))
}

fn optional_option_value(args: &[String], name: &str) -> Option<PathBuf> {
    args.iter()
        .position(|argument| argument == name)
        .and_then(|index| args.get(index + 1))
        .map(PathBuf::from)
}

fn read_manifest(path: &Path) -> Result<update::UpdateManifest, update::UpdateError> {
    let raw = fs::read_to_string(path)
        .map_err(|_| update::UpdateError::invalid_manifest("não foi possível ler o manifesto"))?;
    serde_json::from_str(&raw)
        .map_err(|_| update::UpdateError::invalid_manifest("manifesto não é JSON válido"))
}

fn report_update_outcome(outcome: &update::RunOutcome) {
    match outcome {
        update::RunOutcome::Disabled => println!("atualização automática desativada"),
        update::RunOutcome::OutsideWindow => {
            println!("fora da janela de manutenção; nada foi feito")
        }
        update::RunOutcome::NotDue => println!("checagem ainda não é devida"),
        update::RunOutcome::NoRelease => println!("nenhuma release publicada no endereço"),
        update::RunOutcome::UpToDate => println!("já está na versão mais recente"),
        update::RunOutcome::Available { version } => {
            println!("atualização disponível: {version} (não instalada com --check)")
        }
        update::RunOutcome::Applied { version } => println!("atualizado para {version}"),
        update::RunOutcome::RolledBack { version } => println!(
            "a atualização {version} falhou no health check; o binário anterior foi restaurado"
        ),
        update::RunOutcome::RollbackFailed { version } => println!(
            "a atualização {version} falhou e o rollback também falhou; veja `cais update status`"
        ),
    }
}

fn format_timestamp(milliseconds: i64) -> String {
    if milliseconds <= 0 {
        return "nunca".to_string();
    }

    let seconds = milliseconds / 1000;
    // SAFETY: `gmtime_r` recebe um `time_t` local e um `tm` zerado; o retorno
    // não nulo garante que os campos foram preenchidos.
    unsafe {
        let time = seconds as libc::time_t;
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::gmtime_r(&time, &mut tm).is_null() {
            return milliseconds.to_string();
        }
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        )
    }
}

/// Diagnóstico de leitura. Sai com 1 somente se a configuração não carregar.
pub fn status() -> i32 {
    version();
    println!(
        "config: {}",
        Config::source_path()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "(nenhum arquivo; padrões)".to_string())
    );

    let config = match Config::load() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("configuração inválida: {error:#}");
            return 1;
        }
    };

    match systemctl(&["is-active", SERVICE_NAME]) {
        Some(state) => println!("serviço: {state}"),
        None => println!("serviço: systemd indisponível"),
    }
    if let Some(state) = systemctl(&["is-enabled", SERVICE_NAME]) {
        println!("habilitado: {state}");
    }

    println!("binário: {}", current_binary().display());
    println!("bind: {}", config.bind);
    println!("data_dir: {}", config.data_dir.display());

    let database = config.database_path();
    match db::schema_version_read_only(&database) {
        Ok(Some(version)) => println!(
            "banco: {} (schema {version}, {})",
            database.display(),
            human_bytes(file_size(&database))
        ),
        Ok(None) => println!("banco: {} (ainda não criado)", database.display()),
        Err(error) => println!("banco: {} (ilegível: {error})", database.display()),
    }

    if config.roots.is_empty() {
        println!("raízes: nenhuma configurada");
    } else {
        println!("raízes:");
        for root in &config.roots {
            println!(
                "  {}  {}  {}",
                root.name,
                root.path.display(),
                if root.read_only {
                    "somente leitura"
                } else {
                    "leitura e escrita"
                }
            );
        }
    }

    match probe_cais(config.bind) {
        PortProbe::Cais { version, commit } => println!(
            "escutando em {}: sim (Cais {version}, {})",
            config.bind,
            commit.chars().take(7).collect::<String>()
        ),
        PortProbe::Other => println!(
            "escutando em {}: porta ocupada por outro processo (não é o Cais)",
            config.bind
        ),
        PortProbe::Closed => println!("escutando em {}: não", config.bind),
    }

    0
}

/// Checagens de operação. Falhas viram código 1; avisos não.
pub fn doctor() -> i32 {
    let mut report = Report::default();

    println!(
        "Cais {} ({})",
        env!("CARGO_PKG_VERSION"),
        crate::http::health::BUILD_COMMIT
    );

    let config = match Config::load() {
        Ok(config) => {
            report.ok("configuração", "carregada e validada");
            config
        }
        Err(error) => {
            report.fail("configuração", format!("{error:#}"));
            return report.finish();
        }
    };

    check_config_file(&mut report);
    check_service_user(&mut report, &config);
    check_unit(&mut report, &config);
    check_update_setup(&mut report, &config);
    check_data_dir(&mut report, &config);
    check_roots(&mut report, &config);
    check_database(&mut report, &config);
    check_port(&mut report, config.bind);

    report.finish()
}

/// Remove serviço e binário. Config, dados e raízes ficam; `--purge` amplia.
pub fn uninstall(args: &[String]) -> i32 {
    let options = match parse_uninstall_args(args) {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            eprintln!("uso: cais uninstall [--yes] [--purge]");
            return 2;
        }
    };

    let loaded = Config::load();
    if options.purge && loaded.is_err() {
        eprintln!(
            "--purge exige uma configuração válida para saber qual data_dir remover; corrija o config ou use --yes sem --purge."
        );
        return 1;
    }
    let loaded = loaded.ok();
    let data_dir = loaded
        .as_ref()
        .map(|config| config.data_dir.clone())
        .unwrap_or_else(|| PathBuf::from(DEFAULT_DATA_DIR));
    let roots = loaded
        .as_ref()
        .map(|config| config.roots.clone())
        .unwrap_or_default();

    let purge_dir = if options.purge {
        match validate_purge_data_dir(&data_dir) {
            Ok(path) => path,
            Err(reason) => {
                eprintln!("[falha] purge recusado: {reason}");
                eprintln!(
                    "       O purge exige data_dir absoluto, sem . ou .., marcador .cais-data fora de /var/lib/cais, pai do root não gravável e diretório que não seja mountpoint. Remova manualmente depois de conferir."
                );
                return 1;
            }
        }
    } else {
        data_dir.clone()
    };

    println!("Plano de remoção:");
    println!("  para o serviço e desabilita: {SERVICE_NAME}");
    println!("  para e desabilita o timer: cais-update.timer");
    println!("  remove: {UNIT_FILE}");
    println!("  remove: {UPDATE_UNIT_FILE}");
    println!("  remove: {UPDATE_TIMER_FILE}");
    println!("  remove: {UNIT_DROPIN_DIR}/");
    println!("  remove: {DEFAULT_BINARY}");
    println!("  remove: {DEFAULT_BINARY}.previous (se existir)");
    println!("  remove: {}/", crate::update::STATE_DIR);
    if options.purge {
        println!("  remove: {CONFIG_DIR}/");
        println!("  remove: {}", purge_dir.display());
        println!("  remove usuário de serviço: {SERVICE_USER}");
    } else {
        println!("  preserva config: {CONFIG_DIR}/");
        println!("  preserva dados: {}", data_dir.display());
    }
    if !roots.is_empty() {
        println!("  preserva raízes (nunca são apagadas):");
        for root in &roots {
            println!("    {}  {}", root.name, root.path.display());
        }
    }

    if !options.yes {
        println!("\nNada foi removido. Rode novamente com --yes para executar.");
        return 0;
    }

    if !is_root() {
        eprintln!("cais uninstall precisa de root para parar o serviço e remover a unit.");
        return 1;
    }

    let mut failures = 0usize;

    if command_available("systemctl") {
        run_ignoring_status("systemctl", &["disable", "--now", "cais-update.timer"]);
        run_ignoring_status("systemctl", &["stop", "cais-update.service"]);
        run_ignoring_status("systemctl", &["disable", "--now", SERVICE_NAME]);
        run_ignoring_status("systemctl", &["daemon-reload"]);
        run_ignoring_status("systemctl", &["reset-failed", SERVICE_NAME]);
    } else {
        println!("[aviso] systemd indisponível; removendo apenas os arquivos.");
    }

    failures += remove_path(Path::new(UNIT_FILE), "unit");
    failures += remove_path(Path::new(UPDATE_UNIT_FILE), "unit de atualização");
    failures += remove_path(Path::new(UPDATE_TIMER_FILE), "timer de atualização");
    failures += remove_dir_if_exists(Path::new(UNIT_DROPIN_DIR), "drop-ins");
    failures += remove_path(Path::new(DEFAULT_BINARY), "binário");
    failures += remove_path(
        Path::new(&format!("{DEFAULT_BINARY}.previous")),
        "binário anterior",
    );
    failures += remove_dir_if_exists(Path::new(crate::update::STATE_DIR), "estado da atualização");

    if options.purge {
        // Revalida depois do systemctl: o caminho e o pai não podem ter mudado
        // enquanto o serviço parava.
        let fresh = match validate_purge_data_dir(&data_dir) {
            Ok(path) => path,
            Err(reason) => {
                eprintln!("[falha] purge cancelado na revalidação: {reason}");
                return 1;
            }
        };
        let root_inside_data = roots.iter().any(|root| root.path.starts_with(&fresh));
        if root_inside_data {
            eprintln!(
                "[falha] uma raiz configurada está dentro de {}; purge cancelado para não apagar dados.",
                fresh.display()
            );
            failures += 1;
        } else {
            failures += remove_dir_if_exists(Path::new(CONFIG_DIR), "configuração");
            failures += remove_dir_if_exists(&fresh, "dados");
            failures += remove_service_user();
        }
    } else {
        println!(
            "[mantido] config em {} e dados em {}; use --purge para remover.",
            CONFIG_DIR,
            data_dir.display()
        );
    }

    if failures == 0 {
        println!("[ok] remoção concluída.");
        0
    } else {
        eprintln!("[falha] {failures} item(ns) não puderam ser removidos.");
        1
    }
}

#[derive(Debug)]
struct UninstallOptions {
    yes: bool,
    purge: bool,
}

fn parse_uninstall_args(args: &[String]) -> Result<UninstallOptions> {
    let mut options = UninstallOptions {
        yes: false,
        purge: false,
    };

    for argument in args {
        match argument.as_str() {
            "--yes" | "-y" => options.yes = true,
            "--purge" => options.purge = true,
            other => bail!("argumento desconhecido: {other}"),
        }
    }

    Ok(options)
}

#[derive(Default)]
struct Report {
    failures: usize,
    warnings: usize,
}

impl Report {
    fn ok(&self, label: &str, detail: impl AsRef<str>) {
        println!("[ok]   {label}: {}", detail.as_ref());
    }

    fn warn(&mut self, label: &str, detail: impl AsRef<str>) {
        self.warnings += 1;
        println!("[aviso] {label}: {}", detail.as_ref());
    }

    fn fail(&mut self, label: &str, detail: impl AsRef<str>) {
        self.failures += 1;
        println!("[falha] {label}: {}", detail.as_ref());
    }

    fn finish(&self) -> i32 {
        println!("\n{} falha(s), {} aviso(s).", self.failures, self.warnings);
        if self.failures == 0 { 0 } else { 1 }
    }
}

fn check_config_file(report: &mut Report) {
    let Some(path) = Config::source_path() else {
        report.warn("arquivo de config", "nenhum encontrado; usando padrões");
        return;
    };

    match fs::metadata(&path) {
        Ok(metadata) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = metadata.permissions().mode() & 0o777;
                if mode & 0o007 != 0 {
                    report.fail(
                        "arquivo de config",
                        format!("{} está aberto para outros (modo {mode:o})", path.display()),
                    );
                } else {
                    report.ok("arquivo de config", path.display().to_string());
                }
            }
            #[cfg(not(unix))]
            report.ok("arquivo de config", path.display().to_string());
        }
        Err(error) => report.fail("arquivo de config", format!("{}: {error}", path.display())),
    }
}

fn check_service_user(report: &mut Report, config: &Config) {
    if is_root() {
        report.warn(
            "permissões",
            "doctor como root; testes de acesso às raízes não são conclusivos",
        );
    }

    let Some(user) = config.service_user.as_deref() else {
        report.warn(
            "usuário de serviço",
            "service_user não definido; a unit do instalador usa cais",
        );
        return;
    };

    if user_exists(user) {
        report.ok("usuário de serviço", user);
    } else {
        report.fail("usuário de serviço", format!("{user} não existe"));
    }
}

fn check_update_setup(report: &mut Report, config: &Config) {
    if !config.update_enabled {
        report.ok("atualização", "desativada no config");
        return;
    }

    for (path, label) in [
        (UPDATE_UNIT_FILE, "unit de atualização"),
        (UPDATE_TIMER_FILE, "timer de atualização"),
    ] {
        match fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => report.ok(label, path),
            Ok(_) => report.fail(label, format!("{path} não é um arquivo regular")),
            Err(_) => report.fail(
                label,
                format!("{path} não encontrado; reinstale com install.sh"),
            ),
        }
    }

    match systemctl(&["is-enabled", "cais-update.timer"]) {
        Some(state) if state == "enabled" => {
            report.ok("timer de atualização", "habilitado");
        }
        Some(state) => report.warn("timer de atualização", format!("estado {state}")),
        None => report.warn("timer de atualização", "systemd indisponível"),
    }

    let state_dir = Path::new(crate::update::STATE_DIR);
    match fs::symlink_metadata(state_dir) {
        Ok(metadata)
            if metadata.is_dir()
                && !metadata.file_type().is_symlink()
                && metadata.uid() == 0
                && metadata.permissions().mode() & 0o022 == 0 =>
        {
            report.ok("diretório de atualização", crate::update::STATE_DIR);
        }
        Ok(_) => report.fail(
            "diretório de atualização",
            "precisa ser do root, não symlink e não gravável por grupo/outros",
        ),
        Err(_) => report.warn(
            "diretório de atualização",
            format!("{} ainda não existe", crate::update::STATE_DIR),
        ),
    }
}

fn check_unit(report: &mut Report, config: &Config) {
    let contents = match read_unit_text() {
        Some(contents) => contents,
        None => {
            report.warn(
                "unit systemd",
                format!("{UNIT_FILE} não encontrada; instalação manual?"),
            );
            return;
        }
    };

    report.ok("unit systemd", UNIT_FILE);
    for directive in [
        "NoNewPrivileges=true",
        "PrivateTmp=true",
        "ProtectSystem=strict",
        "ReadWritePaths=",
        "LimitNOFILE=",
        "MemoryMax=",
    ] {
        if contents.contains(directive) {
            report.ok("unit", directive);
        } else {
            report.fail("unit", format!("falta {directive}"));
        }
    }

    if let Some(user) = config.service_user.as_deref() {
        if contents
            .lines()
            .any(|line| line.trim() == format!("User={user}"))
        {
            report.ok("unit usuário", user);
        } else {
            report.fail("unit usuário", format!("não contém User={user}"));
        }
    }

    if command_available("systemd-analyze") {
        match Command::new("systemd-analyze")
            .args(["verify", UNIT_FILE])
            .output()
        {
            Ok(output) if output.status.success() => {
                report.ok("systemd-analyze verify", "unit válida");
            }
            Ok(output) => {
                let detail = String::from_utf8_lossy(&output.stderr);
                report.warn(
                    "systemd-analyze verify",
                    detail.lines().next().unwrap_or("verificação falhou"),
                );
            }
            Err(error) => report.warn("systemd-analyze verify", error.to_string()),
        }
    } else {
        report.warn(
            "systemd-analyze",
            "não instalado; verificação da unit pulada",
        );
    }
}

fn check_data_dir(report: &mut Report, config: &Config) {
    let path = &config.data_dir;
    if !path.exists() {
        report.fail("data_dir", format!("{} não existe", path.display()));
        return;
    }
    if !path.is_dir() {
        report.fail("data_dir", format!("{} não é diretório", path.display()));
        return;
    }
    report.ok("data_dir", path.display().to_string());

    if access(path, libc::W_OK | libc::X_OK) {
        report.ok("data_dir escrita", "acessível para escrita");
    } else {
        report.fail(
            "data_dir escrita",
            format!("sem permissão em {}", path.display()),
        );
    }

    check_disk(report, path, "data_dir");
}

fn check_roots(report: &mut Report, config: &Config) {
    if config.roots.is_empty() {
        report.warn("raízes", "nenhuma raiz configurada; o app abre vazio");
        return;
    }

    let unit = read_unit_text();
    let strict_protection = unit
        .as_deref()
        .is_some_and(|contents| contents.contains("ProtectSystem=strict"));

    for root in &config.roots {
        let path = &root.path;
        if !path.is_dir() {
            report.fail(
                "raiz",
                format!("{} ({}) não é diretório", root.name, path.display()),
            );
            continue;
        }

        if fs::read_dir(path).is_err() {
            report.fail(
                "raiz leitura",
                format!(
                    "{} ({}) sem permissão de leitura",
                    root.name,
                    path.display()
                ),
            );
        } else {
            report.ok(
                "raiz leitura",
                format!("{} ({})", root.name, path.display()),
            );
        }

        if root.read_only {
            report.ok("raiz modo", format!("{} somente leitura", root.name));
        } else if access(path, libc::W_OK | libc::X_OK) {
            report.ok("raiz escrita", root.name.as_str());
            if strict_protection && !path.starts_with(&config.data_dir) {
                let listed = unit
                    .as_deref()
                    .is_some_and(|contents| unit_mentions_path(contents, path));
                if listed {
                    report.ok("raiz unit", format!("{} está em ReadWritePaths", root.name));
                } else {
                    report.fail(
                        "raiz unit",
                        format!(
                            "{} ({}) não está em ReadWritePaths; ProtectSystem=strict bloqueia a escrita",
                            root.name,
                            path.display()
                        ),
                    );
                }
            }
        } else {
            report.fail(
                "raiz escrita",
                format!(
                    "{} ({}) sem permissão de escrita",
                    root.name,
                    path.display()
                ),
            );
        }

        check_disk(report, path, "raiz");
    }
}

fn check_database(report: &mut Report, config: &Config) {
    let path = config.database_path();
    match db::schema_version_read_only(&path) {
        Ok(None) => report.warn(
            "banco",
            format!(
                "{} ainda não existe; será criado no primeiro start",
                path.display()
            ),
        ),
        Ok(Some(version)) if version == db::SCHEMA_VERSION => {
            report.ok("banco", format!("schema {version}"));
        }
        Ok(Some(version)) if version < db::SCHEMA_VERSION => {
            report.warn(
                "banco",
                format!(
                    "schema {version}; o próximo start migra para {}",
                    db::SCHEMA_VERSION
                ),
            );
        }
        Ok(Some(version)) => report.fail(
            "banco",
            format!(
                "schema {version} é mais novo que o binário ({}); use um binário atualizado",
                db::SCHEMA_VERSION
            ),
        ),
        Err(error) => report.fail("banco", format!("{}: {error}", path.display())),
    }
}

fn check_port(report: &mut Report, bind: SocketAddr) {
    match TcpListener::bind(bind) {
        Ok(listener) => {
            drop(listener);
            report.warn(
                "porta",
                format!("{bind} está livre; o serviço não está escutando"),
            );
        }
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => match probe_cais(bind) {
            PortProbe::Cais { version, .. } => {
                report.ok("porta", format!("{bind} ocupada pelo Cais {version}"));
            }
            PortProbe::Other => report.fail(
                "porta",
                format!("{bind} ocupada por outro processo (não é o Cais)"),
            ),
            PortProbe::Closed => report.fail(
                "porta",
                format!("{bind} ocupada, mas ninguém respondeu como o Cais"),
            ),
        },
        Err(error) => report.fail("porta", format!("{bind}: {error}")),
    }
}

fn check_disk(report: &mut Report, path: &Path, label: &str) {
    match disk_available(path) {
        Some((available, total)) => {
            let detail = format!(
                "{} livres de {} em {}",
                human_bytes(available),
                human_bytes(total),
                path.display()
            );
            if available < DISK_FAIL_BYTES {
                report.fail(&format!("{label} disco"), detail);
            } else if available < DISK_WARN_BYTES {
                report.warn(&format!("{label} disco"), detail);
            } else {
                report.ok(&format!("{label} disco"), detail);
            }
        }
        None => report.warn(
            &format!("{label} disco"),
            format!("não foi possível ler o espaço de {}", path.display()),
        ),
    }
}

fn read_unit_text() -> Option<String> {
    let mut contents = fs::read_to_string(UNIT_FILE).ok()?;
    if let Ok(entries) = fs::read_dir(UNIT_DROPIN_DIR) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .extension()
                .is_some_and(|extension| extension == "conf")
                && let Ok(dropin) = fs::read_to_string(&path)
            {
                contents.push('\n');
                contents.push_str(&dropin);
            }
        }
    }
    Some(contents)
}

fn unit_mentions_path(contents: &str, path: &Path) -> bool {
    let path = path.display().to_string();
    contents.lines().any(|line| {
        let Some(rest) = line.trim().strip_prefix("ReadWritePaths=") else {
            return false;
        };
        let rest = rest.trim();
        rest.trim_matches('"') == path
            || rest
                .split_whitespace()
                .map(|item| item.trim_matches('"'))
                .any(|item| item == path)
    })
}

fn systemctl(args: &[&str]) -> Option<String> {
    let output = Command::new("systemctl").args(args).output().ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        let error = String::from_utf8_lossy(&output.stderr);
        let error = error.trim();
        if error.is_empty() {
            None
        } else {
            Some(error.to_string())
        }
    } else {
        Some(text)
    }
}

fn run_ignoring_status(program: &str, args: &[&str]) {
    if let Err(error) = Command::new(program).args(args).status() {
        println!("[aviso] {program} {}: {error}", args.join(" "));
    }
}

/// Prefixos de sistema que nunca podem ser alvo do purge. A única exceção é
/// o data_dir padrão exato; subpastas dele também são recusadas.
const PROTECTED_PURGE_PREFIXES: &[&str] = &[
    "/etc", "/usr", "/boot", "/proc", "/sys", "/dev", "/root", "/var",
];
const SYSTEM_DATA_DIR: &str = "/var/lib/cais";
const OWNERSHIP_MARKER: &str = ".cais-data";

/// Valida o valor **bruto** do config antes de canonicalizar. Caminhos
/// relativos, `.` e `..` são recusados; canonicalizar antes permitiria que
/// `cais`, `./cais` ou `../work/cais` passassem.
fn raw_purge_path_reason(data_dir: &Path) -> Option<String> {
    if !data_dir.is_absolute() {
        return Some(format!(
            "data_dir precisa ser absoluto: {}",
            data_dir.display()
        ));
    }

    if data_dir
        .components()
        .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
    {
        return Some(format!(
            "data_dir não pode conter . ou ..: {}",
            data_dir.display()
        ));
    }

    if data_dir == Path::new("/") {
        return Some("data_dir é a raiz do filesystem".to_string());
    }

    if data_dir.parent() == Some(Path::new("/")) {
        return Some(format!(
            "{} está direto na raiz; use um diretório dedicado com pai seguro",
            data_dir.display()
        ));
    }

    if data_dir != Path::new(SYSTEM_DATA_DIR)
        && PROTECTED_PURGE_PREFIXES
            .iter()
            .any(|prefix| data_dir.starts_with(prefix))
    {
        return Some(format!(
            "{} fica em um prefixo de sistema; só {SYSTEM_DATA_DIR} é aceito sem marcador",
            data_dir.display()
        ));
    }

    let config_dir = Path::new(CONFIG_DIR);
    let unit_file = Path::new(UNIT_FILE);
    if data_dir == config_dir || config_dir.starts_with(data_dir) || unit_file.starts_with(data_dir)
    {
        return Some(format!(
            "{} contém a configuração ou a unit do Cais",
            data_dir.display()
        ));
    }

    None
}

/// Resolve e valida o alvo real do purge. Além do caminho bruto, exige
/// marcador de posse fora do padrão, pai do root não gravável e ausência de
/// mountpoint. A revalidação é chamada de novo imediatamente antes de remover.
fn validate_purge_data_dir(data_dir: &Path) -> Result<PathBuf, String> {
    if let Some(reason) = raw_purge_path_reason(data_dir) {
        return Err(reason);
    }

    let metadata = fs::symlink_metadata(data_dir)
        .map_err(|error| format!("{} não pode ser inspecionado: {error}", data_dir.display()))?;
    if metadata.file_type().is_symlink() {
        return Err(format!("{} é um symlink", data_dir.display()));
    }
    if !metadata.is_dir() {
        return Err(format!("{} não é diretório", data_dir.display()));
    }

    let canonical = fs::canonicalize(data_dir)
        .map_err(|error| format!("{} não pode ser resolvido: {error}", data_dir.display()))?;
    if let Some(reason) = raw_purge_path_reason(&canonical) {
        return Err(reason);
    }

    if canonical != Path::new(SYSTEM_DATA_DIR) {
        let marker = canonical.join(OWNERSHIP_MARKER);
        let marker_metadata = fs::symlink_metadata(&marker).map_err(|_| {
            format!(
                "{} não tem marcador {}",
                canonical.display(),
                OWNERSHIP_MARKER
            )
        })?;
        if !marker_metadata.is_file() {
            return Err(format!(
                "{} precisa ser um arquivo regular",
                marker.display()
            ));
        }
        let content = fs::read_to_string(&marker)
            .map_err(|error| format!("não foi possível ler {}: {error}", marker.display()))?;
        if content.trim() != "cais" {
            return Err(format!("{} não tem o conteúdo esperado", marker.display()));
        }
    }

    let parent = canonical
        .parent()
        .ok_or_else(|| format!("{} não tem diretório pai", canonical.display()))?;
    if parent == Path::new("/") {
        return Err(format!(
            "{} está direto na raiz; escolha um diretório de dados dedicado",
            canonical.display()
        ));
    }

    validate_ancestors(&canonical)?;

    let mountinfo = mountinfo_or_error()?;
    let nested = nested_mounts_in(&mountinfo, &canonical);
    if !nested.is_empty() {
        return Err(format!(
            "há mount(s) dentro de {}: {}; desmonte e remova o volume manualmente",
            canonical.display(),
            nested.join(", ")
        ));
    }

    let parent_metadata = fs::symlink_metadata(parent)
        .map_err(|error| format!("pai {} não pode ser lido: {error}", parent.display()))?;
    if metadata.dev() != parent_metadata.dev() || is_mountpoint_in(&mountinfo, &canonical) {
        return Err(format!(
            "{} é um mountpoint; desmonte/remova o volume manualmente",
            canonical.display()
        ));
    }

    Ok(canonical)
}

/// Sobe todos os ancestrais até `/`. O pai imediato não basta: um diretório
/// acima dele pode ser do atacante e permitir renomear o pai. `/tmp` e outros
/// sticky são aceitos somente quando a entrada filha é do root; assim
/// `/tmp/cais-*` criado pelo root continua válido, mas `/tmp/foo/cais` não.
fn validate_ancestors(data_dir: &Path) -> Result<(), String> {
    let mut current = data_dir.to_path_buf();
    while let Some(parent) = current.parent() {
        let child_metadata = fs::symlink_metadata(&current)
            .map_err(|error| format!("{} não pode ser lido: {error}", current.display()))?;
        let parent_metadata = fs::symlink_metadata(parent).map_err(|error| {
            format!("ancestral {} não pode ser lido: {error}", parent.display())
        })?;

        if !parent_metadata.is_dir() {
            return Err(format!("ancestral {} não é diretório", parent.display()));
        }
        if !ancestor_is_safe(&parent_metadata, &child_metadata) {
            return Err(format!(
                "ancestral {} não é do root ou é gravável por não-root; sticky só aceita entrada do root",
                parent.display()
            ));
        }

        if parent == Path::new("/") {
            break;
        }
        current = parent.to_path_buf();
    }
    Ok(())
}

fn ancestor_is_safe(parent: &fs::Metadata, child: &fs::Metadata) -> bool {
    ancestor_mode_is_safe(
        parent.uid(),
        parent.permissions().mode(),
        child.uid(),
        child.file_type().is_symlink(),
    )
}

fn ancestor_mode_is_safe(
    parent_uid: u32,
    parent_mode: u32,
    child_uid: u32,
    child_is_symlink: bool,
) -> bool {
    if parent_uid == 0 && parent_mode & 0o022 == 0 {
        return true;
    }

    let sticky = parent_mode & 0o1000 != 0;
    let other_writable = parent_mode & 0o002 != 0;
    sticky && parent_uid == 0 && other_writable && child_uid == 0 && !child_is_symlink
}

fn mountinfo_or_error() -> Result<String, String> {
    fs::read_to_string("/proc/self/mountinfo").map_err(|_| {
        "não foi possível ler /proc/self/mountinfo; purge recusado sem saber se há mount"
            .to_string()
    })
}

fn nested_mounts_in(mountinfo: &str, data_dir: &Path) -> Vec<String> {
    mountinfo
        .lines()
        .filter_map(|line| line.split_whitespace().nth(4))
        .map(decode_mount_path)
        .filter(|mount| {
            let mount = Path::new(mount);
            mount != data_dir && mount.starts_with(data_dir)
        })
        .collect()
}

fn is_mountpoint_in(mountinfo: &str, path: &Path) -> bool {
    let target = path.to_string_lossy();
    mountinfo.lines().any(|line| {
        line.split_whitespace()
            .nth(4)
            .is_some_and(|mount| decode_mount_path(mount) == target)
    })
}

#[cfg(test)]
fn is_mountpoint(path: &Path) -> bool {
    fs::read_to_string("/proc/self/mountinfo")
        .map(|mountinfo| is_mountpoint_in(&mountinfo, path))
        .unwrap_or(false)
}

fn decode_mount_path(value: &str) -> String {
    let mut output = String::new();
    let mut chars = value.chars().peekable();
    while let Some(character) = chars.next() {
        if character != '\\' {
            output.push(character);
            continue;
        }
        let code: String = chars.by_ref().take(3).collect();
        match u8::from_str_radix(&code, 8) {
            Ok(byte) => output.push(byte as char),
            Err(_) => {
                output.push('\\');
                output.push_str(&code);
            }
        }
    }
    output
}

fn remove_path(path: &Path, label: &str) -> usize {
    match fs::remove_file(path) {
        Ok(()) => {
            println!("[removido] {label}: {}", path.display());
            0
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => {
            println!("[falha] {label}: {}: {error}", path.display());
            1
        }
    }
}

fn remove_dir_if_exists(path: &Path, label: &str) -> usize {
    match fs::remove_dir_all(path) {
        Ok(()) => {
            println!("[removido] {label}: {}", path.display());
            0
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => {
            println!("[falha] {label}: {}: {error}", path.display());
            1
        }
    }
}

fn remove_service_user() -> usize {
    let mut failures = 0usize;

    if user_exists(SERVICE_USER) {
        let result = Command::new("userdel").arg(SERVICE_USER).status();
        if user_exists(SERVICE_USER) {
            println!(
                "[falha] usuário {SERVICE_USER} continua existindo; pare processos dele e remova com userdel"
            );
            failures += 1;
        } else {
            println!("[removido] usuário {SERVICE_USER}");
        }
        if let Err(error) = result {
            println!("[aviso] userdel: {error}");
        }
    }

    if group_exists(SERVICE_USER) {
        let result = Command::new("groupdel").arg(SERVICE_USER).status();
        if group_exists(SERVICE_USER) {
            println!(
                "[falha] grupo {SERVICE_USER} continua existindo; remova o usuário e o grupo manualmente"
            );
            failures += 1;
        }
        if let Err(error) = result {
            println!("[aviso] groupdel: {error}");
        }
    }

    failures
}

fn current_binary() -> PathBuf {
    env::current_exe().unwrap_or_else(|_| PathBuf::from(DEFAULT_BINARY))
}

fn user_exists(user: &str) -> bool {
    Command::new("id")
        .args(["-u", user])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn group_exists(group: &str) -> bool {
    Command::new("getent")
        .args(["group", group])
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn command_available(name: &str) -> bool {
    let Some(paths) = env::var_os("PATH") else {
        return false;
    };

    env::split_paths(&paths).any(|directory| {
        let candidate = directory.join(name);
        candidate.is_file()
            && candidate
                .metadata()
                .map(|metadata| {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        metadata.permissions().mode() & 0o111 != 0
                    }
                    #[cfg(not(unix))]
                    {
                        true
                    }
                })
                .unwrap_or(false)
    })
}

#[derive(Debug, PartialEq)]
enum PortProbe {
    Cais { version: String, commit: String },
    Other,
    Closed,
}

/// Consulta `/health` e exige a resposta do Cais. Uma porta aberta por outro
/// processo não pode ser confundida com o serviço.
fn probe_cais(bind: SocketAddr) -> PortProbe {
    let target = if bind.ip().is_unspecified() {
        match bind.ip() {
            IpAddr::V4(_) => SocketAddr::from(([127, 0, 0, 1], bind.port())),
            IpAddr::V6(_) => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], bind.port())),
        }
    } else {
        bind
    };

    let deadline = Instant::now() + HEALTH_DEADLINE;
    let connect_budget = deadline
        .saturating_duration_since(Instant::now())
        .min(Duration::from_millis(500));
    if connect_budget.is_zero() {
        return PortProbe::Closed;
    }
    let Ok(mut stream) = TcpStream::connect_timeout(&target, connect_budget) else {
        return PortProbe::Closed;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

    let request = format!(
        "GET /health HTTP/1.1\r\nHost: {target}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return PortProbe::Closed;
    }

    let mut response = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return PortProbe::Other;
        }
        let _ = stream.set_read_timeout(Some(remaining.min(Duration::from_millis(400))));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                response.extend_from_slice(&chunk[..read]);
                if response.len() > MAX_HEALTH_RESPONSE {
                    return PortProbe::Other;
                }
                if response_complete(&response) {
                    break;
                }
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.kind() == std::io::ErrorKind::TimedOut =>
            {
                if Instant::now() >= deadline {
                    return PortProbe::Other;
                }
            }
            Err(_) => return PortProbe::Closed,
        }
    }

    let text = String::from_utf8_lossy(&response);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return PortProbe::Other;
    };
    let status_ok = head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200");
    if !status_ok {
        return PortProbe::Other;
    }

    let Ok(payload) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return PortProbe::Other;
    };
    if payload.get("status").and_then(|value| value.as_str()) != Some("ok") {
        return PortProbe::Other;
    }

    let version = payload
        .get("version")
        .and_then(|value| value.as_str())
        .unwrap_or("desconhecida")
        .to_string();
    let commit = payload
        .get("commit")
        .and_then(|value| value.as_str())
        .unwrap_or("desconhecido")
        .to_string();

    PortProbe::Cais {
        version: terminal_safe(&version, 32),
        commit: terminal_safe(&commit, 7),
    }
}

fn terminal_safe(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_graphic() || *character == ' ')
        .take(max)
        .collect()
}

fn response_complete(response: &[u8]) -> bool {
    let text = String::from_utf8_lossy(response);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let content_length = head.lines().find_map(|line| {
        line.to_ascii_lowercase()
            .strip_prefix("content-length:")
            .and_then(|value| value.trim().parse::<usize>().ok())
    });
    match content_length {
        Some(length) => body.len() >= length,
        None => false,
    }
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path)
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn human_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * KIB;
    const GIB: u64 = 1024 * MIB;

    if bytes >= GIB {
        format!("{:.1} GiB", bytes as f64 / GIB as f64)
    } else if bytes >= MIB {
        format!("{:.1} MiB", bytes as f64 / MIB as f64)
    } else if bytes >= KIB {
        format!("{:.1} KiB", bytes as f64 / KIB as f64)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(unix)]
fn access(path: &Path, mode: libc::c_int) -> bool {
    use std::os::unix::ffi::OsStrExt;

    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `path` é um CString válido e `mode` usa as constantes de access(2).
    unsafe { libc::access(path.as_ptr(), mode) == 0 }
}

#[cfg(not(unix))]
fn access(_path: &Path, _mode: i32) -> bool {
    false
}

#[cfg(unix)]
fn disk_available(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;

    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: `statvfs` preenche a struct com o caminho válido informado.
    let mut info: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut info) } != 0 {
        return None;
    }

    let fragment = info.f_frsize as u64;
    Some((
        (info.f_bavail as u64).saturating_mul(fragment),
        (info.f_blocks as u64).saturating_mul(fragment),
    ))
}

#[cfg(not(unix))]
fn disk_available(_path: &Path) -> Option<(u64, u64)> {
    None
}

fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid não recebe argumentos e não falha.
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_uninstall_accepts_flags_in_any_order() {
        let options = parse_uninstall_args(&["--purge".to_string(), "--yes".to_string()])
            .expect("flags válidas");
        assert!(options.purge);
        assert!(options.yes);
    }

    #[test]
    fn parse_uninstall_rejects_unknown_flags() {
        let error = parse_uninstall_args(&["--force".to_string()]).expect_err("deve recusar");
        assert!(error.to_string().contains("--force"));
    }

    #[test]
    fn human_bytes_has_readable_units() {
        assert_eq!(human_bytes(512), "512 B");
        assert_eq!(human_bytes(2 * 1024), "2.0 KiB");
        assert_eq!(human_bytes(3 * 1024 * 1024), "3.0 MiB");
    }

    #[test]
    fn disk_available_reads_the_current_directory() {
        let space = disk_available(Path::new(".")).expect("statvfs do diretório atual");
        assert!(space.1 > 0);
    }

    fn fake_http(response: &'static str) -> (SocketAddr, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener de teste");
        let address = listener.local_addr().expect("endereço do listener");
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                let _ = stream.write_all(response.as_bytes());
            }
        });
        (address, handle)
    }

    #[test]
    fn probe_distinguishes_cais_from_another_process() {
        let (address, handle) = fake_http(
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
        );
        assert_eq!(probe_cais(address), PortProbe::Other);
        handle.join().expect("thread do listener");

        let (address, handle) =
            fake_http("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        assert_eq!(probe_cais(address), PortProbe::Other);
        handle.join().expect("thread do listener");

        let (address, handle) = fake_http(
            "HTTP/1.1 200 OK\r\nContent-Length: 78\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"status\":\"ok\",\"version\":\"0.1.0\",\"commit\":\"abc1234\",\"uptime_seconds\":1}",
        );
        assert_eq!(
            probe_cais(address),
            PortProbe::Cais {
                version: "0.1.0".to_string(),
                commit: "abc1234".to_string()
            }
        );
        handle.join().expect("thread do listener");
    }

    #[test]
    fn probe_sanitizes_health_fields_and_has_a_total_deadline() {
        let (address, handle) = fake_http(
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"status\":\"ok\",\"version\":\"\\u001b[31m0.1.0\",\"commit\":\"abc\\u0007def\",\"uptime_seconds\":1}",
        );
        match probe_cais(address) {
            PortProbe::Cais { version, commit } => {
                assert!(!version.contains('\u{1b}'));
                assert!(version.chars().count() <= 32);
                assert!(!commit.contains('\u{7}'));
                assert!(commit.chars().count() <= 7);
            }
            other => panic!("sonda deveria ser Cais: {other:?}"),
        }
        handle.join().expect("thread do listener");

        let listener = TcpListener::bind("127.0.0.1:0").expect("listener trickle");
        let address = listener.local_addr().expect("endereço trickle");
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n",
                );
                for _ in 0..100 {
                    if stream.write_all(b"x").is_err() {
                        break;
                    }
                    let _ = stream.flush();
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
        let started = Instant::now();
        let result = probe_cais(address);
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(result, PortProbe::Other);
        handle.join().expect("thread trickle");
    }

    #[test]
    fn nested_mounts_are_detected_below_the_data_dir() {
        let mountinfo = concat!(
            "36 35 0:32 / /srv/cais rw - ext4 /dev/root\n",
            "37 36 0:33 / /srv/cais/vol rw - ext4 /dev/vol\n",
            "38 36 0:34 / /srv/cais-other rw - ext4 /dev/outro\n",
        );
        assert_eq!(
            nested_mounts_in(mountinfo, Path::new("/srv/cais")),
            vec!["/srv/cais/vol".to_string()]
        );
    }

    #[test]
    fn purge_raw_refuses_system_prefixes_and_relative_paths() {
        for path in [
            "/",
            "/bin",
            "/boot",
            "/dev",
            "/etc",
            "/etc/ssl/cais",
            "/etc/systemd/system/cais",
            "/home",
            "/lib",
            "/lib64",
            "/media",
            "/mnt",
            "/opt",
            "/proc",
            "/root",
            "/run",
            "/sbin",
            "/srv",
            "/sys",
            "/tmp",
            "/usr",
            "/usr/local",
            "/usr/local/cais",
            "/var",
            "/var/cais",
            "/var/lib",
            "/var/lib/cais/sub",
            "/var/log",
            "/etc/cais",
            "/etc/systemd",
            "/etc/systemd/system",
        ] {
            assert!(
                raw_purge_path_reason(Path::new(path)).is_some(),
                "purge deveria recusar {path}"
            );
        }

        for path in ["/var/lib/cais", "/srv/cais", "/data/cais", "/opt/cais"] {
            assert!(
                raw_purge_path_reason(Path::new(path)).is_none(),
                "caminho bruto deveria passar para a checagem de posse: {path}"
            );
        }

        for path in ["/cais", "/data", "cais", "./cais", "../work/cais", "."] {
            assert!(
                raw_purge_path_reason(Path::new(path)).is_some(),
                "caminho relativo deveria ser recusado: {path}"
            );
        }
    }

    #[test]
    fn purge_refuses_markerless_or_unsafe_parent_directory() {
        let directory = tempfile::tempdir().expect("diretório temporário");
        let data = directory.path().join("cais");
        fs::create_dir(&data).expect("data_dir de teste");

        let missing = validate_purge_data_dir(&data).expect_err("sem marcador");
        assert!(missing.contains("marcador"), "{missing}");

        for suffix in ["cais-evil", "cais-"] {
            let candidate = directory.path().join(suffix);
            fs::create_dir(&candidate).expect("diretório sem marcador");
            let error = validate_purge_data_dir(&candidate).expect_err("sem marcador");
            assert!(error.contains("marcador"), "{error}");
        }

        fs::write(data.join(OWNERSHIP_MARKER), "cais\n").expect("marcador");
        let unsafe_parent = validate_purge_data_dir(&data).expect_err("pai do usuário");
        assert!(unsafe_parent.contains("root"), "{unsafe_parent}");
    }

    #[test]
    fn purge_ancestor_rule_allows_only_root_entries_in_sticky_dirs() {
        assert!(ancestor_mode_is_safe(0, 0o755, 1234, false));
        assert!(!ancestor_mode_is_safe(1234, 0o755, 1234, false));
        assert!(ancestor_mode_is_safe(0, 0o1777, 0, false));
        assert!(!ancestor_mode_is_safe(0, 0o1777, 1234, false));
        assert!(!ancestor_mode_is_safe(0, 0o1777, 0, true));
        assert!(!ancestor_mode_is_safe(0, 0o0775, 0, false));
    }

    #[test]
    fn purge_refuses_attacker_owned_grandparent() {
        let directory = tempfile::tempdir().expect("diretório temporário");
        let intermediate = directory.path().join("bar");
        let data = intermediate.join("cais");
        fs::create_dir(&intermediate).expect("bar");
        fs::create_dir(&data).expect("cais");
        fs::write(data.join(OWNERSHIP_MARKER), "cais\n").expect("marcador");

        let error = validate_ancestors(&data).expect_err("ancestral do usuário");
        assert!(error.contains("ancestral"), "{error}");
    }

    #[test]
    fn purge_refuses_symlink_and_mountpoint() {
        let directory = tempfile::tempdir().expect("diretório temporário");
        let data = directory.path().join("cais");
        fs::create_dir(&data).expect("data_dir de teste");
        fs::write(data.join(OWNERSHIP_MARKER), "cais\n").expect("marcador");
        let link = directory.path().join("link-cais");
        std::os::unix::fs::symlink(&data, &link).expect("symlink de teste");
        assert!(
            validate_purge_data_dir(&link)
                .expect_err("symlink")
                .contains("symlink")
        );

        #[cfg(target_os = "linux")]
        assert!(is_mountpoint(Path::new("/proc")));
    }

    #[test]
    fn unit_mentions_quoted_and_plain_paths() {
        let text = "ReadWritePaths=/var/lib/cais\nReadWritePaths=\"/srv/meus dados\"\n";
        assert!(unit_mentions_path(text, Path::new("/var/lib/cais")));
        assert!(unit_mentions_path(text, Path::new("/srv/meus dados")));
        assert!(!unit_mentions_path(text, Path::new("/srv/outro")));
    }
}
