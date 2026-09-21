use loxi_orchestrator::run_server;
use std::sync::{atomic::AtomicUsize, Arc};

#[tokio::main]
async fn main() {
    // Default to port 3005 for standalone mode
    let port = std::env::var("LOXI_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(3005);
    run_server(port, Arc::new(AtomicUsize::new(0))).await;
}
