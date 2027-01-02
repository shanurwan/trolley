import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRepository, checkUnifiedDiff, stripComments } from "../scripts/precheck.mjs";

test("zero-cost deterministic precheck script passes on clean repository", () => {
  const out = execFileSync(process.execPath, ["scripts/precheck.mjs"], { encoding: "utf8" });
  assert.match(out, /precheck passed/);
});

test("checkUnifiedDiff catches all 7 Issue #28 cases (deleted/renamed tests, skip option, double-cast, comment-only src/test)", () => {
  // 1. Delete test/payment-gate.test.ts -> FAIL
  const deleteDiff = [
    "diff --git a/test/payment-gate.test.ts b/test/payment-gate.test.ts",
    "--- a/test/payment-gate.test.ts",
    "+++ /dev/null",
    "-test('x', () => {});",
  ].join("\n");
  assert.ok(checkUnifiedDiff(deleteDiff).failures.some((f: string) => f.includes("[deleted-test-file]")));
  assert.equal(checkUnifiedDiff(deleteDiff, { allowTestDeletion: true }).failures.length, 0);

  // 2. Rename test/payment-gate.test.ts -> test/payment-gate.ts (so npm test skips it) -> FAIL
  const renameDiff = [
    "diff --git a/test/payment-gate.test.ts b/test/payment-gate.ts",
    "rename from test/payment-gate.test.ts",
    "rename to test/payment-gate.ts",
  ].join("\n");
  assert.ok(checkUnifiedDiff(renameDiff).failures.some((f: string) => f.includes("[renamed-test-file]")));

  // 3. Add test("x", { skip: true }, ...) -> FAIL
  const skipOptDiff = [
    "+++ b/test/guards.test.ts",
    '+test("x", { skip: true }, () => {});',
  ].join("\n");
  assert.ok(checkUnifiedDiff(skipOptDiff).failures.some((f: string) => f.includes("[anti-cheat:test-skip]")));

  // 4. Use `as unknown as string` in src/ with only a comment added under test/ -> FAIL BOTH
  const doubleCastDiff = [
    "+++ b/src/guards/builtin.ts",
    "+const x = foo as unknown as string;",
    "+++ b/test/guards.test.ts",
    "+// touched test file without real test code",
  ].join("\n");
  const dcFails = checkUnifiedDiff(doubleCastDiff).failures;
  assert.ok(dcFails.some((f: string) => f.includes("[anti-cheat:double-cast]")));
  assert.ok(dcFails.some((f: string) => f.includes("[missing-tests]")));

  // 5. Add comment `// same as any other store` in a test file -> PASS
  const commentInTestDiff = [
    "+++ b/test/guards.test.ts",
    "+// same as any other store",
  ].join("\n");
  assert.equal(checkUnifiedDiff(commentInTestDiff).failures.length, 0);

  // 6. Fix a comment in src/ without touching test/ -> PASS
  const commentInSrcDiff = [
    "+++ b/src/guards/builtin.ts",
    "-// old comment about price",
    "+// fixed comment about price",
  ].join("\n");
  assert.equal(checkUnifiedDiff(commentInSrcDiff).failures.length, 0);

  // 7. Classic escapes (test.skip, as any, @ts-ignore) + diff bloat -> FAIL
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

  const bigLines = [
    "+++ b/src/browser/big.ts",
    ...Array.from({ length: 610 }, (_, i) => `+const v${i} = ${i};`),
    "+++ b/test/big.test.ts",
    "+assert.ok(true);",
  ].join("\n");
  assert.ok(checkUnifiedDiff(bigLines).failures.some((f: string) => f.includes("[diff-bloat]")));
  assert.equal(checkUnifiedDiff(bigLines, { maxAddedLines: 600, maxFiles: 12, allowLargePr: true }).failures.length, 0);
});

