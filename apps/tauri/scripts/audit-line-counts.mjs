#!/usr/bin/env node
// audit-line-counts.mjs — Fails the build if any TypeScript/TSX file in the
// curated source tree exceeds the line budget defined by the V2 plan.
//
// Modes:
//   default   — scan the full source tree (shared UI, shared types, src-tauri/src/)
//   --staged  — only audit files staged in git (used by lint-staged pre-commit)
//   --json    — emit machine-readable output instead of human text
//
// Limits (matches AGENTS.md golden rules):
//   - 1000 lines per .ts/.tsx/.rs file (HARD)
//   - 300  lines per .tsx component under packages/interface/src/components/, src/pages/, src/domains/<x>/components/ (WARN by default; HARD with --enforce-component-limit). Plain .ts modules in those trees keep the 1000-line ceiling.
//
// Baseline:
//   `scripts/line-count-baseline.json` grandfathers pre-existing god-files so the
//   pre-commit hook is usable on a repo that already violates the limit. A listed
//   file passes while it stays at or below its recorded `maxLines`, and fails as
//   soon as it grows — a ratchet, not an exemption.
//
// Exit codes:
//   node scripts/audit-line-counts.mjs --update-baseline   # after a refactor
//   0 — no violations of HARD limits
//   1 — at least one HARD violation OR usage error
//   2 — only WARN-level violations (use --enforce-component-limit to make this 1)
//
// Usage:
//   node scripts/audit-line-counts.mjs
//   node scripts/audit-line-counts.mjs --staged file1.ts file2.tsx
//   node scripts/audit-line-counts.mjs --json
//   node scripts/audit-line-counts.mjs --enforce-component-limit

import { execSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
// git prints paths relative to the worktree root (two levels above apps/tauri).
const REPO_ROOT = resolve(ROOT, "..", "..");

const HARD_FILE_LIMIT = 1000;
const ABSOLUTE_HARD_CEILING = 2000;
const COMPONENT_LIMIT = 300;
const BASELINE_PATH = resolve(SCRIPT_DIR, "line-count-baseline.json");

const SCAN_ROOTS = [
  "../../packages/interface/src",
  "../../packages/types/src",
  "src-tauri/src",
];

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  ".bun-cache",
  "dist",
  "release-desktop",
  "target",
  "gen",
  "test-results",
  "playwright-report",
  ".artifacts",
  "coverage",
  ".venv-mini",
  "__pycache__",
  ".pytest_cache",
  "i18n",
]);

const EXTENSIONS = new Set([".ts", ".tsx", ".rs"]);

const COMPONENT_PATH_PATTERNS = [
  /[\\/]packages[\\/]interface[\\/]src[\\/]components[\\/]/,
  /[\\/]packages[\\/]interface[\\/]src[\\/]pages[\\/]/,
  /[\\/]packages[\\/]interface[\\/]src[\\/]domains[\\/][^\\/]+[\\/]components[\\/]/,
];

export function parseArgs(argv = process.argv.slice(2)) {
  return {
    staged: argv.includes("--staged"),
    json: argv.includes("--json"),
    enforceComponentLimit: argv.includes("--enforce-component-limit"),
    updateBaseline: argv.includes("--update-baseline"),
    files: argv.filter((a) => !a.startsWith("--")),
  };
}

export function isComponentPath(filePath) {
  if (!filePath.toLowerCase().endsWith(".tsx")) return false;
  return COMPONENT_PATH_PATTERNS.some((re) => re.test(filePath));
}

function isAuditableExtension(filePath) {
  const lower = filePath.toLowerCase();
  for (const ext of EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function isAuditablePath(absPath) {
  if (!isAuditableExtension(absPath)) return false;
  if (absPath.includes("\\node_modules\\") || absPath.includes("/node_modules/")) return false;
  if (/[\\/]i18n[\\/]langs[\\/]/.test(absPath)) return false;
  if (/\.test\.(ts|tsx)$/i.test(absPath)) return false;
  if (/\.spec\.(ts|tsx)$/i.test(absPath)) return false;
  if (/\.stories\.(ts|tsx)$/i.test(absPath)) return false;
  if (/\.d\.ts$/i.test(absPath)) return false;
  return true;
}

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      yield* walk(resolve(dir, entry.name));
    } else if (entry.isFile()) {
      yield resolve(dir, entry.name);
    }
  }
}

