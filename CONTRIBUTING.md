# Contributing to Trolley

Trolley is built so contributors anywhere can add a **checkout guard**, **scam/dark-pattern check**, **price watcher**, or **store adapter** without touching the payment core.

## Easy Ways to Contribute

1. **Add a Checkout Guard (`src/guards/`)**
   - Implement the `CheckoutGuard` interface (`src/guards/types.ts`).
   - Add unit tests covering both the trap it catches and a clean checkout it must not false-positive on.
   - Ideas: domain-age/WHOIS scam checks, deceptive return-policy detectors, forced-tip detectors, regional VAT/duty traps.
2. **Add a Store Adapter (`src/adapters/`)**
   - Add deterministic selectors and popup rules for real e-commerce platforms/stores.
3. **Improve Real-Web Evals**
   - Report real checkout failure traces (redacted of any personal/card details).

## PR Checklist

- Read [`AGENTS.md`](AGENTS.md) before making architectural changes.
- Run `npm run typecheck`, `npm test`, and `npm run build`.
- Keep PRs small and single-purpose.
- Never log or commit card numbers, API keys, or proxy credentials.
