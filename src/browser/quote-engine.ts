import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page, type Request } from "playwright";
import { assertExplorerLeastPrivilege, EXPLORER_ALLOWED_TOOLS } from "../agents/sdk-explorer.js";
import { runGuards } from "../guards/runner.js";
import type { CheckoutGuard } from "../guards/types.js";
import type { LedgerStore } from "../ledger/store.js";
import { redactPaymentSecrets } from "../payment/provider.js";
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
  millis,
  quoteId,
  sessionId,
  type Cents,
  type Millis,
  type TenantId,
} from "../types/money.js";
import {
  captureCompactSnapshot,
  parseLocaleDecimalToCents,
  type CompactPageSnapshot,
} from "./ax-snapshot.js";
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
  /** Must be explicitly true for localhost/private-network test servers (SSRF guard). */
  readonly allowPrivateNetwork?: boolean;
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

// Comprehensive quote-mode payment submission blocker covering Shopify GraphQL,
// WooCommerce Store API, BigCommerce, Stripe, PayPal, Adyen, Braintree, and generic REST.
const PAYMENT_SUBMIT_URL_PATTERN =
  /(\/api\/(storefront\/)?(payments?|pay|charge|orders?|checkout\/submit)|\/wp-json\/wc\/store\/v\d+\/checkout|wc-ajax=checkout|api\.stripe\.com\/v1\/(payment_intents|charges)|\/v2\/checkout\/orders\/[^/]+\/capture|\/(pay|charge|complete-order|place-order|submit-order)\b|\/checkouts\/[^/]+\/processing)/i;

const PAYMENT_GRAPHQL_MUTATION_PATTERN =
  /\b(SubmitForCompletion|completeCheckout|placeOrder|confirmPayment|processPayment|submitPayment|captureOrder|authorizePayment)\b/i;

const FORBIDDEN_CLICK_LABEL_PATTERN =
  /\b(pay\s+now|place\s+(your\s+)?order|complete\s+(your\s+)?(order|purchase)|submit\s+(order|payment)|confirm\s+and\s+pay|authorize\s+payment)\b/i;

const DEFAULT_TIMEOUT_MS = millis(25_000);
const DEFAULT_QUOTE_TTL_MS = millis(15 * 60_000);

export function isPaymentSubmitRequest(request: Pick<Request, "method" | "url" | "postData">): boolean {
  const method = request.method().toUpperCase();
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    return false;
  }
  const url = request.url();
  if (PAYMENT_SUBMIT_URL_PATTERN.test(url)) {
    return true;
  }
  const body = request.postData() ?? "";
  if (/graphql/i.test(url) && PAYMENT_GRAPHQL_MUTATION_PATTERN.test(body)) {
    return true;
  }
  return false;
}

