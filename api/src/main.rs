use anyhow::Context;
use cais_api::{
    config::{Config, ensure_data_dir},
    db, router,
};
use tokio::net::TcpListener;
use tracing_subscriber::{EnvFilter, layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::registry()
        .with(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .with(tracing_subscriber::fmt::layer())
        .init();

    let config = Config::from_env().context("configuração inválida")?;
    ensure_data_dir(&config.data_dir)?;

    let _database = db::open(&config.database_path()).context("não foi possível abrir o SQLite")?;

    let listener = TcpListener::bind(config.bind)
        .await
        .with_context(|| format!("não foi possível escutar em {}", config.bind))?;

    tracing::info!(endereco = %config.bind, "API do Cais iniciada");

    axum::serve(listener, router())
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("falha ao servir a API")?;

    Ok(())
}

async fn shutdown_signal() {
    if let Err(error) = tokio::signal::ctrl_c().await {
        tracing::warn!(%error, "não foi possível registrar o sinal de parada");
    }
}
