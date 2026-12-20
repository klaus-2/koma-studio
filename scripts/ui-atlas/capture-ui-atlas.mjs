#!/usr/bin/env node
/**
 * KŌMA Studio UI Atlas Capture & Cropping Script
 *
 * Launches the real KŌMA Studio React interface in headless Playwright Chromium
 * (with mocked desktop bridge + sidecar HTTP responses — zero Python startup
 * required), navigates to every registered interface screen/modal/control in
 * `scripts/ui-atlas/shots.mjs`, highlights target controls when configured,
 * captures crisp cropped PNGs, and writes:
 *
 *   - apps/discord-support-bot/ui-atlas/images/<id>.png
 *   - apps/discord-support-bot/ui-atlas/manifest.json
 *   - apps/discord-support-bot/ui-atlas/UI_ATLAS.md
 *
 * Usage:
 *   bun run ui-atlas:capture
 *   bun run ui-atlas:capture -- --only=aio-sidebar-manage-models,model-manager-modal
 *   bun run ui-atlas:capture -- --category=models
 *   bun run ui-atlas:capture -- --list
 *   bun run ui-atlas:capture -- --check
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { createAtlasMockHost, installBackendApiMocks } from "./mock-host.mjs";
import { UI_GUIDES, UI_SHOTS } from "./shots.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const tauriAppRoot = path.join(repoRoot, "apps/tauri");
const atlasRoot = path.join(repoRoot, "apps/discord-support-bot/ui-atlas");
const imagesDir = path.join(atlasRoot, "images");
const manifestPath = path.join(atlasRoot, "manifest.json");
const markdownPath = path.join(atlasRoot, "UI_ATLAS.md");

const VIEWPORT = { width: 1840, height: 1000 };
const DEVICE_SCALE_FACTOR = 1.25;

function parseArgs(argv) {
  const opts = {
    only: null,
    category: null,
    list: false,
    check: false,
    port: null,
    viteUrl: null,
  };
  for (const arg of argv) {
    if (arg === "--list") opts.list = true;
    else if (arg === "--check") opts.check = true;
    else if (arg.startsWith("--only=")) {
      opts.only = new Set(
        arg
          .slice("--only=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--category=")) {
      opts.category = arg.slice("--category=".length).trim().toLowerCase();
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (Number.isInteger(parsed) && parsed > 1024 && parsed < 65535) {
        opts.port = parsed;
      }
    } else if (arg.startsWith("--vite-url=")) {
      opts.viteUrl = arg.slice("--vite-url=".length).trim().replace(/\/+$/, "");
    }
  }
  return opts;
}

function findFreePort(preferred) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const addr = fallback.address();
        const port = typeof addr === "object" && addr ? addr.port : 43880;
        fallback.close(() => resolve(port));
      });
    });
    server.listen(preferred ?? 0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : preferred;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttp(url, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "timeout";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4_000) });
      if (res.ok) return res;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(400);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError}`);
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
  } else {
    child.kill("SIGTERM");
  }
}

function normalizePadding(padding) {
  if (typeof padding === "number") {
    return { top: padding, right: padding, bottom: padding, left: padding };
  }
  return {
    top: padding?.top ?? 16,
    right: padding?.right ?? 16,
    bottom: padding?.bottom ?? 16,
    left: padding?.left ?? 16,
  };
}

/**
 * Draws a crisp temporary KŌMA crimson highlight callout ring around the
 * target control(s) before taking a screenshot, then returns a cleanup fn.
 * Uses Playwright locators so pseudo-selectors like `:has-text(...)` work.
 */
async function applyHighlight(page, selector, firstOnly = false) {
  if (!selector) return async () => {};
  const loc = page.locator(selector);
  const total = await loc.count();
  const limit = firstOnly ? Math.min(total, 1) : Math.min(total, 4);
  const rects = [];
  for (let i = 0; i < limit; i++) {
    const box = await loc.nth(i).boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
      rects.push(box);
    }
  }
  if (rects.length === 0) return async () => {};

  await page.evaluate((boxes) => {
    document
      .querySelectorAll("[data-koma-atlas-highlight]")
      .forEach((el) => el.remove());

    for (const rect of boxes) {
      const box = document.createElement("div");
      box.setAttribute("data-koma-atlas-highlight", "1");
      Object.assign(box.style, {
        position: "fixed",
        left: `${Math.max(0, rect.x - 5)}px`,
        top: `${Math.max(0, rect.y - 5)}px`,
        width: `${rect.width + 10}px`,
        height: `${rect.height + 10}px`,
        border: "3px solid #ff2e63",
        borderRadius: "4px",
        boxShadow:
          "0 0 0 2px rgba(10,10,16,0.9), 0 0 18px 2px rgba(255,46,99,0.7)",
        backgroundColor: "rgba(255, 46, 99, 0.08)",
        pointerEvents: "none",
        zIndex: "2147483646",
        boxSizing: "border-box",
      });
      document.body.appendChild(box);
    }
  }, rects);

  await page.waitForTimeout(80);
  return async () => {
    await page.evaluate(() => {
      document
        .querySelectorAll("[data-koma-atlas-highlight]")
        .forEach((el) => el.remove());
    });
  };
}

