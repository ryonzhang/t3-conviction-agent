# T3 Conviction Agent — DoraHacks Submission

## Project Title
T3 Conviction Agent — Delegated Trading Mandate Agent

## Short Description
An autonomous AI trading agent that executes calibrated-probability trades via Terminal 3's TEE infrastructure — your brokerage API key is hardware-sealed in T3N and never exposed to the agent.

## Long Description

### The Problem
AI trading agents need your brokerage API key to place orders. This creates an unavoidable security risk: the key lives in the agent's memory, is vulnerable to prompt injection, and requires trusting an AI platform with your financial access. For institutional use, this is a non-starter.

### The Solution
T3 Conviction Agent uses Terminal 3's ADK to decouple the trading *decision* (made by the agent) from the trading *execution* (performed by a TEE contract with hardware-sealed credentials).

**How it works:**
1. You seal your Alpaca brokerage API key into T3N once — it is hardware-encrypted and never leaves the TEE
2. You define a mandate: allowed symbols, minimum conviction threshold, max trade size, daily loss limit
3. The agent (TypeScript + Google Gemini) fetches market data and generates calibrated probability signals
4. When conviction exceeds the threshold, the agent calls the T3N TEE contract with trade parameters
5. The TEE contract validates all mandate constraints, then executes the trade via `http-with-placeholders` — the API key is injected by T3N hardware inside the enclave and never enters WASM memory
6. The agent receives a sanitized confirmation with zero credential exposure

### T3 ADK Integration Depth
This project uses the **full T3 ADK stack**:
- `tenant.claim()` — agent gets a verifiable DID on T3N
- KV maps for `secrets` and `mandate` — tenant-scoped, hardware-enforced isolation
- `kv-store` host interface — reads API keys inside TEE without exposing them
- `http-with-placeholders` — the core T3 primitive: Alpaca API called inside enclave with `{{secrets.alpaca_api_key}}` placeholder
- `tenant.contracts.publish()` + `execute()` — deploy and invoke the TEE mandate contract
- `tenant_context::tenant_did()` — namespacing for multi-tenant isolation

### Why This Matters
This is exactly the pattern Terminal 3 targets for enterprise financial services:
- A bank's trading desk can delegate bounded execution to an AI agent without giving it account credentials
- Every trade has a cryptographic audit trail from the TEE
- The mandate is enforced in hardware — not by the agent's own promise

### Technical Stack
- **TEE Contract**: Rust → WASM (wasm32-wasip2), wit-bindgen, serde_json
- **Agent Orchestrator**: TypeScript, `@terminal3/t3n-sdk`
- **AI Signals**: Google Gemini Flash (calibrated conviction scores)
- **Brokerage**: Alpaca Paper Trading API

## GitHub Repository
https://github.com/ryonzhang/t3-conviction-agent

## Demo
Run offline: `cd agent && npm install && npx ts-node demo.ts`

## Builder
Ruiyang Zhang — ruiyang.co | ryonzhang (GitHub)
Quantitative finance background (passed all three CFA Program exams, FRM Level 1)
Previously built calibrated-conviction (BNB hackathon) — an ML calibration system for trading signals

## Referral
N/A
