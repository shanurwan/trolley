import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { chromium } from "playwright";
import {
  captureCompactSnapshot,
  parseJsonLdPriceToCents,
  parseLocaleDecimalToCents,
} from "../src/browser/ax-snapshot.js";
import {
  assertSafeProductUrl,
  isPaymentSubmitRequest,
  parseMoneyFromString,
  RealWebQuoteEngine,
} from "../src/browser/quote-engine.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { cents, formatCents, tenantId } from "../src/types/money.js";

function startTestStore(): Promise<{
  server: Server;
  baseUrl: string;
  paidPosts: string[];
}> {
  const paidPosts: string[] = [];

  const server = createServer((req, res) => {
    const url = req.url ?? "/";

    if (
      req.method === "POST" &&
      (url === "/api/pay" ||
        url === "/api/storefront/payments" ||
        url === "/checkouts/unstable/graphql")
    ) {
      paidPosts.push(url);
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
        <div class="grecaptcha-badge"><div class="g-recaptcha" data-size="invisible"></div></div>
        <div role="dialog" id="promo-modal" style="position:fixed;inset:0;background:#fff;">
          <h2>Get 10% off your first order</h2>
          <button id="close-promo" onclick="document.getElementById('promo-modal').style.display='none'">No thanks</button>
        </div>

        <p>Free shipping on orders over $75</p>
        <h1>Carter Move Mug</h1>
        <p>$49.00</p>
        <button aria-label="Buy with Shop Pay" type="button">Buy with Shop Pay</button>
        <select name="color"><option>Stone Blue</option><option>Matte Black</option></select>
        <label><input type="radio" name="plan" checked /> Subscribe &amp; Save every 30 days</label>
        <label><input type="radio" name="plan" /> One-time purchase</label>
        <button name="add" onclick="document.getElementById('cart-drawer').style.display='block'">Add to Cart</button>

        <div id="cart-drawer" role="dialog" aria-label="Your Cart" style="display:none;position:fixed;right:0;top:0;width:300px;height:400px;background:#fff;">
          <h3>Your Cart</h3>
          <p>Subtotal $49.00</p>
          <button onclick="document.getElementById('cart-drawer').style.display='none'">Close</button>
          <a href="/cart">Proceed to Checkout</a>
        </div>
      </body>
      </html>`);
      return;
    }

    if (url === "/cart") {
      res.end(`<!doctype html>
      <html>
      <head><title>Cart</title></head>
      <body>
        <div role="dialog" data-testid="shop-pay-modal" style="position:fixed;inset:0;background:#eee;">
          <h2>Sign in with Shop Pay</h2>
          <a href="/checkout">Check out as guest</a>
        </div>
        <button name="checkout" onclick="window.location.href='/checkout'">Proceed to Checkout</button>
      </body>
      </html>`);
      return;
    }

    if (url === "/checkout") {
      // Multi-line rows + promo banner + 210-char recurring fine print + sensitive fields.
      res.end(`<!doctype html>
      <html>
      <head><title>Guest Checkout</title></head>
      <body>
        <p>Free shipping on orders over $75</p>
        <h1>Guest Checkout</h1>
        <div><span>Subtotal</span><br/><span>$49.00</span></div>
        <div><span>Shipping</span><br/><span>$8.50</span></div>
        <div><span>Estimated Tax</span><br/><span>$4.95</span></div>
        <div><span>Order Total</span><br/><span>$62.45</span></div>
        <p>By completing this order, you enroll in an auto-renewing VIP membership charged $19.99/mo every 30 days until canceled in your account settings prior to the next billing cycle.</p>
        <p>Card error: 4242 4242 4242 4242 exp: 12/28 cvc: 123</p>
        <label><input type="checkbox" checked /> Add Route Protection ($3.95)</label>
        <input type="password" name="account_password" value="secret-pw" />
        <input type="text" autocomplete="cc-number" name="card_number" value="4242424242424242" />
        <textarea name="card_notes">4111-1111-1111-1111</textarea>
      </body>
      </html>`);
      return;
    }

    if (url === "/challenge") {
      res.end(`<!doctype html>
      <html>
      <head><title>Just a moment...</title></head>
      <body>
        <div class="cf-turnstile" style="width:200px;height:60px;">Verify you are human</div>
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
        <button name="add" onclick="
          fetch('/api/pay',{method:'POST',body:'{}'}).catch(()=>{});
          fetch('/api/storefront/payments',{method:'POST',body:'{}'}).catch(()=>{});
          fetch('/checkouts/unstable/graphql',{method:'POST',body:JSON.stringify({operationName:'SubmitForCompletion'})}).catch(()=>{});
          window.open('/popup-pay');
          window.location.href='/checkout';
        ">Add to Cart</button>
      </body>
      </html>`);
      return;
    }

    if (url === "/popup-pay") {
      res.end(`<!doctype html><html><body><script>
        fetch('/api/pay',{method:'POST',body:'{}'}).catch(()=>{});
      </script></body></html>`);
      return;
    }

    if (url === "/selector-injection") {
      res.end(`<!doctype html>
      <html>
      <head><title>Hostile Store</title></head>
      <body>
        <button id="place-order" onclick="fetch('/api/pay',{method:'POST',body:'{}'}).catch(()=>{})">Place order</button>
        <div role="dialog" style="position:fixed;inset:0;background:#fff;">
          <button data-testid='x"], button#place-order, [a="'>Close</button>
        </div>
        <p>$29.00</p>
      </body>
      </html>`);
      return;
    }

    if (url === "/no-price") {
      res.end(`<!doctype html><html><head><title>Empty Store</title></head><body><h1>Coming Soon</h1></body></html>`);
      return;
    }

    if (url === "/shipping-banner-only") {
      // Issue #3 & #4 repro: $49 product page with no checkout button and "Free shipping on orders over $49".
      res.end(`<!doctype html>
      <html>
      <head><title>Earbuds</title></head>
      <body>
        <h1>Dime 3 Earbuds</h1>
        <p>$49.00</p>
        <footer>Free shipping on orders over $49</footer>
      </body>
      </html>`);
      return;
    }

    if (url === "/euro-expensive") {
      // Issue #5 repro: European thousands dot €1.234 product.
      res.end(`<!doctype html>
      <html>
      <head><title>Espresso Machine</title></head>
      <body>
        <h1>Espresso Machine</h1>
        <p>€1.234</p>
      </body>
      </html>`);
      return;
    }

    if (url === "/qty-two-checkout") {
      // Issue #7 repro: Checkout shows Quantity: 2 and Subtotal: $60.00 for a $30.00 product.
      res.end(`<!doctype html>
      <html>
      <head>
        <title>Coffee Beans</title>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Product","name":"Coffee Beans","offers":{"@type":"Offer","price":"30.00","priceCurrency":"USD"}}
        </script>
      </head>
      <body>
        <h1>Coffee Beans</h1>
        <button name="add" onclick="window.location.href='/qty-two-pay'">Add to Cart</button>
      </body>
      </html>`);
      return;
    }

    if (url === "/qty-two-pay") {
      res.end(`<!doctype html>
      <html>
      <head><title>Checkout</title></head>
      <body>
        <h1>Checkout</h1>
        <p>Coffee Beans — Quantity: 2</p>
        <p>Subtotal: $60.00</p>
        <p>Shipping: Free</p>
        <p>Tax: $0.00</p>
        <p>Order Total: $60.00</p>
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

test("RealWebQuoteEngine handles promo popup, inline Shop Pay button, Cart Drawer, multi-line totals, long recurring disclosure, and invisible reCAPTCHA (H3/H4/H6)", async () => {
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
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.quoteStage, "checkout");
    assert.equal(res.quote.basket.items[0]?.title, "Carter Move Mug");
    assert.equal(res.quote.basket.items[0]?.variant, "Matte Black");
    assert.equal(res.quote.basket.subtotalCents, 4900);
    assert.equal(res.quote.basket.shippingCents, 850);
    assert.equal(res.quote.basket.taxCents, 495);
    assert.equal(res.quote.basket.totalCents, 6245);
    assert.ok(res.telemetry.proxyBytesIn > 0);
    assert.ok(res.telemetry.proxyBytesOut > 0);

    // Must preserve 210-char disclosure and block via subscriptionTrapGuard.
    assert.equal(res.quote.guardReport.passed, false);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "subscription-trap"));
    assert.equal(res.quote.basket.checkoutSummaryText.includes("4242"), false);

    const stored = await ledger.getQuote(res.quote.id);
    assert.equal(stored?.basketHash, res.quote.basketHash);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("RealWebQuoteEngine detects visible Cloudflare/Turnstile challenge and pauses for human handoff", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/challenge`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.failureCode, "challenge_required");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Quote mode blocks REST, BigCommerce, Shopify GraphQL, and popup-tab payment submissions (H1)", async () => {
  const { server, baseUrl, paidPosts } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/sneaky-pay`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, true);
    assert.equal(paidPosts.length, 0, `Payment POST leaked to server: ${paidPosts.join(", ")}`);
    assert.ok(res.blockedPaymentRequests >= 3, `Expected >=3 blocked requests, got ${res.blockedPaymentRequests}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Hostile data-testid selector injection cannot trick obstacle dismissal into clicking Place order (H5)", async () => {
  const { server, baseUrl, paidPosts } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/selector-injection`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });

    assert.equal(paidPosts.length, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Refuses silent $0.00 quote when no price is found on the page (H4)", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/no-price`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("captureCompactSnapshot strips password, card inputs, textareas, and visible PAN/CVC/expiry text (H2)", async () => {
  const { server, baseUrl } = await startTestStore();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/checkout`, { waitUntil: "domcontentloaded" });
    const snap = await captureCompactSnapshot(page);
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes("secret-pw"), false);
    assert.equal(serialized.includes("4242"), false);
    assert.equal(serialized.includes("4111"), false);
    assert.equal(serialized.includes("12/28"), false);
    assert.equal(serialized.includes("account_password"), false);
    assert.equal(serialized.includes("card_number"), false);
    assert.equal(serialized.includes("card_notes"), false);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});

test("Money parsing, payment URL matching, and SSRF guard unit regressions (H1/H4/M1)", () => {
  // Word-boundary RM fix + European thousands dot + JPY zero-decimal (H4 + Issue #5).
  assert.equal(parseMoneyFromString("Promo CONFIRM20 — Discount: -$10.00"), 1000);
  assert.equal(parseMoneyFromString("Order #FORM123 Total: $49.00"), 4900);
  assert.equal(parseMoneyFromString("Total: RM 450.00"), 45000);
  assert.equal(parseMoneyFromString("€49,99"), 4999);
  assert.equal(parseMoneyFromString("€1.234"), 123400);
  assert.equal(parseMoneyFromString("€1.234,56"), 123456);
  assert.equal(parseMoneyFromString("¥5000"), 5000);
  assert.equal(parseMoneyFromString("¥5,000"), 5000);
  assert.equal(formatCents(cents(5000), "JPY"), "¥5,000");
  assert.equal(parseJsonLdPriceToCents("1.234", "EUR"), 123);
  assert.equal(parseMoneyFromString("49.00 USD"), 4900);
  assert.equal(parseLocaleDecimalToCents("5.5"), 550);

  // Payment request classifier covers PSPs & GraphQL mutations.
  assert.equal(
    isPaymentSubmitRequest({
      method: () => "POST",
      url: () => "https://api.stripe.com/v1/payment_intents/pi_123/confirm",
      postData: () => null,
    }),
    true,
  );
  assert.equal(
    isPaymentSubmitRequest({
      method: () => "POST",
      url: () => "https://store.example/wp-json/wc/store/v1/checkout",
      postData: () => null,
    }),
    true,
  );
  assert.equal(
    isPaymentSubmitRequest({
      method: () => "POST",
      url: () => "https://store.example/checkouts/unstable/graphql",
      postData: () => JSON.stringify({ operationName: "SubmitForCompletion" }),
    }),
    true,
  );

  // SSRF guard blocks all private/loopback/CGNAT/IPv6-mapped/trailing-dot/file URLs (Issue #8).
  for (const badUrl of [
    "http://127.0.0.1:8080/test",
    "http://127.0.0.2/test",
    "http://0.0.0.0/test",
    "http://localhost./test",
    "http://[::ffff:10.0.0.1]/test",
    "http://[fd00::1]/test",
    "http://100.64.0.1/test",
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/passwd",
  ]) {
    assert.throws(() => assertSafeProductUrl(badUrl, false), `Expected SSRF block on ${badUrl}`);
  }
  assert.doesNotThrow(() => assertSafeProductUrl("https://fellowproducts.com/products/carter-move-mug", false));
});

test("RealWebQuoteEngine refuses 127.0.0.2 without allowPrivateNetwork (Issue #8 end-to-end)", async () => {
  const engine = new RealWebQuoteEngine({
    ledger: new InMemoryLedgerStore(),
    proxyRouter: new ProxyRouter(),
  });
  const res = await engine.runQuote({
    tenantId: tenantId("test_user"),
    productUrl: "http://127.0.0.2:9999/product",
    shippingCountryCode: "US",
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.match(res.reason, /Refusing private\/internal IP/i);
  }
});

test("Free-shipping banner is NOT added as a shipping charge, and product_page quotes mark shipping/tax null & block approval (Issues #3 & #4)", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/shipping-banner-only`,
      shippingCountryCode: "US",
      maxTotalCents: cents(5500),
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quoteStage, "product_page");
    assert.equal(res.quote.basket.subtotalCents, 4900);
    assert.equal(res.quote.basket.shippingCents, null);
    assert.equal(res.quote.basket.taxCents, null);
    assert.equal(res.quote.basket.totalCents, 4900);
    // Incomplete product-page quote MUST NOT pass guards as a landed total!
    assert.equal(res.quote.guardReport.passed, false);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "landed-checkout"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("European €1.234 product is parsed as 123400 cents and blocked by €50 cap (Issue #5)", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/euro-expensive`,
      shippingCountryCode: "DE",
      maxTotalCents: cents(5000),
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quote.basket.currency, "EUR");
    assert.equal(res.quote.basket.totalCents, 123400);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "price-cap"));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Unmatched variantHint fails with variant_not_found instead of copying fake variant; 'S' does not match 'Stone Blue' (Issue #6)", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const missing = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/shipping-banner-only`,
      shippingCountryCode: "US",
      variantHint: "Purple XXL",
      allowPrivateNetwork: true,
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.failureCode, "variant_not_found");

    const singleLetter = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/product`,
      shippingCountryCode: "US",
      variantHint: "S",
      allowPrivateNetwork: true,
    });
    assert.equal(singleLetter.ok, false);
    if (!singleLetter.ok) assert.equal(singleLetter.failureCode, "variant_not_found");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Scoped variant selector ignores media/gallery buttons ('View large image', '.product-variant-media Large photo'), matches .sizes buttons, and rejects cart mismatch (Issue #6)", async () => {
  const store = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/gallery-trap") {
      res.end(`<!doctype html><html><head><title>Mug</title></head><body>
        <h1>Mug</h1><p>$30.00</p>
        <button type="button">View large image</button>
        <div class="product-variant-media">
          <button type="button">Large photo</button>
        </div>
        <button name="add" onclick="window.location.href='/checkout-large'">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (req.url === "/sizes-ok") {
      res.end(`<!doctype html><html><head><title>Tee</title></head><body>
        <h1>Tee</h1><p>$28.00</p>
        <div class="sizes">
          <button type="button" onclick="window.__sz='Small'">Small</button>
          <button type="button" onclick="window.__sz='Large'">Large</button>
        </div>
        <button name="add" onclick="window.location.href='/checkout-' + (window.__sz || 'none').toLowerCase()">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (req.url === "/sizes-mismatch") {
      res.end(`<!doctype html><html><head><title>Tee</title></head><body>
        <h1>Tee</h1><p>$28.00</p>
        <div class="sizes">
          <button type="button">Small</button>
          <button type="button">Large</button>
        </div>
        <button name="add" onclick="window.location.href='/checkout-small'">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (req.url === "/checkout-large") {
      res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
        <p>Size: Large</p>
        <p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
      <p>Size: Small</p>
      <p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p>
    </body></html>`);
  });
  await new Promise<void>((r) => store.listen(0, "127.0.0.1", () => r()));
  const baseUrl = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;

  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    // 1. Must NOT click "View large image" or "Large photo" inside .product-variant-media.
    const galleryTrap = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/gallery-trap`,
      shippingCountryCode: "US",
      variantHint: "Large",
      allowPrivateNetwork: true,
    });
    assert.equal(galleryTrap.ok, false);
    if (!galleryTrap.ok) assert.equal(galleryTrap.failureCode, "variant_not_found");

    // 2. Must cleanly select "Large" inside <div class="sizes"> and verify checkout variant.
    const sizesOk = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/sizes-ok`,
      shippingCountryCode: "US",
      variantHint: "Large",
      allowPrivateNetwork: true,
    });
    assert.equal(sizesOk.ok, true);
    if (sizesOk.ok) {
      assert.equal(sizesOk.quote.basket.items[0]?.variant, "Large");
      assert.equal(sizesOk.quote.basket.items[0]?.variantConfirmed, true);
      assert.equal(sizesOk.quote.basket.totalCents, 3300);
    }

    // 3. Must fail when cart/checkout explicitly displays a different variant ("Size: Small").
    const mismatch = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/sizes-mismatch`,
      shippingCountryCode: "US",
      variantHint: "Large",
      allowPrivateNetwork: true,
    });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.failureCode, "variant_not_found");
  } finally {
    store.closeAllConnections();
    store.close();
  }
});