export function assertSafeProductUrl(rawUrl: string, allowPrivateNetwork: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid product URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL protocol '${parsed.protocol}' (only http/https allowed).`);
  }

  if (!allowPrivateNetwork) {
    const host = parsed.hostname.toLowerCase();
    const isPrivate =
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith(".local") ||
      host.endsWith(".internal");

    if (isPrivate) {
      throw new Error(`Refusing private/loopback URL '${host}' without allowPrivateNetwork=true.`);
    }
  }

  return parsed;
}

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
    const obstaclesHandled: string[] = [];
    let blockedPaymentRequests = 0;
    let llmCalls = 0;
    let llmCostUsd = 0;
    let leaseActive = false;
    let leaseTier: ProxyTier = req.proxyTier ?? "direct";
    let leaseCountry = req.shippingCountryCode.toUpperCase();

    let browser: Browser | undefined;
    let context: BrowserContext | undefined;

    const buildTelemetry = (): RunTelemetry => {
      if (leaseActive) {
        try {
          const current = this.proxyRouter.acquire(sid, leaseCountry);
          return {
            proxyTier: current.tier,
            proxyCountry: current.countryCode,
            proxyBytesIn: current.bytesIn,
            proxyBytesOut: current.bytesOut,
            proxyCostUsd: this.proxyRouter.estimateCostUsd(sid),
            llmCalls,
            llmCostUsd: Number(llmCostUsd.toFixed(6)),
            durationMs: millis(Math.max(0, Date.now() - startMs)),
          };
        } catch {
          // Fall through to empty telemetry if lease already released.
        }
      }
      return {
        proxyTier: leaseTier,
        proxyCountry: leaseCountry,
        proxyBytesIn: 0,
        proxyBytesOut: 0,
        proxyCostUsd: 0,
        llmCalls,
        llmCostUsd: Number(llmCostUsd.toFixed(6)),
        durationMs: millis(Math.max(0, Date.now() - startMs)),
      };
    };

    try {
      const parsedUrl = assertSafeProductUrl(req.productUrl, req.allowPrivateNetwork ?? false);
      const expectedDomain = parsedUrl.hostname;

      const lease = this.proxyRouter.acquire(sid, req.shippingCountryCode, req.proxyTier);
      leaseActive = true;
      leaseTier = lease.tier;
      leaseCountry = lease.countryCode;

      browser = await chromium.launch({
        headless: req.headless ?? true,
        ...(lease.playwrightProxy ? { proxy: lease.playwrightProxy } : {}),
      });

      // Block service workers so pages cannot bypass context.route payment interception.
      context = await browser.newContext({
        locale: leaseCountry === "MY" ? "en-MY" : "en-US",
        viewport: { width: 1280, height: 840 },
        serviceWorkers: "block",
      });

      const recordSafe = (bytesIn: number, bytesOut: number) => {
        if (!leaseActive) return;
        try {
          this.proxyRouter.recordTraffic(sid, bytesIn, bytesOut);
        } catch {
          // Ignore trailing events after teardown.
        }
      };

      const attachMeters = (targetPage: Page) => {
        targetPage.on("response", (response) => {
          const cl = Number(response.headers()["content-length"] ?? "0");
          if (Number.isFinite(cl) && cl > 0) {
            recordSafe(cl, 0);
            return;
          }
          // Measure real body length on chunked/compressed responses when available.
          void response
            .body()
            .then((buf) => recordSafe(buf.byteLength, 0))
            .catch(() => {});
        });
      };

      context.on("page", attachMeters);

      // HARD QUOTE-ONLY SAFETY BOUNDARY across ALL pages, iframes, and popups in the context.
      await context.route("**/*", async (route) => {
        try {
          const request = route.request();

          if (isPaymentSubmitRequest(request)) {
            blockedPaymentRequests++;
            await route.abort("blockedbyclient");
            return;
          }

          // Save proxy bandwidth by skipping heavy media/font files during quoting.
          const resourceType = request.resourceType();
          if (resourceType === "media" || resourceType === "font") {
            await route.abort();
            return;
          }

          // Meter outbound bytes only for non-aborted requests actually sent over the wire.
          const postDataLen = request.postDataBuffer()?.byteLength ?? 0;
          recordSafe(0, postDataLen + request.url().length + 250);
          await route.continue();
        } catch {
          // Page/context closed while request was in flight.
        }
      });

      const page = await context.newPage();
      attachMeters(page);
      page.setDefaultTimeout(timeoutMs);

      const navResponse = await page.goto(parsedUrl.toString(), {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });

      const status = navResponse?.status() ?? 0;
      if (status === 403 || status === 429 || status === 503) {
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
      if (status >= 400) {
        return {
          ok: false,
          failureCode: "selector_drift",
          reason: `HTTP ${status} loading ${parsedUrl.toString()}.`,
          obstaclesHandled,
          blockedPaymentRequests,
          telemetry: buildTelemetry(),
        };
      }

      await page.waitForLoadState("networkidle", { timeout: Math.min(5000, timeoutMs) }).catch(() => {});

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

      if (req.variantHint) {
        await this.trySelectVariant(page, req.variantHint);
      }

      if (!req.allowRecurring) {
        await this.preferOneTimeOption(page, obstaclesHandled);
      }

      // Step 1: Try adding product to cart.
      let quoteStage: QuoteStage = "product_page";
      let matchedAddSelector = await this.tryAddToCart(page, cachedRecipe?.addToCartSelector);

      if (!matchedAddSelector && this.explorer) {
        llmCalls++;
        const recovery = await this.explorer({
          stage: "add_to_cart",
          snapshot: await captureCompactSnapshot(page),
        });
        llmCostUsd += recovery.costUsd ?? 0;
        if (recovery.action) {
          assertExplorerLeastPrivilege([recovery.action.tool]);
          const clicked = await this.safeClickSelector(page, recovery.action.selector);
          if (clicked) matchedAddSelector = recovery.action.selector;
        }
      }

      let matchedCheckoutSelector: string | undefined;

      if (matchedAddSelector) {
        quoteStage = "cart";
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(300);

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

        // Step 2: Proceed to guest checkout (explicitly avoiding Shop Pay / Express wallets).
        const checkoutResult = await this.tryProceedToGuestCheckout(
          page,
          cachedRecipe?.checkoutSelector,
          obstaclesHandled,
        );
        if (checkoutResult.challengeDetected) {
          return {
            ok: false,
            failureCode: "challenge_required",
            reason: `Interactive challenge encountered while entering checkout on ${expectedDomain}.`,
            obstaclesHandled,
            blockedPaymentRequests,
            telemetry: buildTelemetry(),
          };
        }
        matchedCheckoutSelector = checkoutResult.selector;

        if (!matchedCheckoutSelector && this.explorer) {
          llmCalls++;
          const recovery = await this.explorer({
            stage: "proceed_to_checkout",
            snapshot: await captureCompactSnapshot(page),
          });
          llmCostUsd += recovery.costUsd ?? 0;
          if (recovery.action) {
            assertExplorerLeastPrivilege([recovery.action.tool]);
            const clicked = await this.safeClickSelector(page, recovery.action.selector);
            if (clicked) matchedCheckoutSelector = recovery.action.selector;
          }
        }

        await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(350);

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

        if (matchedCheckoutSelector || /checkout/i.test(page.url())) {
          quoteStage = /checkout/i.test(page.url()) ? "checkout" : "cart";
        }
      }

      const finalSnapshot = await captureCompactSnapshot(page);
      const basket = extractBasketFromSnapshots({
        productSnapshot,
        finalSnapshot,
        fallbackDomain: expectedDomain,
        shippingCountryCode: leaseCountry,
        ...(req.variantHint ? { variantHint: req.variantHint } : {}),
      });

      // Refuse silent $0.00 quotes when price extraction completely failed.
      if ((basket.totalCents as number) === 0 && (basket.subtotalCents as number) === 0) {
        return {
          ok: false,
          failureCode: "selector_drift",
          reason: `Could not extract a non-zero price on ${expectedDomain} (stage: ${quoteStage}).`,
          obstaclesHandled,
          blockedPaymentRequests,
          telemetry: buildTelemetry(),
        };
      }

      const guardReport = runGuards(
        {
          basket,
          expectedMerchantDomain: expectedDomain,
          ...(req.maxTotalCents !== undefined ? { maxTotalCents: req.maxTotalCents } : {}),
          ...(req.allowRecurring !== undefined ? { allowRecurring: req.allowRecurring } : {}),
        },
        this.guards,
      );

      // Persist recipe ONLY after extraction + guards succeed (prevents poisoning cache with scam/broken flows).
      if (guardReport.passed && (matchedAddSelector || matchedCheckoutSelector)) {
        await this.recipes.save({
          domain: expectedDomain,
          platform: productSnapshot.productMetadata.platformHint,
          ...(matchedAddSelector ? { addToCartSelector: matchedAddSelector } : {}),
          ...(matchedCheckoutSelector ? { checkoutSelector: matchedCheckoutSelector } : {}),
          updatedAt: new Date().toISOString(),
          successCount: (cachedRecipe?.successCount ?? 0) + 1,
        });
      }

      const now = new Date();
      const ttlMs = (req.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS) as number;
      const quote: Quote = {
        id: quoteId(`qt_${randomUUID()}`),
        tenantId: req.tenantId,
        productUrl: parsedUrl.toString(),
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
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactPaymentSecrets(rawMsg);
      return {
        ok: false,
        failureCode: /timeout|net::ERR/i.test(safeMsg) ? "ip_blocked" : "selector_drift",
        reason: safeMsg,
        obstaclesHandled,
        blockedPaymentRequests,
        telemetry: buildTelemetry(),
      };
    } finally {
      if (context) {
        await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        await context.close().catch(() => {});
      }
      await browser?.close().catch(() => {});
      if (leaseActive) {
        leaseActive = false;
        this.proxyRouter.release(sid);
      }
    }
  }

  /**
   * Clicks a selector ONLY after verifying its visible text/aria-label is NOT an
   * irreversible payment submission button ("Pay now", "Place order", etc.).
   */
  private async safeClickSelector(page: Page, selector: string): Promise<boolean> {
    const loc = page.locator(selector).first();
    if ((await loc.count().catch(() => 0)) === 0) return false;
    if (!(await loc.isVisible().catch(() => false))) return false;

    const label = await loc
      .evaluate((el) => `${el.getAttribute("aria-label") || ""} ${(el as HTMLElement).innerText || el.textContent || ""}`)
      .catch(() => "");

    if (FORBIDDEN_CLICK_LABEL_PATTERN.test(label)) {
      return false;
    }

    try {
      await loc.click({ timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  }

  private async clearNonChallengeObstacles(
    page: Page,
    obstaclesHandled: string[],
  ): Promise<"ok" | "challenge_required"> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let obstacle;
      try {
        obstacle = await detectPageObstacle(page);
      } catch {
        // Navigation in progress; wait briefly and retry detection.
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        continue;
      }

      if (obstacle.kind === "none") return "ok";
      if (obstacle.kind === "challenge_required") return "challenge_required";

      if (obstacle.kind === "popup_overlay") {
        const clicked = await this.safeClickSelector(page, obstacle.dismissSelector);
        if (!clicked) {
          await page.keyboard.press("Escape").catch(() => {});
        }
        obstaclesHandled.push(obstacle.evidence);
        await page.waitForTimeout(250);
        continue;
      }

      if (obstacle.kind === "shop_pay_hijack") {
        if (obstacle.escapeSelector) {
          await this.safeClickSelector(page, obstacle.escapeSelector);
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
    const regex = new RegExp(escapeRegex(variantHint), "i");

    // 1. Try <select> dropdowns properly via selectOption().
    const selects = page.locator("select");
    const selectCount = await selects.count().catch(() => 0);
    for (let i = 0; i < Math.min(selectCount, 6); i++) {
      const sel = selects.nth(i);
      if (!(await sel.isVisible().catch(() => false))) continue;
      const optionLabels = await sel
        .locator("option")
        .allTextContents()
        .catch(() => [] as string[]);
      const matched = optionLabels.find((lbl) => regex.test(lbl));
      if (matched) {
        await sel.selectOption({ label: matched.trim() }).catch(() => {});
        return;
      }
    }

    // 2. Try clickable swatch/radio/button controls.
    const btn = page.locator('button, label, [role="radio"]').filter({ hasText: regex }).first();
    if ((await btn.count().catch(() => 0)) > 0) {
      await btn.click({ timeout: 3000 }).catch(() => {});
    }
  }

  private async preferOneTimeOption(page: Page, obstaclesHandled: string[]): Promise<void> {
    const oneTime = page
      .locator('label, button, [role="radio"]')
      .filter({ hasText: /one[\s-]?time\s+purchase|buy\s+once/i })
      .first();
    if ((await oneTime.count().catch(() => 0)) > 0 && (await oneTime.isVisible().catch(() => false))) {
      try {
        await oneTime.click({ timeout: 2500 });
        obstaclesHandled.push("Selected one-time purchase option over subscription");
      } catch {
        // Do not claim handled when click failed.
      }
    }
  }

  private async tryAddToCart(page: Page, cachedSelector?: string): Promise<string | undefined> {
    const candidates = [
      ...(cachedSelector ? [cachedSelector] : []),
      'button[name="add"]',
      'button[type="submit"]:has-text("Add to cart")',
      'button[type="submit"]:has-text("Add to bag")',
      'button:has-text("Add to Cart")',
      'button:has-text("Add to Bag")',
      "button.single_add_to_cart_button",
      '[data-testid*="add-to-cart" i]',
    ];

    for (const sel of candidates) {
      if (await this.safeClickSelector(page, sel)) {
        return sel;
      }
    }
    return undefined;
  }

  private async tryProceedToGuestCheckout(
    page: Page,
    cachedSelector: string | undefined,
    obstaclesHandled: string[],
  ): Promise<{ selector?: string; challengeDetected: boolean }> {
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
      if (await this.safeClickSelector(page, sel)) {
        await page.waitForLoadState("domcontentloaded", { timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(250);
        const postObstacle = await this.clearNonChallengeObstacles(page, obstaclesHandled);
        if (postObstacle === "challenge_required") {
          return { selector: sel, challengeDetected: true };
        }
        return { selector: sel, challengeDetected: false };
      }
    }
    return { challengeDetected: false };
  }
}

export function extractBasketFromSnapshots(params: {
  productSnapshot: CompactPageSnapshot;
  finalSnapshot: CompactPageSnapshot;
  fallbackDomain: string;
  shippingCountryCode: string;
  variantHint?: string;
}): BasketSnapshot {
  const { productSnapshot, finalSnapshot, fallbackDomain, shippingCountryCode, variantHint } = params;
  const allLines = finalSnapshot.allVisibleLines.length > 0
    ? finalSnapshot.allVisibleLines
    : finalSnapshot.visiblePriceLines;

  // Scan bottom-up so real checkout summary rows win over top-of-page promo/upsell banners.
  const parsedSubtotal = findLabeledAmount(allLines, /\bsubtotal\b/i);
  const parsedShipping = findLabeledAmount(allLines, /\b(shipping|delivery)\b/i, {
    allowFreeWhenLabelAnchored: true,
  });
  const parsedTax = findLabeledAmount(allLines, /\b(estimated\s+tax|sales\s+tax|tax|vat|gst)\b/i);
  const parsedDiscount = findLabeledAmount(allLines, /\b(discount|promo|savings)\b/i);
  const parsedTotal =
    findLabeledAmount(allLines, /\b(order\s+total|grand\s+total|estimated\s+total|total\s+due)\b/i) ??
    findLabeledAmount(allLines, /\btotal\b/i, {
      excludeLabelRegex: /\b(subtotal|total\s+savings|total\s+discount|total\s+tax|total\s+items)\b/i,
    });

  const fallbackPrice =
    productSnapshot.productMetadata.priceCents ??
    findAnyAmount(finalSnapshot.visiblePriceLines) ??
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

  // Prefer live checkout currency over product-page JSON-LD currency (handles geo currency switches).
  const currency =
    detectCurrencyFromLines(finalSnapshot.visiblePriceLines) ??
    productSnapshot.productMetadata.currency ??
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
        ...(variantHint ? { variant: variantHint } : {}),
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

function findLabeledAmount(
  lines: readonly string[],
  labelRegex: RegExp,
  opts?: { allowFreeWhenLabelAnchored?: boolean; excludeLabelRegex?: RegExp },
): Cents | undefined {
  // Scan bottom-up so the final checkout summary wins over top-of-page promo banners.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!labelRegex.test(line)) continue;
    if (opts?.excludeLabelRegex?.test(line)) continue;

    // 1. Check for an explicit monetary amount on the same line FIRST (so "Order Total (Free shipping): $49" returns $49).
    const sameLineAmount = parseMoneyFromString(line);
    if (sameLineAmount !== undefined) return sameLineAmount;

    // 2. Check adjacent next line (handles multi-line rows like "Subtotal\n$49.00").
    const nextLine = lines[i + 1];
    if (nextLine && nextLine.length < 40) {
      const nextAmount = parseMoneyFromString(nextLine);
      if (nextAmount !== undefined) return nextAmount;
      if (opts?.allowFreeWhenLabelAnchored && /^free$/i.test(nextLine.trim())) {
        return cents(0);
      }
    }

    // 3. Only treat "free" on same line as $0 when the line is specifically a shipping row (not "Free shipping over $75").
    if (
      opts?.allowFreeWhenLabelAnchored &&
      /^(shipping|delivery)\s*:?\s*free\b/i.test(line.trim())
    ) {
      return cents(0);
    }
  }
  return undefined;
}

function findAnyAmount(lines: readonly string[]): Cents | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const amount = parseMoneyFromString(lines[i]!);
    if (amount !== undefined && (amount as number) > 0) return amount;
  }
  return undefined;
}

/**
 * Parses prefixed or suffixed currency amounts safely:
 * "$49.00", "-$10.00", "RM 450.00", "C$49.00", "€49,99", "49.00 €", "49.00 USD".
 * Uses strict word boundaries on letter currency codes so "CONFIRM20" never matches "RM20".
 */
export function parseMoneyFromString(text: string): Cents | undefined {
  const prefixMatch = text.match(
    /(?:-?\s*)?(?:(?:C|A|S|HK|NZ|US)\$|[$€£]|(?:\b(?:USD|MYR|RM|CAD|AUD|SGD|HKD|EUR|GBP)\b))\s*-?(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i,
  );
  if (prefixMatch?.[1]) {
    return parseLocaleDecimalToCents(prefixMatch[1]);
  }

  const suffixMatch = text.match(
    /\b(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:[€£]|(?:USD|MYR|RM|CAD|AUD|SGD|HKD|EUR|GBP)\b)/i,
  );
  if (suffixMatch?.[1]) {
    return parseLocaleDecimalToCents(suffixMatch[1]);
  }

  return undefined;
}

function detectCurrencyFromLines(lines: readonly string[]): string | undefined {
  const joined = lines.join(" ");
  if (/\bMYR\b|\bRM\s*\d/i.test(joined)) return "MYR";
  if (/\bCAD\b|C\$\s*\d/i.test(joined)) return "CAD";
  if (/\bAUD\b|A\$\s*\d/i.test(joined)) return "AUD";
  if (/\bSGD\b|S\$\s*\d/i.test(joined)) return "SGD";
  if (/\bHKD\b|HK\$\s*\d/i.test(joined)) return "HKD";
  if (/€|\bEUR\b/i.test(joined)) return "EUR";
  if (/£|\bGBP\b/i.test(joined)) return "GBP";
  if (/\$|\bUSD\b/i.test(joined)) return "USD";
  return undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
