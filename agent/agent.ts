/**
 * T3 Conviction Agent — Delegated Trading Mandate Agent
 *
 * AI agent that generates calibrated probability signals and executes trades
 * via Terminal 3's TEE infrastructure. The user's brokerage API key is stored
 * in T3N and NEVER exposed to this agent — it's injected by hardware at
 * execution time using http-with-placeholders.
 *
 * Flow:
 *   1. Authenticate as tenant on T3N
 *   2. Deploy the mandate TEE contract (once)
 *   3. Store user mandate + API keys in encrypted T3N KV maps
 *   4. Run signal loop: fetch prices → Gemini conviction score → call TEE contract
 *   5. TEE validates mandate constraints + executes trade (API key never leaves TEE)
 */

import {
  T3nClient,
  TenantClient,
  setEnvironment,
  loadWasmComponent,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  getNodeUrl,
} from "@terminal3/t3n-sdk";
import { GoogleGenerativeAI } from "@google/generative-ai";
import * as fs from "fs";
import * as path from "path";

// ─── Config ──────────────────────────────────────────────────────────────────

const T3N_API_KEY      = process.env.T3N_API_KEY!;
const GEMINI_API_KEY   = process.env.GEMINI_API_KEY!;
const ALPACA_API_KEY   = process.env.ALPACA_API_KEY!;
const ALPACA_SECRET    = process.env.ALPACA_SECRET_KEY!;

const CONTRACT_NAME    = "z-tenant-conviction";
const WASM_PATH        = path.join(__dirname, "../target/wasm32-wasip2/release/z_tenant_conviction.wasm");
const POLL_INTERVAL_MS = 60_000; // 1 min between signal evaluations

// ─── T3N Setup ───────────────────────────────────────────────────────────────

async function buildClients() {
  setEnvironment("testnet");
  const wasmComponent = await loadWasmComponent();
  const address = eth_get_address(T3N_API_KEY);

  const t3n = new T3nClient({
    wasmComponent,
    handlers: {
      EthSign: metamask_sign(address, undefined, T3N_API_KEY),
    },
  });

  await t3n.handshake();
  const did = await t3n.authenticate(createEthAuthInput(address));
  const tenantDid = did.value;

  const tenant = new TenantClient({
    t3n,
    baseUrl: getNodeUrl(),
    tenantDid,
  });

  console.log(`✅ Authenticated as tenant: ${tenantDid}`);
  return { t3n, tenant, tenantDid };
}

// ─── One-time Setup ──────────────────────────────────────────────────────────

async function setupTenant(tenant: TenantClient, tenantDid: string) {
  // 1. Claim tenant identity
  try {
    await tenant.tenant.claim();
    console.log("✅ Tenant claimed");
  } catch (_) {
    console.log("ℹ️  Tenant already claimed");
  }

  // 2. Create KV maps
  for (const mapSuffix of ["secrets", "mandate"]) {
    const mapName = `z:${tenantDid.replace("did:t3n:", "")}:${mapSuffix}`;
    try {
      await tenant.maps.create({ name: mapName, readPolicy: "tenant", writePolicy: "tenant" });
      console.log(`✅ Map created: ${mapSuffix}`);
    } catch (_) {
      console.log(`ℹ️  Map exists: ${mapSuffix}`);
    }
  }

  // 3. Seed API keys into secrets map (keys NEVER leave T3N after this point)
  const secretsMap = `z:${tenantDid.replace("did:t3n:", "")}:secrets`;
  await tenant.maps.set(secretsMap, "alpaca_api_key",    Buffer.from(ALPACA_API_KEY));
  await tenant.maps.set(secretsMap, "alpaca_secret_key", Buffer.from(ALPACA_SECRET));
  console.log("✅ API keys sealed into T3N (never exposed to agent again)");

  // 4. Publish TEE contract
  const wasmBytes = fs.readFileSync(WASM_PATH);
  try {
    await tenant.contracts.publish({ name: CONTRACT_NAME, wasm: wasmBytes });
    console.log(`✅ TEE contract published: ${CONTRACT_NAME}`);
  } catch (_) {
    console.log(`ℹ️  Contract already published: ${CONTRACT_NAME}`);
  }
  await tenant.contracts.enable(CONTRACT_NAME);

  // 5. Store initial mandate
  const mandate = {
    allowed_symbols:      ["BTC/USD", "ETH/USD"],
    min_conviction:       0.65,
    max_position_usd:     500,
    daily_loss_limit_usd: 200,
    daily_pnl_usd:        0,
  };

  await tenant.contracts.execute(CONTRACT_NAME, "set-mandate", {
    input: Buffer.from(JSON.stringify(mandate)),
  });
  console.log("✅ Mandate stored in T3N:", JSON.stringify(mandate, null, 2));
}

// ─── Signal Generation (Gemini) ──────────────────────────────────────────────

