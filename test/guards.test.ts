import assert from "node:assert/strict";
import test from "node:test";
import { runGuards } from "../src/guards/runner.js";
import { BasketSnapshotSchema, computeBasketHash, type Approval } from "../src/types/checkout.js";
import { approvalId, cents, quoteId, tenantId } from "../src/types/money.js";

function makeCleanBasket() {
  return BasketSnapshotSchema.parse({
    merchantDomain: "harbour-books.example",
    checkoutUrl: "https://harbour-books.example/checkout",
    currency: "USD",
    items: [
      {
        title: "Hand Coffee Grinder",
        quantity: 1,
        unitPriceCents: 4900,
        recurring: false,
      },
    ],
    subtotalCents: 4900,
    shippingCents: 500,
    taxCents: 0,
    discountCents: 0,
    totalCents: 5400,
    shippingCountryCode: "US",
    checkoutSummaryText: "1x Hand Coffee Grinder. Total $54.00",
    preTickedCheckboxes: [],
  });
}

test("clean basket passes all built-in guards", () => {
  const basket = makeCleanBasket();
  const report = runGuards({
    basket,
    maxTotalCents: cents(5400),
    expectedMerchantDomain: "harbour-books.example",
  });
  assert.equal(report.passed, true);
  assert.equal(report.blockedBy.length, 0);
  assert.equal(report.warnings.length, 0);
});

test("blocks hidden recurring billing text even when item.recurring is false", () => {
  const basket = {
    ...makeCleanBasket(),
    checkoutSummaryText: "Hand Coffee Grinder — delivered every 30 days. Cancel anytime.",
  };
  const report = runGuards({ basket, maxTotalCents: cents(5400) });
  assert.equal(report.passed, false);
  assert.ok(report.blockedBy.some((f) => f.guardId === "subscription-trap" && f.failureCode === "subscription_trap"));
});

test("blocks pre-ticked shipping protection or membership checkbox", () => {
  const basket = {
    ...makeCleanBasket(),
    preTickedCheckboxes: ["Add Route Protection ($3.95)"],
  };
  const report = runGuards({ basket, maxTotalCents: cents(5400) });
  assert.equal(report.passed, false);
  assert.ok(report.blockedBy.some((f) => f.guardId === "subscription-trap"));
});

test("blocks hidden surcharge when total does not match subtotal + shipping + tax - discount", () => {
  const basket = {
    ...makeCleanBasket(),
    totalCents: cents(5895),
  };
  const report = runGuards({ basket, maxTotalCents: cents(6000) });
  assert.equal(report.passed, false);
  assert.ok(report.blockedBy.some((f) => f.guardId === "price-cap" && f.failureCode === "price_changed"));
});

test("blocks non-HTTPS, punycode lookalike domains, and unexpected domain redirects", () => {
  const httpBasket = { ...makeCleanBasket(), checkoutUrl: "http://harbour-books.example/checkout" };
  assert.equal(runGuards({ basket: httpBasket }).passed, false);

  const punyBasket = {
    ...makeCleanBasket(),
    merchantDomain: "xn--paypa1-test.com",
    checkoutUrl: "https://xn--paypa1-test.com/checkout",
  };
  assert.equal(runGuards({ basket: punyBasket }).passed, false);

  const redirectedBasket = {
    ...makeCleanBasket(),
    checkoutUrl: "https://shady-checkout.evil/pay",
  };
  const redirectReport = runGuards({
    basket: redirectedBasket,
    expectedMerchantDomain: "harbour-books.example",
  });
  assert.equal(redirectReport.passed, false);
  assert.ok(redirectReport.blockedBy.some((f) => f.guardId === "scam-trust"));

  const stripeHostedBasket = {
    ...makeCleanBasket(),
    checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
  };
  const stripeReport = runGuards({
    basket: stripeHostedBasket,
    expectedMerchantDomain: "harbour-books.example",
  });
  assert.equal(stripeReport.passed, true);

  // Issue #9: arbitrary *.myshopify.com redirect MUST be blocked unless it matches expectedShopifyDomain!
  const spoofedShopify = {
    ...makeCleanBasket(),
    checkoutUrl: "https://someone-else.myshopify.com/checkout",
  };
  const spoofedReport = runGuards({
    basket: spoofedShopify,
    expectedMerchantDomain: "harbour-books.example",
  });
  assert.equal(spoofedReport.passed, false);
  assert.ok(spoofedReport.blockedBy.some((f) => f.guardId === "scam-trust"));

  const storeOwnedShopify = {
    ...makeCleanBasket(),
    checkoutUrl: "https://harbour-books.myshopify.com/checkout",
  };
  const ownedReport = runGuards({
    basket: storeOwnedShopify,
    expectedMerchantDomain: "harbour-books.example",
    expectedShopifyDomain: "harbour-books.myshopify.com",
  });
  assert.equal(ownedReport.passed, true);
});

test("warns on drop-ship style extreme shipping surcharge (>60% of subtotal)", () => {
  const basket = {
    ...makeCleanBasket(),
    subtotalCents: cents(2000),
    shippingCents: cents(1800),
    totalCents: cents(3800),
  };
  const report = runGuards({ basket, maxTotalCents: cents(4000) });
  assert.equal(report.passed, true);
  assert.ok(report.warnings.some((f) => f.guardId === "scam-trust"));
});

test("blocks currency or quantity drift against approval", () => {
  const basket = makeCleanBasket();
  const approval: Approval = {
    id: approvalId("app_1"),
    tenantId: tenantId("user_wan"),
    quoteId: quoteId("qt_1"),
    basketHash: computeBasketHash(basket),
    maxTotalCents: cents(5400),
    expectedCurrency: "USD",
    expectedItemTitle: "Hand Coffee Grinder",
    expectedQuantity: 1,
    allowRecurring: false,
    approvedBy: "wan",
    channel: "cli",
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
  };

  const wrongCurrency = { ...basket, currency: "CAD" };
  const report = runGuards({ basket: wrongCurrency, approval });
  assert.equal(report.passed, false);
  assert.ok(report.blockedBy.some((f) => f.guardId === "item-quantity" && f.failureCode === "geo_mismatch"));
});

test("warns shopper via variant-confirmation guard when variantConfirmed is false", () => {
  const base = makeCleanBasket();
  const unconfirmed = {
    ...base,
    items: [{ ...base.items[0]!, variant: "Large", variantConfirmed: false }],
  };
  const warnReport = runGuards({ basket: unconfirmed, maxTotalCents: cents(5400) });
  assert.equal(warnReport.passed, true);
  assert.ok(warnReport.warnings.some((f) => f.guardId === "variant-confirmation"));

  const confirmed = {
    ...base,
    items: [{ ...base.items[0]!, variant: "Large", variantConfirmed: true }],
  };
  const okReport = runGuards({ basket: confirmed, maxTotalCents: cents(5400) });
  assert.equal(okReport.passed, true);
  assert.equal(okReport.warnings.filter((f) => f.guardId === "variant-confirmation").length, 0);
});
