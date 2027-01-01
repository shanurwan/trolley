import type { Approval, BasketSnapshot, GuardFinding } from "../types/checkout.js";
import type { Cents } from "../types/money.js";

export interface GuardContext {
  readonly basket: BasketSnapshot;
  readonly maxTotalCents?: Cents;
  readonly allowRecurring?: boolean;
  readonly approval?: Approval;
  /** Optional allowlist of expected merchant domains (e.g. from user's starting URL). */
  readonly expectedMerchantDomain?: string;
}

/**
 * Community-extensible pre-buy guard contract.
 * Contributors can add new scam checks, dark-pattern detectors, or merchant policy guards
 * as pure functions implementing CheckoutGuard.
 */
export interface CheckoutGuard {
  readonly id: string;
  readonly description: string;
  check(ctx: GuardContext): GuardFinding;
}
