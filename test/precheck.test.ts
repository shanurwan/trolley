import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("zero-cost deterministic precheck script passes on clean repository", () => {
  const out = execFileSync(process.execPath, ["scripts/precheck.mjs"], { encoding: "utf8" });
  assert.match(out, /precheck passed/);
});
