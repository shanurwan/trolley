import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as tcpConnect, createServer as createTcpServer, type AddressInfo } from "node:net";
import test from "node:test";
import { EgressGuardProxy } from "../src/browser/egress-proxy.js";
import { assertSafeProductUrl, RealWebQuoteEngine } from "../src/browser/quote-engine.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { millis, tenantId } from "../src/types/money.js";

async function listen(server: Server, host: string): Promise<{ port: number; origin: string }> {
  await new Promise<void>((r) => server.listen(0, host, () => r()));
  const port = (server.address() as AddressInfo).port;
  return { port, origin: `http://${host}:${port}` };
}

function closeHttp(...servers: Server[]): void {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
}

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

test("EgressGuardProxy blocks multi-hop 302 redirect to internal IP with 0 hits (Issue #8)", async () => {
  let secretHits = 0;
  const secretServer = createServer((_req, res) => {
    secretHits++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><p>$1.00 INTERNAL SECRET</p></body></html>");
  });
  const { port: secretPort } = await listen(secretServer, "127.0.0.2");
  const storeServer = createServer((req, res) => {
    res.writeHead(302, { location: req.url === "/hop1" ? "/hop2" : `http://127.0.0.2:${secretPort}/secret` });
    res.end();
  });
  const { origin: storeOrigin } = await listen(storeServer, "127.0.0.1");

  try {
    const engine = new RealWebQuoteEngine({ ledger: new InMemoryLedgerStore(), proxyRouter: new ProxyRouter() });
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${storeOrigin}/hop1`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [storeOrigin],
    });
    assert.equal(res.ok, false);
    assert.equal(secretHits, 0);
  } finally {
    closeHttp(storeServer, secretServer);
  }
});

test("Cross-host 302 preserves checkoutUrl (blocked by scam-trust) and never leaks cookies", async () => {
  const otherSiteCookies: string[] = [];
  const otherSite = createServer((req, res) => {
    if (req.headers.cookie) otherSiteCookies.push(req.headers.cookie);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><body><p>Subtotal: $40.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $45.00</p></body></html>");
  });
  const { origin: otherOrigin } = await listen(otherSite, "127.0.0.2");
  const storeSite = createServer((req, res) => {
    if (req.url === "/product") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "session=secret; Path=/" });
      res.end('<html><body><h1>Mug</h1><p>$40.00</p><button name="add" onclick="location.href=\'/go\'">Add to Cart</button></body></html>');
      return;
    }
    res.writeHead(302, { location: `${otherOrigin}/checkout` });
    res.end();
  });
  const { origin: storeOrigin } = await listen(storeSite, "127.0.0.1");

  try {
    const engine = new RealWebQuoteEngine({ ledger: new InMemoryLedgerStore(), proxyRouter: new ProxyRouter() });
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${storeOrigin}/product`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [storeOrigin, otherOrigin],
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.quote.basket.checkoutUrl, `${otherOrigin}/checkout`);
    assert.equal(res.quote.guardReport.passed, false);
    assert.ok(res.quote.guardReport.blockedBy.some((b) => b.guardId === "scam-trust"));
    assert.equal(otherSiteCookies.length, 0);
  } finally {
    closeHttp(storeSite, otherSite);
  }
});

