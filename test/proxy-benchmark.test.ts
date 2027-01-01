import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { formatProxyBenchmarkMarkdown, runProxyTierBenchmark } from "../src/proxy/benchmark.js";
import { ProxyRouter } from "../src/proxy/router.js";

/**
 * Spins up:
 * 1. A real local merchant store that returns HTTP 403 unless traffic arrives with header `x-via-isp-proxy: 1`
 *    (simulating datacenter IP blocking vs clean ISP egress).
 * 2. A real local HTTP forward proxy that validates Proxy-Authorization Basic credentials
 *    (proving ProxyRouter's sticky session username reaches the proxy!) and forwards the request.
 */
async function startMerchantAndForwardProxy(): Promise<{
  merchantServer: Server;
  proxyServer: Server;
  merchantUrl: string;
  proxyUrl: string;
  seenProxyUsers: string[];
}> {
  const seenProxyUsers: string[] = [];

  const merchantServer = createServer((req, res) => {
    if (req.headers["x-via-isp-proxy"] !== "1") {
      res.writeHead(403, { "content-type": "text/html" });
      res.end("<html><body>403 Datacenter IP blocked</body></html>");
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/product") {
      res.end(`<!doctype html><html><head><title>Proxy Mug</title></head><body>
        <h1>Proxy Mug</h1><p>$30.00</p>
        <button name="add" onclick="window.location.href='/checkout'">Add to Cart</button>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
      <p>Subtotal: $30.00</p><p>Shipping: $5.00</p><p>Tax: $2.40</p><p>Order Total: $37.40</p>
    </body></html>`);
  });

  await new Promise<void>((r) => merchantServer.listen(0, "127.0.0.1", () => r()));
  const merchantPort = (merchantServer.address() as AddressInfo).port;

  const proxyServer = createServer((clientReq, clientRes) => {
    const authHeader = clientReq.headers["proxy-authorization"];
    if (!authHeader?.startsWith("Basic ")) {
      clientRes.writeHead(407, { "proxy-authenticate": 'Basic realm="trolley-proxy"' });
      clientRes.end("Proxy authentication required");
      return;
    }
    const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
    seenProxyUsers.push(decoded.split(":")[0] ?? "");

    const targetUrl = new URL(clientReq.url ?? "/", `http://127.0.0.1:${merchantPort}`);
    const upstream = httpRequest(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || merchantPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: clientReq.method,
        headers: {
          ...clientReq.headers,
          "x-via-isp-proxy": "1",
        },
      },
      (upRes) => {
        clientRes.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(clientRes);
      },
    );
    upstream.on("error", () => {
      clientRes.writeHead(502);
      clientRes.end("Bad Gateway");
    });
    clientReq.pipe(upstream);
  });

  await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", () => r()));
  const proxyPort = (proxyServer.address() as AddressInfo).port;

  return {
    merchantServer,
    proxyServer,
    merchantUrl: `http://127.0.0.1:${merchantPort}/product`,
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    seenProxyUsers,
  };
}

test("runProxyTierBenchmark proves Direct (403) vs real Playwright ISP HTTP forward proxy with sticky auth & cost metering", async () => {
  const { merchantServer, proxyServer, merchantUrl, proxyUrl, seenProxyUsers } =
    await startMerchantAndForwardProxy();

  try {
    const router = new ProxyRouter({
      isp: {
        server: proxyUrl,
        usernameTemplate: "isp-{country}-{session}",
        password: "pw",
        costPerGbUsd: 0.5,
      },
    });

    const report = await runProxyTierBenchmark({
      proxyRouter: router,
      tiers: ["direct", "isp"],
      allowPrivateNetwork: true,
      targets: [
        {
          id: "local-merchant",
          name: "Local Merchant",
          domain: "127.0.0.1",
          url: merchantUrl,
          platform: "shopify",
          shippingCountry: "US",
          stressTestFocus: "Datacenter 403 vs ISP forward proxy",
        },
      ],
    });

    const directSummary = report.tiers.find((t) => t.tier === "direct");
    const ispSummary = report.tiers.find((t) => t.tier === "isp");
    assert.equal(directSummary?.ipBlocked, 1);
    assert.equal(directSummary?.succeeded, 0);

    assert.equal(ispSummary?.succeeded, 1);
    assert.equal(ispSummary?.reachedCheckout, 1);
    assert.equal(ispSummary?.ipBlocked, 0);
    assert.ok(seenProxyUsers.length > 0, "Forward proxy must receive Playwright traffic");
    assert.ok(seenProxyUsers.every((u) => /^isp-us-q_/.test(u)), `Expected sticky session username, got: ${seenProxyUsers[0]}`);
    // All requests in the same checkout run must share the exact same sticky session username!
    assert.equal(new Set(seenProxyUsers).size, 1);

    const md = formatProxyBenchmarkMarkdown(report);
    assert.ok(md.includes("| direct |"));
    assert.ok(md.includes("| isp |"));
  } finally {
    proxyServer.closeAllConnections();
    proxyServer.close();
    merchantServer.closeAllConnections();
    merchantServer.close();
  }
});