function resolveCliFilePath(fileArg) {
  const fromCwd = resolve(fileArg);
  try {
    if (statSync(fromCwd).isFile()) return fromCwd;
  } catch {
    // Fall back to apps/tauri-relative paths when invoked outside apps/tauri.
  }
  return resolve(ROOT, fileArg);
}

function collectFiles(mode) {
  if (mode.staged) {
    let stagedRaw;
    try {
      stagedRaw = execSync("git diff --cached --name-only --diff-filter=ACMR", {
        cwd: ROOT,
        encoding: "utf8",
      });
    } catch {
      return [];
    }
    const fromGit = stagedRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((rel) => resolve(REPO_ROOT, rel));
    const fromArgs = mode.files.map((f) => resolveCliFilePath(f));
    const combined = [...new Set([...fromGit, ...fromArgs])];
    return combined.filter((p) => {
      if (!isAuditablePath(p)) return false;
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    });
  }

  const found = [];
  for (const root of SCAN_ROOTS) {
    const abs = resolve(ROOT, root);
    try {
      statSync(abs);
    } catch {
      continue;
    }
    for (const file of walk(abs)) {
      if (isAuditablePath(file)) found.push(file);
    }
  }
  return found;
}

function countLines(filePath) {
  const text = readFileSync(filePath, "utf8");
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) lines++;
  }
  return lines;
}

function parseLimitMap(entries) {
  const map = new Map();
  if (!entries || typeof entries !== "object") return map;
  for (const [path, entry] of Object.entries(entries)) {
    const maxLines = typeof entry === "number" ? entry : entry?.maxLines;
    if (Number.isInteger(maxLines) && maxLines > 0) map.set(path, maxLines);
  }
  return map;
}