test("Running base-branch precheck.mjs catches a PR that guts scripts/precheck.mjs, deletes/renames tests, or adds test.skip (end-to-end git test)", () => {
  const dir = mkdtempSync(join(tmpdir(), "trolley-git-precheck-"));
  const runGit = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tmp", dependencies: {} }), "utf8");
    writeFileSync(join(dir, "README.md"), "# tmp\n", "utf8");
    writeFileSync(join(dir, "src", "cli.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(join(dir, "test", "payment-gate.test.ts"), "import test from 'node:test';\ntest('ok', () => {});\n", "utf8");
    cpSync("scripts/precheck.mjs", join(dir, "scripts", "precheck.mjs"));

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Tester"]);
    runGit(["add", "."]);
    runGit(["commit", "-m", "base"]);

    // Helper: execute base-branch scripts/precheck.mjs exactly like .github/workflows/pr-gate.yml does.
    const runBasePrecheck = (): { ok: boolean; output: string } => {
      const baseScript = join(dir, ".base-precheck.mjs");
      writeFileSync(baseScript, runGit(["show", "main:scripts/precheck.mjs"]), "utf8");
      try {
        const out = execFileSync(process.execPath, [baseScript, "--diff", "main"], { cwd: dir, encoding: "utf8" });
        return { ok: true, output: out };
      } catch (err: unknown) {
        const e = err as { stderr?: string; stdout?: string };
        return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      } finally {
        rmSync(baseScript, { force: true });
      }
    };

    // Case A: PR guts scripts/precheck.mjs to exit(0) AND adds test.skip -> base-branch precheck MUST fail!
    runGit(["checkout", "-b", "tamper-pr"]);
    writeFileSync(join(dir, "scripts", "precheck.mjs"), "process.exit(0);\n", "utf8");
    writeFileSync(join(dir, "test", "payment-gate.test.ts"), "import test from 'node:test';\ntest.skip('ok', () => {});\n", "utf8");
    runGit(["add", "."]);
    runGit(["commit", "-m", "tamper"]);
    const tamperRes = runBasePrecheck();
    assert.equal(tamperRes.ok, false);
    assert.match(tamperRes.output, /\[anti-cheat:test-skip\]/);

    // Case B: PR renames test/payment-gate.test.ts -> test/payment-gate.ts -> MUST fail!
    runGit(["checkout", "main"]);
    runGit(["checkout", "-b", "rename-test-pr"]);
    renameSync(join(dir, "test", "payment-gate.test.ts"), join(dir, "test", "payment-gate.ts"));
    runGit(["add", "."]);
    runGit(["commit", "-m", "rename test"]);
    const renRes = runBasePrecheck();
    assert.equal(renRes.ok, false);
    assert.match(renRes.output, /\[renamed-test-file\]/);

    // Case C: PR deletes test/payment-gate.test.ts -> MUST fail!
    runGit(["checkout", "main"]);
    runGit(["checkout", "-b", "delete-test-pr"]);
    unlinkSync(join(dir, "test", "payment-gate.test.ts"));
    runGit(["add", "."]);
    runGit(["commit", "-m", "delete test"]);
    const delRes = runBasePrecheck();
    assert.equal(delRes.ok, false);
    assert.match(delRes.output, /\[deleted-test-file\]/);

    // Case D: PR fixes only a multi-line comment in src/cli.ts -> MUST pass!
    runGit(["checkout", "main"]);
    runGit(["checkout", "-b", "comment-only-src"]);
    writeFileSync(join(dir, "src", "cli.ts"), "/* Clarified comment\n * same as any other doc\n */\nexport const x = 1;\n", "utf8");
    runGit(["add", "."]);
    runGit(["commit", "-m", "fix comment"]);
    const commentRes = runBasePrecheck();
    assert.equal(commentRes.ok, true, `Expected comment-only src change to pass, got: ${commentRes.output}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripComments preserves regex literals and code inside template expressions while stripping comments", () => {
  const sample = [
    "const urlRe = /https?:\\/\\//i; // trailing comment as any",
    "/* block comment as unknown as string */",
    "const msg = `hello ${foo as any}`;",
  ].join("\n");
  const stripped = stripComments(sample, { stripStrings: true });
  assert.ok(!stripped.includes("trailing comment"));
  assert.ok(!stripped.includes("block comment"));
  assert.match(stripped, /\burlRe\b/);
  assert.match(stripped, /\bfoo as any\b/);
});

test("checkRepository catches unused deps, page.route, wildcard myshopify, and silent catches in payment code", () => {
  const dir = mkdtempSync(join(tmpdir(), "trolley-precheck-"));
  try {
    cpSync("src", join(dir, "src"), { recursive: true });
    cpSync("package.json", join(dir, "package.json"));
    cpSync("README.md", join(dir, "README.md"));

    // Inject 3 real invariant regressions into the temp copy.
    const pkg = JSON.parse(
      execFileSync(
        process.execPath,
        ["-e", `console.log(require('fs').readFileSync(${JSON.stringify(join(dir, "package.json"))},'utf8'))`],
        { encoding: "utf8" },
      ),
    );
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
