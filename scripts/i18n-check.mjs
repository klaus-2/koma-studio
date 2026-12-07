#!/usr/bin/env node
// i18n integrity & duplicate-value checker for KŌMA Studio (I18N-03 & I18N-06).
//
// Usage:
//   node scripts/i18n-check.mjs               (key parity + aggregator/namespace line budgets)
//   node scripts/i18n-check.mjs --duplicates  (unallowed duplicate English values check)

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const I18N_DIR = path.join(ROOT, "packages/interface/src/i18n");
const LANGS_DIR = path.join(I18N_DIR, "langs");

const EXPECTED_LOCALES = [
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "hi",
  "it",
  "ja",
  "ko",
  "pt",
  "ptBR",
  "ru",
  "zh",
  "zhTW",
];

const MAX_AGGREGATOR_LINES = 100;
const MAX_NAMESPACE_LINES = 850;
const MIN_PARITY_RATIO = 0.95;

const ENTRY_LINE = /^\s*("(?:[^"\\]|\\.)*"):\s*("(?:[^"\\]|\\.)*"),?\s*$/;

function parseStringRecord(src) {
  const map = new Map();
  for (const line of src.split(/\r?\n/)) {
    const match = ENTRY_LINE.exec(line);
    if (!match) continue;
    const key = JSON.parse(match[1]);
    const val = JSON.parse(match[2]);
    map.set(key, val);
  }
  return map;
}

async function loadAliases() {
  const src = await readFile(path.join(I18N_DIR, "canonicalAliases.ts"), "utf8");
  return parseStringRecord(src);
}

async function loadAllowDuplicates() {
  const src = await readFile(path.join(I18N_DIR, "allowDuplicates.ts"), "utf8");
  return parseStringRecord(src);
}

async function loadLocaleLiterals(loc) {
  const locDir = path.join(LANGS_DIR, loc);
  const files = (await readdir(locDir)).filter((f) => f.endsWith(".ts")).sort();
  const entries = new Map();
  const nsLineCounts = [];
  for (const f of files) {
    const src = await readFile(path.join(locDir, f), "utf8");
    const lines = src.split(/\r?\n/).length;
    nsLineCounts.push({ file: `langs/${loc}/${f}`, lines });
    for (const [k, v] of parseStringRecord(src).entries()) {
      entries.set(k, v);
    }
  }
  return { entries, nsLineCounts };
}

async function runDuplicatesCheck() {
  const aliases = await loadAliases();
  const allowDuplicates = await loadAllowDuplicates();
  const { entries: enLiterals } = await loadLocaleLiterals("en");

  const byValue = new Map();
  for (const [key, val] of enLiterals.entries()) {
    if (aliases.has(key)) continue;
    const list = byValue.get(val);
    if (list) list.push(key);
    else byValue.set(val, [key]);
  }

  const unallowed = [];
  for (const [val, keys] of byValue.entries()) {
    if (keys.length < 2) continue;
    if (!allowDuplicates.has(val)) {
      unallowed.push({ val, keys });
    }
  }

  if (unallowed.length > 0) {
    process.stderr.write(
      `i18n-check --duplicates FAILED: ${unallowed.length} unallowed duplicate English value group(s):\n`,
    );
    for (const { val, keys } of unallowed.slice(0, 20)) {
      process.stderr.write(`  ${JSON.stringify(val)} -> [${keys.join(", ")}]\n`);
    }
    process.exit(1);
  }

  process.stdout.write(
    `i18n-check --duplicates OK: 0 unallowed duplicate groups (${aliases.size} canonical aliases, ${allowDuplicates.size} allow-listed).\n`,
  );
}

async function runParityAndBudgetCheck() {
  const aliases = await loadAliases();
  const errors = [];

  const resolvedCatalogs = new Map();
  let maxAggLines = 0;
  let maxNsLines = 0;

  for (const loc of EXPECTED_LOCALES) {
    const aggPath = path.join(LANGS_DIR, `${loc}.ts`);
    const aggSrc = await readFile(aggPath, "utf8");
    const aggLines = aggSrc.split(/\r?\n/).length;
    if (aggLines > maxAggLines) maxAggLines = aggLines;
    if (aggLines >= MAX_AGGREGATOR_LINES) {
      errors.push(`Aggregator langs/${loc}.ts has ${aggLines} lines (budget < ${MAX_AGGREGATOR_LINES}).`);
    }

    const { entries, nsLineCounts } = await loadLocaleLiterals(loc);
    for (const { file, lines } of nsLineCounts) {
      if (lines > maxNsLines) maxNsLines = lines;
      if (lines >= MAX_NAMESPACE_LINES) {
        errors.push(`Namespace ${file} has ${lines} lines (budget < ${MAX_NAMESPACE_LINES}).`);
      }
    }

    const resolved = new Map(entries);
    for (const [alias, canonical] of aliases.entries()) {
      if (!resolved.has(alias) && entries.has(canonical)) {
        resolved.set(alias, entries.get(canonical));
      }
    }
    resolvedCatalogs.set(loc, resolved);
  }

  const enCatalog = resolvedCatalogs.get("en");
  for (const [alias, canonical] of aliases.entries()) {
    if (!enCatalog.has(canonical)) {
      errors.push(`Canonical alias "${alias}" points to missing en key "${canonical}".`);
    }
  }

  for (const loc of EXPECTED_LOCALES) {
    if (loc === "en") continue;
    const cat = resolvedCatalogs.get(loc);
    let present = 0;
    for (const key of enCatalog.keys()) {
      if (cat.has(key)) present++;
    }
    const ratio = enCatalog.size === 0 ? 1 : present / enCatalog.size;
    if (ratio < MIN_PARITY_RATIO) {
      errors.push(
        `Locale ${loc} parity ${(ratio * 100).toFixed(1)}% (${present}/${enCatalog.size}) is below ${MIN_PARITY_RATIO * 100}%.`,
      );
    }
  }

  const GUARDED_UI_LITERAL_FILES = [
    {
      rel: "packages/interface/src/pages/dashboard/sections/DashboardMainLayout.tsx",
      forbidden: [/'Enviando\.\.\.'/, /'Reenviar email'/],
    },
    {
      rel: "packages/interface/src/pages/dashboard/hooks/aio-pipeline.ts",
      forbidden: [/`The "\$\{stageLabel\}" stage timed out\./],
    },
  ];

  for (const { rel, forbidden } of GUARDED_UI_LITERAL_FILES) {
    const src = await readFile(path.join(ROOT, rel), "utf8");
    for (const pattern of forbidden) {
      if (pattern.test(src)) {
        errors.push(`Hardcoded UI literal matching ${pattern} found in ${rel}.`);
      }
    }
  }

  if (errors.length > 0) {
    process.stderr.write(`i18n-check FAILED (${errors.length} error(s)):\n`);
    for (const err of errors) process.stderr.write(`  - ${err}\n`);
    process.exit(1);
  }

  process.stdout.write(
    `i18n-check OK: ${EXPECTED_LOCALES.length} locales verified (${enCatalog.size} en keys, ${aliases.size} canonical aliases, max aggregator=${maxAggLines} lines, max namespace=${maxNsLines} lines).\n`,
  );
}

const args = new Set(process.argv.slice(2));
if (args.has("--duplicates")) {
  await runDuplicatesCheck();
} else {
  await runParityAndBudgetCheck();
}
