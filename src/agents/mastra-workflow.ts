import { randomUUID } from "node:crypto";
import { runGuards } from "../guards/runner.js";
import type { CheckoutGuard } from "../guards/types.js";
import type { LedgerStore } from "../ledger/store.js";
import type { PaymentGate, GatedPaymentResult } from "../payment/gate.js";
import {
  computeBasketHash,
  type BasketSnapshot,
  type Quote,
} from "../types/checkout.js";
import { purchaseId, quoteId, type ApprovalId, type Cents, type Millis, type PurchaseId, type QuoteId, type SessionId, type TenantId } from "../types/money.js";

export interface QuoteWorkflowInput {
  readonly tenantId: TenantId;
  readonly purchaseId?: PurchaseId;
  readonly productUrl: string;
  readonly maxTotalCents?: Cents;
  readonly allowRecurring?: boolean;
  readonly quoteTtlMs: Millis;
  /** Pluggable real-browser quote fetcher (Playwright + Claude Agent SDK explorer in Milestone 1). */
  readonly fetchBasket: () => Promise<BasketSnapshot>;
}

export interface QuoteWorkflowOutput {
  readonly quote: Quote;
  readonly readyForApproval: boolean;
}

/**
 * Deterministic checkout workflow orchestrator (Mastra workflow boundary).
 *
 * State transitions are strictly typed and enforced in code:
 *   1. fetchBasket (browser / explorer agent — read-only, no card access)
 *   2. runGuards (deterministic price, subscription, scam, and domain checks)
 *   3. persist immutable Quote with SHA-256 basketHash
 *   4. external human approval step
 *   5. PaymentGate.execute (re-verifies live basket + DB-locked at-most-once payment)
 */
export class CheckoutWorkflow {
  private readonly ledger: LedgerStore;
  private readonly gate: PaymentGate;
  private readonly guards?: readonly CheckoutGuard[];

  constructor(opts: {
    ledger: LedgerStore;
    gate: PaymentGate;
    guards?: readonly CheckoutGuard[];
  }) {
    this.ledger = opts.ledger;
    this.gate = opts.gate;
    if (opts.guards !== undefined) this.guards = opts.guards;
  }

  async createQuote(input: QuoteWorkflowInput): Promise<QuoteWorkflowOutput> {
    const basket = await input.fetchBasket();
    const expectedMerchantDomain = new URL(input.productUrl).hostname;

    const guardReport = runGuards(
      {
        basket,
        expectedMerchantDomain,
        ...(input.maxTotalCents !== undefined ? { maxTotalCents: input.maxTotalCents } : {}),
        ...(input.allowRecurring !== undefined ? { allowRecurring: input.allowRecurring } : {}),
      },
      this.guards,
    );

    const now = new Date();
    const quote: Quote = {
      id: quoteId(`qt_${randomUUID()}`),
      purchaseId: input.purchaseId ?? purchaseId(`pur_${randomUUID()}`),
      tenantId: input.tenantId,
      productUrl: input.productUrl,
      basket,
      basketHash: computeBasketHash(basket),
      guardReport,
      expiresAt: new Date(now.getTime() + (input.quoteTtlMs as number)),
      createdAt: now,
    };

    await this.ledger.saveQuote(quote);

    return {
      quote,
      readyForApproval: guardReport.passed,
    };
  }

  async executeApprovedPurchase(params: {
    quoteId: QuoteId;
    approvalId: ApprovalId;
    liveBasket: BasketSnapshot;
    expectedMerchantDomain?: string;
    sessionId?: SessionId;
  }): Promise<GatedPaymentResult> {
    return this.gate.execute(params);
  }
}
