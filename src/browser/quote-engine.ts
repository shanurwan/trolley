import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { assertExplorerLeastPrivilege, EXPLORER_ALLOWED_TOOLS } from "../agents/sdk-explorer.js";
import { runGuards } from "../guards/runner.js";
import type { CheckoutGuard } from "../guards/types.js";
import type { LedgerStore } from "../ledger/store.js";
import type { ProxyRouter, ProxyTier } from "../proxy/router.js";
import {
  BasketSnapshotSchema,
  computeBasketHash,
  type BasketSnapshot,
  type FailureCode,
  type Quote,
  type RunTelemetry,
} from "../types/checkout.js";
import {
  cents,
  dollarsToCents,
  millis,
  quoteId,
  sessionId,
  type Cents,
  type Millis,
  type TenantId,
} from "../types/money.js";
import { captureCompactSnapshot, type CompactPageSnapshot } from "./ax-snapshot.js";
import { detectPageObstacle } from "./challenge.js";
import { MemoryRecipeCache, type RecipeCache } from "./recipe-cache.js";

export type QuoteStage = "checkout" | "cart" | "product_page";

export interface ExplorerAction {
  readonly tool: "browser_click" | "browser_dismiss_popup" | "browser_escape_login_hijack";
  readonly selector: string;
}

/**
 * Optional least-privilege recovery hook (Claude Agent SDK / Claude API) called only
 * when the deterministic fast path cannot find a button or clear an unknown popup.
 */
export type ExplorerRecoveryFn = (params: {
  stage: "add_to_cart" | "proceed_to_checkout" | "dismiss_obstacle";
  snapshot: CompactPageSnapshot;
}) => Promise<{ action?: ExplorerAction; costUsd?: number }>;

export interface QuoteRunRequest {
  readonly tenantId: TenantId;
  readonly productUrl: string;
  readonly shippingCountryCode: string;
  readonly variantHint?: string;
  readonly maxTotalCents?: Cents;
  readonly allowRecurring?: boolean;
  readonly proxyTier?: ProxyTier;
  readonly quoteTtlMs?: Millis;
  readonly timeoutMs?: Millis;
  readonly headless?: boolean;
}

export type QuoteRunResult =
  | {
      readonly ok: true;
      readonly quote: Quote;
      readonly quoteStage: QuoteStage;
      readonly obstaclesHandled: readonly string[];
      readonly blockedPaymentRequests: number;
      readonly telemetry: RunTelemetry;
    }
  | {
      readonly ok: false;
      readonly failureCode: FailureCode;
      readonly reason: string;
      readonly obstaclesHandled: readonly string[];
      readonly blockedPaymentRequests: number;
      readonly telemetry: RunTelemetry;
    };

// URL patterns that indicate an irreversible order/payment submission.
// Quote mode PHYSICALLY ABORTS any POST/PUT matching these patterns.
const PAYMENT_SUBMIT_URL_PATTERN =
  /(\/api\/(pay|charge|orders?|checkout\/submit)|\/pay\b|\/charge\b|\/complete-order|\/place-order|\/submit-order|\/checkouts\/[^/]+\/processing|wc-ajax=checkout)/i;

const DEFAULT_TIMEOUT_MS = millis(25_000);
const DEFAULT_QUOTE_TTL_MS = millis(15 * 60_000);

export class RealWebQuoteEngine {
  private readonly ledger: LedgerStore;
  private readonly proxyRouter: ProxyRouter;
  private readonly recipes: RecipeCache;
  private readonly guards?: readonly CheckoutGuard[];
  private readonly explorer?: ExplorerRecoveryFn;

  constructor(opts: {
    ledger: LedgerStore;
    proxyRouter: ProxyRouter;
    recipes?: RecipeCache;
    guards?: readonly CheckoutGuard[];
    explorer?: ExplorerRecoveryFn;
  }) {
    assertExplorerLeastPrivilege(EXPLORER_ALLOWED_TOOLS);
    this.ledger = opts.ledger;
    this.proxyRouter = opts.proxyRouter;
    this.recipes = opts.recipes ?? new MemoryRecipeCache();
    if (opts.guards !== undefined) this.guards = opts.guards;
    if (opts.explorer !== undefined) this.explorer = opts.explorer;
  }

