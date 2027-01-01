<div align="center">

# trolley

**An open-source personal shopping agent that quotes real stores, catches checkout traps, and pays only when code agrees.**

[![CI](https://github.com/shanurwan/trolley/actions/workflows/ci.yml/badge.svg)](https://github.com/shanurwan/trolley/actions/workflows/ci.yml)
[![PR Gate](https://github.com/shanurwan/trolley/actions/workflows/pr-gate.yml/badge.svg)](https://github.com/shanurwan/trolley/actions/workflows/pr-gate.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

---

## Why trolley?

General browser agents are slow, expensive on repeat visits, and unsafe around credit cards. **trolley** separates exploration from payment:

- **Models only navigate when needed.** Deterministic Playwright selectors handle known flows; an optional least-privilege Anthropic explorer steps in over a compact indexed accessibility tree when a layout is unfamiliar — never seeing card data and never holding payment authority.
- **Deterministic code gates every dollar.** Before any charge, code verifies the exact basket hash, price cap, quantity, currency, merchant domain, and recurring-billing language against your explicit approval.
- **Honest quotes, never fake totals.** Unknown shipping or tax is reported as `null` (not `$0`), and quotes that never reached checkout are blocked from payment approval.
- **Human handoff for interactive challenges.** Visible CAPTCHAs, Turnstile, 3-D Secure, and merchant OTPs pause for the shopper instead of attempting automated bypasses.

## Quick Start

Requires **Node.js 22+**.

```bash
git clone https://github.com/shanurwan/trolley.git
cd trolley
npm install
npx playwright install chromium
npm test
```

Try the CLI immediately (quote mode physically aborts payment-submission endpoints and never fills cards):

```bash
# Quote a live product page (read-only on payment)
npx tsx src/cli.ts quote https://fellowproducts.com/products/carter-move-mug --country US --max 100

# Run the built-in dark-pattern & subscription-trap guard demo
npx tsx src/cli.ts guards --demo

# Compare a fake "20% off + inflated shipping" promo against a real landed drop
npx tsx src/cli.ts watch --demo

# Run the 5-store live quote benchmark corpus
npx tsx src/cli.ts gym --live

# Compare Direct vs. ISP vs. Residential proxy tiers
npx tsx src/cli.ts bench-proxy --live
```

## Core Modules

| Module | What it does |
|---|---|
| `src/browser/` | Playwright quote engine, compact AX/DOM snapshotter (with PAN/CVC/expiry redaction), obstacle & challenge detector, DNS + `net.BlockList` SSRF guard, and atomic domain recipe cache. |
| `src/guards/` | Extensible pre-buy checks: `priceCapGuard`, `subscriptionTrapGuard`, `scamTrustGuard` (store-bound Shopify check, punycode, HTTPS, fee-surge warning), `itemQuantityGuard`, and `landedCheckoutGuard`. |
| `src/payment/` | Deterministic `PaymentGate` enforcing SHA-256 `basketHash` binding, approval expiry, PAN/CVC scrubbing, and resumable `waiting_for_shopper` handoffs. |
| `src/ledger/` | PostgreSQL (`db/schema.sql`) and zero-setup in-memory ledgers with a partial unique index enforcing at-most-once payment per `purchaseId`. |
| `src/proxy/` | Sticky-session `ProxyRouter` (`direct`, `isp`, `residential`) for cloud egress and shipping-country geo-matching, locked before payment, plus tier benchmark runner. |
| `src/watchers/` | Landed-price watcher (`subtotal + shipping + tax - discount`) that flags fake discounts erased by shipping increases. |
| `src/agents/` | Optional least-privilege Anthropic recovery explorer (`@anthropic-ai/sdk`, enabled when `ANTHROPIC_API_KEY` is set). |
| `src/mcp/` | Stdio MCP server exposing `trolley_quote`, `trolley_check_guards`, `trolley_watch_evaluate`, and `trolley_order_status`. |

## Use as an MCP Server

```bash
npx tsx src/cli.ts mcp
```

Or register with Claude Code:

```bash
claude mcp add trolley -- npx tsx /path/to/trolley/src/cli.ts mcp
```

## Optional PostgreSQL Setup

Tests and CLI commands run locally with the in-memory transactional ledger by default. For durable PostgreSQL persistence:

```bash
cp .env.example .env
docker compose up -d
```

## Current Limits

- **Live checkout reach varies by merchant:** Many public stores require a shipping address before calculating tax and shipping; when a quote stops at `product_page` or `cart`, `shippingCents` and `taxCents` stay `null` and `landedCheckoutGuard` blocks approval.
- **No automated payment submission on live stores yet:** `trolley quote` and `trolley gym` operate strictly in quote-only mode; live payment execution requires plugging in a `PaymentProvider`.

## Contributing

Contributions are welcome — especially new pre-buy checks in `src/guards/` (scam heuristics, return-policy checks, dark-pattern detectors).

```bash
npm run hooks:install   # Install local pre-push guardrail
npm run check:pr        # Run deterministic precheck, typecheck, tests, and build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for engineering standards and PR rules.

## License

[MIT](LICENSE)
