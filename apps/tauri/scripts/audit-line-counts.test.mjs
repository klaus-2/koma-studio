import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const AUDIT_SCRIPT = resolve(SCRIPT_DIR, "audit-line-counts.mjs");
const BASELINE_PATH = resolve(SCRIPT_DIR, "line-count-baseline.json");

test("audit-line-counts passes with --enforce-component-limit", () => {
  const res = spawnSync(process.execPath, [AUDIT_SCRIPT, "--enforce-component-limit"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
});

test("audit-line-counts --json reports zero violations", () => {
  const res = spawnSync(process.execPath, [AUDIT_SCRIPT, "--enforce-component-limit", "--json"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}:\n${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.equal(report.violations.hard.length, 0);
  assert.equal(report.violations.regressed.length, 0);
  assert.equal(report.violations.component.length, 0);
  assert.equal(report.violations.componentRegressed.length, 0);
});

test("line-count-baseline.json files entries all have owner and dueBy", () => {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  assert.equal(baseline.componentLimit, 300);
  assert.equal(baseline.absoluteCeiling, 2000);
  const entries = Object.entries(baseline.files ?? {});
  assert.ok(entries.length >= 10, `Expected at least 10 grandfathered files, got ${entries.length}`);
  for (const [filePath, entry] of entries) {
    assert.equal(typeof entry.owner, "string", `${filePath} missing owner`);
    assert.ok(entry.owner.length > 0, `${filePath} has empty owner`);
    assert.equal(typeof entry.dueBy, "string", `${filePath} missing dueBy`);
    assert.ok(entry.dueBy.length > 0, `${filePath} has empty dueBy`);
  }
});
