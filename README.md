# trolley

Open-source personal shopping agent that gets **real landed checkout quotes**, catches **dark patterns and scams**, watches **true discounts**, and spends money **only when deterministic code agrees with your approval**.

> Status: **Milestone 1 (Real-Web Quote Engine)** — Core invariants, Postgres/local ledger, ISP/residential proxy router, extensible checkout guards, landed-price watcher, Playwright compact AX-tree quote engine (`trolley quote` & `trolley gym`), MCP server, and 28 real-interface tests are live. Next up: Milestone 2 (Direct vs. ISP vs. Residential proxy benchmarks).

## Why Trolley?

- **True landed quotes, not sticker prices:** Navigates real checkouts to read final item + shipping + tax + verified coupon totals.
- **Built-in checkout guards (extensible by the community):** Catches price jumps after quote, hidden recurring subscriptions, suspicious fee surges, and punycode/lookalike domains before money moves.
- **True discount watching:** Tracks landed totals over time so fake "30% off + $15 higher shipping" promos don't fool you.
- **Proxy-aware browser infra:** Supports Direct, ISP, and Residential proxies with sticky checkout sessions, shipping-country geo matching, failure classification, and $/checkout metering.
- **Hard payment safety:** Deterministic code enforces approval hashes, expiration, and database-level at-most-once payment locks. No LLM ever sees card numbers.
- **Clean human handoff:** Pauses cleanly for CAPTCHAs, 3-D Secure, or merchant OTPs instead of attempting sketchy bypasses.

## Stack

- **Runtime:** TypeScript (strict), Node.js 22+, Zod
- **Agents:** Mastra (deterministic workflows & evals), Claude Agent SDK (store exploration & DOM recovery), MCP server
- **Browser & Network:** Playwright + pluggable ISP/Residential Proxy Router
- **Storage:** PostgreSQL (durable ledger + partial unique payment lock) & Redis (session locks), with a zero-setup local ledger for fast dev/CI

## Quick Start

```bash
npm install
npm run typecheck
npm test
```

Run the CLI:

```bash
npx tsx src/cli.ts quote https://fellowproducts.com/products/carter-move-mug --country US
npx tsx src/cli.ts gym --live
npx tsx src/cli.ts guards --demo
npx tsx src/cli.ts watch --demo
npx tsx src/cli.ts mcp
```

Start PostgreSQL + Redis locally (optional for Milestone 0; required for production persistence):

```bash
docker compose up -d
```

## Contributing

Trolley is designed around clean open-source contribution seams:
- Add a pre-buy check in `src/guards/` (scam heuristics, domain checks, return-policy checks, coupon verifiers).
- Add a store recipe in `src/adapters/`.
- Read [`AGENTS.md`](AGENTS.md) and [`docs/plans/000-architecture.md`](docs/plans/000-architecture.md) before opening a PR.

## License

MIT
