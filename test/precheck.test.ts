import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRepository, checkUnifiedDiff } from "../scripts/precheck.mjs";

test("zero-cost deterministic precheck script passes on clean repository", () => {
  const out = execFileSync(process.execPath, ["scripts/precheck.mjs"], { encoding: "utf8" });
  assert.match(out, /precheck passed/);
});

test("checkUnifiedDiff rejects untested src edits, anti-cheat escapes, and bloated diffs while allowing clean PRs", () => {
  // 1. Clean PR touching src + test -> PASS
  const cleanDiff = [
    "+++ b/src/guards/builtin.ts",
    "+export const cleanCheck = true;",
    "+++ b/test/guards.test.ts",
    "+assert.equal(true, true);",
  ].join("\n");
  assert.equal(checkUnifiedDiff(cleanDiff).failures.length, 0);

  // 2. Untested src edit -> BLOCK
  const untestedDiff = ["+++ b/src/guards/builtin.ts", "+export const risky = 1;"].join("\n");
  assert.ok(checkUnifiedDiff(untestedDiff).failures.some((f: string) => f.includes("[missing-tests]")));

  // 3. Anti-cheat: test.skip, as any, @ts-ignore -> BLOCK
  const cheatDiff = [
    "+++ b/src/guards/builtin.ts",
    "+const x = foo as any;",
    "+// @ts-ignore",
    "+++ b/test/guards.test.ts",
    "+test.skip('flaky', () => {});",
  ].join("\n");
  const cheatFails = checkUnifiedDiff(cheatDiff).failures;
  assert.ok(cheatFails.some((f: string) => f.includes("[anti-cheat:as-any]")));
  assert.ok(cheatFails.some((f: string) => f.includes("[anti-cheat:ts-ignore]")));
  assert.ok(cheatFails.some((f: string) => f.includes("[anti-cheat:test-skip]")));

  // 4. Bloated diff (>600 added lines) -> BLOCK unless allowLargePr=true
  const bigLines = ["+++ b/src/browser/big.ts", ...Array.from({ length: 610 }, (_, i) => `+const v${i} = ${i};`), "+++ b/test/big.test.ts", "+assert.ok(true);"].join("\n");
  assert.ok(checkUnifiedDiff(bigLines).failures.some((f: string) => f.includes("[diff-bloat]")));
  assert.equal(checkUnifiedDiff(bigLines, { maxAddedLines: 600, maxFiles: 12, allowLargePr: true }).failures.length, 0);
});

test("checkRepository catches unused deps, page.route, wildcard myshopify, and silent catches in payment code", () => {
  const dir = mkdtempSync(join(tmpdir(), "trolley-precheck-"));
  try {
    cpSync("src", join(dir, "src"), { recursive: true });
    cpSync("package.json", join(dir, "package.json"));
    cpSync("README.md", join(dir, "README.md"));

    // Inject 3 real invariant regressions into the temp copy.
    const pkg = JSON.parse(execFileSync(process.execPath, ["-e", `console.log(require('fs').readFileSync(${JSON.stringify(join(dir, "package.json"))},'utf8'))`], { encoding: "utf8" }));
    pkg.dependencies["left-pad-unused"] = "^1.0.0";
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2), "utf8");
    writeFileSync(join(dir, "src", "payment", "bad.ts"), "export async function x(p: Promise<void>) { await p.catch(() => {}); }\n", "utf8");
    writeFileSync(join(dir, "src", "browser", "bad.ts"), "export function y(page: { route: Function }) { page.route('**/*', () => {}); return { quantity: 1 }; }\n", "utf8");

    const res = checkRepository(dir);
    assert.ok(res.failures.some((f: string) => f.includes("[unused-dep]")));
    assert.ok(res.failures.some((f: string) => f.includes("[silent-catch]")));
    assert.ok(res.failures.some((f: string) => f.includes("[playwright-route]")));
    assert.ok(res.failures.some((f: string) => f.includes("[hardcoded-quantity]")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
