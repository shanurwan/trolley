import { randomUUID } from "node:crypto";
import { runGuards } from "../guards/runner.js";
import type { CheckoutGuard } from "../guards/types.js";
import { DuplicatePaymentError, type LedgerStore } from "../ledger/store.js";
import type { ProxyRouter } from "../proxy/router.js";
import {
  computeBasketHash,
  type Approval,
  type BasketSnapshot,
  type GuardReport,
  type PaymentAttempt,
} from "../types/checkout.js";
import { attemptId, type ApprovalId, type QuoteId, type SessionId } from "../types/money.js";
import { redactPaymentSecrets, type PaymentProvider } from "./provider.js";

export interface ExecuteGatedPaymentInput {
  readonly quoteId: QuoteId;
  readonly approvalId: ApprovalId;
  /** Re-read live basket right before clicking Pay (catches mutations after card entry). */
  readonly liveBasket: BasketSnapshot;
  readonly expectedMerchantDomain?: string;
  readonly sessionId?: SessionId;
  readonly now?: Date;
}

export type GatedPaymentResult =
  | { readonly ok: true; readonly attempt: PaymentAttempt }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly failureCode:
        | "approval_invalid"
        | "duplicate_payment"
        | "guard_blocked"
        | "provider_failed"
        | "ambiguous_payment"
        | "handoff_required";
      readonly guardReport?: GuardReport;
      readonly attempt?: PaymentAttempt;
    };

/**
 * Hard deterministic Payment Gate.
 *
 * Enforces every safety invariant in TypeScript + storage before a PaymentProvider can execute:
 * 1. Quote and Approval exist, belong together, are unexpired, and are not revoked.
 * 2. Live basket SHA-256 hash matches the exact basket the human approved.
 * 3. Every CheckoutGuard (price cap, hidden subscription, scam/domain, item/quantity) passes.
 * 4. Proxy session (if active) is locked so IP cannot rotate mid-payment.
 * 5. Ledger atomically acquires the single allowed payment attempt for this quoteId.
 * 6. Any provider error is scrubbed of card secrets; ambiguous outcomes halt retries permanently.
 */
export class PaymentGate {
  private readonly ledger: LedgerStore;
  private readonly provider: PaymentProvider;
  private readonly guards?: readonly CheckoutGuard[];
  private readonly proxyRouter?: ProxyRouter;

  constructor(opts: {
    ledger: LedgerStore;
    provider: PaymentProvider;
    guards?: readonly CheckoutGuard[];
    proxyRouter?: ProxyRouter;
  }) {
    this.ledger = opts.ledger;
    this.provider = opts.provider;
    if (opts.guards !== undefined) this.guards = opts.guards;
    if (opts.proxyRouter !== undefined) this.proxyRouter = opts.proxyRouter;
  }

