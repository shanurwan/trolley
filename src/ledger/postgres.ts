import pg from "pg";
import type {
  Approval,
  BasketSnapshot,
  FailureCode,
  GuardReport,
  PaymentAttempt,
  PaymentAttemptStatus,
  Quote,
  RunTelemetry,
} from "../types/checkout.js";
import {
  approvalId,
  attemptId,
  cents,
  purchaseId,
  quoteId,
  tenantId,
  type ApprovalId,
  type AttemptId,
  type PurchaseId,
  type QuoteId,
} from "../types/money.js";
import { DuplicatePaymentError, type LedgerStore, type UpdateAttemptInput } from "./store.js";

export interface PostgresClientLike {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}

export interface PostgresPoolLike {
  connect(): Promise<PostgresClientLike>;
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/**
 * Production PostgreSQL ledger backed by db/schema.sql.
 * Relies on uq_payment_attempts_one_non_safe_per_purchase for race-proof at-most-once payment
 * even across re-quotes of the same purchase intent.
 */
export class PostgresLedgerStore implements LedgerStore {
  private readonly pool: PostgresPoolLike;

  constructor(connectionStringOrPool: string | PostgresPoolLike) {
    this.pool =
      typeof connectionStringOrPool === "string"
        ? new pg.Pool({ connectionString: connectionStringOrPool })
        : connectionStringOrPool;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async saveQuote(quote: Quote): Promise<void> {
    await this.pool.query(
      `INSERT INTO quotes (
        id, purchase_id, tenant_id, merchant_domain, product_url, basket_hash, currency,
        subtotal_cents, shipping_cents, tax_cents, discount_cents, total_cents,
        basket_json, guard_report_json, expires_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        quote.id,
        quote.purchaseId,
        quote.tenantId,
        quote.basket.merchantDomain,
        quote.productUrl,
        quote.basketHash,
        quote.basket.currency,
        quote.basket.subtotalCents,
        quote.basket.shippingCents,
        quote.basket.taxCents,
        quote.basket.discountCents,
        quote.basket.totalCents,
        JSON.stringify(quote.basket),
        JSON.stringify(quote.guardReport),
        quote.expiresAt,
        quote.createdAt,
      ],
    );
  }

  async getQuote(id: QuoteId): Promise<Quote | undefined> {
    const res = await this.pool.query(`SELECT * FROM quotes WHERE id = $1`, [id]);
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      id: quoteId(row.id as string),
      purchaseId: purchaseId(row.purchase_id as string),
      tenantId: tenantId(row.tenant_id as string),
      productUrl: row.product_url as string,
      basket: row.basket_json as BasketSnapshot,
      basketHash: row.basket_hash as string,
      guardReport: row.guard_report_json as GuardReport,
      expiresAt: new Date(row.expires_at as string),
      createdAt: new Date(row.created_at as string),
    };
  }

  async saveApproval(approval: Approval): Promise<void> {
    await this.pool.query(
      `INSERT INTO approvals (
        id, tenant_id, quote_id, basket_hash, max_total_cents,
        approved_by, channel, expires_at, revoked_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        approval.id,
        approval.tenantId,
        approval.quoteId,
        approval.basketHash,
        approval.maxTotalCents,
        approval.approvedBy,
        approval.channel,
        approval.expiresAt,
        approval.revokedAt ?? null,
        approval.createdAt,
      ],
    );
  }

  async getApproval(id: ApprovalId): Promise<Approval | undefined> {
    const res = await this.pool.query(`SELECT * FROM approvals WHERE id = $1`, [id]);
    const row = res.rows[0];
    if (!row) return undefined;
    const quote = await this.getQuote(quoteId(row.quote_id as string));
    const firstItem = quote?.basket.items[0];
    return {
      id: approvalId(row.id as string),
      tenantId: tenantId(row.tenant_id as string),
      quoteId: quoteId(row.quote_id as string),
      basketHash: row.basket_hash as string,
      maxTotalCents: cents(Number(row.max_total_cents)),
      expectedCurrency: quote?.basket.currency ?? "USD",
      expectedItemTitle: firstItem?.title ?? "",
      expectedQuantity: firstItem?.quantity ?? 1,
      allowRecurring: firstItem?.recurring ?? false,
      approvedBy: row.approved_by as string,
      channel: row.channel as Approval["channel"],
      expiresAt: new Date(row.expires_at as string),
      ...(row.revoked_at ? { revokedAt: new Date(row.revoked_at as string) } : {}),
      createdAt: new Date(row.created_at as string),
    };
  }

  async acquirePaymentAttempt(attempt: PaymentAttempt): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      if (attempt.productKey) {
        // Transaction-scoped 64-bit advisory lock serializes concurrent payments for the same shopper + product
        // even when they carry different purchaseId values (Issue #2).
        const lockKey = `${attempt.tenantId}:${attempt.productKey}`;
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lockKey]);

