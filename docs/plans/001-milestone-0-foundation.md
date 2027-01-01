# Plan 001 — Milestone 0: Foundation & Core Invariants

## Goal
Establish Trolley's core domain boundaries, database-backed idempotency, proxy routing contract, extensible pre-buy guard pipeline, landed-price watcher, payment gate, Mastra + Claude Agent SDK seams, and MCP server — verified by strict TypeScript and automated invariant tests before connecting live browsers in Milestone 1.

## Invariants That Must Hold
1. **Money & Time Safety:** All currency calculations use integer `Cents` and durations use `Millis` (never raw ambiguous `number`).
2. **At-Most-Once Payment:** Two concurrent workers racing on the same `quoteId` must produce at most one payment attempt; an `ambiguous` attempt permanently blocks automatic retries.
3. **Approval Binding:** An approval is bound to an exact `quoteId`, `basketHash`, `maxTotalCents`, and `expiresAt`. Any post-quote mutation (price, quantity, currency, recurring terms, shipping address) blocks payment.
4. **Card Secrecy:** Redaction utilities strip PAN/CVC patterns from any error/telemetry payload; explorer agents never receive card credentials or payment submission tools.
5. **Proxy Discipline:** Sticky session IDs never rotate after payment begins; tier escalation (`direct → isp → residential`) happens only on network/geo failures (`ip_blocked`, `geo_mismatch`), never on `selector_drift` or `out_of_stock`.
6. **True Landed Price:** Watchers evaluate `subtotal + shipping + tax - discount` so fake promos with inflated shipping never trigger a false "discount" alert.

## Test Plan
- Branded type constructors & arithmetic (`test/money.test.ts`).
- Built-in guards against real dark patterns & scams (`test/guards.test.ts`).
- Proxy router sticky binding, geo validation, escalation policy, and cost metering (`test/proxy-router.test.ts`).
- Payment gate concurrency race, expiry, basket drift, ambiguous non-retry, and card redaction (`test/payment-gate.test.ts`).
- Landed-price watcher real drop vs. fake promo (`test/price-watcher.test.ts`).

## Non-Goals
- Live store Playwright selectors (Milestone 1).
- Live proxy provider HTTP benchmarks (Milestone 2).
- Deployed Stripe Test Mode storefront & Next.js UI (Milestone 3).