function parseDueByEndDate(dueBy) {
  if (typeof dueBy !== "string") return null;
  const qMatch = /^(\d{4})-Q([1-4])$/.exec(dueBy.trim());
  if (qMatch) {
    const year = Number(qMatch[1]);
    const quarter = Number(qMatch[2]);
    return new Date(Date.UTC(year, quarter * 3, 0, 23, 59, 59));
  }
  const dMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueBy.trim());
  if (dMatch) {
    const parsed = new Date(`${dMatch[1]}-${dMatch[2]}-${dMatch[3]}T23:59:59Z`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function loadBaseline() {
  let raw;
  try { raw = readFileSync(BASELINE_PATH, "utf8"); } catch { return { files: new Map(), dueBy: new Map(), componentFiles: new Map() }; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) {
    process.stderr.write(`audit-line-counts: ignoring malformed ${relative(ROOT, BASELINE_PATH)}: ${err.message}\n`);
    return { files: new Map(), dueBy: new Map(), componentFiles: new Map() };
  }
  const dueBy = new Map();
  if (parsed?.files && typeof parsed.files === "object") {
    for (const [path, entry] of Object.entries(parsed.files)) {
      if (entry && typeof entry === "object" && "dueBy" in entry) {
        dueBy.set(path, entry.dueBy);
      } else {
        dueBy.set(path, null);
      }
    }
  }
  return {
    files: parseLimitMap(parsed?.files),
    dueBy,
    componentFiles: parseLimitMap(parsed?.componentFiles),
  };
}

function defaultOwnerForPath(relPath) {
  return relPath.startsWith("../../packages/interface/")
    ? "@koma/interface-maintainers"
    : "@koma/desktop-maintainers";
}

function writeBaseline(hardFiles, componentFilesList) {
  let existing = {
    hardLimit: HARD_FILE_LIMIT,
    componentLimit: COMPONENT_LIMIT,
    absoluteCeiling: ABSOLUTE_HARD_CEILING,
    files: {},
    componentFiles: {},
  };
  try { existing = JSON.parse(readFileSync(BASELINE_PATH, "utf8")); } catch { /* start from scratch */ }
  const files = {};
  for (const { path, lines } of hardFiles) {
    const previous = existing.files?.[path];
    files[path] = {
      maxLines: lines,
      reason: (typeof previous === "object" && previous?.reason) ||
        "God-file inherited from V1. Split tracked as tech debt.",
      owner: (typeof previous === "object" && previous?.owner) || defaultOwnerForPath(path),
      dueBy: (typeof previous === "object" && previous?.dueBy) || "2027-Q1",
    };
  }
  const componentFiles = {};
  for (const { path, lines } of componentFilesList) {
    componentFiles[path] = lines;
  }
  const payload = {
    ...existing,
    hardLimit: HARD_FILE_LIMIT,
    componentLimit: COMPONENT_LIMIT,
    absoluteCeiling: ABSOLUTE_HARD_CEILING,
    files,
    componentFiles,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(
    `audit-line-counts: baseline updated with ${hardFiles.length} hard file(s) and ${componentFilesList.length} component file(s)\n`,
  );
}

export function resolveExitCode(violations, mode) {
  // Blocking conditions: a brand-new file over the hard limit, any file over the
  // absolute ceiling, or a grandfathered file that grew past its baseline.
  if (violations.hard.length > 0 || violations.regressed.length > 0) {
    return 1;
  }
  if (violations.component.length > 0 || violations.componentRegressed.length > 0) {
    if (mode.enforceComponentLimit) return 1;
    // Component warnings are advisory. Under --staged the caller is lint-staged,
    // which treats ANY non-zero exit as a hard failure and aborts the commit, so
    // the advisory signal must be reported as success there. The standalone
    // `audit:lines` run keeps exit 2 for scripts that want to distinguish it.
    return mode.staged ? 0 : 2;
  }
  return 0;
}

function main(argv = process.argv.slice(2)) {
  const mode = parseArgs(argv);
  const files = collectFiles(mode);
  const baseline = loadBaseline();
  const violations = { hard: [], component: [], regressed: [], componentRegressed: [] };
  const grandfathered = [];
  const grandfatheredComponents = [];

  for (const filePath of files) {
    let lines;
    try {
      lines = countLines(filePath);
    } catch (err) {
      if (!mode.json) {
        process.stderr.write(`audit-line-counts: cannot read ${filePath}: ${err.message}\n`);
      }
      continue;
    }
    const rel = relative(ROOT, filePath).replace(/\\/g, "/");
    if (lines > ABSOLUTE_HARD_CEILING) {
      violations.hard.push({ path: rel, lines, limit: ABSOLUTE_HARD_CEILING });
    } else if (lines > HARD_FILE_LIMIT) {
      const allowance = baseline.files.get(rel);
      if (allowance === undefined) {
        violations.hard.push({ path: rel, lines, limit: HARD_FILE_LIMIT });
      } else if (lines > allowance) {
        // Grandfathered, but growing: the ratchet only turns one way.
        violations.regressed.push({ path: rel, lines, limit: allowance });
      } else {
        const dueByRaw = baseline.dueBy.get(rel);
        const dueByDate = parseDueByEndDate(dueByRaw);
        if (!dueByDate || dueByDate.getTime() < Date.now()) {
          violations.hard.push({ path: rel, lines, limit: allowance, dueBy: dueByRaw ?? "missing" });
        } else {
          grandfathered.push({ path: rel, lines, limit: allowance });
        }
      }
    } else if (rel.startsWith("../../packages/interface/src/") && isComponentPath(filePath) && lines > COMPONENT_LIMIT) {
      const allowance = baseline.componentFiles.get(rel);
      if (allowance === undefined) {
        violations.component.push({ path: rel, lines, limit: COMPONENT_LIMIT });
      } else if (lines > allowance) {
        violations.componentRegressed.push({ path: rel, lines, limit: allowance });
      } else {
        grandfatheredComponents.push({ path: rel, lines, limit: allowance });
      }
    }
  }

  if (mode.updateBaseline) {
    const allHard = [...violations.hard, ...violations.regressed, ...grandfathered].toSorted((a, b) =>
      a.path.localeCompare(b.path),
    );
    const allComponents = [
      ...violations.component,
      ...violations.componentRegressed,
      ...grandfatheredComponents,
    ].toSorted((a, b) => a.path.localeCompare(b.path));
    writeBaseline(allHard, allComponents);
    process.exit(0);
  }

  if (mode.json) {
    process.stdout.write(
      JSON.stringify(
        {
          scanned: files.length,
          hardLimit: HARD_FILE_LIMIT,
          absoluteCeiling: ABSOLUTE_HARD_CEILING,
          componentLimit: COMPONENT_LIMIT,
          enforceComponentLimit: mode.enforceComponentLimit,
          grandfathered,
          grandfatheredComponents,
          violations,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(
      `audit-line-counts: scanned ${files.length} files (hard=${HARD_FILE_LIMIT}, ceiling=${ABSOLUTE_HARD_CEILING}, component=${COMPONENT_LIMIT}${mode.enforceComponentLimit ? " enforced" : " warn-only"})\n`,
    );

    if (
      violations.hard.length === 0 &&
      violations.regressed.length === 0 &&
      violations.component.length === 0 &&
      violations.componentRegressed.length === 0
    ) {
      process.stdout.write("audit-line-counts: PASS — no violations\n");
    }

    if (grandfathered.length > 0) {
      process.stdout.write(
        `\n[BASELINE] ${grandfathered.length} grandfathered file(s) over ${HARD_FILE_LIMIT} lines (not growing):\n`,
      );
      for (const v of grandfathered) {
        process.stdout.write(
          `  ${v.lines.toString().padStart(6, " ")}/${v.limit}  ${v.path}\n`,
        );
      }
    }

    if (grandfatheredComponents.length > 0) {
      process.stdout.write(
        `\n[BASELINE] ${grandfatheredComponents.length} grandfathered component(s) over ${COMPONENT_LIMIT} lines (not growing).\n`,
      );
    }

    if (violations.hard.length > 0) {
      process.stderr.write(`\n[HARD] ${violations.hard.length} file(s) exceed limit:\n`);
      for (const v of violations.hard) {
        process.stderr.write(`  ${v.lines.toString().padStart(6, " ")}/${v.limit}  ${v.path}\n`);
      }
    }

    if (violations.regressed.length > 0) {
      process.stderr.write(
        `\n[REGRESSION] ${violations.regressed.length} grandfathered file(s) GREW past their baseline:\n`,
      );
      for (const v of violations.regressed) {
        process.stderr.write(
          `  ${v.lines.toString().padStart(6, " ")}/${v.limit}  ${v.path}  (+${v.lines - v.limit})\n`,
        );
      }
      process.stderr.write(
        "  These files are already over budget — shrink them, do not extend them.\n",
      );
    }

    if (violations.component.length > 0) {
      const stream = mode.enforceComponentLimit ? process.stderr : process.stdout;
      const label = mode.enforceComponentLimit ? "[HARD]" : "[WARN]";
      stream.write(
        `\n${label} ${violations.component.length} component file(s) exceed ${COMPONENT_LIMIT} lines:\n`,
      );
      for (const v of violations.component) {
        stream.write(`  ${v.lines.toString().padStart(6, " ")}  ${v.path}\n`);
      }
    }

    if (violations.componentRegressed.length > 0) {
      const stream = mode.enforceComponentLimit ? process.stderr : process.stdout;
      const label = mode.enforceComponentLimit ? "[REGRESSION]" : "[WARN]";
      stream.write(
        `\n${label} ${violations.componentRegressed.length} grandfathered component(s) GREW past their baseline:\n`,
      );
      for (const v of violations.componentRegressed) {
        stream.write(
          `  ${v.lines.toString().padStart(6, " ")}/${v.limit}  ${v.path}  (+${v.lines - v.limit})\n`,
        );
      }
    }
  }

  process.exit(resolveExitCode(violations, mode));
}

function isCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return resolve(entry) === selfPath;
  }
}

if (isCliEntrypoint()) {
  main();
}
