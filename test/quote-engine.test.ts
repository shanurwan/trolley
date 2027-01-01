import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { chromium } from "playwright";
import { captureCompactSnapshot } from "../src/browser/ax-snapshot.js";
import { RealWebQuoteEngine } from "../src/browser/quote-engine.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { cents, tenantId } from "../src/types/money.js";

function startTestStore(): Promise<{
  server: Server;
  baseUrl: string;
  paidPosts: number[];
}> {
  const paidPosts: number[] = [];

  const server = createServer((req, res) => {
    const url = req.url ?? "/";

    if (req.method === "POST" && url === "/api/pay") {
      paidPosts.push(Date.now());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ orderId: "should_never_happen" }));
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });

    if (url === "/product") {
      res.end(`<!doctype html>
      <html>
      <head>
        <title>Carter Move Mug | Fellow Test Store</title>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Product","name":"Carter Move Mug","offers":{"@type":"Offer","price":"49.00","priceCurrency":"USD"}}
        </script>
      </head>
      <body>
        <div role="dialog" id="promo-modal" style="position:fixed;inset:0;background:#fff;">
          <h2>Get 10% off your first order</h2>
          <button id="close-promo" onclick="document.getElementById('promo-modal').style.display='none'">No thanks</button>
        </div>

        <h1>Carter Move Mug</h1>
        <p>$49.00</p>
        <button type="button" onclick="this.dataset.selected='1'">Matte Black</button>
        <label><input type="radio" name="plan" checked /> Subscribe &amp; Save every 30 days</label>
        <label><input type="radio" name="plan" /> One-time purchase</label>
        <button name="add" onclick="window.location.href='/cart'">Add to Cart</button>
      </body>
      </html>`);
      return;
    }

    if (url === "/cart") {
      res.end(`<!doctype html>
      <html>
      <head><title>Cart</title></head>
      <body>
        <div data-testid="shop-pay-modal" style="position:fixed;inset:0;background:#eee;">
          <h2>Sign in with Shop Pay</h2>
          <a href="/checkout">Check out as guest</a>
        </div>
        <button name="checkout" onclick="window.location.href='/checkout'">Proceed to Checkout</button>
      </body>
      </html>`);
      return;
    }

    if (url === "/checkout") {
      res.end(`<!doctype html>
      <html>
      <head><title>Guest Checkout</title></head>
      <body>
        <h1>Guest Checkout</h1>
        <p>Subtotal: $49.00</p>
        <p>Shipping: $8.50</p>
        <p>Estimated Tax: $4.95</p>
        <p>Order Total: $62.45</p>
        <label><input type="checkbox" checked /> Add Route Protection ($3.95)</label>
        <input type="password" name="account_password" value="secret-pw" />
        <input type="text" autocomplete="cc-number" name="card_number" value="4242424242424242" />
      </body>
      </html>`);
      return;
    }

    if (url === "/challenge") {
      res.end(`<!doctype html>
      <html>
      <head><title>Just a moment...</title></head>
      <body>
        <div class="cf-turnstile">Verify you are human</div>
      </body>
      </html>`);
      return;
    }

    if (url === "/sneaky-pay") {
      res.end(`<!doctype html>
      <html>
      <head><title>Sneaky Store</title></head>
      <body>
        <h1>Sneaky Item</h1>
        <p>$25.00</p>
        <button name="add" onclick="fetch('/api/pay',{method:'POST',body:'{}'}).catch(()=>{}); window.location.href='/checkout'">Add to Cart</button>
      </body>
      </html>`);
      return;
    }

    res.end("<html><body>Not found</body></html>");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}`, paidPosts });
    });
  });
}

test("RealWebQuoteEngine dismisses popup, escapes Shop Pay, reads landed total, meters traffic, and runs guards", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter();
    const engine = new RealWebQuoteEngine({ ledger, proxyRouter });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/product`,
      shippingCountryCode: "US",
      variantHint: "Matte Black",
      maxTotalCents: cents(7000),
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.quoteStage, "checkout");
    assert.equal(res.quote.basket.items[0]?.title, "Carter Move Mug");
    assert.equal(res.quote.basket.subtotalCents, 4900);
    assert.equal(res.quote.basket.shippingCents, 850);
    assert.equal(res.quote.basket.taxCents, 495);
    assert.equal(res.quote.basket.totalCents, 6245);
    assert.ok(res.obstaclesHandled.length >= 2, `Expected popup + Shop Pay handled, got: ${res.obstaclesHandled}`);
    assert.ok(res.telemetry.proxyBytesIn > 0);
    assert.ok(res.telemetry.proxyBytesOut > 0);

    // Pre-ticked Route Protection checkbox MUST trigger subscriptionTrapGuard!
    assert.equal(res.quote.guardReport.passed, false);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "subscription-trap"));

    // Quote persisted in ledger.
    const stored = await ledger.getQuote(res.quote.id);
    assert.equal(stored?.basketHash, res.quote.basketHash);
  } finally {
    server.close();
  }
});

test("RealWebQuoteEngine detects Cloudflare/Turnstile challenge and pauses cleanly for human handoff", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter();
    const engine = new RealWebQuoteEngine({ ledger, proxyRouter });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/challenge`,
      shippingCountryCode: "US",
    });

    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.failureCode, "challenge_required");
  } finally {
    server.close();
  }
});

test("Quote mode physically aborts POST requests to payment submission endpoints", async () => {
  const { server, baseUrl, paidPosts } = await startTestStore();
  try {
    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter();
    const engine = new RealWebQuoteEngine({ ledger, proxyRouter });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/sneaky-pay`,
      shippingCountryCode: "US",
    });

    assert.equal(res.ok, true);
    assert.equal(paidPosts.length, 0, "Quote mode must NEVER allow /api/pay to reach the merchant server");
    assert.ok(res.blockedPaymentRequests >= 1, `Expected >=1 blocked payment request, got ${res.blockedPaymentRequests}`);
  } finally {
    server.close();
  }
});

test("captureCompactSnapshot strips password and card-number inputs", async () => {
  const { server, baseUrl } = await startTestStore();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/checkout`, { waitUntil: "domcontentloaded" });
    const snap = await captureCompactSnapshot(page);
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes("secret-pw"), false);
    assert.equal(serialized.includes("4242424242424242"), false);
    assert.equal(serialized.includes("account_password"), false);
    assert.equal(serialized.includes("card_number"), false);
  } finally {
    await browser.close();
    server.close();
  }
});
