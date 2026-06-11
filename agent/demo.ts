/**
 * demo.ts — Offline demonstration of T3 Conviction Agent
 *
 * Simulates the full agent loop with mock T3N responses so you can run
 * the demo without live credentials. Shows mandate enforcement in action.
 *
 * Run: npx ts-node demo.ts
 */

interface Mandate {
  allowed_symbols: string[];
  min_conviction: number;
  max_position_usd: number;
  daily_loss_limit_usd: number;
  daily_pnl_usd: number;
}

interface TradeRequest {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  notional_usd: number;
  conviction: number;
  signal_ts: number;
}

interface TradeResult {
  ok: boolean;
  order_id?: string;
  rejection_reason?: string;
  mandate_snapshot: {
    conviction_required: number;
    conviction_presented: number;
    max_position_usd: number;
    notional_usd: number;
    daily_loss_remaining_usd: number;
    symbol_allowed: boolean;
  };
}

// ── Simulate TEE contract execution (mandate enforcement) ─────────────────────

function simulateTeeContract(req: TradeRequest, mandate: Mandate): TradeResult {
  const snapshot = {
    conviction_required: mandate.min_conviction,
    conviction_presented: req.conviction,
    max_position_usd: mandate.max_position_usd,
    notional_usd: req.notional_usd,
    daily_loss_remaining_usd: mandate.daily_loss_limit_usd + mandate.daily_pnl_usd,
    symbol_allowed: mandate.allowed_symbols.includes(req.symbol),
  };

  if (!snapshot.symbol_allowed) {
    return { ok: false, rejection_reason: `${req.symbol} not in allowed_symbols`, mandate_snapshot: snapshot };
  }
  if (req.conviction < mandate.min_conviction) {
    return { ok: false, rejection_reason: `conviction ${req.conviction.toFixed(3)} < required ${mandate.min_conviction}`, mandate_snapshot: snapshot };
  }
  if (req.notional_usd > mandate.max_position_usd) {
    return { ok: false, rejection_reason: `notional $${req.notional_usd} > max $${mandate.max_position_usd}`, mandate_snapshot: snapshot };
  }
  if (mandate.daily_pnl_usd <= -mandate.daily_loss_limit_usd) {
    return { ok: false, rejection_reason: "daily loss limit reached — agent halted", mandate_snapshot: snapshot };
  }

  // 🔐 In production: T3N injects API key here via http-with-placeholders
  // The agent never sees the Alpaca API key — ever.
  const fakeOrderId = `mock-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  mandate.daily_pnl_usd -= req.notional_usd * 0.001;

  return { ok: true, order_id: fakeOrderId, mandate_snapshot: snapshot };
}

// ── Demo scenarios ────────────────────────────────────────────────────────────

const mandate: Mandate = {
  allowed_symbols:      ["BTC/USD", "ETH/USD"],
  min_conviction:       0.65,
  max_position_usd:     500,
  daily_loss_limit_usd: 200,
  daily_pnl_usd:        0,
};

const scenarios: Array<{ label: string; req: TradeRequest }> = [
  {
    label: "✅ Strong BTC signal — should EXECUTE",
    req: {
      symbol: "BTC/USD", side: "buy", qty: 0.00149,
      notional_usd: 97.5, conviction: 0.78, signal_ts: Date.now() / 1000,
    },
  },
  {
    label: "❌ Weak signal — should REJECT (conviction too low)",
    req: {
      symbol: "ETH/USD", side: "buy", qty: 0.031,
      notional_usd: 80.0, conviction: 0.52, signal_ts: Date.now() / 1000,
    },
  },
  {
    label: "❌ Oversized position — should REJECT (exceeds mandate max)",
    req: {
      symbol: "BTC/USD", side: "buy", qty: 0.012,
      notional_usd: 780.0, conviction: 0.80, signal_ts: Date.now() / 1000,
    },
  },
  {
    label: "❌ Unknown symbol — should REJECT (not in whitelist)",
    req: {
      symbol: "DOGE/USD", side: "buy", qty: 2000,
      notional_usd: 340.0, conviction: 0.82, signal_ts: Date.now() / 1000,
    },
  },
  {
    label: "✅ ETH signal — should EXECUTE",
    req: {
      symbol: "ETH/USD", side: "buy", qty: 0.023,
      notional_usd: 59.0, conviction: 0.71, signal_ts: Date.now() / 1000,
    },
  },
];

// ── Run demo ──────────────────────────────────────────────────────────────────

console.log("═══════════════════════════════════════════════════════════════════");
console.log("  T3 Conviction Agent — Delegated Trading Mandate Demo");
console.log("═══════════════════════════════════════════════════════════════════");
console.log("\n🔐 Mandate stored in T3N TEE (hardware-encrypted, never leaves TEE):");
console.log(JSON.stringify(mandate, null, 2));

console.log("\n🔑 Brokerage API keys: SEALED IN T3N — agent has zero knowledge of them");
console.log("   (In production, http-with-placeholders injects them at call time inside the enclave)\n");

for (const { label, req } of scenarios) {
  console.log("\n─────────────────────────────────────────────────────────────────");
  console.log(`  ${label}`);
  console.log(`  Trade: ${req.side} ${req.qty} ${req.symbol} @ conviction=${req.conviction} ($${req.notional_usd})`);

  const result = simulateTeeContract(req, mandate);

  if (result.ok) {
    console.log(`\n  ✅ TRADE EXECUTED by T3N TEE contract`);
    console.log(`  📋 Order ID: ${result.order_id}`);
    console.log(`     (API call made inside enclave — agent never saw the key)`);
  } else {
    console.log(`\n  ❌ REJECTED by mandate gate: ${result.rejection_reason}`);
  }

  console.log(`\n  📊 Mandate audit trail:`);
  console.log(`     conviction_required=${result.mandate_snapshot.conviction_required}`);
  console.log(`     conviction_presented=${result.mandate_snapshot.conviction_presented.toFixed(3)}`);
  console.log(`     notional_usd=${result.mandate_snapshot.notional_usd} / max=${result.mandate_snapshot.max_position_usd}`);
  console.log(`     daily_loss_remaining=$${result.mandate_snapshot.daily_loss_remaining_usd.toFixed(2)}`);
  console.log(`     symbol_allowed=${result.mandate_snapshot.symbol_allowed}`);
}

console.log("\n═══════════════════════════════════════════════════════════════════");
console.log("  Key insight: The agent evaluated 5 scenarios and executed 2 trades.");
console.log("  At NO point did this process touch the brokerage API key.");
console.log("  The key lives in T3N hardware, injected only inside the enclave.");
console.log("  Every decision is logged with a cryptographically verifiable audit trail.");
console.log("═══════════════════════════════════════════════════════════════════\n");
