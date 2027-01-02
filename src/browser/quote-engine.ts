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
  type QuoteStage,
  type RunTelemetry,
} from "../types/checkout.js";
import {
  cents,
  millis,
  purchaseId,
  quoteId,
  sessionId,
  type Cents,
  type Millis,
  type PurchaseId,
  type TenantId,
} from "../types/money.js";
import {
  captureCompactSnapshot,
  parseLocaleDecimalToCents,
  type CompactPageSnapshot,
} from "./ax-snapshot.js";
import { detectPageObstacle } from "./challenge.js";
import { EgressGuardProxy } from "./egress-proxy.js";
import { assertSafeProductUrl, assertSafeUrlWithDns } from "./net-guard.js";
import { MemoryRecipeCache, type RecipeCache } from "./recipe-cache.js";

export { assertSafeProductUrl, assertSafeUrlWithDns };

export type { QuoteStage };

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
  readonly purchaseId?: PurchaseId;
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
  /** Narrow allowlist of specific test origins (keeps egress proxy SSRF blocking active for all other hops). */
  readonly allowedTestOrigins?: readonly string[];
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
    let egressProxy: EgressGuardProxy | undefined;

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
      const allowPrivate = req.allowPrivateNetwork ?? false;
      const allowedOrigins = req.allowedTestOrigins ? new Set(req.allowedTestOrigins) : undefined;
      const verifiedHosts = new Set<string>();
      const parsedUrl = await assertSafeUrlWithDns(req.productUrl, allowPrivate, verifiedHosts, allowedOrigins);
      const expectedDomain = parsedUrl.hostname;

      const lease = this.proxyRouter.acquire(sid, req.shippingCountryCode, req.proxyTier);
      leaseActive = true;
      leaseTier = lease.tier;
      leaseCountry = lease.countryCode;

      let launchProxy = lease.playwrightProxy;
      if (!allowPrivate) {
        egressProxy = new EgressGuardProxy({
          ...(lease.playwrightProxy ? { upstreamProxy: lease.playwrightProxy } : {}),
          ...(allowedOrigins ? { allowedTestOrigins: allowedOrigins } : {}),
        });
        const guardUrl = await egressProxy.start();
        // `<-loopback>` disables Chromium's implicit localhost proxy bypass so 127.0.0.x redirects are also guarded.
        launchProxy = { server: guardUrl, bypass: "<-loopback>" };
      }

      browser = await chromium.launch({
        headless: req.headless ?? true,
        ...(launchProxy ? { proxy: launchProxy } : {}),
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

      // HARD QUOTE-ONLY SAFETY BOUNDARY across ALL pages, iframes, and popups.
      // (SSRF & redirect IP checks run at TCP connect time in EgressGuardProxy so Chromium keeps
      // native URL tracking, redirect handling, and origin cookie isolation.)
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

      let selectedVariant: string | undefined;
      let selectedVariantAxis: string | undefined;
      let siblingVariants: readonly string[] = [];
      if (req.variantHint) {
        const variantResult = await this.trySelectVariant(page, req.variantHint);
        if (!variantResult.matched) {
          return {
            ok: false,
            failureCode: "variant_not_found",
            reason: `Requested variant "${req.variantHint}" was not found or could not be selected on ${expectedDomain}.`,
            obstaclesHandled,
            blockedPaymentRequests,
            telemetry: buildTelemetry(),
          };
        }
        selectedVariant = variantResult.selectedLabel;
        selectedVariantAxis = variantResult.axis;
        siblingVariants = variantResult.siblingLabels;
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
        // Wait briefly for async AJAX cart drawers or "View cart" / "Checkout" controls to appear.
        await page
          .locator(
            'button[name="checkout"], a[href*="/checkout"], a[href*="/cart"], button:has-text("Checkout"), button:has-text("Check out"), a:has-text("View cart")',
          )
          .first()
          .waitFor({ state: "visible", timeout: 2200 })
          .catch(() => {});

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

        // If WooCommerce / Shopify shows a "View cart" link first, follow it before looking for Checkout.
        await this.tryOpenCartIfNeeded(page);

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
      let variantConfirmed: boolean | undefined;
      if (selectedVariant && req.variantHint && quoteStage !== "product_page") {
        const variantCheck = verifyCartVariantMatches(
          finalSnapshot,
          selectedVariant,
          req.variantHint,
          siblingVariants,
          selectedVariantAxis,
        );
        if (!variantCheck.ok) {
          return {
            ok: false,
            failureCode: "variant_not_found",
            reason: `Cart/checkout displays variant "${variantCheck.observed}" instead of requested "${selectedVariant}" on ${expectedDomain}.`,
            obstaclesHandled,
            blockedPaymentRequests,
            telemetry: buildTelemetry(),
          };
        }
        variantConfirmed = variantCheck.confirmed;
      }

      const basket = extractBasketFromSnapshots({
        productSnapshot,
        finalSnapshot,
        fallbackDomain: expectedDomain,
        shippingCountryCode: leaseCountry,
        quoteStage,
        ...(selectedVariant ? { selectedVariant } : {}),
        ...(variantConfirmed !== undefined ? { variantConfirmed } : {}),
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
          ...(productSnapshot.productMetadata.shopifyDomain
            ? { expectedShopifyDomain: productSnapshot.productMetadata.shopifyDomain }
            : {}),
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
        purchaseId: req.purchaseId ?? purchaseId(`pur_${randomUUID()}`),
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
      await egressProxy?.close().catch(() => {});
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

  private async trySelectVariant(
    page: Page,
    variantHint: string,
  ): Promise<
    { matched: true; selectedLabel: string; siblingLabels: readonly string[]; axis?: string } | { matched: false }
  > {
    const trimmed = variantHint.trim();
    if (!trimmed) return { matched: false };

    // 1. Try product-area <select> dropdowns via selectOption() — skip nav/currency/qty selects.
    const selects = page.locator("select");
    const selectCount = await selects.count().catch(() => 0);
    for (const mode of ["exact", "standalone"] as const) {
      for (let i = 0; i < Math.min(selectCount, 8); i++) {
        const sel = selects.nth(i);
        if (!(await sel.isVisible().catch(() => false))) continue;
        const selectMeta = await sel
          .evaluate(
            (el, excludedAncestor) => ({
              disabled: el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true",
              excluded: Boolean(el.closest(excludedAncestor)),
              descriptor: `${el.getAttribute("name") || ""} ${el.getAttribute("id") || ""} ${el.getAttribute("aria-label") || ""}`,
              options: Array.from((el as HTMLSelectElement).options).map((opt) => ({
                label: (opt.textContent || "").trim(),
                disabled: opt.disabled,
              })),
            }),
            NON_VARIANT_ANCESTOR_SELECTOR,
          )
          .catch(() => undefined);
        if (!selectMeta || selectMeta.disabled || selectMeta.excluded) continue;
        if (NON_VARIANT_SELECT_NAME_RE.test(selectMeta.descriptor)) continue;

        const matched = selectMeta.options.find(
          (opt) =>
            !opt.disabled &&
            opt.label.length > 0 &&
            !NON_VARIANT_LABEL_RE.test(opt.label) &&
            !UNAVAILABLE_VARIANT_RE.test(opt.label) &&
            matchesVariantOptionLabel(opt.label, trimmed, mode),
        );
        if (matched) {
          try {
            await sel.selectOption({ label: matched.label });
            const siblingLabels = selectMeta.options
              .map((o) => o.label)
              .filter(
                (lbl) =>
                  lbl.length > 0 &&
                  lbl.toLowerCase() !== matched.label.toLowerCase() &&
                  !/^(choose|select|pick)\b/i.test(lbl),
              );
            const axis = inferVariantAxis(selectMeta.descriptor);
            return { matched: true, selectedLabel: matched.label, siblingLabels, ...(axis ? { axis } : {}) };
          } catch {
            // Try next control.
          }
        }
      }
    }

    // 2. Try clickable controls strictly scoped to product option containers (excluding media/shipping/nav chrome).
    for (const mode of ["exact", "standalone"] as const) {
      const candidates = page.locator('button, label, [role="radio"]');
      const count = await candidates.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 80); i++) {
        const el = candidates.nth(i);
        if (!(await el.isVisible().catch(() => false))) continue;
        const text = (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        if (!text || text.length > 60) continue;
        if (!matchesVariantOptionLabel(text, trimmed, mode)) continue;
        if (
          FORBIDDEN_CLICK_LABEL_PATTERN.test(text) ||
          NON_VARIANT_LABEL_RE.test(text) ||
          UNAVAILABLE_VARIANT_RE.test(text)
        ) {
          continue;
        }

        const evalInfo = await el
          .evaluate(
            (node, selectors) => {
              const cls = `${node.className || ""} ${node.getAttribute("aria-label") || ""}`;
              if (
                node.hasAttribute("disabled") ||
                node.getAttribute("aria-disabled") === "true" ||
                Boolean(node.querySelector("input:disabled")) ||
                /\b(sold[-_]?out|out[-_]?of[-_]?stock|unavailable)\b/i.test(cls)
              ) {
                return { eligible: false, siblings: [] as string[], hint: "" };
              }
              if (node.closest(selectors.excluded)) return { eligible: false, siblings: [] as string[], hint: "" };
              const container = node.closest(selectors.optionContainer);
              const isRadio =
                node.getAttribute("role") === "radio" || Boolean(node.querySelector('input[type="radio"]'));
              if (!isRadio && !container) return { eligible: false, siblings: [] as string[], hint: "" };
              const scope = container ?? node.parentElement;
              const legend = scope?.querySelector("legend")?.textContent || "";
              const hint = `${legend} ${scope?.className || ""} ${scope?.getAttribute("aria-label") || ""} ${scope?.getAttribute("data-option") || ""}`;
              const siblings = scope
                ? Array.from(scope.querySelectorAll('button, label, [role="radio"]'))
                    .map((n) => ((n as HTMLElement).innerText || n.textContent || "").replace(/\s+/g, " ").trim())
                    .filter((t) => t.length > 0 && t.length <= 60)
                : [];
              return { eligible: true, siblings, hint };
            },
            {
              optionContainer: VARIANT_OPTION_CONTAINER_SELECTOR,
              excluded: NON_VARIANT_ANCESTOR_SELECTOR,
            },
          )
          .catch(() => ({ eligible: false, siblings: [] as string[], hint: "" }));
        if (!evalInfo.eligible) continue;

        try {
          await el.click({ timeout: 3000 });
          const siblingLabels = Array.from(new Set(evalInfo.siblings)).filter(
            (lbl) =>
              lbl.toLowerCase() !== text.toLowerCase() &&
              !FORBIDDEN_CLICK_LABEL_PATTERN.test(lbl) &&
              !NON_VARIANT_LABEL_RE.test(lbl),
          );
          const axis = inferVariantAxis(evalInfo.hint);
          return { matched: true, selectedLabel: text, siblingLabels, ...(axis ? { axis } : {}) };
        } catch {
          // Try next match.
        }
      }
    }

    return { matched: false };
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
      'form[action*="/cart/add"] button[type="submit"]',
      'button[name="add-to-cart"]',
      "button.single_add_to_cart_button",
      "#form-action-addToCart",
      'button[type="submit"]:has-text("Add to cart")',
      'button[type="submit"]:has-text("Add to bag")',
      'button:has-text("Add to Cart")',
      'button:has-text("Add to Bag")',
      'button[aria-label*="add to cart" i]',
      '[data-testid*="add-to-cart" i]',
    ];

    for (const sel of candidates) {
      if (await this.safeClickSelector(page, sel)) {
        return sel;
      }
    }
    return undefined;
  }

  private async tryOpenCartIfNeeded(page: Page): Promise<void> {
    const checkoutVisible = await page
      .locator(
        'button[name="checkout"], a[href*="/checkout"]:not(:has-text("Shop Pay")), button:has-text("Proceed to Checkout"), a:has-text("Proceed to Checkout")',
      )
      .first()
      .isVisible()
      .catch(() => false);
    if (checkoutVisible) return;

    const viewCartSelectors = [
      'a:has-text("View cart")',
      'a:has-text("View Cart")',
      'a:has-text("View bag")',
      'a.wc-forward[href*="/cart"]',
    ];
    for (const sel of viewCartSelectors) {
      if (await this.safeClickSelector(page, sel)) {
        await page.waitForLoadState("domcontentloaded", { timeout: 4000 }).catch(() => {});
        return;
      }
    }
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
  quoteStage?: QuoteStage;
  selectedVariant?: string;
  variantConfirmed?: boolean;
}): BasketSnapshot {
  const {
    productSnapshot,
    finalSnapshot,
    fallbackDomain,
    shippingCountryCode,
    selectedVariant,
    variantConfirmed,
  } = params;
  const quoteStage = params.quoteStage ?? "checkout";
  const allLines =
    finalSnapshot.allVisibleLines.length > 0
      ? finalSnapshot.allVisibleLines
      : finalSnapshot.visiblePriceLines;

  // Prefer live checkout currency over product-page JSON-LD currency (handles geo currency switches).
  const currency =
    detectCurrencyFromLines(finalSnapshot.visiblePriceLines) ??
    productSnapshot.productMetadata.currency ??
    "USD";

  // Scan bottom-up with label-anchored matching so promo banners ("Free shipping on orders over $49")
  // are never mistaken for actual checkout shipping fees.
  const parsedSubtotal = findLabeledAmount(allLines, /^(?:items?\s+)?subtotal\b/i, currency);
  const parsedShipping = findLabeledAmount(allLines, /^(?:estimated\s+)?(shipping|delivery)\b/i, currency, {
    allowFreeWhenLabelAnchored: true,
    excludePromoBanners: true,
  });
  const parsedTax = findLabeledAmount(allLines, /^(?:estimated\s+|sales\s+)?(tax|vat|gst)\b/i, currency);
  const parsedDiscount = findLabeledAmount(allLines, /^(?:promo\s+)?(discount|promo|savings)\b/i, currency);
  const parsedTotal =
    findLabeledAmount(allLines, /^(order\s+total|grand\s+total|estimated\s+total|total\s+due)\b/i, currency) ??
    findLabeledAmount(allLines, /^total\b/i, currency, {
      excludeLabelRegex: /\b(subtotal|total\s+savings|total\s+discount|total\s+tax|total\s+items)\b/i,
    });

  const fallbackPrice =
    productSnapshot.productMetadata.priceCents ??
    findAnyAmount(finalSnapshot.visiblePriceLines, currency) ??
    cents(0);

  const subtotalCents = parsedSubtotal ?? fallbackPrice;
  // Keep shipping & tax as null when the store has not quoted them (distinct from $0 = confirmed free!).
  const shippingCents = quoteStage === "checkout" ? (parsedShipping ?? null) : (parsedShipping ?? null);
  const taxCents = quoteStage === "checkout" ? (parsedTax ?? null) : (parsedTax ?? null);
  const discountCents = parsedDiscount ?? cents(0);

  const totalCents =
    parsedTotal ??
    cents(
      Math.max(
        0,
        (subtotalCents as number) +
          (shippingCents !== null ? (shippingCents as number) : 0) +
          (taxCents !== null ? (taxCents as number) : 0) -
          (discountCents as number),
      ),
    );

  const quantity = extractQuantityFromSnapshot(finalSnapshot);
  const unitPriceCents =
    quantity > 1
      ? productSnapshot.productMetadata.priceCents ??
        cents(Math.round((subtotalCents as number) / quantity))
      : subtotalCents;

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
        ...(selectedVariant ? { variant: selectedVariant } : {}),
        ...(variantConfirmed !== undefined ? { variantConfirmed } : {}),
        quantity,
        unitPriceCents,
        recurring: false,
      },
    ],
    subtotalCents,
    shippingCents,
    taxCents,
    discountCents,
    totalCents,
    quoteStage,
    shippingCountryCode,
    checkoutSummaryText: finalSnapshot.summaryText,
    preTickedCheckboxes: [...finalSnapshot.preTickedCheckboxes],
  });
}