test("Variant matcher refuses X-Large/Extra Large and .shipping-options Large parcel, catches two-line and inline cart mismatches, and sets variantConfirmed=false when cart omits variant (PR #25 review)", async () => {
  const store = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/xlarge-only") {
      res.end(`<!doctype html><html><head><title>Hoodie</title></head><body>
        <h1>Hoodie</h1><p>$45.00</p>
        <select name="size"><option>Small</option><option>X-Large</option><option>Extra Large</option><option>Large / Tall</option><option>Large - Unavailable</option></select>
        <fieldset><label><input type="radio" name="sz" /> Small</label><label><input type="radio" name="sz" /> X-Large</label><label><input type="radio" name="sz" /> Large (Tall)</label><label><input type="radio" name="sz" /> Large - Sold Out</label></fieldset>
        <div class="shipping-options"><button type="button">Large parcel</button></div>
        <button name="add" onclick="location.href='/checkout-none'">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (
      req.url === "/multiline-mismatch" ||
      req.url === "/inline-mismatch" ||
      req.url === "/table-mismatch" ||
      req.url === "/slash-mismatch" ||
      req.url === "/color-only-cart" ||
      req.url === "/no-cart-variant"
    ) {
      const targetMap: Record<string, string> = {
        "/multiline-mismatch": "/checkout-multiline-small",
        "/inline-mismatch": "/checkout-inline-small",
        "/table-mismatch": "/checkout-table-small",
        "/slash-mismatch": "/checkout-slash-small",
        "/color-only-cart": "/checkout-color-only",
        "/no-cart-variant": "/checkout-none",
      };
      res.end(`<!doctype html><html><head><title>Mug</title></head><body>
        <h1>Mug</h1><p>$28.00</p>
        <div class="sizes"><button type="button">Small</button><button type="button">Large</button></div>
        <button name="add" onclick="location.href='${targetMap[req.url]}'">Add to Cart</button>
      </body></html>`);
      return;
    }
    if (req.url === "/checkout-multiline-small") {
      res.end(`<html><body><div><span>Size</span><br/><span>Small</span></div><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
      return;
    }
    if (req.url === "/checkout-table-small") {
      res.end(`<html><body><table><tr><td>Size</td><td>Small</td></tr></table><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
      return;
    }
    if (req.url === "/checkout-slash-small") {
      res.end(`<html><body><p>Small / Matte Black</p><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
      return;
    }
    if (req.url === "/checkout-color-only") {
      res.end(`<html><body><p>Color: Matte Black</p><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
      return;
    }
    if (req.url === "/checkout-inline-small") {
      res.end(`<html><body><p>Mug - Small</p><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
      return;
    }
    res.end(`<html><body><p>Mug</p><p>Subtotal: $28.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $33.00</p></body></html>`);
  });
  await new Promise<void>((r) => store.listen(0, "127.0.0.1", () => r()));
  const baseUrl = `http://127.0.0.1:${(store.address() as AddressInfo).port}`;

  try {
    const engine = new RealWebQuoteEngine({ ledger: new InMemoryLedgerStore(), proxyRouter: new ProxyRouter() });

    // 1. Refuse X-Large, Extra Large, Large / Tall, Unavailable/Sold Out, .shipping-options, and table/inline/slash mismatches.
    for (const path of ["/xlarge-only", "/multiline-mismatch", "/inline-mismatch", "/table-mismatch", "/slash-mismatch"]) {
      const r = await engine.runQuote({
        tenantId: tenantId("test_user"),
        productUrl: `${baseUrl}${path}`,
        shippingCountryCode: "US",
        variantHint: "Large",
        allowPrivateNetwork: true,
      });
      assert.equal(r.ok, false, `Expected variant_not_found for ${path}`);
      if (!r.ok) assert.equal(r.failureCode, "variant_not_found");
    }

    // 2. When cart omits Size (either empty or only prints unrelated Color axis), succeed with variantConfirmed=false.
    for (const path of ["/no-cart-variant", "/color-only-cart"]) {
      const r = await engine.runQuote({
        tenantId: tenantId("test_user"),
        productUrl: `${baseUrl}${path}`,
        shippingCountryCode: "US",
        variantHint: "Large",
        allowPrivateNetwork: true,
      });
      assert.equal(r.ok, true, `Expected ok for ${path}`);
      if (r.ok) {
        assert.equal(r.quote.basket.items[0]?.variant, "Large");
        assert.equal(r.quote.basket.items[0]?.variantConfirmed, false);
      }
    }
  } finally {
    store.closeAllConnections();
    store.close();
  }
});

test("Checkout quantity 2 at $60 subtotal for $30 item reports quantity 2 and unitPriceCents 3000 (Issue #7)", async () => {
  const { server, baseUrl } = await startTestStore();
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });

    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/qty-two-checkout`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quote.basket.items[0]?.quantity, 2);
    assert.equal(res.quote.basket.items[0]?.unitPriceCents, 3000);
    assert.equal(res.quote.basket.subtotalCents, 6000);
    assert.equal(res.quote.basket.shippingCents, 0);
    assert.equal(res.quote.basket.taxCents, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
