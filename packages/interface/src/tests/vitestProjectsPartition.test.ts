import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const INTERFACE_ROOT = path.resolve(__dirname, "../..");
const SRC_ROOT = path.join(INTERFACE_ROOT, "src");
const VITEST_CONFIG_PATH = path.join(INTERFACE_ROOT, "vitest.config.ts");
const TEST_FILE_PATTERN = /\.(test|spec)\.(ts|tsx)$/;

const readDomTsTests = (): string[] => {
  const source = fs.readFileSync(VITEST_CONFIG_PATH, "utf8");
  const match = /export const DOM_TS_TESTS:\s*readonly string\[\]\s*=\s*\[([\s\S]*?)\];/.exec(
    source,
  );
  const block = match?.[1];
  if (block === undefined) {
    throw new Error("Could not locate DOM_TS_TESTS array in vitest.config.ts");
  }
  const entries: string[] = [];
  const stringLiteralPattern = /"([^"]+)"/g;
  let itemMatch = stringLiteralPattern.exec(block);
  while (itemMatch !== null) {
    const entry = itemMatch[1];
    if (entry !== undefined) {
      entries.push(entry);
    }
    itemMatch = stringLiteralPattern.exec(block);
  }
  return entries;
};

const collectTestFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") {
        continue;
      }
      collectTestFiles(fullPath, out);
      continue;
    }
    if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
      const rel = path
        .relative(INTERFACE_ROOT, fullPath)
        .split(path.sep)
        .join("/");
      out.push(rel);
    }
  }
  return out;
};

describe("vitest.config.ts project partition", () => {
  it("lists only existing, unique, sorted .ts test files in DOM_TS_TESTS", () => {
    const domTsTests = readDomTsTests();
    const unique = new Set(domTsTests);
    expect(unique.size).toBe(domTsTests.length);

    const sorted = [...domTsTests].sort();
    expect(domTsTests).toEqual(sorted);

    const missing: string[] = [];
    const nonTs: string[] = [];

    for (const relPath of domTsTests) {
      if (!relPath.startsWith("src/") || !/\.(test|spec)\.ts$/.test(relPath)) {
        nonTs.push(relPath);
      }
      const absPath = path.join(INTERFACE_ROOT, relPath);
      if (!fs.existsSync(absPath)) {
        missing.push(relPath);
      }
    }

    expect(nonTs).toEqual([]);
    expect(missing).toEqual([]);
  });

  it("partitions every src/**/*.{test,spec}.{ts,tsx} file into exactly one project", () => {
    const domTsTests = readDomTsTests();
    const allTestFiles = collectTestFiles(SRC_ROOT).sort();
    const domTsSet = new Set(domTsTests);

    const uncovered: string[] = [];
    const duplicated: string[] = [];

    for (const relPath of allTestFiles) {
      const inNode =
        /\.(test|spec)\.ts$/.test(relPath) && !domTsSet.has(relPath);
      const inJsdom =
        /\.(test|spec)\.tsx$/.test(relPath) || domTsSet.has(relPath);

      if (!inNode && !inJsdom) {
        uncovered.push(relPath);
      }
      if (inNode && inJsdom) {
        duplicated.push(relPath);
      }
    }

    expect(allTestFiles.length).toBeGreaterThan(0);
    expect(uncovered).toEqual([]);
    expect(duplicated).toEqual([]);
  });
});
