import type { GuardReport } from "../types/checkout.js";
import { BUILTIN_GUARDS } from "./builtin.js";
import type { CheckoutGuard, GuardContext } from "./types.js";

export function runGuards(ctx: GuardContext, guards: readonly CheckoutGuard[] = BUILTIN_GUARDS): GuardReport {
  const findings = guards.map((guard) => guard.check(ctx));
  const blockedBy = findings.filter((f) => f.verdict === "block");
  const warnings = findings.filter((f) => f.verdict === "warn");

  return {
    passed: blockedBy.length === 0,
    blockedBy,
    warnings,
    findings,
  };
}
