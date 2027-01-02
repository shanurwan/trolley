# Trolley Engineering Handbook & Agent Team Workflow

Trolley is built by a human tech lead orchestrating a focused team of AI agents across the software lifecycle.

## Operating Rules

1. **Plan before coding:** Every new feature or subsystem starts with a short written plan in `docs/plans/` stating the failure mode, invariants, real-interface test plan, and non-goals.
2. **Small, instrumented releases:** Keep PRs small and single-purpose (one subsystem or bug fix per PR). Every browser/checkout PR must emit timing, token, and proxy bandwidth telemetry.
3. **Tests through real interfaces:** Prefer real Playwright browsers, real Postgres/transactional ledger checks, and real HTTP/iframe fixtures over mocked DOM strings.
4. **Never weaken invariants to make CI green:** Agents must never loosen assertions, widen timeouts blindly, skip failing tests, or bypass the payment gate.
5. **Card secrecy is unconditional:** Raw PAN, CVC, or expiry values must never appear in LLM prompts, tool outputs, error messages, logs, traces, or screenshots.

## Before Opening a PR

1. Before saying "done", try to break it: run it twice at once, cut the connection, use a real store.
2. Test on real Postgres, not only in memory.
3. Write in the PR what you didn't test.
4. One bug per PR.
5. Name commits, branches, PRs, workflows, and CI checks after what they do—never after casual chat wording or milestone labels.

## Agent Team Roles

| Role | Responsibility | Human Gate |
|---|---|---|
| **Planner Agent** | Inspects real store traces/failures and drafts `docs/plans/NNN-*.md`. | Human edits scope and approves before coding. |
| **Author Agent** | Works in an isolated git worktree/branch on one scoped PR with real-interface tests. | Human reviews diff and verifies no test shortcuts. |
| **Adversarial Reviewer Agent** | Runs on every PR with fresh context prompted strictly to break invariants (double-pay races, card leaks, proxy misuse, hidden subscriptions, type bugs). | Human fixes real bugs and explicitly documents rejected false positives. |
| **Benchmark Gym & Triage Agent** | Runs nightly real-checkout evals, tracks pass rate / latency / $/checkout, and opens a structured issue or draft fix PR on regressions. | Human verifies root cause before merging any fix. |
| **Tech Debt Agent** | Opens tiny cleanup PRs (branded types, strict Zod parsing, flake removal) gated by CI. | Human decides what debt is worth merging. |
