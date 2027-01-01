import type { Approval, PaymentAttempt, Quote } from "../types/checkout.js";
import type { ApprovalId, AttemptId, PurchaseId, QuoteId, TenantId } from "../types/money.js";
import { DuplicatePaymentError, type LedgerStore, type UpdateAttemptInput } from "./store.js";

const BLOCKING_STATUSES = new Set(["pending", "waiting_for_shopper", "succeeded", "ambiguous"]);
const UNRESOLVED_STATUSES = new Set(["pending", "waiting_for_shopper", "ambiguous"]);

/**
 * Zero-dependency local transactional ledger enforcing the exact same
 * partial-unique at-most-once payment invariant per purchaseId as db/schema.sql.
 */
export class InMemoryLedgerStore implements LedgerStore {
  private readonly quotes = new Map<QuoteId, Quote>();
  private readonly approvals = new Map<ApprovalId, Approval>();
  private readonly attempts = new Map<AttemptId, PaymentAttempt>();

  async saveQuote(quote: Quote): Promise<void> {
    this.quotes.set(quote.id, quote);
  }

  async getQuote(id: QuoteId): Promise<Quote | undefined> {
    return this.quotes.get(id);
  }

  async saveApproval(approval: Approval): Promise<void> {
    this.approvals.set(approval.id, approval);
  }

  async getApproval(id: ApprovalId): Promise<Approval | undefined> {
    return this.approvals.get(id);
  }

  async acquirePaymentAttempt(attempt: PaymentAttempt): Promise<void> {
    for (const existing of this.attempts.values()) {
      if (existing.purchaseId === attempt.purchaseId && BLOCKING_STATUSES.has(existing.status)) {
        throw new DuplicatePaymentError(attempt.purchaseId, existing);
      }
    }
    this.attempts.set(attempt.id, attempt);
  }

  async claimWaitingAttempt(id: AttemptId): Promise<PaymentAttempt | undefined> {
    const current = this.attempts.get(id);
    if (!current || current.status !== "waiting_for_shopper") {
      return undefined;
    }
    const claimed: PaymentAttempt = {
      ...current,
      status: "pending",
      updatedAt: new Date(),
    };
    this.attempts.set(id, claimed);
    return claimed;
  }

  async findUnresolvedAttemptForProduct(
    tid: TenantId,
    productUrl: string,
  ): Promise<PaymentAttempt | undefined> {
    for (const existing of this.attempts.values()) {
      if (existing.tenantId !== tid || !UNRESOLVED_STATUSES.has(existing.status)) continue;
      const quote = this.quotes.get(existing.quoteId);
      if (quote && quote.productUrl === productUrl) {
        return existing;
      }
    }
    return undefined;
  }

  async getPaymentAttempt(id: AttemptId): Promise<PaymentAttempt | undefined> {
    return this.attempts.get(id);
  }

  async updatePaymentAttempt(id: AttemptId, update: UpdateAttemptInput): Promise<PaymentAttempt> {
    const current = this.attempts.get(id);
    if (!current) {
      throw new Error(`PaymentAttempt not found: ${id}`);
    }
    if (current.status === "succeeded") {
      throw new Error(`Refusing to overwrite terminal 'succeeded' PaymentAttempt ${id}.`);
    }

    const updated: PaymentAttempt = {
      ...current,
      status: update.status,
      ...(update.merchantOrderId !== undefined ? { merchantOrderId: update.merchantOrderId } : {}),
      ...(update.failureCode !== undefined ? { failureCode: update.failureCode } : {}),
      ...(update.errorMessage !== undefined ? { errorMessage: update.errorMessage } : {}),
      ...(update.telemetry !== undefined ? { telemetry: update.telemetry } : {}),
      updatedAt: new Date(),
    };
    this.attempts.set(id, updated);
    return updated;
  }

  async listPaymentAttempts(quoteId: QuoteId): Promise<readonly PaymentAttempt[]> {
    return [...this.attempts.values()].filter((a) => a.quoteId === quoteId);
  }

  async listPaymentAttemptsByPurchase(purchaseId: PurchaseId): Promise<readonly PaymentAttempt[]> {
    return [...this.attempts.values()].filter((a) => a.purchaseId === purchaseId);
  }
}
