import assert from "node:assert/strict";
import test from "node:test";
import { addCents, cents, dollarsToCents, formatCents, millis, secondsToMillis, subCents } from "../src/types/money.js";

test("cents and millis reject negative or non-integer values", () => {
  assert.throws(() => cents(-1), RangeError);
  assert.throws(() => cents(12.5), RangeError);
  assert.throws(() => millis(-5), RangeError);
  assert.throws(() => millis(1.2), RangeError);
});

test("dollarsToCents handles floating-point rounding cleanly", () => {
  assert.equal(dollarsToCents(19.99), 1999);
  assert.equal(dollarsToCents(68.5), 6850);
  assert.equal(addCents(cents(4900), cents(500)), 5400);
  assert.equal(subCents(cents(5400), cents(400)), 5000);
  assert.throws(() => subCents(cents(500), cents(600)), RangeError);
});

test("formatting and time conversions", () => {
  assert.equal(formatCents(cents(5400), "USD"), "$54.00");
  assert.equal(secondsToMillis(15.7), 15700);
});