test("Same-host 302 (/start -> /checkout) updates URL naturally and reports quoteStage='checkout'", async () => {
  const store = createServer((req, res) => {
    if (req.url === "/product") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<html><body><h1>Mug</h1><p>$30.00</p><button name="add" onclick="location.href=\'/start\'">Add to Cart</button></body></html>');
      return;
    }
    if (req.url === "/start") {
      res.writeHead(302, { location: "/checkout" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><body><p>Subtotal: $30.00</p><p>Shipping: $5.00</p><p>Tax: $0.00</p><p>Order Total: $35.00</p></body></html>");
  });
  const { origin } = await listen(store, "127.0.0.1");

  try {
    const engine = new RealWebQuoteEngine({ ledger: new InMemoryLedgerStore(), proxyRouter: new ProxyRouter() });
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
    closeHttp(store);
  }
});

test("EgressGuardProxy.close() finishes immediately with an open CONNECT tunnel and destroys both sockets", async () => {
  let targetClosed = false;
  const target = createTcpServer((sock) => {
    sock.on("close", () => { targetClosed = true; });
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const targetPort = (target.address() as AddressInfo).port;
  const proxy = new EgressGuardProxy({ allowedTestOrigins: new Set([`https://127.0.0.1:${targetPort}`]) });
  const proxyPort = Number(new URL(await proxy.start()).port);

  try {
    const client = tcpConnect({ host: "127.0.0.1", port: proxyPort });
    client.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      client.once("data", (buf) =>
        buf.toString().includes("200 Connection Established") ? resolve() : reject(new Error(buf.toString())),
      );
      client.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    });
    const t0 = Date.now();
    await proxy.close();
    assert.ok(Date.now() - t0 < 1500);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(targetClosed, true);
    client.destroy();
  } finally {
    target.close();
  }
});

test("Truncated upstream subresource response does not hang page quoting", async () => {
  const store = createServer((req, res) => {
    if (req.url === "/cut.js") {
      res.writeHead(200, { "content-type": "application/javascript", "content-length": "50000" });
      res.write("/* partial");
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<html><body><h1>Mug</h1><p>$29.00</p><script src="/cut.js"></script><button name="add" onclick="location.href=\'/checkout\'">Add to Cart</button></body></html>');
  });
  const { origin } = await listen(store, "127.0.0.1");

  try {
    const engine = new RealWebQuoteEngine({ ledger: new InMemoryLedgerStore(), proxyRouter: new ProxyRouter() });
    const t0 = Date.now();
    const res = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${origin}/product`,
      shippingCountryCode: "US",
      allowPrivateNetwork: false,
      allowedTestOrigins: [origin],
      timeoutMs: millis(12000),
    });
    assert.equal(res.ok, true);
    assert.ok(Date.now() - t0 < 10000);
  } finally {
    closeHttp(store);
  }
});

test("Resetting CONNECT tunnels mid-DNS lookup never throws an uncaught ECONNRESET", async () => {
  const proxy = new EgressGuardProxy();
  const proxyPort = Number(new URL(await proxy.start()).port);
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);

  try {
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        new Promise<void>((resolve) => {
          const s = tcpConnect({ host: "127.0.0.1", port: proxyPort }, () => {
            s.write(`CONNECT non-existent-${i}.invalid:443 HTTP/1.1\r\nHost: non-existent-${i}.invalid:443\r\n\r\n`);
            setTimeout(() => {
              s.resetAndDestroy();
              resolve();
            }, 2);
          });
          s.on("error", () => resolve());
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    await proxy.close();
    assert.equal(uncaught.length, 0);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

test("Reusing keep-alive sockets through EgressGuardProxy never emits MaxListenersExceededWarning", async () => {
  const target = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
    res.end("ok");
  });
  const { origin } = await listen(target, "127.0.0.1");
  const proxy = new EgressGuardProxy({ allowedTestOrigins: new Set([origin]) });
  const proxyPort = Number(new URL(await proxy.start()).port);

  const warnings: string[] = [];
  const onWarn = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
  process.on("warning", onWarn);

  try {
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          { host: "127.0.0.1", port: proxyPort, path: `${origin}/ping?i=${i}`, method: "GET" },
          (res) => {
            res.resume();
            res.on("end", () => resolve());
          },
        );
        req.on("error", reject);
        req.end();
      });
    }
    assert.equal(
      warnings.filter((w) => w.includes("MaxListenersExceededWarning")).length,
      0,
      `Unexpected listener warnings: ${warnings.join("; ")}`,
    );
  } finally {
    process.off("warning", onWarn);
    await proxy.close();
    closeHttp(target);
  }
});