/**
 * Computes the clipped viewport bounding box for a shot's crop specification.
 */
async function computeClipRect(page, crop) {
  if (!crop || crop.mode === "viewport") {
    return null;
  }
  if (crop.rect) {
    return clampClip(crop.rect);
  }

  const pad = normalizePadding(crop.padding);

  if (Array.isArray(crop.selectors) && crop.selectors.length > 0) {
    const boxes = [];
    for (const sel of crop.selectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0) {
        const box = await loc.boundingBox();
        if (box && box.width > 0 && box.height > 0) boxes.push(box);
      }
    }
    if (boxes.length === 0) return null;
    const minX = Math.min(...boxes.map((b) => b.x));
    const minY = Math.min(...boxes.map((b) => b.y));
    const maxX = Math.max(...boxes.map((b) => b.x + b.width));
    const maxY = Math.max(...boxes.map((b) => b.y + b.height));
    return clampClip({
      x: minX - pad.left,
      y: minY - pad.top,
      width: maxX - minX + pad.left + pad.right,
      height: maxY - minY + pad.top + pad.bottom,
    });
  }

  if (crop.selector) {
    const loc =
      typeof crop.index === "number"
        ? page.locator(crop.selector).nth(crop.index)
        : page.locator(crop.selector).first();
    if ((await loc.count()) === 0) return null;
    const box = await loc.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    return clampClip({
      x: box.x - pad.left,
      y: box.y - pad.top,
      width: box.width + pad.left + pad.right,
      height: box.height + pad.top + pad.bottom,
    });
  }

  return null;
}

function clampClip(rect) {
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const maxWidth = VIEWPORT.width - x;
  const maxHeight = VIEWPORT.height - y;
  const width = Math.max(16, Math.min(maxWidth, Math.ceil(rect.width)));
  const height = Math.max(16, Math.min(maxHeight, Math.ceil(rect.height)));
  return { x, y, width, height };
}

/**
 * Uploads realistic sample manga pages into the left sidebar dropzone once so
 * canvas/sidebar/export controls are active and visually meaningful.
 */
async function ensureSamplePagesLoaded(page) {
  const existing = await page
    .locator('[data-tour="dashboard-sidebar"] li img[alt="thumb"]')
    .count();
  if (existing > 0) return;

  const sampleCandidates = [
    path.join(repoRoot, "apps/tauri/e2e/fixtures/pages/page-1.png"),
    path.join(repoRoot, "apps/tauri/e2e/fixtures/pages/page-2.png"),
  ].filter((p) => fs.existsSync(p));

  if (sampleCandidates.length === 0) {
    const fallback = path.join(
      repoRoot,
      "packages/interface/src/assets/benchmarks/detection-bubble-shapes.png",
    );
    if (fs.existsSync(fallback)) sampleCandidates.push(fallback);
  }
  if (sampleCandidates.length === 0) return;

  const fileInput = page
    .locator('[data-tour="dashboard-dropzone"] input[type="file"]')
    .first();
  if ((await fileInput.count()) > 0) {
    await fileInput.setInputFiles(sampleCandidates);
    await page
      .locator('[data-tour="dashboard-sidebar"] li img[alt="thumb"]')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => undefined);
    await page.waitForTimeout(450);
  }
}

