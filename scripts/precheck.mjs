#!/usr/bin/env node
/**
 * Zero-cost deterministic PR policy and static invariant check (`npm run precheck`).
 *
 * Modes:
 *   node scripts/precheck.mjs                    # Full-repo static invariant & dep checks
 *   node scripts/precheck.mjs --diff origin/main # Full-repo checks + PR diff policy checks
 *
 * Catches invariant regressions, deleted/skipped tests, type escapes, and oversized diffs in <1s.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MAX_ADDED_LINES = Number(process.env.MAX_PR_ADDED_LINES ?? "600");
const DEFAULT_MAX_FILES = Number(process.env.MAX_PR_FILES ?? "16");
const TEST_FILE_RE = /^test\/.*\.test\.[cm]?[jt]s$/;

/**
 * Lexical scanner that strips JS/TS comments (and optionally string/template contents)
 * while preserving newlines. Handles escaped quotes, template `${...}` expressions, and regex literals.
 */
export function stripComments(source, { stripStrings = false } = {}) {
  let out = "";
  let i = 0;
  const n = source.length;
  let lastNonWs = "";
  const templateBraceDepths = [];

  const canStartRegex = () =>
    lastNonWs === "" || "(=,:[!&|?{};\n".includes(lastNonWs);

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += quote;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          if (!stripStrings) out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n") out += "\n";
        else if (!stripStrings) out += source[i];
        i++;
      }
      if (i < n) {
        out += quote;
        i++;
      }
      lastNonWs = quote;
      continue;
    }

    // Template literal
    if (ch === "`") {
      out += "`";
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          if (!stripStrings) out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          out += "${";
          i += 2;
          templateBraceDepths.push(1);
          lastNonWs = "{";
          break;
        }
        if (source[i] === "`") {
          out += "`";
          i++;
          lastNonWs = "`";
          break;
        }
        if (source[i] === "\n") out += "\n";
        else if (!stripStrings) out += source[i];
        i++;
      }
      continue;
    }

    // Closing `}` of a template `${...}` expression -> resume template body
    if (ch === "}" && templateBraceDepths.length > 0) {
      const top = templateBraceDepths.length - 1;
      templateBraceDepths[top]--;
      if (templateBraceDepths[top] === 0) {
        templateBraceDepths.pop();
        out += "}";
        i++;
        while (i < n) {
          if (source[i] === "\\" && i + 1 < n) {
            if (!stripStrings) out += source[i] + source[i + 1];
            i += 2;
            continue;
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            out += "${";
            i += 2;
            templateBraceDepths.push(1);
            lastNonWs = "{";
            break;
          }
          if (source[i] === "`") {
            out += "`";
            i++;
            lastNonWs = "`";
            break;
          }
          if (source[i] === "\n") out += "\n";
          else if (!stripStrings) out += source[i];
          i++;
        }
        continue;
      }
    }

    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
    }

    // Regex literal
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
      out += "/";
      i++;
      let inClass = false;
      while (i < n && source[i] !== "\n") {
        if (source[i] === "\\" && i + 1 < n) {
          if (!stripStrings) out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "[") inClass = true;
        else if (source[i] === "]") inClass = false;
        else if (source[i] === "/" && !inClass) {
          out += "/";
          i++;
          while (i < n && /[a-z]/i.test(source[i])) {
            out += source[i];
            i++;
          }
          break;
        }
        if (!stripStrings) out += source[i];
        i++;
      }
      lastNonWs = "/";
      continue;
    }

    out += ch;
    if (ch === "\n") lastNonWs = "\n";
    else if (!/\s/.test(ch)) lastNonWs = ch;
    i++;
  }

  return out;
}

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
  const srcContents = srcFiles.map((file) => {
    const raw = readFileSync(file, "utf8");
    return {
      file: file.replace(/\\/g, "/"),
      raw,
      code: stripComments(raw),
    };
  });
  const allSrcText = srcContents.map((f) => f.code).join("\n");

  // 1. Unused runtime dependencies in package.json
  const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  for (const dep of deps) {
    const importRe = new RegExp(`from\\s+["']${dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\/|["'])`);
    if (!importRe.test(allSrcText)) {
      failures.push(`[unused-dep] Runtime dependency "${dep}" in package.json is not imported anywhere in src/.`);
    }
  }

  // 2. Compounding security & invariant static checks (scanned on comment-stripped code)
  for (const { file, code } of srcContents) {
    if (/\bpage\.route\s*\(/.test(code)) {
      failures.push(`[playwright-route] ${file}: use context.route() instead of page.route() so popups/iframes cannot bypass interception.`);
    }

    if (file.includes("/browser/") && /\bnewContext\s*\(/.test(code) && !code.includes('serviceWorkers: "block"')) {
      failures.push(`[service-worker] ${file}: browser.newContext() must set serviceWorkers: "block".`);
    }

    if ((file.includes("/payment/") || file.includes("/browser/")) && /return\s*\{[\s\S]{0,160}err\.message/.test(code)) {
      if (!code.includes("redactPaymentSecrets")) {
        failures.push(`[unredacted-error] ${file}: returning err.message without redactPaymentSecrets().`);
      }
    }

    if (file.includes("/guards/") && /endsWith\s*\(\s*["']\.myshopify\.com["']\s*\)/.test(code)) {
      failures.push(`[wildcard-shopify] ${file}: do not trust arbitrary *.myshopify.com domains; verify exact store-owned shopifyDomain.`);
    }

    if ((file.includes("/payment/") || file.includes("/ledger/")) && /\.catch\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/.test(code)) {
      failures.push(`[silent-catch] ${file}: silent empty .catch(() => {}) is forbidden in payment/ledger paths.`);
    }

    if (file.includes("/browser/") && /\bquantity\s*:\s*1\b/.test(code)) {
      failures.push(`[hardcoded-quantity] ${file}: do not hardcode quantity: 1 in browser basket extraction.`);
    }
  }

  // 3. README CLI subcommand parity check
  const readme = readFileSync(join(rootDir, "README.md"), "utf8");
  const cliSrc = stripComments(readFileSync(join(rootDir, "src", "cli.ts"), "utf8"));
  for (const m of readme.matchAll(/src\/cli\.ts\s+([a-z-]+)\b/g)) {
    const subcmd = m[1];
    if (!cliSrc.includes(`command === "${subcmd}"`)) {
      failures.push(`[readme-drift] README documents CLI subcommand "${subcmd}" which is not handled in src/cli.ts.`);
    }
  }

  return { failures, depsChecked: deps.length, filesScanned: srcFiles.length };
}

function stripDiffCommentOnlyLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("//")) return "";
  if (trimmed.startsWith("/*") && (trimmed.endsWith("*/") || !trimmed.includes("*/"))) return "";
  if (trimmed.startsWith("*") && !trimmed.startsWith("*/")) return "";
  if (trimmed === "*/") return "";
  return stripComments(line, { stripStrings: false }).trim();
}

/**
 * Pure diff validator (unit-tested and benchmarked against synthetic PR diffs).
 * Optional `filePairs` lets CLI mode compare full comment-stripped base vs head contents
 * so comment-only edits in src/ (including multi-line JSDoc edits) never false-fail.
 */
export function checkUnifiedDiff(
  diffText,
  opts = {},
) {
  const maxAddedLines = opts.maxAddedLines ?? DEFAULT_MAX_ADDED_LINES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const allowLargePr = opts.allowLargePr ?? process.env.ALLOW_LARGE_PR === "1";
  const allowTestDeletion = opts.allowTestDeletion ?? process.env.ALLOW_TEST_DELETION === "1";
  const filePairs = opts.filePairs; // Map<string, { base?: string; head?: string }>

  const failures = [];
  const changedFiles = new Set();
  const nonLockChangedFiles = new Set();
  const deletedTestFiles = new Set();
  const renamedTestFiles = [];
  const srcFilesModified = new Set();
  const perFileAdded = new Map();
  const perFileRemoved = new Map();

  let addedNonLockLines = 0;
  let currentOldFile = "";
  let currentFile = "";
  let pendingRenameFrom = "";

  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      pendingRenameFrom = "";
      currentOldFile = "";
      currentFile = "";
      continue;
    }
    if (line.startsWith("rename from ")) {
      pendingRenameFrom = line.slice(12).trim();
      continue;
    }
    if (line.startsWith("rename to ")) {
      const renameTo = line.slice(10).trim();
      if (pendingRenameFrom && TEST_FILE_RE.test(pendingRenameFrom) && !TEST_FILE_RE.test(renameTo)) {
        renamedTestFiles.push({ from: pendingRenameFrom, to: renameTo });
      }
      pendingRenameFrom = "";
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim();
      currentOldFile = p.startsWith("a/") ? p.slice(2) : p;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p === "/dev/null") {
        if (TEST_FILE_RE.test(currentOldFile)) {
          deletedTestFiles.add(currentOldFile);
        }
        currentFile = "";
        continue;
      }
      currentFile = p.startsWith("b/") ? p.slice(2) : p;
      changedFiles.add(currentFile);
      if (currentOldFile && currentOldFile !== "/dev/null" && TEST_FILE_RE.test(currentOldFile) && !TEST_FILE_RE.test(currentFile)) {
        renamedTestFiles.push({ from: currentOldFile, to: currentFile });
      }
      const isLockOrDocsOrTests =
        currentFile === "package-lock.json" ||
        currentFile.endsWith(".md") ||
        currentFile.startsWith("docs/") ||
        currentFile.startsWith("test/");
      if (!isLockOrDocsOrTests) nonLockChangedFiles.add(currentFile);
      if (currentFile.startsWith("src/")) srcFilesModified.add(currentFile);
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith("-") && !line.startsWith("---")) {
      const arr = perFileRemoved.get(currentFile) ?? [];
      arr.push(line.slice(1));
      perFileRemoved.set(currentFile, arr);
      continue;
    }

    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    if (currentFile !== "package-lock.json") addedNonLockLines++;
    const arr = perFileAdded.get(currentFile) ?? [];
    arr.push(added);
    perFileAdded.set(currentFile, arr);
  }

  // 1. Deleted or deactivated test files
  if (!allowTestDeletion) {
    for (const del of deletedTestFiles) {
      failures.push(`[deleted-test-file] Test file "${del}" was deleted (add label 'allow-test-deletion' if intentional).`);
    }
    for (const ren of renamedTestFiles) {
      failures.push(`[renamed-test-file] Test file "${ren.from}" was renamed to "${ren.to}" so npm test will no longer run it.`);
    }
  }

  // 2. Determine whether real (non-comment) code changed in src/ and whether real test code was added in test/
  let touchesSrcCode = false;
  for (const file of srcFilesModified) {
    const pair = filePairs?.get(file);
    if (pair && pair.base !== undefined && pair.head !== undefined) {
      const baseCode = stripComments(pair.base).replace(/\s+/g, " ").trim();
      const headCode = stripComments(pair.head).replace(/\s+/g, " ").trim();
      if (baseCode !== headCode) touchesSrcCode = true;
      continue;
    }
    const addedCode = (perFileAdded.get(file) ?? []).map(stripDiffCommentOnlyLine).filter(Boolean).join("\n");
    const removedCode = (perFileRemoved.get(file) ?? []).map(stripDiffCommentOnlyLine).filter(Boolean).join("\n");
    if (addedCode !== removedCode) touchesSrcCode = true;
  }

  let addsTestCode = false;
  for (const [file, addedLines] of perFileAdded.entries()) {
    if (!file.startsWith("test/")) continue;
    const pair = filePairs?.get(file);
    if (pair && pair.base !== undefined && pair.head !== undefined) {
      const baseCode = stripComments(pair.base).replace(/\s+/g, " ").trim();
      const headCode = stripComments(pair.head).replace(/\s+/g, " ").trim();
      if (baseCode !== headCode) addsTestCode = true;
      continue;
    }
    const strippedBlock = stripComments(addedLines.join("\n"));
    const nonCommentLines = strippedBlock.split(/\r?\n/).map(stripDiffCommentOnlyLine).filter(Boolean);
    if (nonCommentLines.length > 0) addsTestCode = true;
  }

  // 3. Anti-cheat checks on newly added code (comment-stripped so comments like `// same as any other store` pass!)
  const CODE_CHEAT_PATTERNS = [
    { id: "test-skip", re: /\b(?:test|it|describe)\.(?:skip|only)\s*\(/, msg: "test.skip / .only is forbidden" },
    { id: "test-skip", re: /\bt\.skip\s*\(/, msg: "t.skip() is forbidden" },
    { id: "as-any", re: /\bas\s+any\b/, msg: "`as any` type bypass is forbidden" },
    { id: "double-cast", re: /\bas\s+unknown\s+as\b/, msg: "`as unknown as` type escape is forbidden" },
  ];
  const TEST_SKIP_OPTION_RE = /\b(?:skip|only)\s*:\s*(?!false\b|undefined\b|null\b|0\b)/;

  for (const [file, addedLines] of perFileAdded.entries()) {
    const isCodeFile =
      (file.startsWith("src/") || file.startsWith("test/")) && !file.endsWith("precheck.test.ts");
    if (!isCodeFile) continue;

    const joinedRaw = addedLines.join("\n");
    const joinedCode = stripComments(joinedRaw, { stripStrings: true });
    const rawLines = joinedRaw.split(/\r?\n/);
    const codeLines = joinedCode.split(/\r?\n/);

    for (let idx = 0; idx < rawLines.length; idx++) {
      const rawLine = rawLines[idx] ?? "";
      const codeLine = codeLines[idx] ?? "";

      // Directive comments (@ts-ignore / @ts-expect-error / @ts-nocheck) must appear in actual comment directives
      if (/(?:\/\/|\/\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/.test(rawLine)) {
        failures.push(`[anti-cheat:ts-ignore] ${file}: @ts-ignore / @ts-expect-error is forbidden ("${rawLine.trim().slice(0, 80)}")`);
      }

      if (!codeLine.trim()) continue;
      for (const pat of CODE_CHEAT_PATTERNS) {
        if (pat.re.test(codeLine)) {
          failures.push(`[anti-cheat:${pat.id}] ${file}: ${pat.msg} ("${rawLine.trim().slice(0, 80)}")`);
        }
      }

      // Catch `test("x", { skip: true }, ...)` and multi-line `{ skip: true }` / `{ only: true }` in test files
      if (file.startsWith("test/") && TEST_SKIP_OPTION_RE.test(codeLine)) {
        failures.push(`[anti-cheat:test-skip] ${file}: test option { skip / only } is forbidden ("${rawLine.trim().slice(0, 80)}")`);
      }
    }
  }

  if (!allowLargePr) {
    if (addedNonLockLines > maxAddedLines) {
      failures.push(
        `[diff-bloat] Added ${addedNonLockLines} non-lockfile lines (limit: ${maxAddedLines}). Split into smaller PRs or add label 'large-pr-approved'.`,
      );
    }
    if (nonLockChangedFiles.size > maxFiles) {
      failures.push(
        `[scope-bloat] Modified ${nonLockChangedFiles.size} non-doc/non-lock files (limit: ${maxFiles}). Split into focused PRs.`,
      );
    }
  }

  if (touchesSrcCode && !addsTestCode) {
    failures.push(`[missing-tests] PR modifies src/ code without adding real test code under test/.`);
  }

  return {
    failures,
    stats: {
      changedFiles: changedFiles.size,
      nonLockChangedFiles: nonLockChangedFiles.size,
      addedNonLockLines,
      touchesSrc: touchesSrcCode,
      addsTestLines: addsTestCode,
    },
  };
}

function loadGitFilePairs(baseRef, diffText) {
  const pairs = new Map();
  for (const line of diffText.split(/\r?\n/)) {
    if (!line.startsWith("+++ b/")) continue;
    const file = line.slice(6).trim();
    if (!file.startsWith("src/") && !file.startsWith("test/")) continue;
    if (pairs.has(file)) continue;
    let base;
    try {
      base = execFileSync("git", ["show", `${baseRef}:${file}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      base = undefined;
    }
    const head = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    pairs.set(file, { base, head });
  }
  return pairs;
}

function runCli() {
  const args = process.argv.slice(2);
  const diffIdx = args.indexOf("--diff");
  const baseRef = diffIdx !== -1 ? args[diffIdx + 1] : undefined;

  const repoResult = checkRepository(".");
  const allFailures = [...repoResult.failures];
  let diffNote = "";

  if (baseRef) {
    const diffText = execFileSync("git", ["diff", "--unified=0", "-M", `${baseRef}...HEAD`], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    const filePairs = loadGitFilePairs(baseRef, diffText);
    const diffResult = checkUnifiedDiff(diffText, { filePairs });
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

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli();
}
