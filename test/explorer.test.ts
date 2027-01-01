import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { createAnthropicExplorer, type MinimalMessagesClient } from "../src/agents/sdk-explorer.js";
import type { CompactPageSnapshot } from "../src/browser/ax-snapshot.js";
import { RealWebQuoteEngine } from "../src/browser/quote-engine.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { tenantId } from "../src/types/money.js";

const sampleSnapshot: CompactPageSnapshot = {
  url: "https://store.example/products/mug",
  title: "Mug",
  elements: [
    { index: 1, tag: "button", role: "button", name: "Buy with Shop Pay", selectorHint: "#shop-pay" },
    { index: 2, tag: "button", role: "button", name: "Put in Basket", selectorHint: "#custom-add-btn" },
    { index: 3, tag: "button", role: "button", name: "Disabled Btn", disabled: true, selectorHint: "#disabled" },
  ],
  preTickedCheckboxes: [],
  visiblePriceLines: ["$32.00"],
  allVisibleLines: ["Mug", "$32.00"],
  summaryText: "$32.00",
  productMetadata: { platformHint: "shopify" },
};

test("createAnthropicExplorer resolves elementIndex to vetted selectorHint and computes costUsd", async () => {
  let capturedPrompt = "";
  const fakeClient: MinimalMessagesClient = {
    messages: {
      async create(params) {
        capturedPrompt = String(params.messages[0]?.content ?? "");
        return {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: params.model,
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 1000, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "pick_element",
              input: { tool: "browser_click", elementIndex: 2 },
            },
          ],
        } as unknown as Anthropic.Message;
      },
    },
  };

  const explorer = createAnthropicExplorer({ client: fakeClient, model: "claude-haiku-4-5-20251001" });
  const res = await explorer({ stage: "add_to_cart", snapshot: sampleSnapshot });

  assert.equal(res.action?.tool, "browser_click");
  assert.equal(res.action?.selector, "#custom-add-btn");
  assert.ok((res.costUsd ?? 0) > 0);
  assert.ok(capturedPrompt.includes('[2] button "Put in Basket"'));
});

test("createAnthropicExplorer rejects forbidden payment tools and disabled elements", async () => {
  const forbiddenClient: MinimalMessagesClient = {
    messages: {
      async create(params) {
        return {
          id: "msg_2",
          type: "message",
          role: "assistant",
          model: params.model,
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 500, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [
            {
              type: "tool_use",
              id: "tu_2",
              name: "pick_element",
              input: { tool: "payment_submit", elementIndex: 2 },
            },
          ],
        } as unknown as Anthropic.Message;
      },
    },
  };

  const explorer = createAnthropicExplorer({ client: forbiddenClient });
  await assert.rejects(() => explorer({ stage: "add_to_cart", snapshot: sampleSnapshot }), /Security invariant violation/);
});

test("RealWebQuoteEngine handles delayed AJAX cart drawer and WooCommerce View Cart -> Checkout flow", async () => {
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/woo-product") {
      res.end(`<!doctype html>
      <html>
      <head><title>Bottle</title></head>
      <body>
        <h1>32oz Bottle</h1>
        <p>$16.00</p>
        <button name="add-to-cart" onclick="setTimeout(() => { document.getElementById('notice').style.display='block'; }, 700)">Add</button>
        <div id="notice" style="display:none;"><a class="wc-forward" href="/woo-cart">View cart</a></div>
      </body>
      </html>`);
      return;
    }
    if (req.url === "/woo-cart") {
      res.end(`<!doctype html>
      <html><head><title>Cart</title></head>
      <body><a href="/woo-checkout">Proceed to Checkout</a></body></html>`);
      return;
    }
    if (req.url === "/woo-checkout") {
      res.end(`<!doctype html>
      <html><head><title>Checkout</title></head>
      <body>
        <p>Subtotal: $16.00</p>
        <p>Shipping: $5.00</p>
        <p>Tax: $1.28</p>
        <p>Order Total: $22.28</p>
      </body></html>`);
      return;
    }
    res.end("<html><body>404</body></html>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const engine = new RealWebQuoteEngine({
      ledger: new InMemoryLedgerStore(),
      proxyRouter: new ProxyRouter(),
    });
    const result = await engine.runQuote({
      tenantId: tenantId("test_user"),
      productUrl: `${baseUrl}/woo-product`,
      shippingCountryCode: "US",
      allowPrivateNetwork: true,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.quoteStage, "checkout");
    assert.equal(result.quote.basket.totalCents, 2228);
    assert.equal(result.quote.guardReport.passed, true);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