  async execute(input: ExecuteGatedPaymentInput): Promise<GatedPaymentResult> {
    const now = input.now ?? new Date();

    const quote = await this.ledger.getQuote(input.quoteId);
    if (!quote) {
      return {
        ok: false,
        failureCode: "approval_invalid",
        reason: `Quote ${input.quoteId} not found.`,
      };
    }

    if (now > quote.expiresAt) {
      return {
        ok: false,
        failureCode: "approval_invalid",
        reason: `Quote ${input.quoteId} expired at ${quote.expiresAt.toISOString()}.`,
      };
    }

    const approval = await this.ledger.getApproval(input.approvalId);
    const approvalError = validateApproval(approval, quote.id, quote.tenantId, now);
    if (approvalError || !approval) {
      return {
        ok: false,
        failureCode: "approval_invalid",
        reason: approvalError ?? "Approval missing.",
      };
    }

    // Check deterministic guards against the LIVE basket right before payment.
    const guardReport = runGuards(
      {
        basket: input.liveBasket,
        approval,
        ...(input.expectedMerchantDomain !== undefined
          ? { expectedMerchantDomain: input.expectedMerchantDomain }
          : {}),
      },
      this.guards,
    );

    if (!guardReport.passed) {
      return {
        ok: false,
        failureCode: "guard_blocked",
        reason: guardReport.blockedBy.map((b) => `[${b.guardId}] ${b.reason}`).join(" "),
        guardReport,
      };
    }

    // Even if guards passed, any mutation vs. approved basketHash invalidates the human yes.
    const liveHash = computeBasketHash(input.liveBasket);
    if (liveHash !== approval.basketHash || liveHash !== quote.basketHash) {
      return {
        ok: false,
        failureCode: "guard_blocked",
        reason: "Live checkout basket changed after human approval (basket hash mismatch).",
        guardReport,
      };
    }

    // Lock sticky proxy IP before payment begins so IP never swaps mid-charge.
    if (this.proxyRouter && input.sessionId) {
      this.proxyRouter.lockForPayment(input.sessionId);
    }

    const id = attemptId(`att_${randomUUID()}`);
    const pendingAttempt: PaymentAttempt = {
      id,
      tenantId: quote.tenantId,
      quoteId: quote.id,
      approvalId: approval.id,
      status: "pending",
      provider: this.provider.name,
      amountCents: input.liveBasket.totalCents,
      currency: input.liveBasket.currency,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.ledger.acquirePaymentAttempt(pendingAttempt);
    } catch (err) {
      if (err instanceof DuplicatePaymentError) {
        return {
          ok: false,
          failureCode: "duplicate_payment",
          reason: err.message,
          attempt: err.existingAttempt,
        };
      }
      throw err;
    }

    try {
      const outcome = await this.provider.execute({
        attemptId: id,
        quoteId: quote.id,
        basket: input.liveBasket,
      });

      if (outcome.outcome === "succeeded") {
        const finalized = await this.ledger.updatePaymentAttempt(id, {
          status: "succeeded",
          merchantOrderId: outcome.merchantOrderId,
          ...(outcome.telemetry !== undefined ? { telemetry: outcome.telemetry } : {}),
        });
        return { ok: true, attempt: finalized };
      }

      if (outcome.outcome === "failed_safe") {
        const finalized = await this.ledger.updatePaymentAttempt(id, {
          status: "failed_safe",
          failureCode: outcome.failureCode,
          errorMessage: redactPaymentSecrets(outcome.reason),
          ...(outcome.telemetry !== undefined ? { telemetry: outcome.telemetry } : {}),
        });
        return {
          ok: false,
          failureCode: "provider_failed",
          reason: finalized.errorMessage ?? "Payment failed before submission.",
          attempt: finalized,
        };
      }

      if (outcome.outcome === "handoff_required") {
        const finalized = await this.ledger.updatePaymentAttempt(id, {
          status: "ambiguous",
          failureCode: "challenge_required",
          errorMessage: redactPaymentSecrets(
            `Human handoff required (${outcome.challengeType}): ${outcome.reason}`,
          ),
        });
        return {
          ok: false,
          failureCode: "handoff_required",
          reason: finalized.errorMessage ?? "Human handoff required.",
          attempt: finalized,
        };
      }

      // Ambiguous outcome: mark permanently ambiguous so no retry can double-charge.
      const finalized = await this.ledger.updatePaymentAttempt(id, {
        status: "ambiguous",
        failureCode: "ambiguous_payment",
        errorMessage: redactPaymentSecrets(outcome.reason),
        ...(outcome.telemetry !== undefined ? { telemetry: outcome.telemetry } : {}),
      });
      return {
        ok: false,
        failureCode: "ambiguous_payment",
        reason: finalized.errorMessage ?? "Payment outcome ambiguous; manual order check required.",
        attempt: finalized,
      };
    } catch (err: unknown) {
      // Uncaught exception during execution is treated as ambiguous (never assume money didn't move).
      const safeMessage = redactPaymentSecrets(err instanceof Error ? err.message : String(err));
      const finalized = await this.ledger.updatePaymentAttempt(id, {
        status: "ambiguous",
        failureCode: "ambiguous_payment",
        errorMessage: `Unexpected error during payment execution: ${safeMessage}`,
      });
      return {
        ok: false,
        failureCode: "ambiguous_payment",
        reason: finalized.errorMessage ?? safeMessage,
        attempt: finalized,
      };
    }
  }
}

function validateApproval(
  approval: Approval | undefined,
  expectedQuoteId: QuoteId,
  expectedTenantId: string,
  now: Date,
): string | undefined {
  if (!approval) return "Approval not found.";
  if (approval.quoteId !== expectedQuoteId) {
    return `Approval ${approval.id} is for quote ${approval.quoteId}, not ${expectedQuoteId}.`;
  }
  if (approval.tenantId !== expectedTenantId) {
    return "Approval tenant mismatch.";
  }
  if (approval.revokedAt) {
    return `Approval ${approval.id} was revoked at ${approval.revokedAt.toISOString()}.`;
  }
  if (now > approval.expiresAt) {
    return `Approval ${approval.id} expired at ${approval.expiresAt.toISOString()}.`;
  }
  return undefined;
}
