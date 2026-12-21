mod cache;
mod chain;
mod checkout;
mod config;
mod endpoints;
mod http;
mod kani_proofs;
mod ledger;
mod pricing;
mod rate_limit;
mod session;
mod upstreams;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::checkout::{stop_expired_jobs, sweep_ledger};
use crate::config::load_gateway_config;
use crate::http::{AppState, build_router};
use crate::ledger::{Ledger, now_unix_seconds};
use crate::upstreams::{FacilitatorClient, NosanaClient};

async fn wait_for_shutdown_signal() -> &'static str {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let sigterm = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut stream) => {
                let _ = stream.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let sigterm = std::future::pending::<()>();

    tokio::select! {
        _ = sigterm => "SIGTERM",
        _ = ctrl_c => "SIGINT",
    }
}

fn spawn_sweep_loop<TaskFn, TaskFut>(
    interval_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
    mut task: TaskFn,
) -> tokio::task::JoinHandle<()>
where
    TaskFn: FnMut() -> TaskFut + Send + 'static,
    TaskFut: std::future::Future<Output = ()> + Send + 'static,
{
    tokio::spawn(async move {
        let interval = Duration::from_millis(interval_ms);
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            task().await;
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
            }
        }
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let environment: HashMap<String, String> = std::env::vars().collect();
    let config = match load_gateway_config(&environment) {
        Ok(parsed) => parsed,
        Err(reason) => {
            eprintln!("[main] configuration error: {reason}");
            std::process::exit(1);
        }
    };

    let http_client = match reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .build()
    {
        Ok(client) => client,
        Err(client_error) => {
            eprintln!("[main] failed to build HTTP client: {client_error}");
            std::process::exit(1);
        }
    };

    let ledger = match Ledger::open(&config.settlement_db_path) {
        Ok(opened) => Arc::new(opened),
        Err(reason) => {
            eprintln!("[main] ledger open error: {reason}");
            std::process::exit(1);
        }
    };

    let nosana = Arc::new(NosanaClient::new(
        http_client.clone(),
        config.network.clone(),
        config.nosana_api_key.clone(),
    ));
    let facilitator = Arc::new(FacilitatorClient::new(
        http_client,
        config.facilitator_url.clone(),
        config.network.clone(),
        config.treasury_address.clone(),
    ));

    let state = Arc::new(AppState::new(
        config.clone(),
        Arc::clone(&nosana),
        Arc::clone(&facilitator),
        Arc::clone(&ledger),
    ));

    let bind_addr = SocketAddr::from(([0, 0, 0, 0], config.port));
    let listener = match TcpListener::bind(bind_addr).await {
        Ok(bound) => bound,
        Err(bind_error) => {
            eprintln!("[main] failed to bind {bind_addr}: {bind_error}");
            std::process::exit(1);
        }
    };
    let actual_port = listener.local_addr().map(|addr| addr.port()).unwrap_or(config.port);
    println!(
        "[main] nosana-x402-gateway on port {actual_port}: network={} facilitator={} payTo={}",
        config.network.name.as_str(),
        config.facilitator_url,
        config.treasury_address
    );
    if config.nosana_api_key.is_none() {
        eprintln!(
            "[main] NOSANA_API_KEY is not set: quotes are served but every payment is refused before settlement"
        );
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let warm_state = Arc::clone(&state);
    let warm_handle = tokio::spawn(async move {
        warm_state.warm_caches().await;
    });

    let ledger_for_sweep = Arc::clone(&ledger);
    let nosana_for_sweep = Arc::clone(&nosana);
    let ledger_sweep_handle = spawn_sweep_loop(
        config.ledger_sweep_interval_ms,
        shutdown_rx.clone(),
        move || {
            let ledger_ref = Arc::clone(&ledger_for_sweep);
            let nosana_ref = Arc::clone(&nosana_for_sweep);
            async move {
                let _ = sweep_ledger(&ledger_ref, &nosana_ref).await;
            }
        },
    );

    let ledger_for_expiry = Arc::clone(&ledger);
    let nosana_for_expiry = Arc::clone(&nosana);
    let expiry_sweep_handle = spawn_sweep_loop(
        config.expiry_sweep_interval_ms,
        shutdown_rx.clone(),
        move || {
            let ledger_ref = Arc::clone(&ledger_for_expiry);
            let nosana_ref = Arc::clone(&nosana_for_expiry);
            async move {
                let _ = stop_expired_jobs(&ledger_ref, &nosana_ref, now_unix_seconds()).await;
            }
        },
    );

    let router = build_router(Arc::clone(&state));
    let shutdown_tx_for_signal = shutdown_tx.clone();
    let serve_result = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        let signal_name = wait_for_shutdown_signal().await;
        println!(
            "[main] {signal_name}: finishing in-flight requests, checkouts and sweeps, then closing the ledger"
        );
        let _ = shutdown_tx_for_signal.send(true);
    })
    .await;

    if let Err(serve_error) = serve_result {
        eprintln!("[main] server error: {serve_error}");
    }

    let _ = shutdown_tx.send(true);
    warm_handle.abort();
    state.checkout_ctx.drain().await;
    let _ = ledger_sweep_handle.await;
    let _ = expiry_sweep_handle.await;
}
