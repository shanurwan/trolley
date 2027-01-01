import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { RealWebQuoteEngine } from "../browser/quote-engine.js";
import { runGuards } from "../guards/runner.js";
import { InMemoryLedgerStore } from "../ledger/memory.js";
import { proxyPoolFromEnv, ProxyRouter } from "../proxy/router.js";
import { BasketSnapshotSchema } from "../types/checkout.js";
import { cents, dollarsToCents, purchaseId, quoteId, tenantId, watchId } from "../types/money.js";
import { evaluatePriceObservation } from "../watchers/price-watcher.js";

const MAX_CONCURRENT_QUOTES = 2;

export function createTrolleyMcpServer() {
  const ledger = new InMemoryLedgerStore();
  const proxyRouter = new ProxyRouter(proxyPoolFromEnv());
  const quoteEngine = new RealWebQuoteEngine({ ledger, proxyRouter });
  let activeQuotes = 0;

  const server = new McpServer({
    name: "trolley",
    version: "0.1.0",
  });

  server.tool(
    "trolley_quote",
    "Open a real public product URL in Playwright (strictly quote-only, never pays, private/loopback URLs blocked), dismiss popups, read landed checkout breakdown, and run all deterministic safety guards.",
    {
      productUrl: z.string().url(),
      shippingCountryCode: z.string().length(2).default("US"),
      purchaseId: z.string().min(1).optional(),
      variantHint: z.string().optional(),
      maxTotalDollars: z.number().positive().optional(),
      proxyTier: z.enum(["direct", "isp", "residential"]).optional(),
    },
    async (args) => {
      if (activeQuotes >= MAX_CONCURRENT_QUOTES) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, reason: `Concurrency limit reached (max ${MAX_CONCURRENT_QUOTES} active quotes).` },
                null,
                2,
              ),
            },
          ],
        };
      }

      activeQuotes++;
      try {
        const result = await quoteEngine.runQuote({
          tenantId: tenantId("mcp_local"),
          productUrl: args.productUrl,
          shippingCountryCode: args.shippingCountryCode,
          allowPrivateNetwork: false,
          ...(args.purchaseId ? { purchaseId: purchaseId(args.purchaseId) } : {}),
          ...(args.variantHint ? { variantHint: args.variantHint } : {}),
          ...(args.maxTotalDollars !== undefined ? { maxTotalCents: dollarsToCents(args.maxTotalDollars) } : {}),
          ...(args.proxyTier ? { proxyTier: args.proxyTier } : {}),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } finally {
        activeQuotes--;
      }
    },
  );

  server.tool(
    "trolley_check_guards",
    "Run Trolley's deterministic checkout guards (price cap, hidden subscriptions, scam/domain trust) against a basket snapshot.",
    {
      basket: BasketSnapshotSchema,
      maxTotalCents: z.number().int().nonnegative().optional(),
      expectedMerchantDomain: z.string().optional(),
      allowRecurring: z.boolean().optional(),
    },
    async (args) => {
      const report = runGuards({
        basket: args.basket,
        ...(args.maxTotalCents !== undefined ? { maxTotalCents: cents(args.maxTotalCents) } : {}),
        ...(args.expectedMerchantDomain !== undefined
          ? { expectedMerchantDomain: args.expectedMerchantDomain }
          : {}),
        ...(args.allowRecurring !== undefined ? { allowRecurring: args.allowRecurring } : {}),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
      };
    },
  );

  server.tool(
    "trolley_watch_evaluate",
    "Evaluate whether a product observation is a true landed-price drop or a fake discount with inflated shipping.",
    {
      productUrl: z.string().url(),
      currency: z.string().length(3),
      baselineLandedCents: z.number().int().nonnegative(),
      baselineShippingCents: z.number().int().nonnegative(),
      targetLandedCents: z.number().int().positive(),
      subtotalCents: z.number().int().nonnegative(),
      shippingCents: z.number().int().nonnegative(),
      taxCents: z.number().int().nonnegative(),
      discountCents: z.number().int().nonnegative(),
    },
    async (args) => {
      const verdict = evaluatePriceObservation(
        {
          id: watchId("watch_mcp"),
          productUrl: args.productUrl,
          currency: args.currency,
          baselineLandedCents: cents(args.baselineLandedCents),
          baselineShippingCents: cents(args.baselineShippingCents),
          targetLandedCents: cents(args.targetLandedCents),
        },
        {
          observedAt: new Date(),
          currency: args.currency,
          subtotalCents: cents(args.subtotalCents),
          shippingCents: cents(args.shippingCents),
          taxCents: cents(args.taxCents),
          discountCents: cents(args.discountCents),
        },
      );
      return {
        content: [{ type: "text", text: JSON.stringify(verdict, null, 2) }],
      };
    },
  );

  server.tool(
    "trolley_order_status",
    "Read payment attempts recorded in the ledger for a quoteId. Never triggers a payment.",
    {
      quoteId: z.string().min(1),
    },
    async (args) => {
      const attempts = await ledger.listPaymentAttempts(quoteId(args.quoteId));
      return {
        content: [{ type: "text", text: JSON.stringify({ quoteId: args.quoteId, attempts }, null, 2) }],
      };
    },
  );

  return server;
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const server = createTrolleyMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