  async runQuote(req: QuoteRunRequest): Promise<QuoteRunResult> {
    const startMs = Date.now();
    const sid = sessionId(`q_${randomUUID()}`);
    const timeoutMs = (req.timeoutMs ?? DEFAULT_TIMEOUT_MS) as number;
    const expectedDomain = new URL(req.productUrl).hostname;
    const obstaclesHandled: string[] = [];
    let blockedPaymentRequests = 0;
    let llmCalls = 0;
    let llmCostUsd = 0;

    const lease = this.proxyRouter.acquire(sid, req.shippingCountryCode, req.proxyTier);
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;

    const buildTelemetry = (): RunTelemetry => ({
      proxyTier: lease.tier,
      proxyCountry: lease.countryCode,
      proxyBytesIn: lease.bytesIn,
      proxyBytesOut: lease.bytesOut,
      proxyCostUsd: this.proxyRouter.estimateCostUsd(sid),
      llmCalls,
      llmCostUsd: Number(llmCostUsd.toFixed(6)),
      durationMs: millis(Math.max(0, Date.now() - startMs)),
    });

    try {
      browser = await chromium.launch({
        headless: req.headless ?? true,
        ...(lease.playwrightProxy ? { proxy: lease.playwrightProxy } : {}),
      });

      context = await browser.newContext({
        locale: req.shippingCountryCode.toUpperCase() === "MY" ? "en-MY" : "en-US",
        viewport: { width: 1280, height: 840 },
      });

      const page = await context.newPage();
      page.setDefaultTimeout(timeoutMs);

      // Meter real network traffic through ProxyRouter so every quote reports true MB & $/checkout.
      page.on("request", (request) => {
        const postDataLen = request.postDataBuffer()?.byteLength ?? 0;
        const headerEst = request.url().length + 250;
        this.proxyRouter.recordTraffic(sid, 0, postDataLen + headerEst);
      });
      page.on("response", (response) => {
        const cl = Number(response.headers()["content-length"] ?? "0");
        if (Number.isFinite(cl) && cl > 0) {
          this.proxyRouter.recordTraffic(sid, cl, 0);
        } else {
          // Conservative fallback estimate when chunked encoding omits content-length.
          this.proxyRouter.recordTraffic(sid, 1024, 0);
        }
      });

      // HARD QUOTE-ONLY SAFETY BOUNDARY: physically abort payment-submission requests.
      await page.route("**/*", async (route) => {
        const request = route.request();
        const method = request.method().toUpperCase();
        const url = request.url();

        if ((method === "POST" || method === "PUT") && PAYMENT_SUBMIT_URL_PATTERN.test(url)) {
          blockedPaymentRequests++;
          await route.abort("blockedbyclient");
          return;
        }

        // Save proxy bandwidth by skipping heavy video/font files during quoting.
        const resourceType = request.resourceType();
        if (resourceType === "media" || resourceType === "font") {
          await route.abort();
          return;
        }

        await route.continue();
      });

      const navResponse = await page.goto(req.productUrl, {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });

      const status = navResponse?.status() ?? 0;
      if (status === 403 || status === 429) {
        const obstacle = await detectPageObstacle(page);
        const failureCode: FailureCode =
          obstacle.kind === "challenge_required" ? "challenge_required" : "ip_blocked";
        return {
          ok: false,
          failureCode,
          reason:
            obstacle.kind === "challenge_required"
              ? obstacle.evidence
              : `HTTP ${status} from ${expectedDomain} on tier '${lease.tier}'.`,
          obstaclesHandled,
          blockedPaymentRequests,
          telemetry: buildTelemetry(),
        };
      }

      await page.waitForLoadState("networkidle", { timeout: Math.min(5000, timeoutMs) }).catch(() => {});

      // Check for interactive challenge (CAPTCHA / Turnstile) -> strict human handoff.
      const initialObstacle = await this.clearNonChallengeObstacles(page, obstaclesHandled);
      if (initialObstacle === "challenge_required") {
        return {
          ok: false,
          failureCode: "challenge_required",
          reason: `Interactive human challenge detected on ${expectedDomain}. Paused for human handoff.`,
          obstaclesHandled,
          blockedPaymentRequests,
          telemetry: buildTelemetry(),
        };
      }

      const productSnapshot = await captureCompactSnapshot(page);
      const cachedRecipe = await this.recipes.get(expectedDomain);

      // Select requested variant if provided.
      if (req.variantHint) {
        await this.trySelectVariant(page, req.variantHint);
      }

      // Ensure one-time purchase option is picked if a subscription toggle exists and recurring isn't requested.
      if (!req.allowRecurring) {
        await this.preferOneTimeOption(page, obstaclesHandled);
      }

      // Step 1: Try adding product to cart.
      let quoteStage: QuoteStage = "product_page";
      let usedAddSelector = cachedRecipe?.addToCartSelector;
      const added = await this.tryAddToCart(page, usedAddSelector);

      if (!added && this.explorer) {
        llmCalls++;
        const recovery = await this.explorer({
          stage: "add_to_cart",
          snapshot: await captureCompactSnapshot(page),
        });
        llmCostUsd += recovery.costUsd ?? 0;
        if (recovery.action?.selector) {
          usedAddSelector = recovery.action.selector;
          await page.locator(recovery.action.selector).first().click({ timeout: 5000 }).catch(() => {});
        }
      }

      if (added || usedAddSelector) {
        quoteStage = "cart";
        await page.waitForTimeout(400);
        const postCartObstacle = await this.clearNonChallengeObstacles(page, obstaclesHandled);
        if (postCartObstacle === "challenge_required") {
          return {
            ok: false,
            failureCode: "challenge_required",
            reason: `Interactive challenge after add-to-cart on ${expectedDomain}.`,
            obstaclesHandled,
            blockedPaymentRequests,
            telemetry: buildTelemetry(),
          };
        }

        // Step 2: Proceed to guest checkout (explicitly avoiding Shop Pay / Express PayPal).
        let usedCheckoutSelector = cachedRecipe?.checkoutSelector;
        const reachedCheckout = await this.tryProceedToGuestCheckout(page, usedCheckoutSelector, obstaclesHandled);

        if (!reachedCheckout && this.explorer) {
          llmCalls++;
          const recovery = await this.explorer({
            stage: "proceed_to_checkout",
            snapshot: await captureCompactSnapshot(page),
          });
          llmCostUsd += recovery.costUsd ?? 0;
          if (recovery.action?.selector) {
            usedCheckoutSelector = recovery.action.selector;
            await page.locator(recovery.action.selector).first().click({ timeout: 5000 }).catch(() => {});
          }
        }

        await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(400);

        const checkoutObstacle = await this.clearNonChallengeObstacles(page, obstaclesHandled);
        if (checkoutObstacle === "challenge_required") {
          return {
            ok: false,
            failureCode: "challenge_required",
            reason: `Interactive challenge at checkout on ${expectedDomain}.`,
            obstaclesHandled,
            blockedPaymentRequests,
            telemetry: buildTelemetry(),
          };
        }

        if (reachedCheckout || /checkout|cart/i.test(page.url())) {
          quoteStage = /checkout/i.test(page.url()) ? "checkout" : "cart";
          await this.recipes.save({
            domain: expectedDomain,
            platform: productSnapshot.productMetadata.platformHint,
            ...(usedAddSelector ? { addToCartSelector: usedAddSelector } : {}),
            ...(usedCheckoutSelector ? { checkoutSelector: usedCheckoutSelector } : {}),
            updatedAt: new Date().toISOString(),
            successCount: (cachedRecipe?.successCount ?? 0) + 1,
          });
        }
      }

      const finalSnapshot = await captureCompactSnapshot(page);
      const basket = extractBasketFromSnapshots({
        productSnapshot,
        finalSnapshot,
        fallbackDomain: expectedDomain,
        shippingCountryCode: req.shippingCountryCode,
      });

      const guardReport = runGuards(
        {
          basket,
          expectedMerchantDomain: expectedDomain,
          ...(req.maxTotalCents !== undefined ? { maxTotalCents: req.maxTotalCents } : {}),
          ...(req.allowRecurring !== undefined ? { allowRecurring: req.allowRecurring } : {}),
        },
        this.guards,
      );

      const now = new Date();
      const ttlMs = (req.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS) as number;
      const quote: Quote = {
        id: quoteId(`qt_${randomUUID()}`),
        tenantId: req.tenantId,
        productUrl: req.productUrl,
        basket,
        basketHash: computeBasketHash(basket),
        guardReport,
        expiresAt: new Date(now.getTime() + ttlMs),
        createdAt: now,
      };

      await this.ledger.saveQuote(quote);

      return {
        ok: true,
        quote,
        quoteStage,
        obstaclesHandled,
        blockedPaymentRequests,
        telemetry: buildTelemetry(),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        failureCode: /timeout|net::ERR/i.test(msg) ? "ip_blocked" : "selector_drift",
        reason: msg,
        obstaclesHandled,
        blockedPaymentRequests,
        telemetry: buildTelemetry(),
      };
    } finally {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      this.proxyRouter.release(sid);
    }
  }

