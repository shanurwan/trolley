#!/usr/bin/env node
/**
 * Zero-cost deterministic pre-review gate (`npm run precheck`).
 * Catches mechanical issues (unused dependencies, forbidden Playwright patterns,
 * unredacted errors) in <1s for $0 before spending LLM reviewer tokens.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const failures = [];

function walkFiles(dir, exts) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const srcFiles = walkFiles("src", [".ts", ".mts", ".js", ".mjs"]);
const srcContents = srcFiles.map((file) => ({ file, content: readFileSync(file, "utf8") }));
const allSrcText = srcContents.map((f) => f.content).join("\n");

// 1. Every runtime dependency in package.json must actually be imported somewhere in src/.
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const deps = Object.keys(pkg.dependencies ?? {});
for (const dep of deps) {
  const importRe = new RegExp(`from\\s+["']${dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\/|["'])`);
  if (!importRe.test(allSrcText)) {
    failures.push(`[unused-dep] Runtime dependency "${dep}" in package.json is not imported anywhere in src/.`);
  }
}

// 2. Enforce Playwright & security invariants in src/.
for (const { file, content } of srcContents) {
  if (/\bpage\.route\s*\(/.test(content)) {
    failures.push(`[playwright-route] ${file}: use context.route() instead of page.route() so popups/iframes cannot bypass interception.`);
  }

  if (file.includes("browser") && /\bnewContext\s*\(/.test(content) && !content.includes('serviceWorkers: "block"')) {
    failures.push(`[service-worker] ${file}: browser.newContext() must set serviceWorkers: "block" to prevent route bypasses.`);
  }

  if ((file.includes("payment") || file.includes("browser")) && /return\s*\{[\s\S]{0,160}err\.message/.test(content)) {
    if (!content.includes("redactPaymentSecrets")) {
      failures.push(`[unredacted-error] ${file}: returning err.message without redactPaymentSecrets().`);
    }
  }

  if (file.includes("guards") && /endsWith\s*\(\s*["']\.myshopify\.com["']\s*\)/.test(content)) {
    failures.push(`[wildcard-shopify] ${file}: do not trust arbitrary *.myshopify.com domains; verify exact store-owned shopifyDomain.`);
  }
}

// 3. Check README CLI commands exist in src/cli.ts.
const readme = readFileSync("README.md", "utf8");
const cliSrc = readFileSync("src/cli.ts", "utf8");
const cliMatches = [...readme.matchAll(/src\/cli\.ts\s+([a-z-]+)\b/g)];
for (const m of cliMatches) {
  const subcmd = m[1];
  if (!cliSrc.includes(`command === "${subcmd}"`)) {
    failures.push(`[readme-drift] README documents CLI subcommand "${subcmd}" which is not handled in src/cli.ts.`);
  }
}

if (failures.length > 0) {
  console.error(`precheck failed (${failures.length} issue${failures.length === 1 ? "" : "s"}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`precheck passed (${deps.length} runtime deps verified, ${srcFiles.length} src files scanned).`);
