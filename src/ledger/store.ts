import type {
  Approval,
  FailureCode,
  PaymentAttempt,
  PaymentAttemptStatus,
  Quote,
  RunTelemetry,
} from "../types/checkout.js";
import type { ApprovalId, AttemptId, PurchaseId, QuoteId, TenantId } from "../types/money.js";

export class DuplicatePaymentError extends Error {
  readonly existingAttempt: PaymentAttempt;

  constructor(purchaseId: PurchaseId, existingAttempt: PaymentAttempt) {
    super(
      `Refusing duplicate payment for purchase ${purchaseId}: existing attempt ${existingAttempt.id} has status '${existingAttempt.status}'.`,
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
   * for the same purchaseId has status IN ('pending', 'waiting_for_shopper', 'succeeded', 'ambiguous').
   * Throws DuplicatePaymentError otherwise.
   */
  acquirePaymentAttempt(attempt: PaymentAttempt): Promise<void>;

  /**
   * Atomically claims an attempt in 'waiting_for_shopper' by transitioning it to 'pending'.
   * Guarantees strictly ONE concurrent resumeHandoff() caller can win the claim.
   * Returns undefined if the attempt does not exist or is no longer in 'waiting_for_shopper'.
   */
  claimWaitingAttempt(id: AttemptId): Promise<PaymentAttempt | undefined>;

  /**
   * Safety backstop when a caller re-quotes the same product without carrying purchaseId:
   * finds any unresolved ('pending', 'waiting_for_shopper', 'ambiguous') attempt for the
   * same tenantId and normalized productUrl.
   */
  findUnresolvedAttemptForProduct(
    tenantId: TenantId,
    productUrl: string,
  ): Promise<PaymentAttempt | undefined>;

  getPaymentAttempt(id: AttemptId): Promise<PaymentAttempt | undefined>;
  updatePaymentAttempt(id: AttemptId, update: UpdateAttemptInput): Promise<PaymentAttempt>;
  listPaymentAttempts(quoteId: QuoteId): Promise<readonly PaymentAttempt[]>;
  listPaymentAttemptsByPurchase(purchaseId: PurchaseId): Promise<readonly PaymentAttempt[]>;
}
