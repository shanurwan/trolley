import { RealWebQuoteEngine, type QuoteRunResult } from "../browser/quote-engine.js";
import type { BenchmarkStoreTarget } from "../browser/stores.js";
import { InMemoryLedgerStore } from "../ledger/memory.js";
import { tenantId } from "../types/money.js";
import type { ProxyRouter, ProxyTier } from "./router.js";

export interface ProxyTierRunRow {
  readonly storeId: string;
  readonly domain: string;
  readonly tier: ProxyTier;
  readonly ok: boolean;
  readonly quoteStage?: string;
  readonly failureCode?: string;
  readonly durationMs: number;
  readonly kbTransferred: number;
  readonly proxyCostUsd: number;
}

export interface ProxyTierSummary {
  readonly tier: ProxyTier;
  readonly totalRuns: number;
  readonly succeeded: number;
  readonly reachedCheckout: number;
  readonly ipBlocked: number;
  readonly challengeRequired: number;
  readonly p50DurationMs: number;
  readonly p95DurationMs: number;
  readonly avgKbPerRun: number;
  readonly avgProxyCostUsd: number;
}

export interface ProxyBenchmarkReport {
  readonly runAt: string;
  readonly tiers: readonly ProxyTierSummary[];
  readonly rows: readonly ProxyTierRunRow[];
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export async function runProxyTierBenchmark(params: {
  proxyRouter: ProxyRouter;
  targets: readonly BenchmarkStoreTarget[];
  tiers: readonly ProxyTier[];
  allowPrivateNetwork?: boolean;
}): Promise<ProxyBenchmarkReport> {
  const engine = new RealWebQuoteEngine({
    ledger: new InMemoryLedgerStore(),
    proxyRouter: params.proxyRouter,
  });

  const rows: ProxyTierRunRow[] = [];
  const available = new Set(params.proxyRouter.availableTiers());

  for (const tier of params.tiers) {
    if (!available.has(tier)) continue;
    for (const target of params.targets) {
      const res: QuoteRunResult = await engine.runQuote({
        tenantId: tenantId("proxy_bench"),
        productUrl: target.url,
        shippingCountryCode: target.shippingCountry,
        proxyTier: tier,
        allowPrivateNetwork: params.allowPrivateNetwork ?? false,
      });

      const kb = Math.round((res.telemetry.proxyBytesIn + res.telemetry.proxyBytesOut) / 1024);
      rows.push({
        storeId: target.id,
        domain: target.domain,
        tier,
        ok: res.ok,
        ...(res.ok ? { quoteStage: res.quoteStage } : { failureCode: res.failureCode }),
        durationMs: res.telemetry.durationMs as number,
        kbTransferred: kb,
        proxyCostUsd: res.telemetry.proxyCostUsd,
      });
    }
  }

  const tiers: ProxyTierSummary[] = [];
  for (const tier of params.tiers) {
    const tRows = rows.filter((r) => r.tier === tier);
    if (tRows.length === 0) continue;
    const durations = tRows.map((r) => r.durationMs);
    const totalKb = tRows.reduce((s, r) => s + r.kbTransferred, 0);
    const totalCost = tRows.reduce((s, r) => s + r.proxyCostUsd, 0);

    tiers.push({
      tier,
      totalRuns: tRows.length,
      succeeded: tRows.filter((r) => r.ok).length,
      reachedCheckout: tRows.filter((r) => r.quoteStage === "checkout").length,
      ipBlocked: tRows.filter((r) => r.failureCode === "ip_blocked").length,
      challengeRequired: tRows.filter((r) => r.failureCode === "challenge_required").length,
      p50DurationMs: Math.round(percentile(durations, 50)),
      p95DurationMs: Math.round(percentile(durations, 95)),
      avgKbPerRun: Math.round(totalKb / tRows.length),
      avgProxyCostUsd: Number((totalCost / tRows.length).toFixed(6)),
    });
  }

  return {
    runAt: new Date().toISOString(),
    tiers,
    rows,
  };
}

export function formatProxyBenchmarkMarkdown(report: ProxyBenchmarkReport): string {
  const header = [
    "| Tier | Runs | Quote OK | Reached Checkout | IP Blocked | Challenge | p50 ms | p95 ms | Avg KB | Avg Proxy $ |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  const body = report.tiers.map(
    (t) =>
      `| ${t.tier} | ${t.totalRuns} | ${t.succeeded} | ${t.reachedCheckout} | ${t.ipBlocked} | ${t.challengeRequired} | ${t.p50DurationMs} | ${t.p95DurationMs} | ${t.avgKbPerRun} | $${t.avgProxyCostUsd.toFixed(5)} |`,
  );
  return [...header, ...body].join("\n");
}
