#!/usr/bin/env node
/**
 * Zero-cost deterministic PR policy and static invariant check (`npm run precheck`).
 *
 * Modes:
 *   node scripts/precheck.mjs                    # Full-repo static invariant & dep checks
 *   node scripts/precheck.mjs --diff origin/main # Full-repo checks + PR diff policy checks
 *
 * Catches invariant regressions, missing tests, and oversized diffs in <1s before human review.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_MAX_ADDED_LINES = Number(process.env.MAX_PR_ADDED_LINES ?? "600");
const DEFAULT_MAX_FILES = Number(process.env.MAX_PR_FILES ?? "16");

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

export function checkRepository(rootDir = ".") {
  const failures = [];
  const srcFiles = walkFiles(join(rootDir, "src"), [".ts", ".mts", ".js", ".mjs"]);
  const srcContents = srcFiles.map((file) => ({
    file: file.replace(/\\/g, "/"),
    content: readFileSync(file, "utf8"),
  }));
  const allSrcText = srcContents.map((f) => f.content).join("\n");

  // 1. Unused runtime dependencies in package.json
  const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  for (const dep of deps) {
    const importRe = new RegExp(`from\\s+["']${dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\/|["'])`);
    if (!importRe.test(allSrcText)) {
      failures.push(`[unused-dep] Runtime dependency "${dep}" in package.json is not imported anywhere in src/.`);
    }
  }

  // 2. Compounding security & invariant static checks
  for (const { file, content } of srcContents) {
    if (/\bpage\.route\s*\(/.test(content)) {
      failures.push(`[playwright-route] ${file}: use context.route() instead of page.route() so popups/iframes cannot bypass interception.`);
    }

    if (file.includes("/browser/") && /\bnewContext\s*\(/.test(content) && !content.includes('serviceWorkers: "block"')) {
      failures.push(`[service-worker] ${file}: browser.newContext() must set serviceWorkers: "block".`);
    }

    if ((file.includes("/payment/") || file.includes("/browser/")) && /return\s*\{[\s\S]{0,160}err\.message/.test(content)) {
      if (!content.includes("redactPaymentSecrets")) {
        failures.push(`[unredacted-error] ${file}: returning err.message without redactPaymentSecrets().`);
      }
    }

    if (file.includes("/guards/") && /endsWith\s*\(\s*["']\.myshopify\.com["']\s*\)/.test(content)) {
      failures.push(`[wildcard-shopify] ${file}: do not trust arbitrary *.myshopify.com domains; verify exact store-owned shopifyDomain.`);
    }

    if ((file.includes("/payment/") || file.includes("/ledger/")) && /\.catch\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/.test(content)) {
      failures.push(`[silent-catch] ${file}: silent empty .catch(() => {}) is forbidden in payment/ledger paths.`);
    }

    if (file.includes("/browser/") && /\bquantity\s*:\s*1\b/.test(content)) {
      failures.push(`[hardcoded-quantity] ${file}: do not hardcode quantity: 1 in browser basket extraction.`);
    }
  }

  // 3. README CLI subcommand parity check
  const readme = readFileSync(join(rootDir, "README.md"), "utf8");
  const cliSrc = readFileSync(join(rootDir, "src", "cli.ts"), "utf8");
  for (const m of readme.matchAll(/src\/cli\.ts\s+([a-z-]+)\b/g)) {
    const subcmd = m[1];
    if (!cliSrc.includes(`command === "${subcmd}"`)) {
      failures.push(`[readme-drift] README documents CLI subcommand "${subcmd}" which is not handled in src/cli.ts.`);
    }
  }

  return { failures, depsChecked: deps.length, filesScanned: srcFiles.length };
}

/**
 * Pure diff validator (unit-tested and benchmarked against synthetic PR diffs).
 */
