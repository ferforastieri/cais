use anyhow::{Context, Result};
use cais_api::{
    AppState,
    config::{Config, LogFormat, current_username, is_root},
    http::health::BUILD_COMMIT,
    router,
};
use tokio::net::TcpListener;
use tracing_subscriber::{EnvFilter, layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<()> {
    let config = Config::load().context("configuração inválida")?;
    init_tracing(&config)?;
    check_service_user(&config);

    let bind = config.bind;
    let roots = config.roots.len();

    let listener = TcpListener::bind(bind)
        .await
        .with_context(|| format!("não foi possível escutar em {bind}"))?;

    let state = AppState::from_config(config)?;

    tracing::info!(
        versao = env!("CARGO_PKG_VERSION"),
        commit = BUILD_COMMIT,
        endereco = %bind,
        raizes = roots,
        "Cais iniciado"
    );

    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("falha ao servir a API")?;

    tracing::info!("Cais encerrado");

    Ok(())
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

    if is_root() {
        tracing::warn!("processo rodando como root; use um usuário de serviço dedicado");
    }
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