  private async clearNonChallengeObstacles(
    page: Page,
    obstaclesHandled: string[],
  ): Promise<"ok" | "challenge_required"> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const obstacle = await detectPageObstacle(page);
      if (obstacle.kind === "none") return "ok";
      if (obstacle.kind === "challenge_required") return "challenge_required";

      if (obstacle.kind === "popup_overlay") {
        await page.locator(obstacle.dismissSelector).first().click({ timeout: 3000 }).catch(async () => {
          await page.keyboard.press("Escape").catch(() => {});
        });
        obstaclesHandled.push(obstacle.evidence);
        await page.waitForTimeout(250);
        continue;
      }

      if (obstacle.kind === "shop_pay_hijack") {
        if (obstacle.escapeSelector) {
          await page.locator(obstacle.escapeSelector).first().click({ timeout: 3000 }).catch(() => {});
        } else {
          await page.keyboard.press("Escape").catch(() => {});
        }
        obstaclesHandled.push(obstacle.evidence);
        await page.waitForTimeout(250);
      }
    }
    return "ok";
  }

  private async trySelectVariant(page: Page, variantHint: string): Promise<void> {
    const btn = page
      .locator(`button, label, [role="radio"], option`)
      .filter({ hasText: new RegExp(escapeRegex(variantHint), "i") })
      .first();
    if ((await btn.count()) > 0) {
      await btn.click({ timeout: 3000 }).catch(() => {});
    }
  }

  private async preferOneTimeOption(page: Page, obstaclesHandled: string[]): Promise<void> {
    const oneTime = page
      .locator('label, button, [role="radio"]')
      .filter({ hasText: /one[\s-]?time\s+purchase|buy\s+once/i })
      .first();
    if ((await oneTime.count()) > 0) {
      await oneTime.click({ timeout: 2500 }).catch(() => {});
      obstaclesHandled.push("Selected one-time purchase option over subscription");
    }
  }

  private async tryAddToCart(page: Page, cachedSelector?: string): Promise<boolean> {
    const candidates = [
      ...(cachedSelector ? [cachedSelector] : []),
      'button[name="add"]',
      'button[type="submit"]:has-text("Add to cart")',
      'button[type="submit"]:has-text("Add to bag")',
      'button:has-text("Add to Cart")',
      'button:has-text("Add to Bag")',
      'button.single_add_to_cart_button',
      '[data-testid*="add-to-cart" i]',
    ];

    for (const sel of candidates) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        try {
          await loc.click({ timeout: 4000 });
          return true;
        } catch {
          // Try next selector.
        }
      }
    }
    return false;
  }

  private async tryProceedToGuestCheckout(
    page: Page,
    cachedSelector: string | undefined,
    obstaclesHandled: string[],
  ): Promise<boolean> {
    const candidates = [
      ...(cachedSelector ? [cachedSelector] : []),
      'button:has-text("Check out as guest")',
      'a:has-text("Check out as guest")',
      'button[name="checkout"]',
      'a[href*="/checkout"]:not(:has-text("Shop Pay"))',
      'button:has-text("Proceed to Checkout")',
      'a:has-text("Proceed to Checkout")',
      'button:has-text("Checkout"):not(:has-text("Shop Pay"))',
      'button:has-text("Check out"):not(:has-text("Shop Pay"))',
    ];

    for (const sel of candidates) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        try {
          await loc.click({ timeout: 4000 });
          await page.waitForTimeout(300);
          // Immediately check if Shop Pay hijacked the checkout click and escape it.
          await this.clearNonChallengeObstacles(page, obstaclesHandled);
          return true;
        } catch {
          // Try next selector.
        }
      }
    }
    return false;
  }
}

