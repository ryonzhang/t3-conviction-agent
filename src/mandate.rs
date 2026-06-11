use crate::host::{interfaces::kv_store, tenant::tenant_context};
use serde::{Deserialize, Serialize};

/// Trading mandate constraints stored per tenant in T3N.
/// The user sets these once; the TEE contract enforces them on every trade.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Mandate {
    /// Allowed trading symbols, e.g. ["BTC/USD", "ETH/USD"]
    pub allowed_symbols: Vec<String>,
    /// Minimum calibrated conviction score required to execute [0.0, 1.0]
    pub min_conviction: f64,
    /// Maximum single-trade notional in USD
    pub max_position_usd: f64,
    /// Maximum cumulative daily loss in USD before the agent is halted
    pub daily_loss_limit_usd: f64,
    /// Cumulative realized P&L today (updated after each trade)
    pub daily_pnl_usd: f64,
}

fn map_name() -> String {
    let tid = tenant_context::tenant_did();
    format!("z:{}:mandate", hex::encode(&tid))
}

pub fn get_mandate() -> Result<Vec<u8>, String> {
    use crate::host::interfaces::logging;
    let map = map_name();
    let bytes = kv_store::get(&map, b"mandate")
        .map_err(|e| format!("kv read: {e}"))?
        .ok_or("mandate not found — call set-mandate first")?;
    let _ = logging::info("mandate read");
    Ok(bytes)
}

pub fn set_mandate(input: &[u8]) -> Result<Vec<u8>, String> {
    let mandate: Mandate =
        serde_json::from_slice(input).map_err(|e| format!("parse mandate: {e}"))?;
    let serialized =
        serde_json::to_vec(&mandate).map_err(|e| format!("serialize mandate: {e}"))?;
    let map = map_name();
    kv_store::set(&map, b"mandate", &serialized)
        .map_err(|e| format!("kv write mandate: {e}"))?;
    Ok(b"{\"ok\":true}".to_vec())
}

pub fn load() -> Result<Mandate, String> {
    let bytes = get_mandate()?;
    serde_json::from_slice(&bytes).map_err(|e| format!("deserialize mandate: {e}"))
}

pub fn save(mandate: &Mandate) -> Result<(), String> {
    let serialized =
        serde_json::to_vec(mandate).map_err(|e| format!("serialize mandate: {e}"))?;
    let map = map_name();
    kv_store::set(&map, b"mandate", &serialized)
        .map_err(|e| format!("kv write mandate: {e}"))
}
