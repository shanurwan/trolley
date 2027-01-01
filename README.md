# trolley

Open-source personal shopping agent that inspects store pages and checkouts in Playwright, catches dark patterns and checkout traps, watches landed prices, and gates payment execution behind deterministic code.

> **Honest status today:** Trolley currently ships deterministic pre-buy guards, a landed-price / fake-discount watcher, a Postgres + in-memory payment ledger with payment-gate invariants, an ISP/residential proxy router, an MCP server, and a quote-only Playwright runner (`trolley quote` / `trolley gym`). Live multi-store checkout reach is still early: on an initial 5-store live run from Malaysia, 4 stores returned product/cart quotes and 1 hit a human challenge — full live checkout reach across arbitrary stores is actively being hardened.

## What Works Today

- **Quote-only Playwright runner (`trolley quote`, `trolley gym`):** Opens a product URL in an isolated Chromium context (`serviceWorkers: "block"`, `context.route()` blocking payment-submission endpoints), extracts compact indexed DOM/JSON-LD snapshots, dismisses promo overlays, escapes Shop Pay modals, and runs all pre-buy guards.
- **Extensible checkout guards (`src/guards/`):** Deterministic checks for price-cap breaches, subtotal/shipping/tax arithmetic drift, hidden recurring billing text (`every 30 days`, `auto-renew`), pre-ticked add-on checkboxes, non-HTTPS/punycode domains, and item/quantity/currency drift against human approval.
- **Landed-price & fake-discount watcher (`src/watchers/`):** Evaluates `subtotal + shipping + tax - discount` to catch promos where higher shipping erases an advertised discount.
- **Proxy-aware egress routing (`src/proxy/`):** Supports `direct`, `isp`, and `residential` proxy pools with sticky checkout sessions, shipping-country geo matching, bandwidth/cost metering, and hard lock before payment so IPs never rotate mid-charge.
- **Hard payment gate & ledger (`src/payment/`, `src/ledger/`):** Enforces unexpired human approvals bound to SHA-256 `basketHash`, database-backed payment locking (PostgreSQL partial unique index + local transactional store), and PAN/CVC redaction.
- **Human handoff for interactive challenges:** Detects visible Cloudflare/Turnstile, reCAPTCHA, hCaptcha, PerimeterX, DataDome, and Arkose challenges and pauses for human handoff — Trolley never attempts to solve or bypass interactive CAPTCHAs, 3-D Secure, or merchant OTPs. *(Proxy tier escalation in `ProxyRouter` is strictly for cloud/datacenter IP egress and geo-matching, never for bypassing interactive challenges.)*

## Stack (Imported & Active Today)

- **Runtime:** TypeScript (`strict`, branded `Cents`/`Millis`), Node.js 22+, Zod
- **Browser, Agent & Protocol:** Playwright (Chromium), Anthropic SDK (`@anthropic-ai/sdk` optional compact-AX recovery explorer when `ANTHROPIC_API_KEY` is set), Model Context Protocol (`@modelcontextprotocol/sdk`)
- **Storage:** PostgreSQL (`pg`, `db/schema.sql`) + zero-setup in-memory transactional ledger

## Planned / Not Yet Implemented

- Live LLM recovery loop (Claude Agent SDK / Mastra workflow wiring) — interfaces live in `src/agents/`, packages will be added in the PR that wires them.
- Automated coupon code discovery/verification.
- Cross-origin payment iframe card filler + live Stripe Test Mode 3-D Secure resume flow.
- Redis distributed worker locks and Next.js approval UI.

## Quick Start

```bash
npm install
npm run precheck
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

Start PostgreSQL locally (optional for dev/tests):

```bash
docker compose up -d
```

## Contributing

- Add a pre-buy check in `src/guards/` (scam heuristics, domain checks, return-policy checks).
- Read [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a PR.

## License

MIT
