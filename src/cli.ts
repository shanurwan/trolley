#!/usr/bin/env node
import { runGuards } from "./guards/runner.js";
import { createTrolleyMcpServer } from "./mcp/server.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BasketSnapshotSchema } from "./types/checkout.js";
import { cents, dollarsToCents, watchId } from "./types/money.js";
import { evaluatePriceObservation } from "./watchers/price-watcher.js";

const [, , command, ...rest] = process.argv;

async function main() {
  if (!command || command === "--help" || command === "-h") {
    console.log(`trolley — open-source personal shopping agent

Commands:
  trolley guards --demo   Run built-in checkout guards on a sneaky subscription + fee trap
  trolley watch  --demo   Compare a fake "20% off + shipping jump" promo vs a real landed drop
  trolley mcp             Start Trolley MCP server over stdio`);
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