        const existingRes = await client.query(
          `SELECT * FROM payment_attempts
           WHERE tenant_id = $1
             AND product_key = $2
             AND status IN ('pending', 'waiting_for_shopper', 'ambiguous')
           ORDER BY created_at DESC
           LIMIT 1`,
          [attempt.tenantId, attempt.productKey],
        );
        const existingRow = existingRes.rows[0];
        if (existingRow) {
          throw new DuplicatePaymentError(attempt.purchaseId, mapAttemptRow(existingRow));
        }
      }

      await client.query(
        `INSERT INTO payment_attempts (
          id, purchase_id, tenant_id, quote_id, approval_id, product_key, status, provider,
          amount_cents, currency, telemetry_json, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          attempt.id,
          attempt.purchaseId,
          attempt.tenantId,
          attempt.quoteId,
          attempt.approvalId,
          attempt.productKey ?? null,
          attempt.status,
          attempt.provider,
          attempt.amountCents,
          attempt.currency,
          JSON.stringify(attempt.telemetry ?? {}),
          attempt.createdAt,
          attempt.updatedAt,
        ],
      );
      await client.query("COMMIT");
    } catch (err: unknown) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackErr: unknown) {
        // Ignore secondary rollback failure while rethrowing the primary transaction error.
        void rollbackErr;
      }
      if (err instanceof DuplicatePaymentError) throw err;
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        // Reuse the already-held client after ROLLBACK so concurrent 23505 retries > poolSize
        // never request a second pool connection and deadlock the pool.
        const existingRes = await client.query(
          `SELECT * FROM payment_attempts
           WHERE purchase_id = $1
             AND status IN ('pending', 'waiting_for_shopper', 'succeeded', 'ambiguous')
           ORDER BY created_at ASC
           LIMIT 1`,
          [attempt.purchaseId],
        );
        const blockingRow = existingRes.rows[0];
        if (blockingRow) {
          throw new DuplicatePaymentError(attempt.purchaseId, mapAttemptRow(blockingRow));
        }
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async claimWaitingAttempt(id: AttemptId): Promise<PaymentAttempt | undefined> {
    const res = await this.pool.query(
      `UPDATE payment_attempts
       SET status = 'pending', updated_at = NOW()
       WHERE id = $1 AND status = 'waiting_for_shopper'
       RETURNING *`,
      [id],
    );
    const row = res.rows[0];
    return row ? mapAttemptRow(row) : undefined;
  }

  async getPaymentAttempt(id: AttemptId): Promise<PaymentAttempt | undefined> {
    const res = await this.pool.query(`SELECT * FROM payment_attempts WHERE id = $1`, [id]);
    const row = res.rows[0];
    return row ? mapAttemptRow(row) : undefined;
  }

  async updatePaymentAttempt(id: AttemptId, update: UpdateAttemptInput): Promise<PaymentAttempt> {
    const res = await this.pool.query(
      `UPDATE payment_attempts
       SET status = $2,
           merchant_order_id = COALESCE($3, merchant_order_id),
           failure_code = COALESCE($4, failure_code),
           error_message = COALESCE($5, error_message),
           telemetry_json = COALESCE($6, telemetry_json),
           updated_at = NOW()
       WHERE id = $1 AND status <> 'succeeded'
       RETURNING *`,
      [
        id,
        update.status,
        update.merchantOrderId ?? null,
        update.failureCode ?? null,
        update.errorMessage ?? null,
        update.telemetry ? JSON.stringify(update.telemetry) : null,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      const existing = await this.getPaymentAttempt(id);
      if (existing?.status === "succeeded") {
        throw new Error(`Refusing to overwrite terminal 'succeeded' PaymentAttempt ${id}.`);
      }
      throw new Error(`PaymentAttempt not found: ${id}`);
    }
    return mapAttemptRow(row);
  }

  async listPaymentAttempts(id: QuoteId): Promise<readonly PaymentAttempt[]> {
    const res = await this.pool.query(
      `SELECT * FROM payment_attempts WHERE quote_id = $1 ORDER BY created_at ASC`,
      [id],
    );
    return res.rows.map(mapAttemptRow);
  }

  async listPaymentAttemptsByPurchase(id: PurchaseId): Promise<readonly PaymentAttempt[]> {
    const res = await this.pool.query(
      `SELECT * FROM payment_attempts WHERE purchase_id = $1 ORDER BY created_at ASC`,
      [id],
    );
    return res.rows.map(mapAttemptRow);
  }
}

function mapAttemptRow(row: Record<string, unknown>): PaymentAttempt {
  return {
    id: attemptId(row.id as string),
    purchaseId: purchaseId(row.purchase_id as string),
    tenantId: tenantId(row.tenant_id as string),
    quoteId: quoteId(row.quote_id as string),
    approvalId: approvalId(row.approval_id as string),
    ...(row.product_key ? { productKey: row.product_key as string } : {}),
    status: row.status as PaymentAttemptStatus,
    provider: row.provider as string,
    amountCents: cents(Number(row.amount_cents)),
    currency: row.currency as string,
    ...(row.merchant_order_id ? { merchantOrderId: row.merchant_order_id as string } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code as FailureCode } : {}),
    ...(row.error_message ? { errorMessage: row.error_message as string } : {}),
    ...(row.telemetry_json ? { telemetry: row.telemetry_json as RunTelemetry } : {}),
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}
