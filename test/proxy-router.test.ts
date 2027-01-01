import assert from "node:assert/strict";
import test from "node:test";
import { ProxyRouter } from "../src/proxy/router.js";
import { sessionId } from "../src/types/money.js";

function makeRouter() {
  return new ProxyRouter({
    defaultTier: "direct",
    isp: {
      server: "http://isp.proxy.test:8000",
      usernameTemplate: "user-country-{country}-session-{session}",
      password: "secret",
      costPerGbUsd: 0.5,
    },
    residential: {
      server: "http://resi.proxy.test:9000",
      usernameTemplate: "resi-{country}-{session}",
      password: "secret",
      costPerGbUsd: 4.0,
    },
  });
}

test("pins sticky session ID and shipping country, rejecting geo mismatch on reuse", () => {
  const router = makeRouter();
  const sid = sessionId("sess_abc");

  const lease1 = router.acquire(sid, "us", "isp");
  assert.equal(lease1.tier, "isp");
  assert.equal(lease1.countryCode, "US");
  assert.equal(lease1.playwrightProxy?.username, "user-country-us-session-sess_abc");

  const lease2 = router.acquire(sid, "US");
  assert.equal(lease2, lease1);

  assert.throws(() => router.acquire(sid, "MY"), /Geo mismatch/);
});

test("escalates ONLY on network/geo blocks and never on selector_drift or out_of_stock", () => {
  const router = makeRouter();
  const sid = sessionId("sess_esc");
  router.acquire(sid, "US", "direct");

  assert.equal(router.escalateOnFailure(sid, "selector_drift"), undefined);
  assert.equal(router.escalateOnFailure(sid, "out_of_stock"), undefined);

  const ispLease = router.escalateOnFailure(sid, "ip_blocked");
  assert.equal(ispLease?.tier, "isp");

  const resiLease = router.escalateOnFailure(sid, "geo_mismatch");
  assert.equal(resiLease?.tier, "residential");
  assert.equal(resiLease?.playwrightProxy?.username, "resi-us-sess_esc");

  // Already at top tier.
  assert.equal(router.escalateOnFailure(sid, "ip_blocked"), undefined);
});

test("forbids proxy IP rotation once locked for payment", () => {
  const router = makeRouter();
  const sid = sessionId("sess_paylock");
  router.acquire(sid, "US", "isp");
  const locked = router.lockForPayment(sid);
  assert.equal(locked.lockedForPayment, true);

  assert.equal(router.escalateOnFailure(sid, "ip_blocked"), undefined);
});

test("meters bandwidth and estimates checkout proxy cost accurately", () => {
  const router = makeRouter();
  const sid = sessionId("sess_cost");
  router.acquire(sid, "US", "residential");

  // 10 MiB total at $4.00/GB ≈ $0.039063
  router.recordTraffic(sid, 8 * 1024 * 1024, 2 * 1024 * 1024);
  const cost = router.estimateCostUsd(sid);
  assert.ok(cost > 0.038 && cost < 0.04, `Expected ~$0.039, got ${cost}`);
});