export function extractBasketFromSnapshots(params: {
  productSnapshot: CompactPageSnapshot;
  finalSnapshot: CompactPageSnapshot;
  fallbackDomain: string;
  shippingCountryCode: string;
}): BasketSnapshot {
  const { productSnapshot, finalSnapshot, fallbackDomain, shippingCountryCode } = params;
  const lines = finalSnapshot.visiblePriceLines;

  const parsedSubtotal = findLabeledAmount(lines, /\bsubtotal\b/i);
  const parsedShipping = findLabeledAmount(lines, /\b(shipping|delivery)\b/i);
  const parsedTax = findLabeledAmount(lines, /\b(tax|vat|gst|estimated\s+tax)\b/i);
  const parsedDiscount = findLabeledAmount(lines, /\b(discount|promo|savings)\b/i);
  const parsedTotal = findLabeledAmount(lines, /\b(order\s+total|estimated\s+total|total)\b/i);

  const fallbackPrice =
    productSnapshot.productMetadata.priceCents ??
    findAnyAmount(lines) ??
    cents(0);

  const subtotalCents = parsedSubtotal ?? fallbackPrice;
  const shippingCents = parsedShipping ?? cents(0);
  const taxCents = parsedTax ?? cents(0);
  const discountCents = parsedDiscount ?? cents(0);
  const totalCents =
    parsedTotal ??
    cents(
      Math.max(
        0,
        (subtotalCents as number) +
          (shippingCents as number) +
          (taxCents as number) -
          (discountCents as number),
      ),
    );

  const currency =
    productSnapshot.productMetadata.currency ??
    detectCurrencyFromLines(lines) ??
    "USD";

  const itemTitle =
    productSnapshot.productMetadata.title ||
    productSnapshot.title.split("|")[0]?.split("–")[0]?.trim() ||
    "Product";

  let merchantDomain = fallbackDomain;
  try {
    merchantDomain = new URL(finalSnapshot.url).hostname || fallbackDomain;
  } catch {
    // Keep fallbackDomain.
  }

  return BasketSnapshotSchema.parse({
    merchantDomain,
    checkoutUrl: finalSnapshot.url,
    currency,
    items: [
      {
        title: itemTitle,
        quantity: 1,
        unitPriceCents: subtotalCents,
        recurring: false,
      },
    ],
    subtotalCents,
    shippingCents,
    taxCents,
    discountCents,
    totalCents,
    shippingCountryCode,
    checkoutSummaryText: finalSnapshot.summaryText,
    preTickedCheckboxes: [...finalSnapshot.preTickedCheckboxes],
  });
}

