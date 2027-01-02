import { createHash } from "node:crypto";
import { z } from "zod";
import {
  CentsSchema,
  type ApprovalId,
  type AttemptId,
  type Cents,
  type Millis,
  type PurchaseId,
  type QuoteId,
  type TenantId,
} from "./money.js";

export const FailureCodeSchema = z.enum([
  "ip_blocked",
  "challenge_required",
  "geo_mismatch",
  "selector_drift",
  "price_changed",
  "subscription_trap",
  "scam_risk",
  "out_of_stock",
  "variant_not_found",
  "incomplete_quote",
  "approval_invalid",
  "duplicate_payment",
  "ambiguous_payment",
  "provider_declined",
]);

export type FailureCode = z.infer<typeof FailureCodeSchema>;

export const LineItemSchema = z.object({
  title: z.string().min(1),
  variant: z.string().optional(),
  /** True when cart/checkout text explicitly confirmed the requested variant; false when cart omitted it. */
  variantConfirmed: z.boolean().optional(),
  quantity: z.number().int().positive(),
  unitPriceCents: CentsSchema,
  recurring: z.boolean().default(false),
  recurringInterval: z.string().optional(),
});

export type LineItem = z.infer<typeof LineItemSchema>;

export const ShippingAddressSchema = z.object({
  fullName: z.string().min(1),
  line1: z.string().min(1),
  city: z.string().min(1),
  region: z.string().optional(),
  postalCode: z.string().min(1),
  countryCode: z.string().length(2).transform((c) => c.toUpperCase()),
});

export type ShippingAddress = z.infer<typeof ShippingAddressSchema>;

export const QuoteStageSchema = z.enum(["checkout", "cart", "product_page"]);
export type QuoteStage = z.infer<typeof QuoteStageSchema>;

export const BasketSnapshotSchema = z.object({
  merchantDomain: z.string().min(1),
  checkoutUrl: z.string().url(),
  currency: z.string().length(3).transform((c) => c.toUpperCase()),
  items: z.array(LineItemSchema).min(1),
  subtotalCents: CentsSchema,
  /** null means the store has not quoted shipping yet (distinct from 0 = explicitly free). */
  shippingCents: CentsSchema.nullable(),
  /** null means the store has not quoted tax yet (distinct from 0 = explicitly $0 tax). */
  taxCents: CentsSchema.nullable(),
  discountCents: CentsSchema,
  totalCents: CentsSchema,
  quoteStage: QuoteStageSchema.default("checkout"),
  shippingCountryCode: z.string().length(2).transform((c) => c.toUpperCase()),
  /** Visible checkout summary text near total/items for deterministic dark-pattern checks. */
  checkoutSummaryText: z.string().default(""),
  /** Any pre-ticked checkboxes found on checkout (label text). */
  preTickedCheckboxes: z.array(z.string()).default([]),
});

export type BasketSnapshot = z.infer<typeof BasketSnapshotSchema>;

export interface GuardFinding {
  readonly guardId: string;
  readonly verdict: "pass" | "warn" | "block";
  readonly failureCode?: FailureCode;
  readonly reason: string;
  readonly evidence?: Record<string, unknown>;
}

export interface GuardReport {
  readonly passed: boolean;
  readonly blockedBy: readonly GuardFinding[];
  readonly warnings: readonly GuardFinding[];
  readonly findings: readonly GuardFinding[];
}

export interface Quote {
  readonly id: QuoteId;
  readonly purchaseId: PurchaseId;
  readonly tenantId: TenantId;
  readonly productUrl: string;
  readonly basket: BasketSnapshot;
  readonly basketHash: string;
  readonly guardReport: GuardReport;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

export interface Approval {
  readonly id: ApprovalId;
  readonly tenantId: TenantId;
  readonly quoteId: QuoteId;
  readonly basketHash: string;
  readonly maxTotalCents: Cents;
  readonly expectedCurrency: string;
  readonly expectedItemTitle: string;
  readonly expectedQuantity: number;
  readonly allowRecurring: boolean;
  readonly approvedBy: string;
  readonly channel: "cli" | "web" | "mcp" | "telegram" | "sms";
  readonly expiresAt: Date;
  readonly revokedAt?: Date;
  readonly createdAt: Date;
}

export type PaymentAttemptStatus =
  | "pending"
  | "waiting_for_shopper"
  | "succeeded"
  | "failed_safe"
  | "ambiguous"
  | "blocked";

export interface RunTelemetry {
  readonly proxyTier: "direct" | "isp" | "residential";
  readonly proxyCountry?: string;
  readonly proxyBytesIn: number;
  readonly proxyBytesOut: number;
  readonly proxyCostUsd: number;
  readonly llmCalls: number;
  readonly llmCostUsd: number;
  readonly durationMs: Millis;
}

export interface PaymentAttempt {
  readonly id: AttemptId;
  readonly purchaseId: PurchaseId;
  readonly tenantId: TenantId;
  readonly quoteId: QuoteId;
  readonly approvalId: ApprovalId;
  /** Canonical product URL key (tracking params stripped) for cross-quote race locking. */
  readonly productKey?: string;
  readonly status: PaymentAttemptStatus;
  readonly provider: string;
  readonly amountCents: Cents;
  readonly currency: string;
  readonly merchantOrderId?: string;
  readonly failureCode?: FailureCode;
  readonly errorMessage?: string;
  readonly telemetry?: RunTelemetry;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * Deterministic SHA-256 hash over every economically meaningful field of a basket.
 * Any drift in merchant, item, quantity, recurring flag, currency, shipping country,
 * or total produces a different hash and invalidates a prior human approval.
 */
export function computeBasketHash(basket: BasketSnapshot): string {
  const canonical = {
    merchantDomain: basket.merchantDomain.toLowerCase(),
    currency: basket.currency.toUpperCase(),
    shippingCountryCode: basket.shippingCountryCode.toUpperCase(),
    subtotalCents: basket.subtotalCents,
    shippingCents: basket.shippingCents,
    taxCents: basket.taxCents,
    discountCents: basket.discountCents,
    totalCents: basket.totalCents,
    quoteStage: basket.quoteStage,
    items: basket.items.map((item) => ({
      title: item.title.trim().toLowerCase(),
      variant: item.variant?.trim().toLowerCase() ?? null,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      recurring: item.recurring,
      recurringInterval: item.recurringInterval?.trim().toLowerCase() ?? null,
    })),
  };

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

const TRACKING_PARAM_RE = /^(utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref|ref_src|igsh|_ga|_gl|syclid|yclid|spm)$/i;

/**
 * Normalizes a product URL for cross-quote duplicate-payment checks:
 * lowercases scheme/host, drops default port and fragment, trims trailing slash,
 * strips common tracking query parameters (?utm_source=...), and sorts remaining params.
 */
export function canonicalizeProductUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = "";
    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!TRACKING_PARAM_RE.test(k)) {
        kept.push([k, v]);
      }
    }
    kept.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
    parsed.search = "";
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return rawUrl.trim();
  }
}