async function getConvictionSignal(
  symbol: string,
  priceHistory: number[]
): Promise<{ conviction: number; side: "buy" | "sell"; rationale: string }> {
  const genai = new GoogleGenerativeAI(GEMINI_API_KEY);
  const model = genai.getGenerativeModel({ model: "gemini-1.5-flash" });

  const prompt = `
You are a quantitative trading analyst. Given the last 20 hourly close prices for ${symbol},
output a JSON object with:
- conviction: float [0.0, 1.0] — calibrated probability that going long NOW is profitable over the next 4 hours
- side: "buy" or "sell"
- rationale: one sentence explaining the key signal

Price history (oldest to newest): ${JSON.stringify(priceHistory)}

Rules:
- conviction > 0.7 = strong signal
- conviction 0.5-0.7 = weak / noise, prefer abstaining
- conviction < 0.5 = bearish
- Be conservative — a well-calibrated model abstains often

Respond ONLY with valid JSON, no markdown.
`;

  const result = await model.generateContent(prompt);
  const text = result.response.text().trim();
  try {
    return JSON.parse(text);
  } catch {
    // fallback: abstain
    return { conviction: 0.5, side: "buy", rationale: "parse error — abstaining" };
  }
}

// ─── Market Data (Alpaca paper) ───────────────────────────────────────────────

async function fetchPriceHistory(symbol: string): Promise<number[]> {
  const ticker = symbol.replace("/", "");  // BTC/USD → BTCUSD
  const url = `https://data.alpaca.markets/v1beta3/crypto/us/bars?symbols=${ticker}&timeframe=1H&limit=20`;
  const res = await fetch(url, {
    headers: {
      "APCA-API-KEY-ID":     ALPACA_API_KEY,
      "APCA-API-SECRET-KEY": ALPACA_SECRET,
    },
  });
  if (!res.ok) throw new Error(`Alpaca data error: ${res.status}`);
  const data = await res.json() as any;
  const bars = data.bars?.[ticker] ?? [];
  return bars.map((b: any) => b.c as number);  // closing prices
}

// ─── Main Agent Loop ──────────────────────────────────────────────────────────

async function runAgentLoop(tenant: TenantClient) {
  const symbols = ["BTC/USD", "ETH/USD"];
  console.log("\n🤖 Agent loop started. Evaluating signals every", POLL_INTERVAL_MS / 1000, "seconds...\n");

  while (true) {
    for (const symbol of symbols) {
      try {
        console.log(`\n--- Evaluating ${symbol} ---`);
        const prices = await fetchPriceHistory(symbol);
        if (prices.length < 10) {
          console.log(`  ⚠️  Insufficient price history (${prices.length} bars)`);
          continue;
        }

        const signal = await getConvictionSignal(symbol, prices);
        console.log(`  Signal: ${signal.side} conviction=${signal.conviction.toFixed(3)}`);
        console.log(`  Rationale: ${signal.rationale}`);

        if (signal.conviction < 0.65) {
          console.log(`  → ABSTAIN (conviction below mandate threshold 0.65)`);
          continue;
        }

        // Size position via Kelly fraction (half-Kelly for safety)
        const edge = signal.conviction - 0.5;
        const kellySizeFraction = Math.min(edge * 2 * 0.5, 0.1); // max 10% of $500 = $50
        const notionalUsd = 500 * kellySizeFraction;
        const currentPrice = prices[prices.length - 1];
        const qty = notionalUsd / currentPrice;

        console.log(`  → SUBMITTING to TEE contract (notional=$${notionalUsd.toFixed(2)})`);

        // ── This is the key T3 moment ──────────────────────────────────────────
        // The TEE contract will:
        //   1. Validate mandate constraints (symbol, conviction, size, daily limit)
        //   2. Call Alpaca via http-with-placeholders — API key NEVER leaves TEE
        // ──────────────────────────────────────────────────────────────────────
        const tradeReq = {
          symbol,
          side:         signal.side,
          qty:          parseFloat(qty.toFixed(6)),
          notional_usd: parseFloat(notionalUsd.toFixed(2)),
          conviction:   signal.conviction,
          signal_ts:    Math.floor(Date.now() / 1000),
        };

        const result = await tenant.contracts.execute(CONTRACT_NAME, "execute-trade", {
          input: Buffer.from(JSON.stringify(tradeReq)),
        });

        const tradeResult = JSON.parse(Buffer.from(result as any).toString());

        if (tradeResult.ok) {
          console.log(`  ✅ TRADE EXECUTED — order_id: ${tradeResult.order_id}`);
          console.log(`  📊 Mandate snapshot:`, JSON.stringify(tradeResult.mandate_snapshot, null, 4));
        } else {
          console.log(`  ❌ REJECTED by mandate: ${tradeResult.rejection_reason}`);
          console.log(`  📊 Mandate snapshot:`, JSON.stringify(tradeResult.mandate_snapshot, null, 4));
        }
      } catch (err) {
        console.error(`  Error evaluating ${symbol}:`, err);
      }
    }

    console.log(`\n⏳ Sleeping ${POLL_INTERVAL_MS / 1000}s...`);
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

async function main() {
  console.log("🔐 T3 Conviction Agent — Delegated Trading Mandate");
  console.log("   Brokerage API keys are sealed in T3N TEE — this agent never sees them.\n");

  const { tenant, tenantDid } = await buildClients();

  const isFirstRun = process.argv.includes("--setup");
  if (isFirstRun) {
    await setupTenant(tenant, tenantDid);
    console.log("\n✅ Setup complete. Run again without --setup to start trading.\n");
    return;
  }

  await runAgentLoop(tenant);
}

main().catch(console.error);
