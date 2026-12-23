use anyhow::{Context, Result};
use cais_api::{
    AppState, cli,
    config::{Config, LogFormat, current_username, ensure_data_dir, ensure_not_root, is_root},
    filesystem,
    http::health::BUILD_COMMIT,
    router,
};
use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
use tokio::net::TcpListener;
use tracing_subscriber::{EnvFilter, layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None | Some("serve") => {
            if args.len() > 1 {
                eprintln!("uso: cais [serve]");
                std::process::exit(2);
            }
        }
        Some("status") => {
            require_no_extra_args(&args, "cais status");
            restore_sigpipe();
            std::process::exit(cli::status());
        }
        Some("doctor") => {
            require_no_extra_args(&args, "cais doctor");
            restore_sigpipe();
            std::process::exit(cli::doctor());
        }
        Some("uninstall") => {
            restore_sigpipe();
            std::process::exit(cli::uninstall(&args[1..]));
        }
        Some("update") => {
            restore_sigpipe();
            std::process::exit(cli::update_command(&args[1..]));
        }
        Some("mcp") => {
            restore_sigpipe();
            std::process::exit(cli::mcp_command(&args[1..]));
        }
        Some("--help" | "-h" | "help") => {
            restore_sigpipe();
            cli::print_help();
            return Ok(());
        }
        Some("--version" | "-V") => {
            restore_sigpipe();
            cli::version();
            return Ok(());
        }
        Some(other) => {
            eprintln!("comando desconhecido: {other}");
            cli::print_help();
            std::process::exit(2);
        }
    }

    let config = Config::load().context("configuração inválida")?;
    init_tracing(&config)?;
    filesystem::ensure_secure_open_support().context("plataforma sem suporte")?;
    config.warn_dangerous_roots();

    let running_as_root = is_root();
    ensure_not_root(running_as_root, config.allow_root).context("configuração insegura")?;
    if running_as_root {
        tracing::warn!(
            "processo rodando como root por allow_root = true; use apenas em desenvolvimento"
        );
    }
    if config.allow_insecure_cookies {
        tracing::warn!(
            "allow_insecure_cookies = true; cookies sem Secure são permitidos; use apenas em desenvolvimento"
        );
    }
    check_service_user(&config);

    let bind = config.bind;
    let roots = config.roots.len();

    // Uma segunda instância não pode migrar o banco antes de falhar no bind.
    ensure_data_dir(&config.data_dir)?;
    let _instance_lock = acquire_instance_lock(&config.data_dir)?;

    // Abre o banco/migra antes de escutar: uma migração longa não pode deixar
    // a porta aceitando conexão sem /health. O updater também tira snapshot
    // antes da troca e restaura no rollback.
    let state = AppState::from_config(config)?;

    let listener = TcpListener::bind(bind)
        .await
        .with_context(|| format!("não foi possível escutar em {bind}"))?;

    spawn_cleanup(state.clone());
    spawn_disk_watch(state.clone());

    tracing::info!(
        versao = env!("CARGO_PKG_VERSION"),
        commit = BUILD_COMMIT,
        endereco = %bind,
        raizes = roots,
        "Cais iniciado"
    );

    axum::serve(
        listener,
        router(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .context("falha ao servir a API")?;

    tracing::info!("Cais encerrado");

    Ok(())
}

/// Os comandos de operação são usados em pipe (`cais status | head`). O Rust
/// ignora SIGPIPE por padrão, então `println!` viraria panic com pipe fechado;
/// restaurar o comportamento POSIX deixa o processo terminar em silêncio.
#[cfg(unix)]
fn restore_sigpipe() {
    // SAFETY: signal(2) com SIG_DFL não acessa memória e não falha.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

#[cfg(not(unix))]
fn restore_sigpipe() {}

fn require_no_extra_args(args: &[String], usage: &str) {
    if args.len() > 1 {
        eprintln!("uso: {usage}");
        std::process::exit(2);
    }
}

fn init_tracing(config: &Config) -> Result<()> {
    let filter = match EnvFilter::try_from_default_env() {
        Ok(filter) => filter,
        Err(_) => EnvFilter::try_new(&config.log_level)
            .context("log_level inválido para o filtro de logs")?,
    };

    let registry = tracing_subscriber::registry().with(filter);
    let initialized = match config.log_format {
        LogFormat::Text => registry
            .with(tracing_subscriber::fmt::layer().with_ansi(false))
            .try_init(),
        LogFormat::Json => registry
            .with(tracing_subscriber::fmt::layer().json().flatten_event(true))
            .try_init(),
    };

    initialized.context("não foi possível iniciar os logs")
}

fn check_service_user(config: &Config) {
    if let Some(expected) = &config.service_user {
        match current_username() {
            Some(actual) if actual == *expected => {}
            Some(actual) => {
                tracing::warn!(
                    esperado = %expected,
                    atual = %actual,
                    "usuário de serviço diferente do configurado"
                );
            }
            None => {
                tracing::warn!(
                    esperado = %expected,
                    "não foi possível identificar o usuário do processo"
                );
            }
        }
    }
}

fn spawn_cleanup(state: AppState) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60 * 60));

        loop {
            interval.tick().await;
            let state = state.clone();
            match tokio::task::spawn_blocking(move || state.cleanup_expired()).await {
                Ok((trash, bytes, uploads)) if trash > 0 || uploads > 0 => {
                    tracing::info!(
                        itens_lixeira = trash,
                        bytes_lixeira = bytes,
                        uploads_temporarios = uploads,
                        "limpeza agendada concluída"
                    );
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::error!(%error, "falha na limpeza agendada");
                }
            }
        }
    });
}

/// Confere o disco a cada cinco minutos e loga só na mudança de estado.
///
/// O alerta fica no journal (`journalctl -u cais`) e também em `/health` e
/// `/api/metrics`. Não há stack externa de métricas.
fn spawn_disk_watch(state: AppState) {
    tokio::spawn(async move {
        let mut previous = String::new();
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(5 * 60));

        loop {
            interval.tick().await;
            let alerts = state.disk_alerts();
            let current = alerts
                .iter()
                .map(|alert| alert.code)
                .collect::<Vec<_>>()
                .join(",");

            if current != previous {
                if alerts.is_empty() && !previous.is_empty() {
                    tracing::info!("disco do data_dir voltou ao normal");
                }
                for alert in &alerts {
                    tracing::warn!(codigo = alert.code, "{}", alert.message);
                }
                previous = current;
            }
        }
    });
}

fn acquire_instance_lock(data_dir: &std::path::Path) -> Result<std::fs::File> {
    let path = data_dir.join(".cais-start.lock");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)
        .context("não foi possível abrir a trava de instância")?;
    // SAFETY: o descritor pertence a `file` e fica aberto enquanto o servidor roda.
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        anyhow::bail!("outra instância do Cais já usa este data_dir");
    }
    Ok(file)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            tracing::warn!(%error, "não foi possível registrar Ctrl+C");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => {
                tracing::warn!(%error, "não foi possível registrar SIGTERM");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    tracing::info!("sinal de parada recebido");
}
