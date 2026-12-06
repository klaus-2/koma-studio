import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, "verify-e2e-plan.mjs");
const defaultScenariosPath = path.resolve(__dirname, "..", "tests", "e2e", "e2e-scenarios.json");

function runVerifier(args = []) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
  });
}

function withTempScenarios(scenarios, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-e2e-plan-"));
  const filePath = path.join(tmpDir, "scenarios.json");
  fs.writeFileSync(filePath, JSON.stringify(scenarios, null, 2), "utf8");
  try {
    return fn(filePath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("verify-e2e-plan.mjs", () => {
  it("passes on the repository e2e-scenarios.json", () => {
    const res = runVerifier();
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /E2E plan ok: \d+ scenarios across 10 areas\./);
    assert.match(res.stdout, /E2E spec tree ok: smoke\.spec\.ts \+ \d+ specs in e2e\/specs\/\./);
  });

  it("fails when a required area is missing", () => {
    const base = JSON.parse(fs.readFileSync(defaultScenariosPath, "utf8"));
    const withoutFeed = base.map((s) => (s.area === "feed" ? { ...s, area: "dashboard" } : s));
    withTempScenarios(withoutFeed, (filePath) => {
      const res = runVerifier(["--scenarios", filePath]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Missing required E2E areas: feed/);
    });
  });

  it("fails on duplicate scenario id", () => {
    const base = JSON.parse(fs.readFileSync(defaultScenariosPath, "utf8"));
    const withDup = [...base, { ...base[0] }];
    withTempScenarios(withDup, (filePath) => {
      const res = runVerifier(["--scenarios", filePath]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Duplicate scenario id:/);
    });
  });

  it("fails when fewer than 30 scenarios are present", () => {
    const base = JSON.parse(fs.readFileSync(defaultScenariosPath, "utf8"));
    withTempScenarios(base.slice(0, 10), (filePath) => {
      const res = runVerifier(["--scenarios", filePath]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Expected at least 30 E2E scenarios/);
    });
  });
});
