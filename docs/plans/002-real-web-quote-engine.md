# Plan 002 — Milestone 1: Platform-Agnostic Real-Web Quote Engine

## Goal
Build a real Playwright-based checkout quote engine (`trolley quote <url>`) capable of navigating unseen public e-commerce stores worldwide to extract a **verified landed checkout quote** (item, variant, subtotal, shipping, tax, discount, total, currency, pre-ticked add-ons, and recurring text) while enforcing strict quote-only safety and metering real network/proxy telemetry.

## Target 5-Store Benchmark Corpus (Initial Worldwide Diversity)
1. `fellowproducts.com` — Shopify US DTC (promo popups, variants, cart drawer, Shop Pay express hijack)
2. `bluebottlecoffee.com` — Shopify / Subscription DTC (one-time vs recurring subscription toggles, cart upsells)
3. `keychron.com` — Global Multi-Variant DTC (multi-axis variants, international shipping/currency for US & MY)
4. `nalgene.com` — WooCommerce (non-Shopify cart & shipping DOM)
5. `skullcandy.com` — BigCommerce / Enterprise (cookie consent walls, SPA hydration, stricter IP/bot posture)

## Invariants That Must Hold
1. **Quote-Only Hard Safety Boundary:** During `quote`, the browser runtime physically blocks payment-submission requests and refuses to fill card or password fields. A quote run can never accidentally spend money.
2. **Human Handoff Over Anti-Bot Bypass:** If a site displays a CAPTCHA, Turnstile, or Cloudflare interactive challenge, Trolley classifies it as `challenge_required` and stops cleanly for human handoff rather than attempting automated bypasses.
3. **Compact Indexed Accessibility Representation:** When exploration/recovery is needed, the page is reduced to a bounded, numbered interactive-element list + structured JSON-LD/price summary instead of dumping unbounded raw HTML into an LLM.
4. **Real Telemetry:** Every quote run records real duration (`Millis`), proxy tier, real transferred HTTP bytes (`bytesIn`/`bytesOut`), estimated proxy cost (`USD`), LLM calls, and classified obstacles.
5. **Deterministic Guards on Every Quote:** Every extracted `BasketSnapshot` runs through `runGuards()` and is persisted with a SHA-256 `basketHash` before returning.

## Real-Interface Test Plan
- Real Playwright Chromium against local HTTP test storefronts (`test/quote-engine.test.ts`):
  1. Popup overlay + variant picker + Shop Pay express hijack + pre-ticked shipping protection + dynamic shipping/tax → verifies popup dismissal, guest-checkout escape, landed total parsing, proxy traffic metering, and `subscriptionTrapGuard` blocking.
  2. Interactive CAPTCHA/Turnstile challenge page → verifies immediate `challenge_required` stop with zero bypass attempts.
  3. Payment-submit endpoint guard → verifies quote mode physically aborts `POST` requests to payment submission paths.
- Live 5-store smoke check (`trolley gym --live`) recording honest, real-web results (reachability, JSON-LD/DOM extraction, obstacles hit, latency, MB transferred).

## Explicit Non-Goals (Deferred to Milestones 2–3)
- Paid ISP/Residential proxy A/B benchmark runs (Milestone 2).
- Cross-origin Stripe Elements card filling and 3-D Secure resume (Milestone 3).
- Submitting real orders on live merchants (Milestone 3+ with explicit human approval).