function findLabeledAmount(lines: readonly string[], labelRegex: RegExp): Cents | undefined {
  for (const line of lines) {
    if (!labelRegex.test(line)) continue;
    if (/\bfree\b/i.test(line)) return cents(0);
    const amount = parseMoneyFromString(line);
    if (amount !== undefined) return amount;
  }
  return undefined;
}

function findAnyAmount(lines: readonly string[]): Cents | undefined {
  for (const line of lines) {
    const amount = parseMoneyFromString(line);
    if (amount !== undefined && (amount as number) > 0) return amount;
  }
  return undefined;
}

function parseMoneyFromString(text: string): Cents | undefined {
  const match = text.match(/(?:USD|MYR|RM|\$|€|£)\s*-?(\d{1,5}(?:,\d{3})*(?:\.\d{2})?)/i);
  if (!match?.[1]) return undefined;
  const num = Number(match[1].replaceAll(",", ""));
  if (!Number.isFinite(num) || num < 0) return undefined;
  return dollarsToCents(num);
}

function detectCurrencyFromLines(lines: readonly string[]): string | undefined {
  const joined = lines.join(" ");
  if (/\bMYR\b|\bRM\s*\d/i.test(joined)) return "MYR";
  if (/€|\bEUR\b/i.test(joined)) return "EUR";
  if (/£|\bGBP\b/i.test(joined)) return "GBP";
  if (/\$|\bUSD\b/i.test(joined)) return "USD";
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
