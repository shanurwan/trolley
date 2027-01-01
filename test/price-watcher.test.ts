import assert from "node:assert/strict";
import test from "node:test";
import { cents, watchId } from "../src/types/money.js";
import { evaluatePriceObservation } from "../src/watchers/price-watcher.js";

const rule = {
  id: watchId("watch_grinder"),
  productUrl: "https://roast.example/products/grinder",
  currency: "USD",
  baselineLandedCents: cents(5400),
  baselineShippingCents: cents(500),
  targetLandedCents: cents(4800),
};

test("detects fake discount where shipping increase erases advertised coupon savings", () => {
  const verdict = evaluatePriceObservation(rule, {
    observedAt: new Date(),
    currency: "USD",
    subtotalCents: cents(4900),
    discountCents: cents(980),
    shippingCents: cents(1600),
    taxCents: cents(0),
    couponCode: "SAVE20",
  });

  assert.equal(verdict.classification, "fake_discount_shipping_trap");
  assert.equal(verdict.shouldNotify, false);
  assert.equal(verdict.landedCents, 5520);
});

test("notifies only when true landed price hits or beats target", () => {
  const smallDrop = evaluatePriceObservation(rule, {
    observedAt: new Date(),
    currency: "USD",
    subtotalCents: cents(4600),
    discountCents: cents(0),
    shippingCents: cents(500),
    taxCents: cents(0),
  });
  assert.equal(smallDrop.classification, "real_drop");
  assert.equal(smallDrop.shouldNotify, false);

  const hit = evaluatePriceObservation(rule, {
    observedAt: new Date(),
    currency: "USD",
    subtotalCents: cents(4200),
    discountCents: cents(0),
    shippingCents: cents(500),
    taxCents: cents(0),
  });
  assert.equal(hit.classification, "target_hit");
  assert.equal(hit.shouldNotify, true);
  assert.equal(hit.landedCents, 4700);
});
