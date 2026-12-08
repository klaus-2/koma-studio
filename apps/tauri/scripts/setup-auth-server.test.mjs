import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { setupAuthServer } from "./setup-auth-server.mjs";

const silentLogger = { log: () => undefined, error: () => undefined };

function fixture(t, exampleName = ".env.example") {
  const root = mkdtempSync(path.join(os.tmpdir(), "koma-auth-setup-"));
  const authServerDir = path.join(root, "apps", "auth-server");
  const workspaceRoot = path.join(root, "apps", "tauri");
  mkdirSync(authServerDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  if (exampleName) writeFileSync(path.join(authServerDir, exampleName), "AUTH_SECRET=example\n");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { authServerDir, workspaceRoot };
}

test("fresh clone copies .env.example and installs workspace dependencies", (t) => {
  const { authServerDir, workspaceRoot } = fixture(t);
  const calls = [];
  const status = setupAuthServer({
    authServerDir,
    workspaceRoot,
    runInstall: () => {
      calls.push("install");
      return { status: 0 };
    },
    logger: silentLogger,
  });

  assert.equal(status, 0);
  assert.deepEqual(calls, ["install"]);
  assert.equal(
    readFileSync(path.join(authServerDir, ".env.development"), "utf8"),
    "AUTH_SECRET=example\n",
  );
});

test("existing .env.development is preserved", (t) => {
  const { authServerDir, workspaceRoot } = fixture(t);
  writeFileSync(path.join(authServerDir, ".env.development"), "AUTH_SECRET=existing\n");
  const status = setupAuthServer({
    authServerDir,
    workspaceRoot,
    runInstall: () => ({ status: 0 }),
    logger: silentLogger,
  });

  assert.equal(status, 0);
  assert.equal(
    readFileSync(path.join(authServerDir, ".env.development"), "utf8"),
    "AUTH_SECRET=existing\n",
  );
});

test("missing example fails without installing", (t) => {
  const { authServerDir, workspaceRoot } = fixture(t, null);
  let installed = false;
  const status = setupAuthServer({
    authServerDir,
    workspaceRoot,
    runInstall: () => {
      installed = true;
      return { status: 0 };
    },
    logger: silentLogger,
  });

  assert.equal(status, 1);
  assert.equal(installed, false);
});

test("install failure propagates", (t) => {
  const { authServerDir, workspaceRoot } = fixture(t);
  const status = setupAuthServer({
    authServerDir,
    workspaceRoot,
    runInstall: () => ({ status: 1, error: new Error("install failed") }),
    logger: silentLogger,
  });

  assert.equal(status, 1);
});
