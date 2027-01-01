# Trolley — Architecture & Product Plan

> **Open-source personal shopping agent** that gets real landed checkout quotes, catches dark patterns and scams, watches true discounts, and spends money only when deterministic code agrees with your approval.

## 1. Problem

Modern e-commerce sites are hostile to automated buyers:
- Popups, cookie walls, newsletter modals, and login/Shop Pay hijacks block guest checkout.
- Advertised prices hide shipping, taxes, handling fees, and pre-ticked recurring subscriptions until the final payment step.
- Datacenter IPs get rate-limited, served wrong currencies, or soft-blocked, while rotating an IP mid-checkout triggers fraud declines.
- Payment fields live inside cross-origin iframes (Stripe Elements, Shopify, Braintree) and trigger 3-D Secure / OTP / CAPTCHA challenges that require safe human handoff.
- An LLM cannot be trusted with raw card numbers or with the final decision to pay.

## 2. Core Design Principles

1. **Models explore and recover; deterministic code decides and pays.**
   - **Mastra** runs the deterministic checkout state machine (`discover → quote → guard → approve → pay → verify`), memory, telemetry, and evals.
   - **Claude Agent SDK** handles open-ended navigation and DOM recovery when a store is unseen or changes layout — never seeing raw card data and never holding payment authority.
2. **At-most-once payment, enforced by storage.**
   - Every purchase starts with an immutable `Quote` and an explicit, expiring human `Approval` bound to `quoteId` + `basketHash`.
   - The ledger enforces a partial unique constraint on active/completed/ambiguous payment attempts per `quoteId`, so concurrent workers or crash restarts cannot double-charge.
   - An `ambiguous_payment` (e.g., network drop after submit) halts and verifies rather than retrying blind.
3. **Human handoff, never anti-bot bypass.**
   - When a store presents a CAPTCHA, 3-D Secure bank challenge, or merchant OTP, Trolley pauses, saves state, alerts the human to complete that step in a visible browser window, and resumes cleanly.
4. **Community-extensible open-source seams (and SaaS-ready boundaries).**
   - `guards/`: small pure/deterministic pre-buy checks (price jump, hidden subscription, scam/trust checks, fake-discount checks).
   - `watchers/`: landed-price, coupon, and restock monitors built on the same quote engine.
   - `adapters/`: optional community store recipes and popup handlers.
   - `payment/`: pluggable `PaymentProvider` (`LocalVaultProvider` / `StripeTestProvider` today; virtual single-use cards / agentic payment tokens for future hosted SaaS).
   - `ledger/`: `tenant_id` on every table so personal use scales cleanly to multi-tenant SaaS.

## 3. Milestones

- **Milestone 0 (Foundation):** Repo scaffold, branded TypeScript types, Postgres schema + local transactional ledger, Proxy Router, built-in Guard pipeline, Payment Gate, Landed-Price Watcher, Mastra + Claude Agent SDK boundaries, MCP server, tests, CI & agent workflow docs.
- **Milestone 1 (Real-Web Quote Engine):** Playwright checkout runner + Mastra workflow + Claude Agent SDK explorer tested against 5–8 live public DTC stores (variants, popups, shipping/tax quote, Shop Pay escape).
- **Milestone 2 (Proxy Router Benchmarks):** Real Direct vs. ISP vs. Residential proxy benchmarks on live stores measuring block rate, geo-currency match, latency, and bandwidth $/checkout.
- **Milestone 3 (Cross-Origin Iframes, 3DS Handoff & Approval UI):** Public Stripe Test Mode storefront (real Stripe Elements iframes + official 3DS test cards), cross-origin iframe card filler, pause/resume human handoff, Next.js Control UI.
- **Milestone 4 (Nightly Gym & Autonomous Triage):** Scheduled GitHub Actions benchmark gym + alert-to-PR triage workflow + real dogfooding report.

## 4. Explicit Non-Goals (Milestone 0)

- No multi-tenant billing or user auth UI yet (kept as `tenant_id` seam).
- No CAPTCHA solving or anti-bot bypasses (explicitly hand off to human).
- No real credit card spending in automated tests (only Stripe Test Mode / quote-only live store runs).
