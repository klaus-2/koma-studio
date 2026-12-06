import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ensureThemeFamilyCss } from "../loadThemeFamilyCss";

interface StyleRuleNode {
  kind: "rule";
  selector: string;
  body: string;
}

interface AtRuleBlockNode {
  kind: "at-block";
  name: string;
  prelude: string;
  children: CssNode[];
  opaque: boolean;
}

type CssNode = StyleRuleNode | AtRuleBlockNode;

const GROUPING_AT_RULES = new Set([
  "media",
  "supports",
  "container",
  "layer",
  "document",
  "scope",
]);

function skipWhitespaceAndComments(src: string, pos: number): number {
  const len = src.length;
  while (pos < len) {
    const ch = src[pos];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      pos++;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "*") {
      const end = src.indexOf("*/", pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function findMatchingBrace(src: string, openBracePos: number): number {
  let depth = 0;
  let pos = openBracePos;
  const len = src.length;
  while (pos < len) {
    const ch = src[pos];
    if (ch === "/" && src[pos + 1] === "*") {
      const end = src.indexOf("*/", pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      pos++;
      while (pos < len) {
        if (src[pos] === "\\") {
          pos += 2;
          continue;
        }
        if (src[pos] === quote) {
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return pos;
    }
    pos++;
  }
  return len - 1;
}

function parseCss(src: string, startOffset = 0, endOffset = src.length): CssNode[] {
  const nodes: CssNode[] = [];
  let pos = startOffset;

  while (pos < endOffset) {
    pos = skipWhitespaceAndComments(src, pos);
    if (pos >= endOffset) break;

    const nodeStart = pos;
    if (src[pos] === "@") {
      let scan = pos;
      let parenDepth = 0;
      let foundChar = "";
      while (scan < endOffset) {
        const ch = src[scan];
        if (ch === "/" && src[scan + 1] === "*") {
          const end = src.indexOf("*/", scan + 2);
          scan = end === -1 ? endOffset : end + 2;
          continue;
        }
        if (ch === "'" || ch === '"') {
          const quote = ch;
          scan++;
          while (scan < endOffset) {
            if (src[scan] === "\\") {
              scan += 2;
              continue;
            }
            if (src[scan] === quote) {
              scan++;
              break;
            }
            scan++;
          }
          continue;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")" && parenDepth > 0) parenDepth--;
        else if (parenDepth === 0 && (ch === "{" || ch === ";")) {
          foundChar = ch;
          break;
        }
        scan++;
      }

      if (foundChar === ";") {
        pos = scan + 1;
      } else if (foundChar === "{") {
        const closeBrace = findMatchingBrace(src, scan);
        const header = src.slice(nodeStart, scan).trim();
        const match = /^@([a-zA-Z0-9_-]+)([\s\S]*)$/.exec(header);
        const name = (match?.[1] ?? "").toLowerCase();
        const prelude = (match?.[2] ?? "").trim();
        const opaque = !GROUPING_AT_RULES.has(name);
        const children = opaque ? [] : parseCss(src, scan + 1, closeBrace);
        nodes.push({ kind: "at-block", name, prelude, children, opaque });
        pos = Math.min(closeBrace + 1, endOffset);
      } else {
        break;
      }
    } else {
      let scan = pos;
      let foundBrace = false;
      while (scan < endOffset) {
        const ch = src[scan];
        if (ch === "/" && src[scan + 1] === "*") {
          const end = src.indexOf("*/", scan + 2);
          scan = end === -1 ? endOffset : end + 2;
          continue;
        }
        if (ch === "'" || ch === '"') {
          const quote = ch;
          scan++;
          while (scan < endOffset) {
            if (src[scan] === "\\") {
              scan += 2;
              continue;
            }
            if (src[scan] === quote) {
              scan++;
              break;
            }
            scan++;
          }
          continue;
        }
        if (ch === "{") {
          foundBrace = true;
          break;
        }
        scan++;
      }
      if (!foundBrace) break;
      const closeBrace = findMatchingBrace(src, scan);
      nodes.push({
        kind: "rule",
        selector: src.slice(nodeStart, scan).trim(),
        body: src.slice(scan + 1, closeBrace),
      });
      pos = Math.min(closeBrace + 1, endOffset);
    }
  }

  return nodes;
}

function stripComments(text: string): string {
  let out = "";
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const ch = text[pos];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      pos++;
      while (pos < len) {
        if (text[pos] === "\\" && pos + 1 < len) {
          out += `${text[pos] ?? ""}${text[pos + 1] ?? ""}`;
          pos += 2;
          continue;
        }
        out += text[pos];
        if (text[pos] === quote) {
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    if (ch === "/" && text[pos + 1] === "*") {
      const end = text.indexOf("*/", pos + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }
    out += ch;
    pos++;
  }
  return out;
}

function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = "";
  let paren = 0;
  let bracket = 0;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    const ch = text[pos];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      current += ch;
      pos++;
      while (pos < len) {
        if (text[pos] === "\\" && pos + 1 < len) {
          current += `${text[pos] ?? ""}${text[pos + 1] ?? ""}`;
          pos += 2;
          continue;
        }
        current += text[pos];
        if (text[pos] === quote) {
          pos++;
          break;
        }
        pos++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === delimiter && paren === 0 && bracket === 0) {
      parts.push(current);
      current = "";
      pos++;
      continue;
    }
    current += ch;
    pos++;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function normalizeSelectors(selectorRaw: string): string[] {
  return splitTopLevel(stripComments(selectorRaw), ",")
    .map((s) => normalizeWhitespace(s))
    .filter((s) => s.length > 0);
}

function normalizeDeclarations(bodyRaw: string): { canonical: string; props: Set<string> } {
  const decls = splitTopLevel(stripComments(bodyRaw), ";");
  const normalized: string[] = [];
  const props = new Set<string>();
  for (const decl of decls) {
    const trimmed = decl.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) {
      normalized.push(normalizeWhitespace(trimmed));
      continue;
    }
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const value = normalizeWhitespace(trimmed.slice(colonIdx + 1));
    props.add(prop);
    normalized.push(`${prop}: ${value};`);
  }
  return { canonical: normalized.join("\n"), props };
}

const NOIR_PREFIX_RE = /^:root\[data-theme-family=['"]noir['"]\]\s+([\s\S]+)$/;

function stripNoirPrefix(selectors: string[]): string[] | null {
  if (selectors.length === 0) return null;
  const stripped: string[] = [];
  for (const sel of selectors) {
    const match = NOIR_PREFIX_RE.exec(sel);
    if (!match?.[1]) return null;
    stripped.push(normalizeWhitespace(match[1]));
  }
  return stripped;
}

interface IndexedAppRule {
  selectorKey: string;
  selectors: Set<string>;
  declsCanonical: string;
  props: Set<string>;
}

function indexAppCss(
  nodes: CssNode[],
  contextStack: string[],
  out: Map<string, IndexedAppRule[]>,
): void {
  const ctxKey = contextStack.join(" | ");
  for (const node of nodes) {
    if (node.kind === "rule") {
      const sels = normalizeSelectors(node.selector);
      const decls = normalizeDeclarations(node.body);
      let list = out.get(ctxKey);
      if (!list) {
        list = [];
        out.set(ctxKey, list);
      }
      list.push({
        selectorKey: sels.join(", "),
        selectors: new Set(sels),
        declsCanonical: decls.canonical,
        props: decls.props,
      });
    } else if (node.kind === "at-block" && !node.opaque) {
      const headerNorm = `@${node.name} ${normalizeWhitespace(stripComments(node.prelude))}`.trim();
      indexAppCss(node.children, [...contextStack, headerNorm], out);
    }
  }
}

function hasOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

function countRedundantNoirRules(
  nodes: CssNode[],
  contextStack: string[],
  appIndex: Map<string, IndexedAppRule[]>,
): number {
  const ctxKey = contextStack.join(" | ");
  let count = 0;

  for (const node of nodes) {
    if (node.kind === "rule") {
      const baseSelectors = stripNoirPrefix(normalizeSelectors(node.selector));
      if (!baseSelectors) continue;
      const appRules = appIndex.get(ctxKey);
      if (!appRules) continue;

      const baseSelectorKey = baseSelectors.join(", ");
      const noirDecls = normalizeDeclarations(node.body);
      const baseSelectorSet = new Set(baseSelectors);

      let matchIdx = -1;
      for (let i = appRules.length - 1; i >= 0; i--) {
        const candidate = appRules[i];
        if (
          candidate &&
          candidate.selectorKey === baseSelectorKey &&
          candidate.declsCanonical === noirDecls.canonical
        ) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) continue;

      let overriddenLater = false;
      for (let j = matchIdx + 1; j < appRules.length; j++) {
        const laterRule = appRules[j];
        if (
          laterRule &&
          hasOverlap(baseSelectorSet, laterRule.selectors) &&
          hasOverlap(noirDecls.props, laterRule.props)
        ) {
          overriddenLater = true;
          break;
        }
      }
      if (!overriddenLater) {
        count++;
      }
    } else if (node.kind === "at-block" && !node.opaque) {
      const headerNorm = `@${node.name} ${normalizeWhitespace(stripComments(node.prelude))}`.trim();
      count += countRedundantNoirRules(node.children, [...contextStack, headerNorm], appIndex);
    }
  }

  return count;
}

describe("SKIN-02: noir-app.css deduplication & lazy loading", () => {
  const appCssPath = path.resolve(__dirname, "../../App.css");
  const noirCssPath = path.resolve(__dirname, "./noir-app.css");
  const appCss = fs.readFileSync(appCssPath, "utf8");
  const noirCss = fs.readFileSync(noirCssPath, "utf8");

  it("contains zero cascade-safe exact duplicate rules already defined in App.css", () => {
    const appIndex = new Map<string, IndexedAppRule[]>();
    indexAppCss(parseCss(appCss), [], appIndex);
    const redundantCount = countRedundantNoirRules(parseCss(noirCss), [], appIndex);
    expect(redundantCount).toBe(0);
  });

  it("reduces noir-app.css well below 6000 lines while retaining Noir overrides", () => {
    const lineCount = noirCss.split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(6000);
    expect(noirCss).toContain(":root[data-theme-family='noir']");
  });

  it("does not statically import lazy Noir override sheets from App.css", () => {
    expect(appCss).toMatch(/@import\s+['"]\.\/themes\/noir\/noir\.css['"]/);
    expect(appCss).not.toMatch(/@import\s+['"]\.\/themes\/noir\/noir-app\.css['"]/);
    expect(appCss).not.toMatch(/@import\s+['"]\.\/themes\/noir\/settings-noir\.css['"]/);
    expect(appCss).not.toMatch(/@import\s+['"]\.\/themes\/noir\/a7b4-noir\.css['"]/);
    expect(appCss).not.toMatch(/@import\s+['"]\.\/themes\/noir\/type-dock-noir\.css['"]/);
  });

  it("ensures every CSS file using @apply declares @import tailwindcss or @reference", () => {
    const roots = [
      path.resolve(__dirname, "../../"),
      path.resolve(__dirname, "../../../../ui/src"),
    ];

    const collectCssFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectCssFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith(".css")) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const cssFiles = roots.flatMap(collectCssFiles);
    expect(cssFiles.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const filePath of cssFiles) {
      const content = stripComments(fs.readFileSync(filePath, "utf8"));
      if (!/@apply\b/.test(content)) continue;
      const hasTailwindImport = /@import\s+['"]tailwindcss['"]/.test(content);
      const hasReference = /@reference\s+/.test(content);
      if (!hasTailwindImport && !hasReference) {
        offenders.push(path.relative(path.resolve(__dirname, "../../../../.."), filePath));
      }
    }

    expect(offenders).toEqual([]);
  });

  it("resolves ensureThemeFamilyCss cleanly for classic and noir", async () => {
    await expect(ensureThemeFamilyCss("classic")).resolves.toBeUndefined();
    await expect(ensureThemeFamilyCss("noir")).resolves.toBeUndefined();
  });
});