export function checkUnifiedDiff(
  diffText,
  opts = {
    maxAddedLines: DEFAULT_MAX_ADDED_LINES,
    maxFiles: DEFAULT_MAX_FILES,
    allowLargePr: process.env.ALLOW_LARGE_PR === "1",
  },
) {
  const failures = [];
  const changedFiles = new Set();
  const nonLockChangedFiles = new Set();
  let addedNonLockLines = 0;
  let touchesSrc = false;
  let addsTestLines = false;

  let currentFile = "";
  const lines = diffText.split(/\r?\n/);

  const CHEAT_PATTERNS = [
    { id: "test-skip", re: /\b(test|it|describe)\.(skip|only)\s*\(/, msg: "test.skip / .only is forbidden" },
    { id: "ts-ignore", re: /@ts-(ignore|expect-error|nocheck)\b/, msg: "@ts-ignore / @ts-expect-error is forbidden" },
    { id: "as-any", re: /\bas\s+any\b/, msg: "`as any` type bypass is forbidden" },
  ];

  for (const line of lines) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      changedFiles.add(currentFile);
      const isLockOrDocsOrTests =
        currentFile === "package-lock.json" ||
        currentFile.endsWith(".md") ||
        currentFile.startsWith("docs/") ||
        currentFile.startsWith("test/");
      if (!isLockOrDocsOrTests) nonLockChangedFiles.add(currentFile);
      if (currentFile.startsWith("src/")) touchesSrc = true;
      continue;
    }

    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);

    const isLock = currentFile === "package-lock.json";
    if (!isLock) addedNonLockLines++;
    if (currentFile.startsWith("test/") && added.trim().length > 0) addsTestLines = true;

    // Anti-cheat scan on newly added lines in src/ and test/ (skip precheck itself and its own tests).
    const isCodeFile =
      (currentFile.startsWith("src/") || currentFile.startsWith("test/")) &&
      !currentFile.endsWith("precheck.test.ts");
    if (isCodeFile) {
      for (const pat of CHEAT_PATTERNS) {
        if (pat.re.test(added)) {
          failures.push(`[anti-cheat:${pat.id}] ${currentFile}: ${pat.msg} ("${added.trim().slice(0, 80)}")`);
        }
      }
    }
  }

  if (!opts.allowLargePr) {
    if (addedNonLockLines > opts.maxAddedLines) {
      failures.push(
        `[diff-bloat] Added ${addedNonLockLines} non-lockfile lines (limit: ${opts.maxAddedLines}). Split into smaller PRs or add label 'large-pr-approved'.`,
      );
    }
    if (nonLockChangedFiles.size > opts.maxFiles) {
      failures.push(
        `[scope-bloat] Modified ${nonLockChangedFiles.size} non-doc/non-lock files (limit: ${opts.maxFiles}). Split into focused PRs.`,
      );
    }
  }

  if (touchesSrc && !addsTestLines) {
    failures.push(`[missing-tests] PR modifies src/ without adding any test lines under test/.`);
  }

  return {
    failures,
    stats: {
      changedFiles: changedFiles.size,
      nonLockChangedFiles: nonLockChangedFiles.size,
      addedNonLockLines,
      touchesSrc,
      addsTestLines,
    },
  };
}

function runCli() {
  const args = process.argv.slice(2);
  const diffIdx = args.indexOf("--diff");
  const baseRef = diffIdx !== -1 ? args[diffIdx + 1] : undefined;

  const repoResult = checkRepository(".");
  const allFailures = [...repoResult.failures];
  let diffNote = "";

  if (baseRef) {
    const diffText = execFileSync("git", ["diff", "--unified=0", `${baseRef}...HEAD`], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    const diffResult = checkUnifiedDiff(diffText);
    allFailures.push(...diffResult.failures);
    diffNote = `, diff +${diffResult.stats.addedNonLockLines} lines across ${diffResult.stats.nonLockChangedFiles} code files`;
  }

  if (allFailures.length > 0) {
    console.error(`precheck failed (${allFailures.length} issue${allFailures.length === 1 ? "" : "s"}):`);
    for (const f of allFailures) console.error(`  - ${f}`);
    process.exit(1);
  }

  console.log(
    `precheck passed (${repoResult.depsChecked} runtime deps verified, ${repoResult.filesScanned} src files scanned${diffNote}).`,
  );
}

const isEntrypoint = process.argv[1] && process.argv[1].endsWith("precheck.mjs");
if (isEntrypoint) {
  runCli();
}