export function extractQuantityFromSnapshot(snapshot: CompactPageSnapshot): number {
  if (snapshot.detectedQuantity !== undefined && snapshot.detectedQuantity >= 1) {
    return snapshot.detectedQuantity;
  }
  const lines = snapshot.allVisibleLines.length > 0 ? snapshot.allVisibleLines : snapshot.visiblePriceLines;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const qtyLabel = line.match(/\b(?:quantity|qty)\s*[:×x]?\s*(\d{1,3})\b/i);
    if (qtyLabel?.[1]) {
      const n = Number(qtyLabel[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
    const prefixTimes = line.match(/^(\d{1,3})\s*[×x]\s+\S/i);
    if (prefixTimes?.[1]) {
      const n = Number(prefixTimes[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return 1;
}

const SHIPPING_PROMO_BANNER_RE =
  /\b(orders?\s+(over|of|above)|free\s+shipping\s+(on|when|over|above|for)|minimum|qualify|spend\s+[$€£¥]|unlock\s+free)\b|[$€£¥]\d+\+/i;

function findLabeledAmount(
  lines: readonly string[],
  labelRegex: RegExp,
  currency: string,
  opts?: { allowFreeWhenLabelAnchored?: boolean; excludeLabelRegex?: RegExp; excludePromoBanners?: boolean },
): Cents | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (opts?.excludePromoBanners && SHIPPING_PROMO_BANNER_RE.test(line)) continue;
    if (!labelRegex.test(line)) continue;
    if (opts?.excludeLabelRegex?.test(line)) continue;

    // 1. Check for an explicit monetary amount on the same line FIRST.
    const sameLineAmount = parseMoneyFromString(line, currency);
    if (sameLineAmount !== undefined) return sameLineAmount;

    // 2. Check adjacent next line (handles multi-line rows like "Subtotal\n$49.00").
    const nextLine = lines[i + 1]?.trim();
    if (nextLine && nextLine.length < 40) {
      const nextAmount = parseMoneyFromString(nextLine, currency);
      if (nextAmount !== undefined) return nextAmount;
      if (opts?.allowFreeWhenLabelAnchored && /^free$/i.test(nextLine)) {
        return cents(0);
      }
    }

    // 3. Treat "Shipping: Free" on same line as $0.
    if (opts?.allowFreeWhenLabelAnchored && /^(?:estimated\s+)?(shipping|delivery)\s*:?\s*free\b/i.test(line)) {
      return cents(0);
    }
  }
  return undefined;
}

function findAnyAmount(lines: readonly string[], currency: string): Cents | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (SHIPPING_PROMO_BANNER_RE.test(line)) continue;
    const amount = parseMoneyFromString(line, currency);
    if (amount !== undefined && (amount as number) > 0) return amount;
  }
  return undefined;
}

/**
 * Parses prefixed or suffixed currency amounts safely:
 * "$49.00", "-$10.00", "RM 450.00", "C$49.00", "€1.234", "€49,99", "¥5,000", "49.00 USD".
 * Uses strict word boundaries on letter currency codes so "CONFIRM20" never matches "RM20".
 */
export function parseMoneyFromString(text: string, defaultCurrency?: string): Cents | undefined {
  const prefixMatch = text.match(
    /(?:-?\s*)?((?:C|A|S|HK|NZ|US)\$|[$€£¥]|(?:\b(?:USD|MYR|RM|CAD|AUD|SGD|HKD|EUR|GBP|JPY)\b))\s*-?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i,
  );
  if (prefixMatch?.[1] && prefixMatch[2]) {
    const cur = inferCurrencyFromToken(prefixMatch[1]) ?? defaultCurrency ?? "USD";
    return parseLocaleDecimalToCents(prefixMatch[2], cur);
  }

  const suffixMatch = text.match(
    /\b(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*([€£¥]|(?:USD|MYR|RM|CAD|AUD|SGD|HKD|EUR|GBP|JPY)\b)/i,
  );
  if (suffixMatch?.[1] && suffixMatch[2]) {
    const cur = inferCurrencyFromToken(suffixMatch[2]) ?? defaultCurrency ?? "USD";
    return parseLocaleDecimalToCents(suffixMatch[1], cur);
  }

  return undefined;
}

function inferCurrencyFromToken(token: string): string | undefined {
  const upper = token.trim().toUpperCase();
  if (upper === "¥" || upper === "JPY") return "JPY";
  if (upper === "€" || upper === "EUR") return "EUR";
  if (upper === "£" || upper === "GBP") return "GBP";
  if (upper === "RM" || upper === "MYR") return "MYR";
  if (upper === "C$" || upper === "CAD") return "CAD";
  if (upper === "A$" || upper === "AUD") return "AUD";
  if (upper === "S$" || upper === "SGD") return "SGD";
  if (upper === "HK$" || upper === "HKD") return "HKD";
  if (upper === "$" || upper === "US$" || upper === "USD") return "USD";
  return undefined;
}

function detectCurrencyFromLines(lines: readonly string[]): string | undefined {
  const joined = lines.join(" ");
  if (/\bJPY\b|¥\s*\d/i.test(joined)) return "JPY";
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

const VARIANT_OPTION_CONTAINER_SELECTOR = [
  "fieldset",
  '[role="radiogroup"]',
  '[class*="variant" i]',
  '[class*="option" i]',
  '[class*="swatch" i]',
  '[class*="size" i]',
  '[class*="color" i]',
  '[class*="colour" i]',
  "[data-option]",
  "[data-variant]",
  "[data-size]",
  "[data-color]",
].join(", ");

const NON_VARIANT_ANCESTOR_SELECTOR = [
  '[class*="media" i]',
  '[class*="gallery" i]',
  '[class*="photo" i]',
  '[class*="image" i]',
  '[class*="thumb" i]',
  '[class*="carousel" i]',
  '[class*="slider" i]',
  '[class*="lightbox" i]',
  '[class*="shipping" i]',
  '[class*="delivery" i]',
  '[class*="fulfill" i]',
  '[class*="payment" i]',
  '[class*="billing" i]',
  '[id*="shipping" i]',
  '[id*="delivery" i]',
  "header",
  "nav",
  "footer",
].join(", ");

const NON_VARIANT_SELECT_NAME_RE = /\b(currency|country|locale|language|lang|sort|order|qty|quantity|shipping|delivery)\b/i;

const NON_VARIANT_LABEL_RE =
  /\b(photo|image|img|gallery|video|zoom|preview|enlarge|thumbnail|slide|parcel|shipping|delivery|courier)\b|^(view|zoom|open|show|close|hide|read|learn|see|add|buy|shop|share|save|compare|remove|delete|next|prev|previous|back)\b/i;

const UNAVAILABLE_VARIANT_RE = /\b(unavailable|sold\s*out|out\s*of\s*stock|backorder(?:ed)?|notify\s+me)\b/i;

const SIZE_MODIFIER_PREFIX_RE =
  /\b(?:x+|2x|3x|4x|extra|super|ultra|semi|half|quarter|mini|micro|petite|plus|big)(?:\s+|\s*[/(-]\s*)$/i;

const SIZE_MODIFIER_SUFFIX_RE = /^(?:\s+|\s*[/(-]\s*)(?:tall|petite|plus|wide|narrow|short|long|slim)\b/i;

const CART_VARIANT_LINE_RE = /^(variant|size|color|colour|style|option)\s*:\s*(.+)$/i;
const CART_VARIANT_SPACE_LINE_RE =
  /^(variant|size|color|colour|style|option)\s+(?!(?:guide|chart|table|info|is|of|for|and|or|to|with|options?|selector)\b)(.{1,40})$/i;
const CART_VARIANT_HEADER_RE = /^(variant|size|color|colour|style|option)\s*:?$/i;

function inferVariantAxis(descriptor: string): string | undefined {
  if (/\bsize/i.test(descriptor)) return "size";
  if (/\bcolou?r/i.test(descriptor)) return "color";
  if (/\bstyle/i.test(descriptor)) return "style";
  return undefined;
}

function normalizeAxis(raw: string): string {
  const lower = raw.toLowerCase();
  return lower === "colour" ? "color" : lower;
}

/**
 * Matches a variant option label against a requested hint without letting hyphenated or
 * size-modified labels ("X-Large", "Extra Large", "Large-Tall", "Large / Tall") match plain "Large".
 */
export function matchesVariantOptionLabel(
  rawLabel: string,
  rawHint: string,
  mode: "exact" | "standalone" = "standalone",
): boolean {
  const label = rawLabel.replace(/\s+/g, " ").trim();
  const hint = rawHint.replace(/\s+/g, " ").trim();
  if (!label || !hint) return false;

  const escaped = escapeRegex(hint);
  if (new RegExp(`^${escaped}$`, "i").test(label)) return true;

  // Strip trailing price/in-stock badges such as "Large ($28.00)" or "Large - In Stock" (never out-of-stock!).
  const stripped = label
    .replace(/\s*\([^)]*(?:[$€£¥]|in\s+stock|available)[^)]*\)\s*$/i, "")
    .replace(/\s*[-–—]\s*(?:in stock|\+?[$€£¥]\d[\d.,]*)\s*$/i, "")
    .trim();
  if (new RegExp(`^${escaped}$`, "i").test(stripped)) return true;
  if (mode === "exact") return false;

  // Hyphen-aware standalone match: rejects "X-Large", "XX-Large", "Large-Tall", "Large / Tall".
  const re = new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, "ig");
  for (const m of label.matchAll(re)) {
    const start = m.index ?? 0;
    const before = label.slice(0, start);
    const after = label.slice(start + m[0].length);
    if (SIZE_MODIFIER_PREFIX_RE.test(before) && !SIZE_MODIFIER_PREFIX_RE.test(`${hint} `)) continue;
    if (SIZE_MODIFIER_SUFFIX_RE.test(after) && !SIZE_MODIFIER_SUFFIX_RE.test(` ${hint}`)) continue;
    return true;
  }
  return false;
}

/**
 * Verifies cart/checkout variant text against the requested/selected variant and sibling options:
 * - Catches same-line ("Size: Small"), table-tab ("Size\tSmall"), two-line ("Size\nSmall"),
 *   and inline/Shopify ("Mug - Small", "Small / Matte Black") mismatches.
 * - Ignores unrelated explicit axes ("Color: Matte Black" when a Size was selected).
 * - Returns `confirmed: true` when cart text confirms the variant, `confirmed: false` when cart omits it.
 */
export function verifyCartVariantMatches(
  snapshot: CompactPageSnapshot,
  selectedVariant: string,
  requestedHint: string,
  siblingLabels: readonly string[] = [],
  selectedAxis?: string,
): { ok: true; confirmed: boolean } | { ok: false; observed: string } {
  const lines = snapshot.allVisibleLines.length > 0 ? snapshot.allVisibleLines : snapshot.visiblePriceLines;
  const expectedTerms = [selectedVariant.trim(), requestedHint.trim()].filter((t) => t.length > 0);
  const matchesExpected = (val: string) =>
    expectedTerms.some((term) => matchesVariantOptionLabel(val, term, "standalone"));

  // 1. Explicit labeled lines: "Size: Small", table-collapsed "Size Small", and two-line "Size" / "Small".
  const labeledEntries: Array<{ axis: string; value: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const sameLine = line.match(CART_VARIANT_LINE_RE) ?? line.match(CART_VARIANT_SPACE_LINE_RE);
    if (sameLine?.[1] && sameLine[2]?.trim()) {
      labeledEntries.push({ axis: normalizeAxis(sameLine[1]), value: sameLine[2].trim() });
      continue;
    }
    const header = line.match(CART_VARIANT_HEADER_RE);
    if (header?.[1]) {
      const next = lines[i + 1]?.trim();
      if (next && next.length <= 60 && !/^(subtotal|shipping|tax|total|order\s+total|[$€£¥])/i.test(next)) {
        labeledEntries.push({ axis: normalizeAxis(header[1]), value: next });
      }
    }
  }
  const relevantEntries = labeledEntries.filter(
    (entry) =>
      !selectedAxis ||
      entry.axis === "variant" ||
      entry.axis === "option" ||
      entry.axis === selectedAxis ||
      siblingLabels.some((sib) => sib.trim().length > 0 && matchesVariantOptionLabel(entry.value, sib, "standalone")),
  );
  if (relevantEntries.length > 0) {
    return relevantEntries.some((e) => matchesExpected(e.value))
      ? { ok: true, confirmed: true }
      : { ok: false, observed: relevantEntries.map((e) => e.value).join(", ") };
  }

  // 2. Inline delimiter / standalone checks using sibling options from the same option group
  //    (handles "Mug - Small", "Small / Matte Black", "Mug (Small)", or standalone line "Small").
  const isMentionedInVariantSlot = (line: string, candidate: string): boolean => {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.length > 100) return false;
    if (matchesVariantOptionLabel(trimmedLine, candidate, "exact")) return true;
    if (!/[-–—/|,(]|:/.test(trimmedLine)) return false;
    const escaped = escapeRegex(candidate.trim());
    const delimited = new RegExp(`(?:^|[-–—/|,(]|:)\\s*${escaped}(?=\\s*(?:[),/|\\-–—]|$))`, "i");
    return delimited.test(trimmedLine) && matchesVariantOptionLabel(trimmedLine, candidate, "standalone");
  };

  const confirmedInline = lines.some((line) => expectedTerms.some((term) => isMentionedInVariantSlot(line, term)));
  const mismatchedSiblings = siblingLabels.filter(
    (sib) =>
      sib.trim().length > 0 &&
      !matchesExpected(sib) &&
      lines.some((line) => isMentionedInVariantSlot(line, sib)),
  );

  if (mismatchedSiblings.length > 0 && !confirmedInline) {
    return { ok: false, observed: mismatchedSiblings.join(", ") };
  }
  return { ok: true, confirmed: confirmedInline };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
