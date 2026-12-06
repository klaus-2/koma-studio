// lint-staged executes task strings without a shell, so `cd <app> && eslint`
// cannot run. This wrapper receives the staged paths, groups them by app and
// runs that app's ESLint from its own directory (flat config resolves from cwd).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lintedApps = ["apps/tauri", "apps/electron", "packages/interface", "packages/ui"];
const files = process.argv
  .slice(2)
  .map((file) => path.resolve(repoRoot, file))
  .filter((file) => existsSync(file));

let failed = false;

for (const app of lintedApps) {
  const appDir = path.join(repoRoot, app);
  const owned = files.filter((file) => file.startsWith(`${appDir}${path.sep}`));
  if (owned.length === 0) continue;

  let eslintPkgPath;
  for (const candidate of [
    path.join(appDir, "package.json"),
    path.join(repoRoot, "package.json"),
    path.join(repoRoot, "packages/config/package.json"),
  ]) {
    try {
      eslintPkgPath = createRequire(candidate).resolve("eslint/package.json");
      break;
    } catch {
      // try next resolution root
    }
  }
  if (!eslintPkgPath) {
    throw new Error(`Could not resolve eslint/package.json for ${app}`);
  }
  const eslintBin = path.join(path.dirname(eslintPkgPath), "bin/eslint.js");
  const relativeFiles = owned.map((file) => path.relative(appDir, file));
  const result = spawnSync(
    process.execPath,
    [eslintBin, "--fix", "--no-warn-ignored", ...relativeFiles],
    { cwd: appDir, stdio: "inherit" },
  );
  if (result.status !== 0) failed = true;
}

process.exit(failed ? 1 : 0);
