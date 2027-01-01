import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { assertSafeProductUrl, RealWebQuoteEngine } from "../src/browser/quote-engine.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { tenantId } from "../src/types/money.js";

test("NAT64 and reserved IPv6/IPv4 ranges are blocked by net-guard (Issue #8)", () => {
  for (const badUrl of [
    "http://[64:ff9b::a00:1]/secret",
    "http://[64:ff9b:1::127.0.0.1]/secret",
    "http://[100::1]/secret",
    "http://127.0.0.2/secret",
    "http://[::ffff:10.0.0.1]/secret",
  ]) {
    assert.throws(() => assertSafeProductUrl(badUrl, false), `Expected block for ${badUrl}`);
  }
});

test("EgressGuardProxy blocks multi-hop server 302 redirect to an internal IP without sending a single packet (Issue #8)", async () => {
  let secretHits = 0;
  const secretServer = createServer((_req, res) => {
    secretHits++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><p>$1.00 INTERNAL SECRET</p></body></html>");
  });
  await new Promise<void>((r) => secretServer.listen(0, "127.0.0.2", () => r()));
  const secretPort = (secretServer.address() as AddressInfo).port;

  const storeServer = createServer((req, res) => {
    if (req.url === "/hop1") {
      res.writeHead(302, { location: "/hop2" });
      res.end();
      return;
    }
    res.writeHead(302, { location: `http://127.0.0.2:${secretPort}/secret` });
    res.end();
  });
  await new Promise<void>((r) => storeServer.listen(0, "127.0.0.1", () => r()));
  const storePort = (storeServer.address() as AddressInfo).port;
  const storeOrigin = `http://127.0.0.1:${storePort}`;

  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${storeOrigin}/hop1`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [storeOrigin],
    });
    assert.equal(res.ok, false);
    assert.equal(secretHits, 0, "Internal 127.0.0.2 server must NEVER receive a redirected request");
  } finally {
    storeServer.closeAllConnections();
    storeServer.close();
    secretServer.closeAllConnections();
    secretServer.close();
  }
});

test("Cross-host 302 redirect preserves real checkoutUrl (blocked by scam-trust) and NEVER leaks origin cookies (Opus review)", async () => {
  const otherSiteCookies: string[] = [];

  const otherSite = createServer((req, res) => {
    if (req.headers.cookie) otherSiteCookies.push(req.headers.cookie);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Other Checkout</title></head><body>
      <p>Subtotal: $40.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $45.00</p>
    </body></html>`);
  });
  await new Promise<void>((r) => otherSite.listen(0, "127.0.0.2", () => r()));
  const otherPort = (otherSite.address() as AddressInfo).port;
  const otherOrigin = `http://127.0.0.2:${otherPort}`;

  const storeSite = createServer((req, res) => {
    if (req.url === "/product") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "session=secret; Path=/",
      });
      res.end(`<!doctype html><html><head><title>Store</title></head><body>
        <h1>Mug</h1><p>$40.00</p>
        <button name="add" onclick="window.location.href='/go-other'">Add to Cart</button>
      </body></html>`);
      return;
    }
    res.writeHead(302, { location: `${otherOrigin}/checkout` });
    res.end();
  });
  await new Promise<void>((r) => storeSite.listen(0, "127.0.0.1", () => r()));
  const storePort = (storeSite.address() as AddressInfo).port;
  const storeOrigin = `http://127.0.0.1:${storePort}`;

  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${storeOrigin}/product`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [storeOrigin, otherOrigin],
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    // Chromium MUST report the real redirected checkoutUrl, scam-trust MUST block it, and zero cookies may leak!
    assert.equal(res.quote.basket.checkoutUrl, `${otherOrigin}/checkout`);
    assert.equal(res.quote.guardReport.passed, false);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "scam-trust"));
    assert.equal(otherSiteCookies.length, 0, `Store cookies leaked to other host: ${otherSiteCookies.join(", ")}`);
  } finally {
    storeSite.closeAllConnections();
    storeSite.close();
    otherSite.closeAllConnections();
    otherSite.close();
  }
});

test("Same-host 302 redirect (/start -> /checkout) updates page URL naturally and reports quoteStage='checkout'", async () => {
  const store = createServer((req, res) => {
    if (req.url === "/product") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Store</title></head><body>
        <h1>Mug</h1><p>$30.00</p>
        <button name="add" onclick="window.location.href='/start'">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (req.url === "/start") {
      res.writeHead(302, { location: "/checkout" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
      <p>Subtotal: $30.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $35.00</p>
    </body></html>`);
  });
  await new Promise<void>((r) => store.listen(0, "127.0.0.1", () => r()));
  const port = (store.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${origin}/product`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [origin],
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quoteStage, "checkout");
    assert.equal(res.quote.basket.checkoutUrl, `${origin}/checkout`);
    assert.equal(res.quote.basket.totalCents, 3500);
  } finally {
    store.closeAllConnections();
    store.close();
  }
});
