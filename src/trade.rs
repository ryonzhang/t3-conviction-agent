use crate::host::interfaces::{http_with_placeholders as hwp, logging};
use crate::host::{interfaces::kv_store, tenant::tenant_context};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Debug, Deserialize)]
pub struct TradeRequest {
    pub symbol: String,
    pub side: String,       // "buy" | "sell"
    pub qty: f64,           // units (e.g. 0.01 BTC)
    pub notional_usd: f64,  // USD equivalent at signal time
    pub conviction: f64,    // calibrated probability [0, 1]
    pub signal_ts: u64,     // unix timestamp of signal
}

#[derive(Debug, Serialize)]
pub struct TradeResult {
    pub ok: bool,
    pub order_id: Option<String>,
    pub rejection_reason: Option<String>,
    pub mandate_snapshot: MandateSnapshot,
}

#[derive(Debug, Serialize)]
pub struct MandateSnapshot {
    pub conviction_required: f64,
    pub conviction_presented: f64,
    pub max_position_usd: f64,
    pub notional_usd: f64,
    pub daily_loss_remaining_usd: f64,
    pub symbol_allowed: bool,
}

const ALPACA_BASE: &str = "https://paper-api.alpaca.markets/v2";

fn get_api_key() -> Result<String, String> {
    let tid = tenant_context::tenant_did();
    let map = format!("z:{}:secrets", hex::encode(&tid));
    let bytes = kv_store::get(&map, b"alpaca_api_key")
        .map_err(|e| format!("kv read api key: {e}"))?
        .ok_or("alpaca_api_key not in secrets — seed it via the tenant SDK")?;
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

pub fn execute_trade(input: &[u8]) -> Result<Vec<u8>, String> {
    let req: TradeRequest =
        serde_json::from_slice(input).map_err(|e| format!("parse trade request: {e}"))?;

    // Load current mandate
    let mut mandate = crate::mandate::load()?;

    let snapshot = MandateSnapshot {
        conviction_required: mandate.min_conviction,
        conviction_presented: req.conviction,
        max_position_usd: mandate.max_position_usd,
        notional_usd: req.notional_usd,
        daily_loss_remaining_usd: mandate.daily_loss_limit_usd + mandate.daily_pnl_usd,
        symbol_allowed: mandate.allowed_symbols.contains(&req.symbol),
    };

    // ── Mandate gate 1: symbol whitelist ─────────────────────────────────────
    if !snapshot.symbol_allowed {
        let _ = logging::info(&format!("REJECTED: symbol {} not in mandate", req.symbol));
        let result = TradeResult {
            ok: false,
            order_id: None,
            rejection_reason: Some(format!("{} not in allowed_symbols", req.symbol)),
            mandate_snapshot: snapshot,
        };
        return Ok(serde_json::to_vec(&result).unwrap());
    }

    // ── Mandate gate 2: conviction threshold ─────────────────────────────────
    if req.conviction < mandate.min_conviction {
        let _ = logging::info(&format!(
            "REJECTED: conviction {:.3} < required {:.3}",
            req.conviction, mandate.min_conviction
        ));
        let result = TradeResult {
            ok: false,
            order_id: None,
            rejection_reason: Some(format!(
                "conviction {:.3} below minimum {:.3}",
                req.conviction, mandate.min_conviction
            )),
            mandate_snapshot: snapshot,
        };
        return Ok(serde_json::to_vec(&result).unwrap());
    }

    // ── Mandate gate 3: position size ────────────────────────────────────────
    if req.notional_usd > mandate.max_position_usd {
        let _ = logging::info(&format!(
            "REJECTED: notional ${} > max ${}", req.notional_usd, mandate.max_position_usd
        ));
        let result = TradeResult {
            ok: false,
            order_id: None,
            rejection_reason: Some(format!(
                "notional ${:.2} exceeds max position ${:.2}",
                req.notional_usd, mandate.max_position_usd
            )),
            mandate_snapshot: snapshot,
        };
        return Ok(serde_json::to_vec(&result).unwrap());
    }

    // ── Mandate gate 4: daily loss limit ─────────────────────────────────────
    if mandate.daily_pnl_usd <= -mandate.daily_loss_limit_usd {
        let _ = logging::info("REJECTED: daily loss limit hit");
        let result = TradeResult {
            ok: false,
            order_id: None,
            rejection_reason: Some("daily loss limit reached — agent halted".to_string()),
            mandate_snapshot: snapshot,
        };
        return Ok(serde_json::to_vec(&result).unwrap());
    }

    // ── All gates passed — execute via http-with-placeholders ────────────────
    // The Alpaca API key is injected by T3N from the user's secrets map.
    // It NEVER enters this WASM contract's memory.
    let _ = logging::info(&format!(
        "APPROVED: {} {} {} (conviction={:.3})",
        req.side, req.qty, req.symbol, req.conviction
    ));

    let order_body = json!({
        "symbol": req.symbol.replace("/", ""),   // BTC/USD → BTCUSD
        "qty": req.qty.to_string(),
        "side": req.side,
        "type": "market",
        "time_in_force": "gtc"
    });

    let resp = hwp::call(&hwp::Request {
        method: hwp::Verb::Post,
        url: format!("{ALPACA_BASE}/orders"),
        headers: Some(vec![
            ("APCA-API-KEY-ID".to_string(),    "{{secrets.alpaca_api_key}}".to_string()),
            ("APCA-API-SECRET-KEY".to_string(), "{{secrets.alpaca_secret_key}}".to_string()),
            ("Content-Type".to_string(),        "application/json".to_string()),
        ]),
        payload: Some(
            serde_json::to_vec(&order_body).map_err(|e| format!("serialize body: {e}"))?
        ),
    })
    .map_err(|e| format_hwp_error(e))?;

    if resp.code < 200 || resp.code >= 300 {
        let body = String::from_utf8_lossy(&resp.payload);
        return Err(format!("Alpaca error: HTTP {} — {body}", resp.code));
    }

    // Parse the order id from Alpaca response
    let order_resp: serde_json::Value =
        serde_json::from_slice(&resp.payload).map_err(|e| format!("parse order resp: {e}"))?;
    let order_id = order_resp["id"].as_str().unwrap_or("unknown").to_string();

    // Update daily P&L tracker (approximate — real settlement comes from webhook)
    // For a buy we track potential exposure; for a sell we'll see realized P&L later.
    // This is a conservative "reserved loss" approach for daily limit tracking.
    mandate.daily_pnl_usd -= req.notional_usd * 0.001; // assume worst-case 0.1% cost
    crate::mandate::save(&mandate)?;

    let _ = logging::info(&format!("ORDER PLACED: {order_id}"));

    let result = TradeResult {
        ok: true,
        order_id: Some(order_id),
        rejection_reason: None,
        mandate_snapshot: snapshot,
    };
    Ok(serde_json::to_vec(&result).unwrap())
}

fn format_hwp_error(e: hwp::HttpError) -> String {
    match e {
        hwp::HttpError::EgressDenied(host) => format!("egress denied for {host}"),
        hwp::HttpError::PlaceholderDenied(m) => format!("placeholder not permitted: {m}"),
        hwp::HttpError::PlaceholderUnknown(f) => format!("secret field not found: {f}"),
        hwp::HttpError::PlaceholderNoUserContext => "no user context for placeholder resolution".to_string(),
        hwp::HttpError::UpstreamError(r) => format!("upstream: {r}"),
    }
}
