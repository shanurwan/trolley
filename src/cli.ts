#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createAnthropicExplorer } from "./agents/sdk-explorer.js";
import { RealWebQuoteEngine } from "./browser/quote-engine.js";
import { FileRecipeCache } from "./browser/recipe-cache.js";
import { BENCHMARK_STORES } from "./browser/stores.js";
import { runGuards } from "./guards/runner.js";
import { InMemoryLedgerStore } from "./ledger/memory.js";
import { createTrolleyMcpServer } from "./mcp/server.js";
import { formatProxyBenchmarkMarkdown, runProxyTierBenchmark } from "./proxy/benchmark.js";
import { proxyPoolFromEnv, ProxyRouter, type ProxyTier } from "./proxy/router.js";
import { BasketSnapshotSchema } from "./types/checkout.js";
import { cents, dollarsToCents, formatCents, purchaseId, tenantId, watchId } from "./types/money.js";
import { evaluatePriceObservation } from "./watchers/price-watcher.js";

const [, , command, ...rest] = process.argv;
const VALID_TIERS = new Set<ProxyTier>(["direct", "isp", "residential"]);
const VALUE_FLAGS = new Set(["--country", "--max", "--variant", "--tier", "--tiers", "--purchase-id"]);

function parseArgs(args: readonly string[]): {
  positional: string[];
  flags: Map<string, string | true>;
} {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.has(arg)) {
        const val = args[i + 1];
        if (!val || val.startsWith("--")) {
          throw new Error(`Flag ${arg} requires a value.`);
        }
        flags.set(arg, val);
        i++;
      } else {
        flags.set(arg, true);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parseTier(raw: string | true | undefined): ProxyTier | undefined {
  if (raw === undefined || raw === true) return undefined;
  if (!VALID_TIERS.has(raw as ProxyTier)) {
    throw new Error(`Invalid --tier '${raw}'. Expected one of: direct, isp, residential.`);
  }
  return raw as ProxyTier;
}

async function main() {
  if (!command || command === "--help" || command === "-h") {
    console.log(`trolley — open-source personal shopping agent

Commands:
  trolley quote <url> [--country US] [--max 100] [--variant "..."] [--purchase-id "..."] [--tier direct|isp|residential]
                          Navigate a real store (strictly quote-only), run guards, and print landed total
  trolley gym [--live] [--tier direct|isp|residential]
                          Run the 5-store worldwide quote benchmark corpus (quote-only)
  trolley bench-proxy [--tiers direct,isp,residential] [--live]
                          Compare Direct vs ISP vs Residential proxy tiers across the 5-store corpus
  trolley guards --demo   Run built-in checkout guards on a sneaky subscription + fee trap
  trolley watch  --demo   Compare a fake "20% off + shipping jump" promo vs a real landed drop
  trolley mcp             Start Trolley MCP server over stdio`);
    return;
  }

  const { positional, flags } = parseArgs(rest);

  if (command === "quote") {
    const url = positional[0];
    if (!url) {
      console.error("Usage: trolley quote <productUrl> [--country US] [--max 100]");
      process.exitCode = 1;
      return;
    }

    const country = typeof flags.get("--country") === "string" ? (flags.get("--country") as string) : "US";
    const maxRaw = flags.get("--max");
    let maxTotalCents;
    if (typeof maxRaw === "string") {
      const parsed = Number(maxRaw);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max '${maxRaw}'. Expected a positive number in dollars.`);
      }
      maxTotalCents = dollarsToCents(parsed);
    }
    const variantHint = typeof flags.get("--variant") === "string" ? (flags.get("--variant") as string) : undefined;
    const rawPurchaseId =
      typeof flags.get("--purchase-id") === "string" ? (flags.get("--purchase-id") as string) : undefined;
    const tier = parseTier(flags.get("--tier"));

    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
    const recipes = new FileRecipeCache(".trolley/recipes.json");
    const explorer = process.env.ANTHROPIC_API_KEY ? createAnthropicExplorer() : undefined;
    const engine = new RealWebQuoteEngine({
      ledger,
      proxyRouter,
      recipes,
      ...(explorer ? { explorer } : {}),
    });

    const result = await engine.runQuote({
      tenantId: tenantId("cli_user"),
      productUrl: url,
      shippingCountryCode: country,
      allowPrivateNetwork: flags.has("--allow-local"),
      ...(rawPurchaseId ? { purchaseId: purchaseId(rawPurchaseId) } : {}),
      ...(variantHint ? { variantHint } : {}),
      ...(maxTotalCents !== undefined ? { maxTotalCents } : {}),
      ...(tier ? { proxyTier: tier } : {}),
    });

    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === "gym") {
    if (!flags.has("--live")) {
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

    const tier = parseTier(flags.get("--tier"));
    const ledger = new InMemoryLedgerStore();
    const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
    const recipes = new FileRecipeCache(".trolley/recipes.json");
    const explorer = process.env.ANTHROPIC_API_KEY ? createAnthropicExplorer() : undefined;
    const engine = new RealWebQuoteEngine({
      ledger,
      proxyRouter,
      recipes,
      ...(explorer ? { explorer } : {}),
    });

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

  if (command === "bench-proxy") {
    const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
    const tiersRaw = flags.get("--tiers");
    const requestedTiers: ProxyTier[] =
      typeof tiersRaw === "string"
        ? tiersRaw.split(",").map((s) => {
            const t = parseTier(s.trim());
            if (!t) throw new Error(`Invalid tier: ${s}`);
            return t;
          })
        : [...proxyRouter.availableTiers()];

    if (!flags.has("--live")) {
      console.log(
        JSON.stringify(
          {
            note: "Pass --live to run Direct/ISP/Residential benchmarks across the 5-store corpus.",
            configuredTiers: proxyRouter.availableTiers(),
            requestedTiers,
            stores: BENCHMARK_STORES.map((s) => s.domain),
          },
          null,
          2,
        ),
      );
      return;
    }

    const report = await runProxyTierBenchmark({
      proxyRouter,
      targets: BENCHMARK_STORES,
      tiers: requestedTiers,
    });
    console.log(formatProxyBenchmarkMarkdown(report));
    console.log("\n" + JSON.stringify(report, null, 2));
    return;
  }

  if (command === "guards" && flags.has("--demo")) {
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

  if (command === "watch" && flags.has("--demo")) {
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

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
