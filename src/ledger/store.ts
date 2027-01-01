import type { Approval, PaymentAttempt, PaymentAttemptStatus, Quote, FailureCode, RunTelemetry } from "../types/checkout.js";
import type { ApprovalId, AttemptId, QuoteId } from "../types/money.js";

export class DuplicatePaymentError extends Error {
  readonly existingAttempt: PaymentAttempt;

  constructor(quoteId: QuoteId, existingAttempt: PaymentAttempt) {
    super(
      `Refusing duplicate payment for quote ${quoteId}: existing attempt ${existingAttempt.id} has status '${existingAttempt.status}'.`,
    );
    this.name = "DuplicatePaymentError";
    this.existingAttempt = existingAttempt;
  }
}

export interface UpdateAttemptInput {
  readonly status: Exclude<PaymentAttemptStatus, "pending">;
  readonly merchantOrderId?: string;
  readonly failureCode?: FailureCode;
  readonly errorMessage?: string;
  readonly telemetry?: RunTelemetry;
}

export interface LedgerStore {
  saveQuote(quote: Quote): Promise<void>;
  getQuote(id: QuoteId): Promise<Quote | undefined>;

  saveApproval(approval: Approval): Promise<void>;
  getApproval(id: ApprovalId): Promise<Approval | undefined>;

  /**
   * Atomically inserts a new 'pending' payment attempt ONLY if no existing attempt
   * for the same quoteId has status IN ('pending', 'succeeded', 'ambiguous').
   * Throws DuplicatePaymentError otherwise.
   */
  acquirePaymentAttempt(attempt: PaymentAttempt): Promise<void>;

  updatePaymentAttempt(id: AttemptId, update: UpdateAttemptInput): Promise<PaymentAttempt>;
  listPaymentAttempts(quoteId: QuoteId): Promise<readonly PaymentAttempt[]>;
}