function renderAtlasMarkdown(manifest) {
  const lines = [
    "# KŌMA Studio UI Visual Atlas (Discord Support Bot Knowledge Base)",
    "",
    `Generated from KŌMA Studio **v${manifest.version}** (theme: \`${manifest.theme}\`, locale: \`${manifest.locale}\`).`,
    "",
    "To regenerate after UI changes or when adding new screens, edit `scripts/ui-atlas/shots.mjs` and run:",
    "",
    "```bash",
    "bun run ui-atlas:capture",
    "```",
    "",
    "## Step-by-Step Visual Guides",
    "",
  ];

  for (const guide of manifest.guides) {
    lines.push(`### ${guide.title} (\`${guide.id}\`)`);
    lines.push("");
    lines.push(guide.summary);
    lines.push("");
    lines.push(`- **Keywords:** ${guide.keywords.join(", ")}`);
    lines.push(`- **Steps:** ${guide.shotIds.map((id, i) => `${i + 1}. \`${id}\``).join(" -> ")}`);
    lines.push("");
  }

  lines.push("## Captured UI Screenshots");
  lines.push("");

  for (const shot of manifest.shots) {
    lines.push(`### ${shot.title} (\`${shot.id}\`)`);
    lines.push("");
    lines.push(`- **Category:** \`${shot.category}\``);
    lines.push(`- **File:** \`apps/discord-support-bot/ui-atlas/${shot.file}\` (${shot.width}x${shot.height})`);
    lines.push(`- **Description:** ${shot.description}`);
    lines.push(`- **Keywords:** ${shot.keywords.join(", ")}`);
    if (shot.relatedFiles.length > 0) {
      lines.push(`- **Related source:** ${shot.relatedFiles.map((f) => `\`${f}\``).join(", ")}`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

function runCheckMode() {
  if (!fs.existsSync(manifestPath)) {
    console.error(`[ui-atlas] Missing manifest: ${manifestPath}`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const shotIds = new Set(manifest.shots.map((s) => s.id));
  let errors = 0;

  for (const shot of manifest.shots) {
    const imgPath = path.join(atlasRoot, shot.file);
    if (!fs.existsSync(imgPath)) {
      console.error(`[ui-atlas] Missing image for '${shot.id}': ${imgPath}`);
      errors++;
    } else if (fs.statSync(imgPath).size === 0) {
      console.error(`[ui-atlas] Empty image for '${shot.id}': ${imgPath}`);
      errors++;
    }
  }

  for (const guide of manifest.guides) {
    for (const id of guide.shotIds) {
      if (!shotIds.has(id)) {
        console.error(
          `[ui-atlas] Guide '${guide.id}' references missing shot '${id}'`,
        );
        errors++;
      }
    }
  }

  if (errors > 0) {
    console.error(`[ui-atlas] Validation failed with ${errors} error(s).`);
    process.exit(1);
  }
  console.log(
    `[ui-atlas] OK — ${manifest.shots.length} shots and ${manifest.guides.length} guides verified (v${manifest.version}).`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.list) {
    console.log("Registered UI Atlas shots:\n");
    for (const shot of UI_SHOTS) {
      console.log(`  - ${shot.id.padEnd(32)} [${shot.category}] ${shot.title}`);
    }
    console.log(`\nTotal: ${UI_SHOTS.length} shots, ${UI_GUIDES.length} guides.`);
    return;
  }

  if (opts.check) {
    runCheckMode();
    return;
  }

  const selectedShots = UI_SHOTS.filter((shot) => {
    if (opts.only && !opts.only.has(shot.id)) return false;
    if (opts.category && shot.category.toLowerCase() !== opts.category) {
      return false;
    }
    return true;
  });

  if (selectedShots.length === 0) {
    console.error("[ui-atlas] No shots matched the filter.");
    process.exit(1);
  }

  fs.mkdirSync(imagesDir, { recursive: true });

  // Preserve existing shot dimensions/records if doing a partial `--only` run.
  let existingShotsById = new Map();
  if ((opts.only || opts.category) && fs.existsSync(manifestPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      for (const s of prev.shots ?? []) {
        existingShotsById.set(s.id, s);
      }
    } catch {
      // ignore corrupt previous manifest
    }
  }

  const require = createRequire(path.join(tauriAppRoot, "package.json"));
  const { chromium } = require("@playwright/test");
  const chromiumPath = chromium.executablePath();
  if (!fs.existsSync(chromiumPath)) {
    console.error(`[ui-atlas] Playwright Chromium missing at ${chromiumPath}`);
    process.exit(1);
  }

  const vitePort = opts.viteUrl ? null : await findFreePort(opts.port ?? 43880);
  const viteUrl = opts.viteUrl ?? `http://127.0.0.1:${vitePort}`;
  const mockLocalApiUrl = "http://127.0.0.1:43901";

  let viteChild = null;
  const viteLogs = [];
  if (opts.viteUrl) {
    console.log(`[ui-atlas] Reusing Vite UI server at ${viteUrl}...`);
  } else {
    console.log(`[ui-atlas] Starting Vite UI server on ${viteUrl}...`);
    viteChild = spawn(
      process.platform === "win32" ? "cmd.exe" : "bun",
      process.platform === "win32" ? ["/d", "/s", "/c", "bun run dev"] : ["run", "dev"],
      {
        cwd: tauriAppRoot,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          VITE_PORT: String(vitePort),
          VITE_PLAYWRIGHT_WEB_ACCESS: "1",
          VITE_REACT_SCAN: "0",
          VITE_AUTH_DISABLED: "1",
          VITE_AUTH_API_URL: "http://127.0.0.1:3001",
          VITE_LOCAL_API_URL: mockLocalApiUrl,
        },
      },
    );
    viteChild.stdout.on("data", (d) => viteLogs.push(String(d)));
    viteChild.stderr.on("data", (d) => viteLogs.push(String(d)));
  }

  let browser = null;
  try {
    await waitForHttp(`${viteUrl}/e2e/index.html`, 90_000);
    console.log("[ui-atlas] Vite ready. Launching Chromium...");

    const mockHost = createAtlasMockHost({ repoRoot });
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: DEVICE_SCALE_FACTOR,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();

    await page.addInitScript(() => {
      localStorage.setItem(
        "koma_theme",
        JSON.stringify({ state: { theme: "dark", family: "noir" }, version: 2 }),
      );
      localStorage.setItem("koma-studio.locale.v1", "en");
      localStorage.setItem(
        "koma-studio.tool-tips.v1",
        JSON.stringify({ enabled: false }),
      );
      const now = new Date().toISOString();
      localStorage.setItem(
        "koma-studio.calibration-offer.v1",
        JSON.stringify({ answeredAt: now }),
      );
      const onboardingPayload = JSON.stringify({
        version: "2026-11-onboarding-v1",
        status: "completed",
        lastStepId: "finish",
        updatedAt: now,
      });
      const tourPayload = JSON.stringify({
        tourVersion: "2026-04-dashboard-v1",
        status: "completed",
        seenAt: now,
      });
      const modeGuidePayload = JSON.stringify({
        version: "2026-03-dashboard-context-guides",
        status: "completed",
        seenAt: now,
      });
      const modeKeys = [
        "aio",
        "aio:auto",
        "aio:manual",
        "cleaner",
        "typesetter",
        "typesetter:auto",
        "typesetter:manual",
        "translator",
        "stitch",
        "split",
        "watermark",
        "enhance",
        "optimizer",
        "blogger",
        "imgur",
        "guides",
        "resources",
      ];
      for (const scope of ["local-offline-user", "guest", "local-dev-user", "koma-atlas-user"]) {
        localStorage.setItem(`koma-studio.onboarding.v1:${scope}`, onboardingPayload);
        localStorage.setItem(`koma-studio.dashboard-tour.v1:${scope}`, tourPayload);
        for (const mk of modeKeys) {
          localStorage.setItem(
            `koma-studio.dashboard-mode-guide.v1:${scope}:${mk}`,
            modeGuidePayload,
          );
        }
      }
    });

    await installBackendApiMocks(page, mockLocalApiUrl);
    await page.exposeBinding("__komaE2EHostCall", (_src, channel, args) =>
      mockHost.handle(channel, args),
    );

    const bootErrors = [];
    const failedRequests = [];
    let completedRequests = 0;
    const pendingUrls = new Set();
    page.on("pageerror", (err) => bootErrors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        bootErrors.push(`console.error: ${msg.text()}`);
      }
    });
    page.on("request", (req) => pendingUrls.add(req.url()));
    page.on("requestfinished", (req) => {
      pendingUrls.delete(req.url());
      completedRequests++;
    });
    page.on("requestfailed", (req) => {
      pendingUrls.delete(req.url());
      failedRequests.push(`${req.url()} (${req.failure()?.errorText ?? "failed"})`);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(`${viteUrl}/e2e/index.html#/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    const bootProgressTimer = setInterval(() => {
      console.log(`[ui-atlas] Loading UI modules... (${completedRequests} requests finished)`);
    }, 15_000);
    try {
      await page.locator(".koma-dash").waitFor({ state: "attached", timeout: 240_000 });
      await page.waitForTimeout(1000);
      // Dismiss any first-run onboarding modal if it auto-opened.
      const skipBtn = page.locator('[role="dialog"] button').filter({ hasText: /Skip Setup|Pular/i }).first();
      if ((await skipBtn.count()) > 0) {
        await skipBtn.click().catch(() => undefined);
        await page.waitForTimeout(350);
      } else if ((await page.locator('[role="dialog"]').count()) > 0) {
        await page.keyboard.press("Escape");
        await page.waitForTimeout(350);
      }
      await page
        .locator('button[role="tab"][data-mode="aio"]')
        .waitFor({ state: "visible", timeout: 60_000 });
    } catch (bootErr) {
      await page.screenshot({ path: path.join(atlasRoot, "_boot-debug.png") }).catch(() => undefined);
      const debugInfo = await page.evaluate(() => ({
        text: document.body.innerText.slice(0, 600),
        tabs: Array.from(document.querySelectorAll('[role="tab"]')).map((el) => ({
          mode: el.getAttribute("data-mode"),
          text: el.textContent,
          visible: el.getBoundingClientRect().width > 0,
        })),
        dialogs: document.querySelectorAll('[role="dialog"]').length,
        hasHeader: !!document.querySelector("header"),
      }));
      console.error("[ui-atlas] Boot diagnostics:", {
        url: page.url(),
        completedRequests,
        debugInfo,
        bootErrors: bootErrors.slice(0, 15),
        failedRequests: failedRequests.slice(0, 15),
      });
      throw bootErr;
    } finally {
      clearInterval(bootProgressTimer);
    }
    await page.waitForTimeout(800);

    // Dismiss any first-run onboarding modal if present.
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    const capturedById = new Map(existingShotsById);
    const failures = [];

    for (const shot of selectedShots) {
      process.stdout.write(`[ui-atlas] Capturing ${shot.id}... `);
      try {
        if (shot.needsSamplePages) {
          await ensureSamplePagesLoaded(page);
        }
        await shot.setup({ page, repoRoot, viewport: VIEWPORT });

        const removeHighlight = await applyHighlight(
          page,
          shot.crop?.highlight,
          Boolean(shot.crop?.highlightFirst),
        );

        const clip = await computeClipRect(page, shot.crop);
        const relFile = `images/${shot.id}.png`;
        const absFile = path.join(atlasRoot, relFile);

        await page.screenshot({
          path: absFile,
          ...(clip ? { clip } : { fullPage: false }),
          animations: "disabled",
        });

        await removeHighlight();

        const width = Math.round((clip?.width ?? VIEWPORT.width) * DEVICE_SCALE_FACTOR);
        const height = Math.round((clip?.height ?? VIEWPORT.height) * DEVICE_SCALE_FACTOR);

        capturedById.set(shot.id, {
          id: shot.id,
          title: shot.title,
          category: shot.category,
          description: shot.description,
          file: relFile,
          width,
          height,
          keywords: shot.keywords,
          relatedFiles: shot.relatedFiles ?? [],
        });

        console.log(`OK (${width}x${height})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`FAILED (${msg})`);
        failures.push({ id: shot.id, error: msg });
      }
    }

    // Order manifest shots according to UI_SHOTS declaration order.
    const orderedShots = [];
    for (const shot of UI_SHOTS) {
      const record = capturedById.get(shot.id);
      if (record) orderedShots.push(record);
    }

    const availableIds = new Set(orderedShots.map((s) => s.id));
    const validGuides = UI_GUIDES.map((g) => ({
      ...g,
      shotIds: g.shotIds.filter((id) => availableIds.has(id)),
    })).filter((g) => g.shotIds.length > 0);

    const manifest = {
      schemaVersion: 1,
      version: mockHost.version,
      generatedAt: new Date().toISOString(),
      theme: "noir-dark",
      locale: "en",
      shots: orderedShots,
      guides: validGuides,
    };

    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.writeFileSync(markdownPath, renderAtlasMarkdown(manifest), "utf8");

    console.log(
      `\n[ui-atlas] Wrote ${orderedShots.length} shots and ${validGuides.length} guides to ${atlasRoot}`,
    );

    if (failures.length > 0) {
      console.error(`[ui-atlas] ${failures.length} shot(s) failed:`);
      for (const f of failures) {
        console.error(`  - ${f.id}: ${f.error}`);
      }
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    killTree(viteChild);
  }
}

main().catch((err) => {
  console.error("[ui-atlas] Fatal error:", err);
  process.exit(1);
});
