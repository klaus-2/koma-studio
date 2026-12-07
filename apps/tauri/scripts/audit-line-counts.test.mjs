import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isComponentPath, resolveExitCode } from "./audit-line-counts.mjs";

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
  assert.ok(entries.length >= 1, `Expected grandfathered files, got ${entries.length}`);
  for (const [filePath, entry] of entries) {
    assert.equal(typeof entry.owner, "string", `${filePath} missing owner`);
    assert.ok(entry.owner.length > 0, `${filePath} has empty owner`);
    assert.equal(typeof entry.dueBy, "string", `${filePath} missing dueBy`);
    assert.ok(entry.dueBy.length > 0, `${filePath} has empty dueBy`);
  }
});

test("300-line component ceiling applies to .tsx UI files, not .ts modules", () => {
  const hook = "../../packages/interface/src/pages/dashboard/hooks/aio-pipeline.ts";
  const component = "../../packages/interface/src/pages/Dashboard.tsx";
  const domainComponent = "../../packages/interface/src/domains/cleaner/components/Tool.tsx";
  const domainHelper = "../../packages/interface/src/domains/cleaner/components/tool.ts";

  assert.equal(isComponentPath(hook), false);
  assert.equal(isComponentPath(hook.replaceAll("/", "\\")), false);
  assert.equal(isComponentPath(domainHelper), false);
  assert.equal(isComponentPath(component), true);
  assert.equal(isComponentPath(component.replaceAll("/", "\\")), true);
  assert.equal(isComponentPath(domainComponent), true);
});

test("resolveExitCode exits 1 under --staged --enforce-component-limit for component violations and regressions", () => {
  const empty = { hard: [], regressed: [], component: [], componentRegressed: [] };
  const componentViolation = {
    ...empty,
    component: [{ path: "../../packages/interface/src/components/New.tsx", lines: 301, limit: 300 }],
  };
  const componentRegression = {
    ...empty,
    componentRegressed: [
      { path: "../../packages/interface/src/components/Old.tsx", lines: 401, limit: 400 },
    ],
  };

  assert.equal(resolveExitCode(empty, { staged: true, enforceComponentLimit: true }), 0);
  assert.equal(resolveExitCode(componentViolation, { staged: true, enforceComponentLimit: true }), 1);
  assert.equal(resolveExitCode(componentRegression, { staged: true, enforceComponentLimit: true }), 1);
  assert.equal(resolveExitCode(componentViolation, { staged: true, enforceComponentLimit: false }), 0);
  assert.equal(resolveExitCode(componentViolation, { staged: false, enforceComponentLimit: false }), 2);
});
