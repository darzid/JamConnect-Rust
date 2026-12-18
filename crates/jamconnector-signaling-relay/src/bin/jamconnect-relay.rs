//! Standalone binary for the JamConnect stateless Rendezvous signaling relay.

use jamconnector_signaling_relay::{RelayServer, RelayServerConfig};
use std::env;
use std::net::SocketAddr;
use std::process::ExitCode;
use std::time::Duration;

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("jamconnect-relay error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let mut config = RelayServerConfig::default();

    if let Ok(val) = env::var("JAMCONNECT_RELAY_BIND") {
        config.bind_addr = val
            .parse::<SocketAddr>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_BIND '{val}': {e}"))?;
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_TTL_SECS") {
        let secs = val
            .parse::<u64>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_TTL_SECS '{val}': {e}"))?;
        config.session_ttl = Duration::from_secs(secs.max(1));
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_MAX_SESSIONS") {
        config.max_sessions = val
            .parse::<usize>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_MAX_SESSIONS '{val}': {e}"))?;
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_MAX_PAYLOAD_BYTES") {
        config.max_payload_bytes = val
            .parse::<usize>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_MAX_PAYLOAD_BYTES '{val}': {e}"))?;
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_RATE_LIMIT_REQUESTS") {
        config.rate_limit_max_requests = val
            .parse::<usize>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_RATE_LIMIT_REQUESTS '{val}': {e}"))?;
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_RATE_LIMIT_WINDOW_SECS") {
        let secs = val
            .parse::<u64>()
            .map_err(|e| format!("invalid JAMCONNECT_RELAY_RATE_LIMIT_WINDOW_SECS '{val}': {e}"))?;
        config.rate_limit_window = Duration::from_secs(secs.max(1));
    }
    if let Ok(val) = env::var("JAMCONNECT_RELAY_TRUST_FORWARDED_FOR") {
        config.trust_forwarded_for = matches!(val.as_str(), "1" | "true" | "TRUE" | "yes");
    }

    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print_usage();
                return Ok(());
            }
            "--bind" => {
                let val = next_arg(&mut args, "--bind")?;
                config.bind_addr = val
                    .parse::<SocketAddr>()
                    .map_err(|e| format!("invalid --bind '{val}': {e}"))?;
            }
            "--ttl-secs" => {
                let val = next_arg(&mut args, "--ttl-secs")?;
                let secs = val
                    .parse::<u64>()
                    .map_err(|e| format!("invalid --ttl-secs '{val}': {e}"))?;
                config.session_ttl = Duration::from_secs(secs.max(1));
            }
            "--max-sessions" => {
                let val = next_arg(&mut args, "--max-sessions")?;
                config.max_sessions = val
                    .parse::<usize>()
                    .map_err(|e| format!("invalid --max-sessions '{val}': {e}"))?;
            }
            "--max-payload-bytes" => {
                let val = next_arg(&mut args, "--max-payload-bytes")?;
                config.max_payload_bytes = val
                    .parse::<usize>()
                    .map_err(|e| format!("invalid --max-payload-bytes '{val}': {e}"))?;
            }
            "--rate-limit-requests" => {
                let val = next_arg(&mut args, "--rate-limit-requests")?;
                config.rate_limit_max_requests = val
                    .parse::<usize>()
                    .map_err(|e| format!("invalid --rate-limit-requests '{val}': {e}"))?;
            }
            "--rate-limit-window-secs" => {
                let val = next_arg(&mut args, "--rate-limit-window-secs")?;
                let secs = val
                    .parse::<u64>()
                    .map_err(|e| format!("invalid --rate-limit-window-secs '{val}': {e}"))?;
                config.rate_limit_window = Duration::from_secs(secs.max(1));
            }
            "--trust-forwarded-for" => {
                config.trust_forwarded_for = true;
            }
            other => return Err(format!("unknown argument '{other}' (run with --help)")),
        }
    }

    let server = RelayServer::bind(config.clone())
        .await
        .map_err(|e| e.to_string())?;
    let addr = server.local_addr();
    eprintln!(
        "jamconnect-relay listening on http://{addr} (ttl={}s, max_sessions={}, max_payload={}B, rate_limit={}/{}s)",
        config.session_ttl.as_secs(),
        config.max_sessions,
        config.max_payload_bytes,
        config.rate_limit_max_requests,
        config.rate_limit_window.as_secs()
    );

    server
        .serve(shutdown_signal())
        .await
        .map_err(|e| e.to_string())?;
    eprintln!("jamconnect-relay stopped.");
    Ok(())
}

fn next_arg(args: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    args.next()
        .ok_or_else(|| format!("missing value for {flag}"))
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let ctrl_c = tokio::signal::ctrl_c();
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = ctrl_c => {}
                    _ = sigterm.recv() => {}
                }
            }
            Err(_) => {
                let _ = ctrl_c.await;
            }
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn print_usage() {
    println!(
        "\
jamconnect-relay - Stateless ephemeral Rendezvous signaling relay for JamConnect

USAGE:
  jamconnect-relay [OPTIONS]

OPTIONS:
  --bind <ADDR:PORT>               Listen address (default: 127.0.0.1:8787)
  --ttl-secs <SECS>                Ephemeral session TTL in seconds (default: 60)
  --max-sessions <N>               Max active in-memory sessions (default: 4096)
  --max-payload-bytes <BYTES>      Max HTTP request body size (default: 2048)
  --rate-limit-requests <N>        Requests allowed per IP per window (default: 60)
  --rate-limit-window-secs <SECS>  Rate limit sliding window in seconds (default: 10)
  --trust-forwarded-for            Use X-Forwarded-For IP (only behind trusted proxy)
  -h, --help                       Show this help message"
    );
}
