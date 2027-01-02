import { formatCents } from "../types/money.js";
import type { CheckoutGuard } from "./types.js";

const RECURRING_TEXT_PATTERNS: readonly RegExp[] = [
  /\bevery\s+\d+\s+(day|days|week|weeks|month|months)\b/i,
  /\b(per|each|\/)\s*(month|mo|week|wk|year|yr)\b/i,
  /\bauto[\s-]?renew/i,
  /\brecurring\s+(charge|billing|delivery|subscription|membership)\b/i,
  /\bsubscribe\s*&\s*save\b/i,
  /\bmembership\s+fee\b/i,
];

const SUSPICIOUS_ADDON_CHECKBOX_PATTERNS: readonly RegExp[] = [
  /\b(every\s+\d+\s+days|auto[\s-]?ship|subscription|membership|vip\s+club)\b/i,
  /\b(shipping\s+protection|route\s+protection|extended\s+warranty|priority\s+handling)\b/i,
];

/**
 * Guard 1: Hard price cap + arithmetic sanity check.
 */
export const priceCapGuard: CheckoutGuard = {
  id: "price-cap",
  description: "Blocks if final checkout total exceeds approved cap or drifts from arithmetic breakdown.",
  check({ basket, maxTotalCents, approval }) {
    const cap = approval?.maxTotalCents ?? maxTotalCents;

    if (cap !== undefined && basket.totalCents > cap) {
      return {
        guardId: "price-cap",
        verdict: "block",
        failureCode: "price_changed",
        reason: `Final total ${formatCents(basket.totalCents, basket.currency)} exceeds cap ${formatCents(cap, basket.currency)}.`,
        evidence: { totalCents: basket.totalCents, capCents: cap, currency: basket.currency },
      };
    }

    if (basket.shippingCents !== null && basket.taxCents !== null) {
      const expectedTotal =
        (basket.subtotalCents as number) +
        (basket.shippingCents as number) +
        (basket.taxCents as number) -
        (basket.discountCents as number);

      // Allow 1-unit rounding drift across tax engines, block hidden surprise surcharges.
      if (Math.abs((basket.totalCents as number) - expectedTotal) > 1) {
        return {
          guardId: "price-cap",
          verdict: "block",
          failureCode: "price_changed",
          reason: `Checkout total (${formatCents(basket.totalCents, basket.currency)}) does not match subtotal + shipping + tax - discount (${(expectedTotal / 100).toFixed(2)}). Possible hidden fee.`,
          evidence: {
            subtotalCents: basket.subtotalCents,
            shippingCents: basket.shippingCents,
            taxCents: basket.taxCents,
            discountCents: basket.discountCents,
            totalCents: basket.totalCents,
            computedTotalCents: expectedTotal,
          },
        };
      }
    }

    return {
      guardId: "price-cap",
      verdict: "pass",
      reason: `Total ${formatCents(basket.totalCents, basket.currency)} is within cap and matches itemized breakdown.`,
    };
  },
};

/**
 * Guard 2: Deterministic hidden-subscription & dark-pattern pre-ticked add-on detector.
 * Never trusts an LLM alone to notice "delivered every 30 days" text next to an unticked box.
 */
export const subscriptionTrapGuard: CheckoutGuard = {
  id: "subscription-trap",
  description: "Catches hidden recurring billing terms and pre-ticked subscription/add-on checkboxes.",
  check({ basket, allowRecurring, approval }) {
    const recurringAllowed = approval?.allowRecurring ?? allowRecurring ?? false;
    if (recurringAllowed) {
      return {
        guardId: "subscription-trap",
        verdict: "pass",
        reason: "Recurring purchase explicitly approved.",
      };
    }

    const recurringItem = basket.items.find((i) => i.recurring);
    if (recurringItem) {
      return {
        guardId: "subscription-trap",
        verdict: "block",
        failureCode: "subscription_trap",
        reason: `Item "${recurringItem.title}" is marked as recurring (${recurringItem.recurringInterval ?? "unspecified interval"}).`,
        evidence: { item: recurringItem.title, interval: recurringItem.recurringInterval },
      };
    }

    for (const pattern of RECURRING_TEXT_PATTERNS) {
      const match = basket.checkoutSummaryText.match(pattern);
      if (match) {
        return {
          guardId: "subscription-trap",
          verdict: "block",
          failureCode: "subscription_trap",
          reason: `Checkout summary contains recurring billing language: "${match[0]}".`,
          evidence: { matchedText: match[0] },
        };
      }
    }

    for (const box of basket.preTickedCheckboxes) {
      if (SUSPICIOUS_ADDON_CHECKBOX_PATTERNS.some((p) => p.test(box))) {
        return {
          guardId: "subscription-trap",
          verdict: "block",
          failureCode: "subscription_trap",
          reason: `Pre-ticked checkout checkbox detected: "${box}".`,
          evidence: { checkbox: box },
        };
      }
    }

    return {
      guardId: "subscription-trap",
      verdict: "pass",
      reason: "No recurring terms or sneaky pre-ticked add-ons detected.",
    };
  },
};

