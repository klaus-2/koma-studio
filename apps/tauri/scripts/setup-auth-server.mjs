#!/usr/bin/env node

import { existsSync, copyFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectExecution } from "./lib/is-direct-execution.mjs";

const EXAMPLE_FILES = [".env.example", ".env.development.example"];

export const setupAuthServer = ({ authServerDir, workspaceRoot, runInstall, logger }) => {
  const exampleFile = EXAMPLE_FILES.map((name) => path.join(authServerDir, name)).find(existsSync);
  const targetFile = path.join(authServerDir, ".env.development");

  logger.log("╔══════════════════════════════════════════════════╗");
  logger.log("║  KŌMA Studio — Auth Server Setup                ║");
  logger.log("╚══════════════════════════════════════════════════╝");

  if (!existsSync(targetFile)) {
    if (!exampleFile) {
      logger.error("✖ Example file not found. Run from the repo root:");
      logger.error("  bun run --filter @koma/tauri auth-server:setup");
      return 1;
    }
    copyFileSync(exampleFile, targetFile);
    logger.log("✓ Created apps/auth-server/.env.development from example");
    logger.log("  → Edit it with your real database URL and secrets");
  } else {
    logger.log("• apps/auth-server/.env.development already exists (skipping)");
  }

  logger.log("\n▸ Installing dependencies (workspace root)...");
  const installResult = (runInstall ?? (() =>
    spawnSync("bun", ["install"], {
      cwd: workspaceRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    })))();

  if (installResult.error || installResult.status !== 0) {
    logger.error("✖ Dependencies installation failed");
    logger.error("  Try: bun install (from the monorepo root)");
    return 1;
  }

  logger.log("✓ Dependencies installed");
  logger.log("\n╔══════════════════════════════════════════════════╗");
  logger.log("║  Next steps:                                    ║");
  logger.log("║  1. Edit apps/auth-server/.env.development       ║");
  logger.log("║     with your database URL and secrets          ║");
  logger.log("║  2. Run migrations:                              ║");
  logger.log("║     bun run --filter @koma/auth-server db:migrate║");
  logger.log("║  3. Start the dev server:                        ║");
  logger.log("║     bun run dev:auth                            ║");
  logger.log("╚══════════════════════════════════════════════════╝");
  return 0;
};

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.exit(
    setupAuthServer({
      authServerDir: path.join(appRoot, "..", "auth-server"),
      workspaceRoot: path.join(appRoot, "..", ".."),
      logger: console,
    }),
  );
}
