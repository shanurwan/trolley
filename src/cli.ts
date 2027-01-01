#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RealWebQuoteEngine } from "./browser/quote-engine.js";
import { FileRecipeCache } from "./browser/recipe-cache.js";
import { BENCHMARK_STORES } from "./browser/stores.js";
import { runGuards } from "./guards/runner.js";
import { InMemoryLedgerStore } from "./ledger/memory.js";
import { createTrolleyMcpServer } from "./mcp/server.js";
import { proxyPoolFromEnv, ProxyRouter, type ProxyTier } from "./proxy/router.js";
import { BasketSnapshotSchema } from "./types/checkout.js";
import { cents, dollarsToCents, formatCents, tenantId, watchId } from "./types/money.js";
import { evaluatePriceObservation } from "./watchers/price-watcher.js";

const [, , command, ...rest] = process.argv;

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

async function main() {
  if (!command || command === "--help" || command === "-h") {
    console.log(`trolley — open-source personal shopping agent

Commands:
  trolley quote <url> [--country US] [--max 100] [--variant "..."] [--tier direct|isp|residential]
                          Navigate a real store (strictly quote-only), run guards, and print landed total
  trolley gym [--live] [--tier direct|isp|residential]
                          Run the 5-store worldwide quote benchmark corpus (quote-only)
  trolley guards --demo   Run built-in checkout guards on a sneaky subscription + fee trap
  trolley watch  --demo   Compare a fake "20% off + shipping jump" promo vs a real landed drop
  trolley mcp             Start Trolley MCP server over stdio`);
    return;
  }

  if (command === "quote") {
    const url = rest.find((a) => !a.startsWith("--"));
    if (!url) {
      console.error("Usage: trolley quote <productUrl> [--country US] [--max 100]");
      process.exitCode = 1;
      return;
    }

    const country = readFlag(rest, "--country") ?? "US";
    const maxRaw = readFlag(rest, "--max");
    const variantHint = readFlag(rest, "--variant");
    const tier = readFlag(rest, "--tier") as ProxyTier | undefined;

    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
    const recipes = new FileRecipeCache(".trolley/recipes.json");
    const engine = new RealWebQuoteEngine({ ledger, proxyRouter, recipes });

    const result = await engine.runQuote({
      tenantId: tenantId("cli_user"),
      productUrl: url,
      shippingCountryCode: country,
      ...(variantHint ? { variantHint } : {}),
      ...(maxRaw ? { maxTotalCents: dollarsToCents(Number(maxRaw)) } : {}),
      ...(tier ? { proxyTier: tier } : {}),
    });

    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === "gym") {
    if (!rest.includes("--live")) {
      console.log(
        JSON.stringify(
          {
            note: "Pass --live to execute real Playwright quote-only runs across the 5-store corpus.",
            stores: BENCHMARK_STORES,
          },
          null,
          2,
        ),
      );
      return;
    }

    const tier = readFlag(rest, "--tier") as ProxyTier | undefined;
    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
    const recipes = new FileRecipeCache(".trolley/recipes.json");
    const engine = new RealWebQuoteEngine({ ledger, proxyRouter, recipes });

    const rows = [];
    for (const store of BENCHMARK_STORES) {
      const res = await engine.runQuote({
        tenantId: tenantId("gym"),
        productUrl: store.url,
        shippingCountryCode: store.shippingCountry,
        ...(tier ? { proxyTier: tier } : {}),
      });

      rows.push({
        store: store.id,
        domain: store.domain,
        platform: store.platform,
        ok: res.ok,
        ...(res.ok
          ? {
              quoteStage: res.quoteStage,
              total: formatCents(res.quote.basket.totalCents, res.quote.basket.currency),
              guardsPassed: res.quote.guardReport.passed,
              guardBlocks: res.quote.guardReport.blockedBy.map((b) => b.guardId),
            }
          : {
              failureCode: res.failureCode,
              reason: res.reason,
            }),
        obstaclesHandled: res.obstaclesHandled,
        blockedPaymentRequests: res.blockedPaymentRequests,
        durationMs: res.telemetry.durationMs,
        proxyTier: res.telemetry.proxyTier,
        kbTransferred: Math.round((res.telemetry.proxyBytesIn + res.telemetry.proxyBytesOut) / 1024),
        proxyCostUsd: res.telemetry.proxyCostUsd,
      });
    }

    console.log(JSON.stringify({ runAt: new Date().toISOString(), results: rows }, null, 2));
    return;
  }

  if (command === "guards" && rest.includes("--demo")) {
    const sneakyBasket = BasketSnapshotSchema.parse({
      merchantDomain: "roast-goods.example",
      checkoutUrl: "https://roast-goods.example/checkout",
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
      checkoutSummaryText: "Hand Coffee Grinder — delivered every 30 days. Total $54.00",
      preTickedCheckboxes: ["VIP Route Protection ($4.95)"],
    });

    const report = runGuards({
      basket: sneakyBasket,
      maxTotalCents: dollarsToCents(54),
      expectedMerchantDomain: "roast-goods.example",
      allowRecurring: false,
    });

    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === "watch" && rest.includes("--demo")) {
    const rule = {
      id: watchId("demo_grinder"),
      productUrl: "https://roast-goods.example/products/hand-grinder",
      currency: "USD",
      baselineLandedCents: cents(5400),
      baselineShippingCents: cents(500),
      targetLandedCents: cents(4800),
    };

    const fakePromo = evaluatePriceObservation(rule, {
      observedAt: new Date(),
      currency: "USD",
      subtotalCents: cents(4900),
      discountCents: cents(980),
      shippingCents: cents(1600),
      taxCents: cents(0),
    });

    const realDrop = evaluatePriceObservation(rule, {
      observedAt: new Date(),
      currency: "USD",
      subtotalCents: cents(4200),
      discountCents: cents(0),
      shippingCents: cents(500),
      taxCents: cents(0),
    });

    console.log(JSON.stringify({ fakePromo, realDrop }, null, 2));
    return;
  }

  if (command === "mcp") {
    const server = createTrolleyMcpServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  console.error(`Unknown command: ${command}. Run 'trolley --help'.`);
  process.exitCode = 1;
}

await main();
