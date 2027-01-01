# Architecture Decision Records (ADRs)

## ADR-001: Split Orchestration Between Mastra and Claude Agent SDK
- **Decision:** Use Mastra for the deterministic checkout workflow, telemetry, and eval harness; use Claude Agent SDK strictly for open-ended store exploration and DOM recovery.
- **Why:** Checkout has strict state transitions and irreversible payment boundaries that should be enforced in typed code, not prompts. Conversely, navigating unseen storefronts and recovering from unexpected popups benefits from an autonomous agent loop. Keeping the explorer isolated from payment tools enforces least privilege.

## ADR-002: Branded Numeric Types for Money and Time
- **Decision:** Represent currency amounts as integer `Cents` and durations as `Millis` via TypeScript branded types plus Zod schemas.
- **Why:** Mixing dollars and cents (`54` vs `5400`) or seconds and milliseconds (`30` vs `30000`) is a classic silent production bug in payment and browser-timeout code.

## ADR-003: Sticky Proxy Sessions, Cloud Egress Fallback, Never Rotate Mid-Payment
- **Decision:** Pin every checkout session to a single proxy session ID and shipping-matched exit country from cart through payment; allow `direct → isp → residential` escalation strictly for cloud/datacenter IP egress blocks (`ip_blocked`, `geo_mismatch`) during pre-payment browsing, never on `selector_drift`, never on interactive human challenges (`challenge_required`), and never after payment submission begins.
- **Why:** Cloud/datacenter IPs (AWS/GCP/CI) are routinely blanket-blocked by merchant CDNs even on normal visits, whereas interactive challenges (CAPTCHAs, 3-D Secure, merchant OTPs) must always pause for human handoff. Locking the IP before payment prevents mid-checkout IP swaps from triggering merchant fraud declines.

## ADR-004: Database-Enforced At-Most-Once Payment Invariant
- **Decision:** Enforce one active/completed/ambiguous payment attempt per `quote_id` via a partial unique index in Postgres (and equivalent atomic check in the local ledger adapter).
- **Why:** Application-level "check then pay" races under concurrent workers or crash restarts. Enforcing uniqueness at the storage boundary makes double-charging impossible even when two workers race.

## ADR-005: Human Handoff for Challenges (CAPTCHA, 3DS, OTP)
- **Decision:** Detect interactive challenges and pause for human completion rather than attempting automated bypasses.
- **Why:** Reliable, compliant, and matches real-world wallet/bank security requirements (3-D Secure, merchant OTPs).