/**
 * Guard 3: Scam & checkout domain trust checker.
 * Catches non-HTTPS checkouts, punycode homograph domains, unexpected cross-merchant redirects,
 * and extreme shipping/fee-surge traps (>60% of subtotal).
 */
export const scamTrustGuard: CheckoutGuard = {
  id: "scam-trust",
  description: "Flags insecure URLs, punycode lookalike domains, unexpected domain switches, and extreme fee surges.",
  check({ basket, expectedMerchantDomain, expectedShopifyDomain }) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(basket.checkoutUrl);
    } catch {
      return {
        guardId: "scam-trust",
        verdict: "block",
        failureCode: "scam_risk",
        reason: `Malformed checkout URL: ${basket.checkoutUrl}`,
      };
    }

    const isLocalhost = parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost";
    if (parsedUrl.protocol !== "https:" && !isLocalhost) {
      return {
        guardId: "scam-trust",
        verdict: "block",
        failureCode: "scam_risk",
        reason: `Checkout URL is not HTTPS (${parsedUrl.protocol}).`,
        evidence: { url: basket.checkoutUrl },
      };
    }

    if (parsedUrl.hostname.includes("xn--") || basket.merchantDomain.includes("xn--")) {
      return {
        guardId: "scam-trust",
        verdict: "block",
        failureCode: "scam_risk",
        reason: `Punycode/IDN homograph domain detected (${parsedUrl.hostname}). Manual verification required.`,
        evidence: { hostname: parsedUrl.hostname },
      };
    }

    if (expectedMerchantDomain) {
      const expected = expectedMerchantDomain.toLowerCase().replace(/^www\./, "");
      const actual = parsedUrl.hostname.toLowerCase().replace(/^www\./, "");
      const expectedShopify = expectedShopifyDomain?.toLowerCase().replace(/^www\./, "");
      const hostedCheckoutTrusted =
        actual === "checkout.stripe.com" ||
        actual === "shop.app" ||
        (expectedShopify !== undefined && actual === expectedShopify);

      if (actual !== expected && !actual.endsWith(`.${expected}`) && !hostedCheckoutTrusted) {
        return {
          guardId: "scam-trust",
          verdict: "block",
          failureCode: "scam_risk",
          reason: `Checkout redirected to unexpected domain '${actual}' (expected '${expected}').`,
          evidence: { expected, actual, ...(expectedShopify ? { expectedShopify } : {}) },
        };
      }
    }

    // Warn on extreme shipping/handling surcharge relative to subtotal (classic drop-ship scam pattern).
    const subtotal = basket.subtotalCents as number;
    const shipping = basket.shippingCents !== null ? (basket.shippingCents as number) : 0;
    if (subtotal > 0 && basket.shippingCents !== null && shipping / subtotal > 0.6) {
      return {
        guardId: "scam-trust",
        verdict: "warn",
        reason: `Shipping (${formatCents(basket.shippingCents, basket.currency)}) is ${Math.round((shipping / subtotal) * 100)}% of item subtotal — check for hidden handling fees.`,
        evidence: { subtotalCents: subtotal, shippingCents: shipping },
      };
    }

    return {
      guardId: "scam-trust",
      verdict: "pass",
      reason: `Checkout domain '${parsedUrl.hostname}' passed transport and trust checks.`,
    };
  },
};

/**
 * Guard 4: Item, quantity, and currency match against human approval.
 */
