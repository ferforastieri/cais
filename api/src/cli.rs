//! Comandos de operação instalada: `status`, `doctor` e `uninstall`.
//!
//! Eles não sobem o servidor e não dependem de variáveis de sessão. A ideia é
//! dar ao operador o mesmo tipo de resposta que `systemctl status` e um
//! instalador deixam à mão, sem abrir o banco para escrita.

use std::{
    env,
    ffi::CString,
    fs,
    net::{IpAddr, SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use anyhow::{Result, bail};

use crate::{config::Config, db};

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
/// Nome usado no systemctl.
pub const SERVICE_NAME: &str = "cais";
/// Usuário de serviço criado pelo instalador.
pub const SERVICE_USER: &str = "cais";
/// Abaixo disso o doctor considera o disco em estado crítico.
const DISK_FAIL_BYTES: u64 = 256 * 1024 * 1024;
/// Abaixo disso o doctor avisa, mas não falha.
const DISK_WARN_BYTES: u64 = 1024 * 1024 * 1024;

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

    let listening = health_reachable(config.bind);
    println!(
        "escutando em {}: {}",
        config.bind,
        if listening { "sim" } else { "não" }
    );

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
        let canonical = fs::canonicalize(&data_dir).unwrap_or_else(|_| data_dir.clone());
        if let Some(reason) = purge_target_reason(&canonical) {
            eprintln!("[falha] purge recusado: {reason}");
            eprintln!(
                "       O purge só remove data_dir absoluto cujo último diretório seja cais ou comece com cais-. Remova manualmente depois de conferir o caminho."
            );
            return 1;
        }
        canonical
    } else {
        data_dir.clone()
    };

    println!("Plano de remoção:");
    println!("  para o serviço e desabilita: {SERVICE_NAME}");
    println!("  remove: {UNIT_FILE}");
    println!("  remove: {UNIT_DROPIN_DIR}/");
    println!("  remove: {DEFAULT_BINARY}");
    println!("  remove: {DEFAULT_BINARY}.previous (se existir)");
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
        run_ignoring_status("systemctl", &["disable", "--now", SERVICE_NAME]);
        run_ignoring_status("systemctl", &["daemon-reload"]);
        run_ignoring_status("systemctl", &["reset-failed", SERVICE_NAME]);
    } else {
        println!("[aviso] systemd indisponível; removendo apenas os arquivos.");
    }

    failures += remove_path(Path::new(UNIT_FILE), "unit");
    failures += remove_dir_if_exists(Path::new(UNIT_DROPIN_DIR), "drop-ins");
    failures += remove_path(Path::new(DEFAULT_BINARY), "binário");
    failures += remove_path(
        Path::new(&format!("{DEFAULT_BINARY}.previous")),
        "binário anterior",
    );

    if options.purge {
        let root_inside_data = roots.iter().any(|root| root.path.starts_with(&purge_dir));
        if root_inside_data {
            eprintln!(
                "[falha] uma raiz configurada está dentro de {}; purge cancelado para não apagar dados.",
                purge_dir.display()
            );
            failures += 1;
        } else {
            failures += remove_dir_if_exists(Path::new(CONFIG_DIR), "configuração");
            failures += remove_dir_if_exists(&purge_dir, "dados");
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
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            if health_reachable(bind) {
                report.ok("porta", format!("{bind} ocupada e aceitando conexões"));
            } else {
                report.fail(
                    "porta",
                    format!("{bind} ocupada, mas ninguém aceita conexão"),
                );
            }
        }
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

/// O purge apaga `data_dir` inteiro. Para não transformar um caminho errado em
/// perda de sistema, só aceita um diretório final claramente do app: `cais`
/// ou `cais-*`, absoluto e fora da configuração/unit do próprio Cais.
fn purge_target_reason(data_dir: &Path) -> Option<String> {
    if !data_dir.is_absolute() {
        return Some(format!("data_dir relativo: {}", data_dir.display()));
    }

    if data_dir == Path::new("/") {
        return Some("data_dir é a raiz do filesystem".to_string());
    }

    let Some(name) = data_dir.file_name().and_then(|name| name.to_str()) else {
        return Some(format!(
            "data_dir sem nome de diretório final: {}",
            data_dir.display()
        ));
    };

    if name != "cais" && !name.starts_with("cais-") {
        return Some(format!(
            "o diretório final de {} precisa ser cais ou começar com cais-",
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

fn health_reachable(bind: SocketAddr) -> bool {
    let target = if bind.ip().is_unspecified() {
        match bind.ip() {
            IpAddr::V4(_) => SocketAddr::from(([127, 0, 0, 1], bind.port())),
            IpAddr::V6(_) => SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], bind.port())),
        }
    } else {
        bind
    };

    TcpStream::connect_timeout(&target, Duration::from_millis(300)).is_ok()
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

    #[test]
    fn purge_target_refuses_system_directories() {
        for path in [
            "/",
            "/bin",
            "/boot",
            "/dev",
            "/etc",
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
            "/var",
            "/var/lib",
            "/var/log",
            "/etc/cais",
            "/etc/systemd",
            "/etc/systemd/system",
        ] {
            assert!(
                purge_target_reason(Path::new(path)).is_some(),
                "purge deveria recusar {path}"
            );
        }
    }

    #[test]
    fn purge_target_accepts_only_app_owned_leaf_names() {
        for path in [
            "/var/lib/cais",
            "/srv/cais",
            "/opt/cais",
            "/home/operador/cais",
            "/data/cais-dados",
        ] {
            assert!(
                purge_target_reason(Path::new(path)).is_none(),
                "purge deveria aceitar {path}"
            );
        }

        for path in ["/var/lib/arquivos", "storage"] {
            assert!(
                purge_target_reason(Path::new(path)).is_some(),
                "purge deveria recusar {path}"
            );
        }
    }

    #[test]
    fn unit_mentions_quoted_and_plain_paths() {
        let text = "ReadWritePaths=/var/lib/cais\nReadWritePaths=\"/srv/meus dados\"\n";
        assert!(unit_mentions_path(text, Path::new("/var/lib/cais")));
        assert!(unit_mentions_path(text, Path::new("/srv/meus dados")));
        assert!(!unit_mentions_path(text, Path::new("/srv/outro")));
    }
}