export const itemQuantityGuard: CheckoutGuard = {
  id: "item-quantity",
  description: "Verifies basket currency, item count, and item title match the user's approval.",
  check({ basket, approval }) {
    if (!approval) {
      return {
        guardId: "item-quantity",
        verdict: "pass",
        reason: "Quote-stage check (no approval bound yet).",
      };
    }

    if (basket.currency.toUpperCase() !== approval.expectedCurrency.toUpperCase()) {
      return {
        guardId: "item-quantity",
        verdict: "block",
        failureCode: "geo_mismatch",
        reason: `Currency changed from ${approval.expectedCurrency} to ${basket.currency}.`,
        evidence: { expected: approval.expectedCurrency, actual: basket.currency },
      };
    }

    const totalQty = basket.items.reduce((sum, i) => sum + i.quantity, 0);
    if (totalQty !== approval.expectedQuantity) {
      return {
        guardId: "item-quantity",
        verdict: "block",
        failureCode: "price_changed",
        reason: `Basket quantity is ${totalQty}, but user approved ${approval.expectedQuantity}.`,
        evidence: { expected: approval.expectedQuantity, actual: totalQty },
      };
    }

    const expectedLower = approval.expectedItemTitle.trim().toLowerCase();
    const matched = basket.items.some((i) => i.title.trim().toLowerCase().includes(expectedLower));
    if (expectedLower.length > 0 && !matched) {
      return {
        guardId: "item-quantity",
        verdict: "block",
        failureCode: "price_changed",
        reason: `Basket does not contain approved item "${approval.expectedItemTitle}".`,
        evidence: { expected: approval.expectedItemTitle, actualItems: basket.items.map((i) => i.title) },
      };
    }

    return {
      guardId: "item-quantity",
      verdict: "pass",
      reason: "Approved item, quantity, and currency match.",
    };
  },
};

/**
 * Guard 5: Ensures a quote actually reached checkout with known shipping/tax before approval/payment.
 * Prevents a product-page or cart-only quote (where shipping/tax are unknown) from looking landed.
 */
export const landedCheckoutGuard: CheckoutGuard = {
  id: "landed-checkout",
  description: "Blocks approval when the quote never reached checkout or shipping/tax are unknown.",
  check({ basket }) {
    if (basket.quoteStage !== "checkout") {
      return {
        guardId: "landed-checkout",
        verdict: "block",
        failureCode: "incomplete_quote",
        reason: `Quote stopped at '${basket.quoteStage}' and never reached checkout; landed total is incomplete.`,
        evidence: {
          quoteStage: basket.quoteStage,
          shippingCents: basket.shippingCents,
          taxCents: basket.taxCents,
        },
      };
    }

    if (basket.shippingCents === null || basket.taxCents === null) {
      const missing = [
        ...(basket.shippingCents === null ? ["shipping"] : []),
        ...(basket.taxCents === null ? ["tax"] : []),
      ];
      return {
        guardId: "landed-checkout",
        verdict: "block",
        failureCode: "incomplete_quote",
        reason: `Checkout quote is missing ${missing.join(" and ")} (unknown, not confirmed free).`,
        evidence: {
          quoteStage: basket.quoteStage,
          shippingCents: basket.shippingCents,
          taxCents: basket.taxCents,
        },
      };
    }

    return {
      guardId: "landed-checkout",
      verdict: "pass",
      reason: "Quote reached checkout with known shipping and tax totals.",
    };
  },
};

/**
 * Guard 6: Warns shoppers when a requested variant was selected on the product page
 * but the store's cart/checkout DOM omitted it (variantConfirmed === false).
 */
export const variantConfirmationGuard: CheckoutGuard = {
  id: "variant-confirmation",
  description: "Warns when cart/checkout did not display the selected variant for verification.",
  check({ basket }) {
    const unconfirmed = basket.items.filter((i) => i.variant && i.variantConfirmed === false);
    if (unconfirmed.length > 0) {
      const summary = unconfirmed.map((i) => `"${i.variant}" on "${i.title}"`).join(", ");
      return {
        guardId: "variant-confirmation",
        verdict: "warn",
        reason: `Selected variant was not confirmed in cart/checkout text (${summary}). Verify option before paying.`,
        evidence: { unconfirmed: unconfirmed.map((i) => ({ title: i.title, variant: i.variant })) },
      };
    }

    return {
      guardId: "variant-confirmation",
      verdict: "pass",
      reason: "No unconfirmed item variants detected.",
    };
  },
};

export const BUILTIN_GUARDS: readonly CheckoutGuard[] = [
  priceCapGuard,
  subscriptionTrapGuard,
  scamTrustGuard,
  itemQuantityGuard,
  landedCheckoutGuard,
  variantConfirmationGuard,
];
