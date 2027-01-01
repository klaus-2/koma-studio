/** @typedef {import("./capture-ui-atlas.mjs").CaptureContext} CaptureContext */

export const UI_GUIDES = [
  {
    id: "download-models",
    title: "How to Configure and Download AI Models",
    summary:
      "Open Manage Models in the right AIO sidebar, browse the Model Vault, and click Install on a model card.",
    keywords: [
      "download models",
      "install model",
      "baixar modelos",
      "instalar modelo",
      "configurar modelos",
      "onde baixar",
      "aonde baixo",
      "gerenciar modelos",
      "manage models",
      "model vault",
      "model manager",
    ],
    shotIds: [
      "aio-sidebar-manage-models",
      "model-manager-modal",
      "model-card-install",
    ],
  },
  {
    id: "change-model-storage",
    title: "How to Change the Model Storage Folder",
    summary:
      "Open Model Manager from the right sidebar and use the Change Folder / Open Folder controls in the bottom disk bar.",
    keywords: [
      "model folder",
      "storage folder",
      "change folder",
      "pasta dos modelos",
      "mudar pasta",
      "diretorio modelos",
      "model vault path",
      "disk space",
      "espaco em disco",
      "KOMA_MODELS_ROOT",
    ],
    shotIds: [
      "aio-sidebar-manage-models",
      "model-manager-storage-folder",
    ],
  },
  {
    id: "configure-cloud-providers",
    title: "How to Configure Cloud / Free API Keys and Custom LLM Providers",
    summary:
      "Open the Translation or OCR Model Manager and configure Free Cloud Providers (BYOK) or add a Custom OpenAI-compatible LLM profile.",
    keywords: [
      "api key",
      "chave api",
      "gemini",
      "groq",
      "openrouter",
      "ollama",
      "free provider",
      "cloud provider",
      "custom llm",
      "provedor gratuito",
      "byok",
    ],
    shotIds: [
      "aio-sidebar-manage-models",
      "model-manager-cloud-providers",
    ],
  },
  {
    id: "import-and-run-aio",
    title: "How to Import Pages and Run the AIO Pipeline",
    summary:
      "Drop manga/webtoon pages in the left sidebar, pick source/target languages and stage models in the AIO panel, and run the pipeline.",
    keywords: [
      "import pages",
      "upload",
      "importar paginas",
      "adicionar imagens",
      "run aio",
      "rodar aio",
      "traduzir automatico",
      "pipeline",
      "comecar",
      "getting started",
    ],
    shotIds: [
      "left-sidebar-import",
      "aio-panel-overview",
    ],
  },
  {
    id: "export-pages-and-psd",
    title: "How to Export Finished Pages, Archives (ZIP/CBZ/PDF), or PSD",
    summary:
      "Open the topbar Export menu to choose PNG/JPG/WebP, bundle format (ZIP/CBZ/CB7/PDF), naming pattern, or layered PSD export.",
    keywords: [
      "export",
      "exportar",
      "download",
      "salvar",
      "psd",
      "photoshop",
      "cbz",
      "pdf",
      "zip",
      "webp",
      "naming pattern",
    ],
    shotIds: [
      "topbar-export-button",
      "topbar-download-menu",
      "topbar-download-psd",
    ],
  },
  {
    id: "remove-watermarks",
    title: "Remove Watermarks Before AIO",
    summary:
      "Mark a few sample pages, estimate the watermark and find matching areas across the chapter. Review the boxes and protect any text. Run Qwen on the marked pages. To repeat one page, save its result and redo that page. Review the result before sending it to the workspace.",
    keywords: ["dewatermark", "remove watermark", "remover marca d'água", "pré-AIO", "manual"],
    shotIds: ["aio-dewatermark-entry", "mode-dewatermark-manual", "mode-dewatermark-samples", "mode-dewatermark-qwen", "mode-dewatermark-retry"],
  },
  {
    id: "clean-pages",
    title: "How to Use the Cleaner Mode (Auto AI Clean & Manual Brush)",
    summary:
      "Switch to Cleaner in the topbar and use automatic inpainting or manual brush/healing/eraser tools in the right sidebar.",
    keywords: [
      "cleaner",
      "clean",
      "limpar",
      "limpeza",
      "inpaint",
      "inpainting",
      "redraw",
      "brush",
      "pincel",
      "lama",
    ],
    shotIds: [
      "topbar-navigation",
      "mode-cleaner-panel",
      "aio-clean-qwen",
    ],
  },
  {
    id: "typeset-text",
    title: "How to Use the Typesetter Mode (Fonts, Styles & Text Effects)",
    summary:
      "Switch to Typesetter in the topbar to edit fonts, sizing, outlines, shadows, effects, and typography presets.",
    keywords: [
      "typesetter",
      "typeset",
      "tipografia",
      "fonte",
      "font",
      "texto",
      "outline",
      "contorno",
      "shadow",
      "sombra",
      "vertical text",
    ],
    shotIds: [
      "topbar-navigation",
      "mode-typesetter-panel",
      "settings-typographer",
    ],
  },
  {
    id: "translate-pages",
    title: "How to Use the Translator Mode",
    summary:
      "Switch to Translator in the topbar to translate detected regions or raw text in Visual or Text workspace mode.",
    keywords: [
      "translator",
      "tradutor",
      "traduzir",
      "translation",
      "traducao",
      "glossary",
      "glossario",
      "sfx",
    ],
    shotIds: [
      "topbar-navigation",
      "mode-translator-panel",
    ],
  },
  {
    id: "change-theme-and-language",
    title: "How to Change Theme (Noir / Classic / Dark / Light) and Language",
    summary:
      "Open the User Menu in the top-right corner for quick dark/light & language switching, or open Settings -> General for Noir/Classic theme and accent colors.",
    keywords: [
      "theme",
      "tema",
      "noir",
      "classic",
      "dark mode",
      "light mode",
      "idioma",
      "language",
      "portugues",
      "english",
      "accent color",
      "cor",
      "ui scale",
    ],
    shotIds: [
      "topbar-user-menu",
      "settings-general-appearance",
    ],
  },
  {
    id: "configure-runtime-and-updates",
    title: "How to Check App Updates & Configure the AI Runtime (CUDA / DirectML / CPU)",
    summary:
      "Open the User Menu -> Settings and switch to the Runtime tab to check updates, switch Stable/Beta channel, or install/repair the Python AI runtime profile.",
    keywords: [
      "runtime",
      "sidecar",
      "python",
      "cuda",
      "directml",
      "amd",
      "nvidia",
      "gpu",
      "update",
      "atualizar",
      "beta",
      "stable",
      "updater",
    ],
    shotIds: [
      "topbar-user-menu",
      "settings-runtime",
    ],
  },
  {
    id: "configure-performance-and-cache",
    title: "How to Tune Performance, GPU/VRAM, Threads, and Cache",
    summary:
      "Open Settings -> Performance to configure sidecar CPU threads, GPU offload, workspace autosave, and clear caches.",
    keywords: [
      "performance",
      "desempenho",
      "vram",
      "memoria",
      "memory",
      "cache",
      "threads",
      "autosave",
      "lento",
      "slow",
      "oom",
    ],
    shotIds: [
      "settings-nav-tabs",
      "settings-performance",
    ],
  },
  {
    id: "customize-shortcuts",
    title: "How to View and Customize Keyboard Shortcuts",
    summary:
      "Click the Keyboard icon in the topbar to open the Shortcut Center modal and search or rebind hotkeys.",
    keywords: [
      "shortcut",
      "shortcuts",
      "atalho",
      "atalhos",
      "hotkey",
      "keybind",
      "teclado",
      "keyboard",
    ],
    shotIds: [
      "topbar-shortcuts-button",
      "shortcut-center-modal",
    ],
  },
  {
    id: "utilities-webtoon-and-enhance",
    title: "How to Access Utilities (Stitch, Split, Watermark, Enhance, Optimizer)",
    summary:
      "Open the Utilities dropdown in the topbar to switch to Stitch, Split, Watermark, Enhance/Upscaler, Optimizer, Blogger, or Imgur.",
    keywords: [
      "utilities",
      "utilitarios",
      "stitch",
      "juntar",
      "split",
      "cortar",
      "fatiar",
      "watermark",
      "marca dagua",
      "enhance",
      "upscale",
      "melhorar",
      "optimizer",
      "otimizar",
      "webtoon",
    ],
    shotIds: [
      "topbar-utilities-menu",
      "mode-enhance-panel",
    ],
  },
  {
    id: "integrations-and-presets",
    title: "How to Configure Integrations (Discord RPC, Webhook, Blogger, Imgur) or AIO Presets",
    summary:
      "Open Settings -> Integrations for Discord Rich Presence, webhooks, and publishing, or Settings -> Presets to save default AIO model combinations.",
    keywords: [
      "integrations",
      "integracoes",
      "discord rpc",
      "rich presence",
      "webhook",
      "blogger",
      "imgur",
      "mcp",
      "presets",
      "predefinicoes",
    ],
    shotIds: [
      "settings-presets",
      "settings-integrations",
    ],
  },
];

/**
 * @param {CaptureContext} ctx
 */
async function ensureDashboard(ctx) {
  const { page } = ctx;
  const hash = await page.evaluate(() => window.location.hash);
  if (!hash.startsWith("#/dashboard")) {
    await page.evaluate(() => {
      window.location.hash = "/dashboard";
    });
    await page.locator('[data-tour="topbar-main-nav"]').waitFor({
      state: "visible",
      timeout: 15_000,
    });
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(220);
}

/**
 * @param {CaptureContext} ctx
 * @param {string} mode
 */
async function switchMainMode(ctx, mode) {
  await ensureDashboard(ctx);
  const tab = ctx.page.locator(`button[role="tab"][data-mode="${mode}"]`);
  await tab.click();
  await ctx.page.waitForTimeout(350);
}

/**
 * @param {CaptureContext} ctx
 * @param {string} labelRegex
 */
async function switchUtilityMode(ctx, labelRegex) {
  await ensureDashboard(ctx);
  await ctx.page.locator('[data-tour="topbar-utils-trigger"]').click();
  await ctx.page.locator('[data-tour="topbar-utils-panel"]').waitFor({
    state: "visible",
    timeout: 5_000,
  });
  await ctx.page
    .locator('[data-tour="topbar-utils-panel"] [role="menuitemradio"]')
    .filter({ hasText: labelRegex })
    .first()
    .click();
  await ctx.page.waitForTimeout(400);
}

/**
 * @param {CaptureContext} ctx
 * @param {number} tabIndex
 */
async function openSettingsTab(ctx, tabIndex) {
  const { page } = ctx;
  const backBtn = page.locator("button").filter({ hasText: /Back to Dashboard|Voltar/i }).first();
  if ((await backBtn.count()) === 0) {
    await page.evaluate(() => {
      window.location.hash = "/settings";
    });
    await backBtn.waitFor({ state: "visible", timeout: 25_000 });
    await page.waitForTimeout(350);
  }
  await page.locator('nav[role="tablist"] button[role="tab"]').nth(tabIndex).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(450);
}

/**
 * @param {CaptureContext} ctx
 * @param {number} stageTabIndex
 */
async function revealAioModelsSection(ctx, stageTabIndex = 0) {
  await switchMainMode(ctx, "aio");
  const rightPanel = ctx.page.locator('[data-tour="dashboard-tools-panel"]');
  const scrollBox = rightPanel.locator(".custom-scrollbar").first();
  await scrollBox.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await ctx.page.waitForTimeout(300);

  const stageTabs = rightPanel.locator(".koma-aio-stage-tabs__bar .koma-aio-stage-tab");
  if ((await stageTabs.count()) > stageTabIndex) {
    await stageTabs.nth(stageTabIndex).click();
    await ctx.page.waitForTimeout(250);
    await scrollBox.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await ctx.page.waitForTimeout(200);
  }
}

/**
 * @param {CaptureContext} ctx
 * @param {"detect" | "ocr" | "translation" | "segment" | "clean"} stage
 */
async function openAioModelManager(ctx, stage = "translation") {
  const tabIndexByStage = {
    detect: 0,
    ocr: 1,
    translation: 2,
    segment: 3,
    clean: 4,
  };
  await revealAioModelsSection(ctx, tabIndexByStage[stage] ?? 2);

  const rightPanel = ctx.page.locator('[data-tour="dashboard-tools-panel"]');
  const manageBtn = rightPanel
    .locator(".koma-stage-config button")
    .filter({ hasText: /Models|Manage|Modelos|Gerenciar/i })
    .first();
  await manageBtn.click();
  await ctx.page.locator("#mm-title").waitFor({ state: "visible", timeout: 12_000 });
  await ctx.page.waitForTimeout(450);
}

async function showWatermarkSamples(ctx) {
  await switchMainMode(ctx, "aio");
  const { page } = ctx;
  await page.getByRole("button", { name: "Select areas manually" }).click();
  await page.getByLabel("Watermark position").selectOption("anywhere");
}

async function showQwenTools(ctx) {
  await showWatermarkSamples(ctx);
  const { page } = ctx;
  await page.getByLabel("Repair model").selectOption("qwen");
  const install = page.getByRole("button", { name: /Install Qwen-Image/ });
  const protect = page.getByRole("button", { name: "Protect text" });
  await install.or(protect).first().waitFor();
  if (await install.isVisible()) {
    await install.click();
    await page.getByRole("progressbar", { name: "Qwen-Image" }).waitFor();
    await page.evaluate((modelId) => {
      const { __e2eDispatchModelEvent: dispatchModelEvent } = window;
      dispatchModelEvent({ type: "completed", modelId, version: "1.1.0", installedAt: new Date().toISOString() });
    }, "qwen_image_2_1_sdcpp");
  }
  await protect.waitFor();
  if (await page.locator(".koma-dw-user-box").count()) return;
  const thumbs = page.locator(".koma-dw-strip button[aria-label$='.png']");
  for (const thumb of (await thumbs.all()).slice(0, 2)) {
    await thumb.click();
    const frame = page.locator(".koma-dw-canvas-frame:visible");
    const rect = await frame.boundingBox();
    if (!rect) throw new Error("Missing watermark canvas");
    await page.mouse.move(rect.x + 20, rect.y + 40);
    await page.mouse.down();
    await page.mouse.move(rect.x + 125, rect.y + 82);
    await page.mouse.up();
    await frame.locator(".koma-dw-user-box").first().waitFor();
  }
}

export const UI_SHOTS = [
  {
    id: "dashboard-overview",
    title: "KŌMA Studio Main Workspace Overview",
    category: "navigation",
    description:
      "Full KŌMA Studio dashboard showing the top navigation bar (AIO, Cleaner, Typesetter, Translator, Utilities, Export, User Menu), left page sidebar, center canvas stage, and right tools panel.",
    keywords: [
      "dashboard",
      "overview",
      "interface",
      "workspace",
      "main screen",
      "tela inicial",
      "visao geral",
      "layout",
    ],
    relatedFiles: ["packages/interface/src/pages/Dashboard.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
    },
    crop: { mode: "viewport" },
  },
  {
    id: "topbar-navigation",
    title: "Top Navigation Bar (Modes, Utilities, Info, View & Export)",
    category: "navigation",
    description:
      "Close-up of the topbar showing main production tabs (AIO, Cleaner, Typesetter, Translator), Utilities & Info dropdowns, Zoom, Batch Threads, Paginated/Long-Strip view toggle, Undo/Redo, Export, Shortcuts, and User Menu.",
    keywords: [
      "topbar",
      "navigation",
      "tabs",
      "modes",
      "barra superior",
      "menu",
      "aio",
      "cleaner",
      "typesetter",
      "translator",
      "zoom",
      "batch threads",
      "long strip",
      "paginated",
    ],
    relatedFiles: ["packages/interface/src/pages/KomaTopbarNoir.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
    },
    crop: {
      selector: "header",
      padding: { top: 0, right: 0, bottom: 24, left: 0 },
    },
  },
  {
    id: "topbar-utilities-menu",
    title: "Topbar Utilities Dropdown (Stitch, Split, Watermark, Enhance, Optimizer, Blogger, Imgur)",
    category: "utilities",
    description:
      "The Utilities dropdown open in the topbar, listing Stitch, Split, Watermark, Enhance (Upscaler), Optimizer, Blogger, and Imgur.",
    keywords: [
      "utilities",
      "utilitarios",
      "stitch",
      "split",
      "watermark",
      "enhance",
      "upscale",
      "optimizer",
      "blogger",
      "imgur",
      "menu utilitarios",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaNavGroupDropdownNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page.locator('[data-tour="topbar-utils-trigger"]').click();
      await ctx.page.locator('[data-tour="topbar-utils-panel"]').waitFor({
        state: "visible",
        timeout: 5_000,
      });
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selectors: ['[data-tour="topbar-utils-trigger"]', '[data-tour="topbar-utils-panel"]'],
      padding: { top: 18, right: 48, bottom: 28, left: 48 },
      highlight: '[data-tour="topbar-utils-trigger"]',
    },
  },
  {
    id: "topbar-info-menu",
    title: "Topbar Info Dropdown (Guides & Resources)",
    category: "navigation",
    description:
      "The Info dropdown in the topbar providing quick access to built-in Guides and Scanlation Resources.",
    keywords: [
      "info",
      "guides",
      "guias",
      "resources",
      "recursos",
      "tutoriais",
      "ajuda",
      "help",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaNavGroupDropdownNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page.locator('[data-tour="topbar-info-trigger"]').click();
      await ctx.page.locator('[data-tour="topbar-info-panel"]').waitFor({
        state: "visible",
        timeout: 5_000,
      });
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selectors: ['[data-tour="topbar-info-trigger"]', '[data-tour="topbar-info-panel"]'],
      padding: { top: 18, right: 48, bottom: 28, left: 48 },
      highlight: '[data-tour="topbar-info-trigger"]',
    },
  },
  {
    id: "topbar-user-menu",
    title: "Top-Right User Menu (Language, Theme, Settings, Workspace Export/Import, Rankings)",
    category: "navigation",
    description:
      "Top-right user menu open, showing quick Language switcher, Dark/Light theme buttons, Settings/Profile, Export/Import/Close Workspace, Onboarding, Replay Tour, Scanlation Feed, and Model Rankings.",
    keywords: [
      "user menu",
      "profile",
      "settings",
      "configuracoes",
      "language",
      "idioma",
      "dark mode",
      "light mode",
      "export workspace",
      "import workspace",
      "onboarding",
      "tour",
      "rankings",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaTopbarUserMenuNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page.locator('[data-tour="topbar-user-trigger"]').click();
      await ctx.page.locator('[data-tour="topbar-user-panel"]').waitFor({
        state: "visible",
        timeout: 5_000,
      });
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selectors: ['[data-tour="topbar-user-trigger"]', '[data-tour="topbar-user-panel"]'],
      padding: { top: 14, right: 20, bottom: 24, left: 56 },
      highlight: '[data-tour="topbar-user-trigger"]',
    },
  },
  {
    id: "topbar-shortcuts-button",
    title: "Topbar Keyboard Shortcuts Button",
    category: "shortcuts",
    description:
      "Close-up of the top-right topbar controls highlighting the Keyboard Shortcuts button next to Export and User Menu.",
    keywords: [
      "shortcuts button",
      "keyboard icon",
      "atalhos",
      "onde ficam os atalhos",
      "keybinds",
    ],
    relatedFiles: ["packages/interface/src/pages/KomaTopbarNoir.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
    },
    crop: {
      selector: 'header button[aria-label*="Shortcut" i], header button[aria-label*="Atalho" i]',
      padding: { top: 14, right: 160, bottom: 36, left: 220 },
      highlight: 'header button[aria-label*="Shortcut" i], header button[aria-label*="Atalho" i]',
    },
  },

  {
    id: "left-sidebar-import",
    title: "Left Sidebar — Page List, Upload Dropzone & Watch Folder",
    category: "workspace",
    description:
      "Left sidebar showing loaded chapter pages (reorder, rotate, remove, multi-select), the drag-and-drop image/archive upload zone (PNG/JPG/WebP/ZIP/CBZ/PDF), and Watch Folder toggle.",
    keywords: [
      "left sidebar",
      "sidebar esquerda",
      "upload",
      "import",
      "importar",
      "adicionar imagens",
      "dropzone",
      "watch folder",
      "monitorar pasta",
      "pages",
      "paginas",
      "chapters",
      "capitulos",
      "reorder",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/noir/DashboardLeftSidebarNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
    },
    crop: {
      selector: '[data-tour="dashboard-sidebar"]',
      padding: { top: 0, right: 40, bottom: 0, left: 0 },
      highlight: '[data-tour="dashboard-dropzone"]',
    },
  },

  {
    id: "aio-link-pages",
    title: "Link pages in the AIO sidebar",
    category: "aio",
    description:
      "Click the link to join the next page, or drag it to the last page in the group. AIO processes the strip and splits it back into pages on export.",
    keywords: [
      "link pages",
      "link page",
      "merge pages",
      "join pages",
      "page link",
      "page group",
      "linked pages",
      "unlink pages",
      "aio page linking",
      "same chapter",
      "contiguous pages",
      "vertical strip",
      "vincular paginas",
      "vincular pagina",
      "unir paginas",
      "juntar paginas",
      "agrupar paginas",
      "grupo de paginas",
      "desvincular paginas",
      "paginas vinculadas",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/noir/DashboardLeftSidebarNoir.tsx",
      "packages/interface/src/components/dashboard/DashboardLeftSidebarClassic.tsx",
      "packages/interface/src/pages/dashboard/lib/aio-page-links.ts",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      const sidebar = ctx.page.locator('[data-tour="dashboard-sidebar"]');
      await sidebar
        .locator('li img[alt="thumb"]')
        .nth(1)
        .waitFor({ state: "visible", timeout: 8_000 });
      const linkRow = sidebar.locator("li:has(button[data-aio-link])").first();
      await linkRow.waitFor({ state: "visible", timeout: 8_000 });
      await linkRow.scrollIntoViewIfNeeded();
      await linkRow.hover();
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selector: '[data-tour="dashboard-sidebar"] li:has(button[data-aio-link])',
      padding: { top: 42, right: 14, bottom: 78, left: 14 },
      highlight: '[data-tour="dashboard-sidebar"] li button[data-aio-link]',
      highlightFirst: true,
    },
  },
  {
    id: "aio-review-tools",
    title: "Review translations and retouch pages",
    category: "aio",
    description: "Use Original, Cleaned and Translated above the AIO preview to compare layers. Inpaint brushes away leftover marks on the background. Use Ctrl+Z to undo a stroke. Text labels toggles the dark captions. Chapter preview displays pages edge to edge for review without changing exports.",
    keywords: ["inpaint", "undo", "ctrl z", "chapter preview", "text labels", "original", "cleaned", "retocar", "desfazer", "ver capítulo", "rótulos", "tira contínua"],
    relatedFiles: ["packages/interface/src/pages/dashboard/sections/stage-grid/AioReviewBar.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      await ctx.page.locator('[data-tour="aio-review-tools"]').waitFor();
    },
    crop: {
      selector: '[data-tour="aio-review-tools"]',
      highlight: '[data-tour="aio-review-tools"]',
      padding: { top: 30, right: 20, bottom: 80, left: 20 },
    },
  },
  {
    id: "aio-panel-overview",
    title: "AIO Right Sidebar — Languages, Presets & Pipeline Stages",
    category: "aio",
    description:
      "Full right sidebar in AIO mode showing source/target language selectors, pipeline presets, Auto/Manual mode toggle, stage toggles, and the Run AIO button.",
    keywords: [
      "aio",
      "all in one",
      "pipeline",
      "right sidebar",
      "painel direito",
      "source language",
      "target language",
      "idioma",
      "run aio",
      "rodar",
      "presets",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx",
      "packages/interface/src/components/dashboard/noir/DashboardRightSidebarNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      const scrollBox = ctx.page
        .locator('[data-tour="dashboard-tools-panel"] .custom-scrollbar')
        .first();
      await scrollBox.evaluate((el) => {
        el.scrollTop = 0;
      });
      await ctx.page.waitForTimeout(250);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 0, right: 0, bottom: 0, left: 48 },
    },
  },
  {
    id: "aio-sidebar-manage-models",
    title: "Step 1: 'Manage Models' Button in the Right AIO Sidebar",
    category: "models",
    description:
      "Zoomed-in view of the right AIO sidebar around the stage model selector, highlighting the 'Manage Models' button that opens the Model Vault for downloading and configuring AI models.",
    keywords: [
      "manage models",
      "gerenciar modelos",
      "baixar modelos",
      "configurar modelos",
      "download models",
      "onde baixar",
      "aonde baixo",
      "sidebar",
      "model selector",
      "aio models",
    ],
    relatedFiles: [
      "packages/interface/src/components/AioStageModelControls/StageModelSelect.tsx",
      "packages/interface/src/components/AioStageModelControls/TranslationModelControl.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await revealAioModelsSection(ctx, 2);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"] section:has(.koma-stage-config)',
      padding: { top: 24, right: 16, bottom: 20, left: 56 },
      highlight:
        '[data-tour="dashboard-tools-panel"] .koma-stage-config button:has-text("Models"), [data-tour="dashboard-tools-panel"] .koma-stage-config button:has-text("Manage")',
      highlightFirst: true,
    },
  },
  {
    id: "model-manager-modal",
    title: "Step 2: Model Manager (Model Vault) Open",
    category: "models",
    description:
      "The Model Vault modal open showing installed count, Benchmark Explorer button, hardware compatibility bar, source/language/status filters, local model cards, and bottom disk space + storage folder bar.",
    keywords: [
      "model manager",
      "model vault",
      "gerenciador de modelos",
      "baixar modelos",
      "instalar modelos",
      "hardware compatibility",
      "filters",
      "install all",
      "check updates",
      "benchmarks",
    ],
    relatedFiles: [
      "packages/interface/src/components/ModelManagerModal/noir/ModelManagerModalNoir.tsx",
      "packages/interface/src/components/ModelManagerModal/noir/ModelManagerHeaderNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await openAioModelManager(ctx, "translation");
    },
    crop: {
      selector: '[role="dialog"] > div',
      padding: { top: 18, right: 24, bottom: 18, left: 24 },
    },
  },
  {
    id: "model-card-install",
    title: "Step 3: Model Card & 'Install' Button",
    category: "models",
    description:
      "Close-up of an uninstalled AI model card inside the Model Vault showing model name, stage, GPU/CPU tag, file size, hardware fit, and the highlighted crimson 'Install' button.",
    keywords: [
      "install model",
      "instalar modelo",
      "baixar modelo",
      "download button",
      "botao instalar",
      "model card",
      "card do modelo",
      "vram",
      "recommended",
    ],
    relatedFiles: [
      "packages/interface/src/components/ModelManagerModal/noir/ModelCardNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await openAioModelManager(ctx, "translation");
      const card = ctx.page
        .locator('[role="dialog"] article[data-install-status="not_installed"]')
        .first();
      await card.scrollIntoViewIfNeeded();
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selector: '[role="dialog"] article[data-install-status="not_installed"]',
      index: 0,
      padding: { top: 28, right: 32, bottom: 28, left: 32 },
      highlight:
        '[role="dialog"] article[data-install-status="not_installed"] footer button:has-text("Install")',
      highlightFirst: true,
    },
  },
  {
    id: "model-card-installed-select",
    title: "Installed Model Card — 'Use / Active' & 'Remove' Controls",
    category: "models",
    description:
      "Close-up of an already-installed model card inside the Model Vault highlighting the 'Use / Active' selection button and the 'Remove' (uninstall) button.",
    keywords: [
      "select model",
      "selecionar modelo",
      "ativar modelo",
      "uninstall",
      "desinstalar",
      "remover modelo",
      "installed model",
    ],
    relatedFiles: [
      "packages/interface/src/components/ModelManagerModal/noir/ModelCardNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await openAioModelManager(ctx, "detect");
      const card = ctx.page
        .locator(
          '[role="dialog"] article[data-install-status="installed"], [role="dialog"] article[data-install-status="update_available"]',
        )
        .first();
      await card.scrollIntoViewIfNeeded();
      await ctx.page.waitForTimeout(300);
    },
    crop: {
      selector:
        '[role="dialog"] article[data-install-status="installed"], [role="dialog"] article[data-install-status="update_available"]',
      index: 0,
      padding: { top: 28, right: 32, bottom: 28, left: 32 },
      highlight:
        '[role="dialog"] article[data-install-status="installed"] footer button, [role="dialog"] article[data-install-status="update_available"] footer button',
      highlightFirst: true,
    },
  },
  {
    id: "model-manager-storage-folder",
    title: "Model Vault Footer — Disk Space & Custom Storage Folder ('Change Folder')",
    category: "models",
    description:
      "Close-up of the Model Manager footer highlighting free disk space, installed model count, current Model Vault folder path, and the 'Change' / 'Reset' / 'Open Folder' buttons plus 'Check Updates' and 'Install All'.",
    keywords: [
      "storage folder",
      "change folder",
      "mudar pasta",
      "pasta dos modelos",
      "diretorio",
      "disk space",
      "espaco em disco",
      "model vault path",
      "open folder",
      "abrir pasta",
      "install all",
    ],
    relatedFiles: [
      "packages/interface/src/components/ModelManagerModal/noir/DiskSpaceIndicatorNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await openAioModelManager(ctx, "detect");
    },
    crop: {
      selector: '[role="dialog"] > div > footer',
      padding: { top: 24, right: 16, bottom: 16, left: 16 },
      highlight:
        '[role="dialog"] > div > footer button:has-text("Change"), [role="dialog"] > div > footer button:has-text("Alterar")',
      highlightFirst: true,
    },
  },
  {
    id: "model-manager-cloud-providers",
    title: "Model Manager — Cloud / Free API Providers & Custom LLM Profiles",
    category: "models",
    description:
      "Cloud Models section inside the Translation / OCR Model Manager showing Free Cloud Providers (BYOK API keys such as Gemini, Groq, OpenRouter) and the 'Add Custom' OpenAI-compatible LLM profile button.",
    keywords: [
      "cloud models",
      "cloud providers",
      "free providers",
      "api key",
      "chave api",
      "byok",
      "gemini",
      "groq",
      "openrouter",
      "ollama",
      "custom llm",
      "provedor gratuito",
    ],
    relatedFiles: [
      "packages/interface/src/components/ModelManagerModal/noir/ModelManagerModalNoir.tsx",
      "packages/interface/src/components/dashboard/FreeProviderManagerSection.tsx",
      "packages/interface/src/components/dashboard/CustomLlmProfilesManagerSection.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await openAioModelManager(ctx, "translation");
      const cloudBtn = ctx.page
        .locator('[role="dialog"] button')
        .filter({ hasText: /^Cloud$/i })
        .first();
      if ((await cloudBtn.count()) > 0) {
        await cloudBtn.click();
        await ctx.page.waitForTimeout(300);
      }
    },
    crop: {
      selector: '[role="dialog"] > div',
      padding: { top: 16, right: 20, bottom: 16, left: 20 },
      highlight: '[role="dialog"] button:has-text("Custom"), [role="dialog"] button:has-text("Add")',
      highlightFirst: true,
    },
  },

  {
    id: "mode-cleaner-panel",
    title: "Cleaner Mode — AI Inpainting & Manual Brush / Mask Tools",
    category: "cleaner",
    description:
      "Cleaner mode right sidebar showing AI inpainting model controls, mask/brush size, healing/redraw tools, and Clean controls.",
    keywords: [
      "cleaner",
      "clean",
      "limpar",
      "limpeza",
      "inpainting",
      "lama",
      "brush",
      "pincel",
      "mask",
      "mascara",
      "redraw",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/CleanerToolsPanel.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "cleaner");
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "mode-typesetter-panel",
    title: "Typesetter Mode — Fonts, Auto-Fit, Outline, Shadow & Effects",
    category: "typesetter",
    description:
      "Typesetter mode right sidebar showing typography presets, font family, font size / auto-fit, color & gradient fills, outline, shadow, orientation, and text effects.",
    keywords: [
      "typesetter",
      "typeset",
      "tipografia",
      "font",
      "fonte",
      "outline",
      "contorno",
      "shadow",
      "sombra",
      "effects",
      "efeitos",
      "vertical text",
      "auto fit",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/TypesetterToolsPanel.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "typesetter");
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "mode-translator-panel",
    title: "Translator Mode — Languages, Model Selection & Visual/Text Toggle",
    category: "translator",
    description:
      "Translator mode right sidebar showing Visual vs Text workspace toggle, source/target languages, translation model/provider picker, SFX/glossary options, and translate actions.",
    keywords: [
      "translator",
      "tradutor",
      "traduzir",
      "translation",
      "traducao",
      "text mode",
      "visual mode",
      "glossary",
      "glossario",
      "sfx",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/TranslatorToolsPanel.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "translator");
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },

  {
    id: "topbar-export-button",
    title: "Step 1: Topbar Export / Download Button",
    category: "export",
    description:
      "Close-up of the topbar highlighting the crimson Export / Download button.",
    keywords: [
      "export button",
      "download button",
      "botao exportar",
      "onde exportar",
      "salvar paginas",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
    },
    crop: {
      selector: '[data-tour="topbar-download-trigger"]',
      padding: { top: 14, right: 180, bottom: 40, left: 220 },
      highlight: '[data-tour="topbar-download-trigger"]',
    },
  },
  {
    id: "topbar-download-menu",
    title: "Step 2: Export Menu — Image Format, Quality, Naming Pattern & Archive (ZIP/CBZ/CB7/PDF)",
    category: "export",
    description:
      "Export dropdown open showing Quick Export presets, image format (PNG/JPEG/WebP), quality, bundle format (PDF/CBZ/CB7/ZIP), file naming pattern, AIO text/inpainted inclusions, and Download Package button.",
    keywords: [
      "export menu",
      "exportar",
      "download",
      "png",
      "jpeg",
      "webp",
      "pdf",
      "cbz",
      "cb7",
      "zip",
      "naming pattern",
      "padrao de nome",
      "inpainted",
      "text only",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      const trigger = ctx.page.locator('[data-tour="topbar-download-trigger"]');
      const disabled = await trigger.isDisabled();
      if (!disabled) {
        await trigger.click();
        await ctx.page.locator('[data-tour="topbar-download-panel"]').waitFor({
          state: "visible",
          timeout: 5_000,
        });
        await ctx.page.waitForTimeout(300);
      }
    },
    crop: {
      selectors: [
        '[data-tour="topbar-download-trigger"]',
        '[data-tour="topbar-download-panel"]',
      ],
      padding: { top: 14, right: 32, bottom: 24, left: 48 },
      highlight: '[data-tour="topbar-download-trigger"]',
    },
  },
  {
    id: "topbar-download-psd",
    title: "Export Menu — Layered PSD Export Options",
    category: "export",
    description:
      "Lower section of the Export menu scrolled to show PSD Export settings: compression (RLE/ZIP/Raw), DPI, OCR overlay, individual crops, raw/translated text layers, Photoshop text layers, and metadata JSON.",
    keywords: [
      "psd",
      "photoshop",
      "export psd",
      "exportar psd",
      "camadas",
      "layers",
      "dpi",
      "photoshop text layers",
    ],
    relatedFiles: [
      "packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuPsdSectionNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      const trigger = ctx.page.locator('[data-tour="topbar-download-trigger"]');
      if (!(await trigger.isDisabled())) {
        await trigger.click();
        const panel = ctx.page.locator('[data-tour="topbar-download-panel"]');
        await panel.waitFor({ state: "visible", timeout: 5_000 });
        const scroll = panel.locator(".koma-noir-scrollbar").first();
        await scroll.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        await ctx.page.waitForTimeout(300);
      }
    },
    crop: {
      selector: '[data-tour="topbar-download-panel"]',
      padding: { top: 16, right: 24, bottom: 20, left: 24 },
    },
  },

  {
    id: "mode-stitch-panel",
    title: "Stitch Utility — Long-Strip / Webtoon Image Stitcher",
    category: "utilities",
    description:
      "Stitch tool panel in the right sidebar for combining multiple vertical webtoon/manhwa strips into continuous images.",
    keywords: [
      "stitch",
      "juntar",
      "unir",
      "long strip",
      "webtoon",
      "manhwa",
      "vertical",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchUtilityMode(ctx, /Stitch|Juntar|Costurar/i);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "mode-split-panel",
    title: "Split Utility — Smart Webtoon / Tall Page Splitter",
    category: "utilities",
    description:
      "Split tool panel in the right sidebar for slicing tall webtoon strips into clean pages with smart gutter detection.",
    keywords: [
      "split",
      "cortar",
      "fatiar",
      "dividir",
      "webtoon",
      "gutter",
      "slice",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchUtilityMode(ctx, /Split|Dividir|Cortar/i);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "mode-watermark-panel",
    title: "Watermark Utility — Text & Image Watermarking",
    category: "utilities",
    description:
      "Watermark tool panel in the right sidebar for stamping scanlation group logos or text watermarks across pages.",
    keywords: [
      "watermark",
      "marca dagua",
      "logo",
      "carimbo",
      "stamp",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchUtilityMode(ctx, /Watermark|Marca/i);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "aio-dewatermark-entry",
    title: "AIO Sidebar — Remove Watermarks First",
    category: "aio",
    description:
      "Visible even before opening a chapter. Load a page to select areas manually. With multiple pages, you can enable automatic removal before detection and OCR.",
    keywords: ["dewatermark", "remove watermarks first", "remover marcas d'água", "antes do AIO", "automatic removal", "remoção automática", "selecionar áreas manualmente"],
    relatedFiles: ["packages/interface/src/pages/dashboard/sections/DewatermarkEntryButton.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      await ctx.page.getByRole("button", { name: "Select areas manually" }).scrollIntoViewIfNeeded();
    },
    crop: {
      selector: '[data-tour="aio-dewatermark"]',
      highlight: '[data-tour="aio-dewatermark"]',
      padding: { top: 70, right: 28, bottom: 90, left: 28 },
    },
  },
  {
    id: "mode-dewatermark-manual",
    title: "Remove Watermark — Manual Selection and Repair",
    category: "utilities",
    description:
      "Install Qwen-Image 2.1 Turbo directly in any position mode. The optional download includes sd-cli. Mark areas in orange and protect text in green before using Qwen. To repair repeated marks, estimate them, find matching areas and review the boxes before starting the batch. Cleaner fills the entire selection and can erase details.",
    keywords: ["dewatermark", "only my boxes", "marca d'água", "seleção manual", "retocar", "edited page", "Qwen-Image", "sd-cli", "install Qwen", "instalar Qwen", "protect text", "proteger texto", "find matching areas", "buscar áreas correspondentes", "repair marked pages", "em lote", "discard repair", "descartar retoque"],
    relatedFiles: ["packages/interface/src/components/dashboard/dewatermark/DewatermarkEstimatePanel.tsx", "packages/interface/src/components/dashboard/dewatermark/DewatermarkQwenButton.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchMainMode(ctx, "aio");
      await ctx.page.getByRole("button", { name: "Select areas manually" }).click();
      const choice = ctx.page.getByLabel("Watermark position");
      await choice.selectOption("manual");
      await ctx.page.getByLabel("Repair model").selectOption("cleaner");
      await ctx.page.getByRole("button", { name: "Import edited page" }).scrollIntoViewIfNeeded();
    },
    crop: {
      selector: "#koma-watermark-toolbox-host",
      highlight: '[data-tour="dewatermark-repair"]',
      padding: { top: 48, right: 0, bottom: 0, left: 32 },
    },
  },
  {
    id: "mode-dewatermark-samples",
    title: "Choose Watermark Samples",
    category: "utilities",
    description: "In chapters over five pages, draw boxes or tick the thumbnails of at least two sample pages. Choose Samples, then Ctrl-click a thumbnail or Shift-click to select a range. Use all pages only changes samples. Clear samples keeps existing repair boxes. Find matching areas always searches every page after estimation.",
    keywords: ["watermark samples", "use all pages", "clear samples", "shift select", "amostras", "todas as páginas", "limpar amostras"],
    relatedFiles: ["packages/interface/src/components/dashboard/dewatermark/dewatermarkSamples.ts"],
    needsSamplePages: true,
    setup: showWatermarkSamples,
    crop: {
      selector: '[data-tour="dewatermark-samples"]',
      highlight: '[data-tour="dewatermark-samples"]',
      padding: { top: 80, right: 20, bottom: 125, left: 20 },
    },
  },
  {
    id: "mode-dewatermark-qwen",
    title: "Qwen-Image — Batch Repair and Text Protection",
    category: "utilities",
    description:
      "Estimate a logo, then use Find matching areas to suggest boxes throughout the chapter. Select Cleaner or Qwen-Image under Repair model. In Repair batch, tick pages or turn on Include all pages with boxes. The count on the batch button shows the remaining pages. Protect text keeps pixels inside green boxes. Redo this page uses the selected model.",
    keywords: ["Qwen-Image", "batch", "anywhere on the page", "protect text", "lote", "proteger texto", "caixas verdes", "include all pages with boxes"],
    relatedFiles: ["packages/interface/src/components/dashboard/dewatermark/DewatermarkQwenButton.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await showQwenTools(ctx);
      await ctx.page.getByRole("button", { name: /Repair pending pages with Qwen/ }).scrollIntoViewIfNeeded();
    },
    crop: {
      selector: '[data-tour="dewatermark-qwen"]',
      highlight: '[data-tour="dewatermark-qwen"]',
      padding: { top: 52, right: 18, bottom: 32, left: 18 },
    },
  },
  {
    id: "mode-dewatermark-retry",
    title: "Save and Redo One Page with Qwen",
    category: "utilities",
    description: "Redo this page with Qwen starts from the latest result even before Save current result. Save marks the current result as kept for the page. Undo last pass returns to the previous result. Restore original page removes the working copy. Send to workspace or export to keep the result after leaving the editor.",
    keywords: ["Qwen", "save current result", "redo this page", "undo last pass", "second pass", "salvar resultado", "refazer página", "segundo passe", "desfazer"],
    relatedFiles: ["packages/interface/src/components/dashboard/dewatermark/DewatermarkEstimatePanel.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await showQwenTools(ctx);
      const { page } = ctx;
      await page.getByRole("button", { name: "Repair with Qwen-Image" }).click();
      await page.getByRole("button", { name: "Save current result" }).click();
      await page.getByRole("button", { name: "Redo this page with Qwen" }).click();
      await page.getByRole("button", { name: "Undo last pass" }).scrollIntoViewIfNeeded();
    },
    crop: {
      selector: '[data-tour="dewatermark-page-result"]',
      highlight: '[data-tour="dewatermark-page-result"]',
      padding: { top: 20, right: 16, bottom: 300, left: 16 },
    },
  },
  {
    id: "aio-clean-qwen",
    title: "Clean Image with the Installed Qwen Model",
    category: "cleaner",
    description: "In the AIO Clean Image tab, leave Automatic AI Clean off. Choose the installed Qwen-Image 2.1 Turbo to clean inside the segmentation or brush mask. The same choice is available in Assisted Cleaner. Qwen processes pages sequentially and is for research and evaluation only.",
    keywords: ["Qwen", "clean image", "mask", "assisted cleaner", "limpar imagem", "máscara", "limpeza assistida"],
    relatedFiles: ["packages/interface/src/components/dashboard/CleanImageModelSelect.tsx", "packages/interface/src/pages/dashboard/sections/AioStageConfigBody.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await showQwenTools(ctx);
      await revealAioModelsSection(ctx, 4);
      const config = ctx.page.locator('[data-tour="dashboard-aio-stage-config"]');
      const select = config.locator("select").filter({ has: ctx.page.locator("option", { hasText: "Qwen-Image 2.1 Turbo" }) });
      const key = await select.locator("option", { hasText: "Qwen-Image 2.1 Turbo" }).getAttribute("value");
      if (!key) throw new Error("Missing installed Qwen-Image option");
      await select.selectOption(key);
      await select.scrollIntoViewIfNeeded();
    },
    crop: {
      selector: '[data-tour="dashboard-aio-stage-config"]',
      highlight: '[data-tour="dashboard-aio-stage-config"] select',
      highlightFirst: true,
      padding: { top: 16, right: 8, bottom: 14, left: 8 },
    },
  },
  {
    id: "mode-enhance-panel",
    title: "Enhance Utility — AI Upscaler & Image Restoration",
    category: "utilities",
    description:
      "Enhance tool panel in the right sidebar showing AI upscaling models, Enhance Model Manager trigger, scale factor, and denoise/sharpen options.",
    keywords: [
      "enhance",
      "upscale",
      "upscaler",
      "melhorar",
      "qualidade",
      "resolucao",
      "esrgan",
      "real-esrgan",
      "waifu2x",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/EnhanceToolsPanel.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchUtilityMode(ctx, /Enhance|Melhorar|Aprimorar/i);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },
  {
    id: "mode-optimizer-panel",
    title: "Optimizer Utility — Batch Image Compression & Format Conversion",
    category: "utilities",
    description:
      "Optimizer tool panel in the right sidebar for compressing and converting pages to WebP/JPEG/PNG with target file size or quality.",
    keywords: [
      "optimizer",
      "otimizar",
      "compress",
      "comprimir",
      "tamanho",
      "webp",
      "reduce size",
    ],
    relatedFiles: [
      "packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await switchUtilityMode(ctx, /Optim|Otimiz/i);
    },
    crop: {
      selector: '[data-tour="dashboard-tools-panel"]',
      padding: { top: 56, right: 0, bottom: 0, left: 80 },
    },
  },

  {
    id: "settings-nav-tabs",
    title: "Settings Navigation Sidebar (General, Presets, Typographer, Integrations, Runtime, Performance)",
    category: "settings",
    description:
      "Settings page header and vertical tab bar showing all 6 configuration sections: 01 General, 02 Presets, 03 Typographer, 04 Integrations, 05 Runtime, and 06 Performance.",
    keywords: [
      "settings",
      "configuracoes",
      "preferencias",
      "tabs",
      "abas",
      "general",
      "presets",
      "typographer",
      "integrations",
      "runtime",
      "performance",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsPageShellNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 0);
    },
    crop: {
      selector: 'nav[role="tablist"]',
      padding: { top: 36, right: 120, bottom: 36, left: 36 },
    },
  },
  {
    id: "settings-general-appearance",
    title: "Settings -> General (Language, Theme Classic/Noir, Accent Color, UI Scale)",
    category: "settings",
    description:
      "Settings General tab scrolled to Language, Theme family (Noir / Classic), Dark/Light mode, Noir Accent color picker, UI Scale, Tool Tips, and Reset Local Settings.",
    keywords: [
      "settings general",
      "language",
      "idioma",
      "theme",
      "tema",
      "noir",
      "classic",
      "accent",
      "cor",
      "ui scale",
      "escala",
      "tool tips",
      "reset settings",
      "backups",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsGeneralTabNoir.tsx",
      "packages/interface/src/pages/settings/noir/NoirAccentSectionNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 0);
      await ctx.page.evaluate(() => window.scrollTo(0, 480));
      await ctx.page.waitForTimeout(300);
    },
    crop: { mode: "viewport" },
  },
  {
    id: "settings-presets",
    title: "Settings -> Presets (AIO Presets, Glossaries, Bubble Fit & Fixed Font Size)",
    category: "settings",
    description:
      "Settings Presets tab for creating AIO pipeline presets per language, managing Global and per-work comic Glossaries, toggling Fit text to speech bubble, setting a custom Fixed global font size (up to 512px) for new AIO text, and customizing Render Mode presets.",
    keywords: [
      "presets",
      "predefinicoes",
      "aio presets",
      "default models",
      "modelos padrao",
      "salvar configuracao",
      "glossary",
      "glossario",
      "comic glossary",
      "global font size",
      "tamanho fixo",
      "font size 160",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsPresetsTabNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 1);
    },
    crop: { mode: "viewport" },
  },
  {
    id: "settings-typographer",
    title: "Settings -> Typographer (Fonts, Typography Presets & Render Modes)",
    category: "settings",
    description:
      "Settings Typographer tab for importing custom fonts (.ttf/.otf), managing saved Typography Presets, and customizing auto Render Mode styles.",
    keywords: [
      "typographer",
      "tipografia",
      "custom fonts",
      "importar fonte",
      "adicionar fonte",
      "ttf",
      "otf",
      "render mode",
      "typography presets",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsTypographerTabNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 2);
    },
    crop: { mode: "viewport" },
  },
  {
    id: "settings-integrations",
    title: "Settings -> Integrations (Discord RPC, Webhook, Blogger, Imgur, MCP)",
    category: "settings",
    description:
      "Settings Integrations tab for configuring Discord Rich Presence, Discord Webhooks, Blogger/Imgur publishing credentials, and external integrations.",
    keywords: [
      "integrations",
      "integracoes",
      "discord rpc",
      "rich presence",
      "webhook",
      "blogger",
      "imgur",
      "mcp",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsIntegrationsTabNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 3);
    },
    crop: { mode: "viewport" },
  },
  {
    id: "settings-runtime",
    title: "Settings -> Runtime (App Updates, Stable/Beta Channel & Python AI Engine)",
    category: "settings",
    description:
      "Settings Runtime tab showing App Updates (Check Now, Stable vs Beta channel) and the local Python AI Runtime Engine profile installer (NVIDIA CUDA, DirectML, CPU).",
    keywords: [
      "runtime",
      "updates",
      "atualizacao",
      "atualizar",
      "check for updates",
      "beta",
      "stable",
      "python",
      "sidecar",
      "cuda",
      "directml",
      "gpu",
      "engine",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsRuntimeTabNoir.tsx",
      "packages/interface/src/components/runtime/RuntimeProfileSection.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 4);
    },
    crop: { mode: "viewport" },
  },
  {
    id: "settings-performance",
    title: "Settings -> Performance (CPU Threads, VRAM / Working Resolution, Cache & Calibration)",
    category: "settings",
    description:
      "Settings Performance tab for tuning sidecar CPU threads, idle engine timeout, working resolution megapixels, hardware calibration, and clearing local caches.",
    keywords: [
      "performance",
      "desempenho",
      "threads",
      "vram",
      "working resolution",
      "cache",
      "limpar cache",
      "idle timeout",
      "calibration",
      "slow",
      "lento",
      "gpu",
    ],
    relatedFiles: [
      "packages/interface/src/pages/settings/noir/SettingsPerformanceTabNoir.tsx",
      "packages/interface/src/pages/settings/noir/SettingsCacheSectionNoir.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await openSettingsTab(ctx, 5);
    },
    crop: { mode: "viewport" },
  },

  {
    id: "shortcut-center-modal",
    title: "Keyboard Shortcuts Center Modal",
    category: "shortcuts",
    description:
      "Shortcut Center modal showing searchable keyboard shortcuts across workspace, canvas, tools, and modes with custom rebinding and reset controls.",
    keywords: [
      "shortcut center",
      "keyboard shortcuts",
      "atalhos",
      "hotkeys",
      "rebind",
      "remapeamento",
      "teclado",
    ],
    relatedFiles: [
      "packages/interface/src/components/ShortcutCenterModalNoir.tsx",
    ],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page
        .locator('header button[aria-label*="Shortcut" i], header button[aria-label*="Atalho" i]')
        .first()
        .click();
      await ctx.page.locator('[role="dialog"]').waitFor({
        state: "visible",
        timeout: 8_000,
      });
      await ctx.page.waitForTimeout(350);
    },
    crop: {
      selector: '[role="dialog"] > div',
      padding: { top: 20, right: 24, bottom: 20, left: 24 },
    },
  },
  {
    id: "command-palette-modal",
    title: "Command Palette (Ctrl+K)",
    category: "shortcuts",
    description:
      "Quick Command Palette modal opened with Ctrl+K for jumping to modes, settings, actions, and workspace commands from the keyboard.",
    keywords: [
      "command palette",
      "ctrl+k",
      "paleta de comandos",
      "quick search",
      "busca rapida",
    ],
    relatedFiles: ["packages/interface/src/components/CommandPaletteNoir.tsx"],
    needsSamplePages: true,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page.keyboard.press("Control+k");
      await ctx.page.waitForTimeout(350);
    },
    crop: {
      selector: '[role="dialog"] > div, [data-command-palette]',
      padding: { top: 24, right: 32, bottom: 24, left: 32 },
    },
  },
  {
    id: "onboarding-modal",
    title: "Studio Setup / Onboarding Wizard (Style, Tiers, Models, Stages, Tools)",
    category: "onboarding",
    description:
      "The 7-step Studio Setup wizard for first-time configuration of Visual Style (Classic/Noir), Accent Color, Color Mode, Interface Language, Hardware Tiers, and Recommended Models.",
    keywords: [
      "onboarding",
      "studio setup",
      "wizard",
      "first run",
      "configuracao inicial",
      "guia inicial",
      "setup",
    ],
    relatedFiles: [
      "packages/interface/src/components/onboarding/OnboardingModal.tsx",
    ],
    needsSamplePages: false,
    setup: async (ctx) => {
      await ensureDashboard(ctx);
      await ctx.page.locator('[data-tour="topbar-user-trigger"]').click();
      await ctx.page.locator('[data-tour="topbar-user-onboarding"]').waitFor({
        state: "visible",
        timeout: 5_000,
      });
      await ctx.page.locator('[data-tour="topbar-user-onboarding"]').click();
      await ctx.page.locator('[role="dialog"]').waitFor({
        state: "visible",
        timeout: 8_000,
      });
      await ctx.page.waitForTimeout(450);
    },
    crop: {
      selector: '[role="dialog"]',
      padding: { top: 18, right: 24, bottom: 18, left: 24 },
    },
  },
  {
    id: "model-rankings-page",
    title: "Model Rankings & Quality Benchmarks Page",
    category: "models",
    description:
      "Model Rankings page comparing detection, OCR, translation, segmentation, and cleaning models across languages, quality scores, and latency.",
    keywords: [
      "rankings",
      "model rankings",
      "benchmark",
      "benchmarks",
      "qual melhor modelo",
      "best model",
      "comparacao",
      "compare models",
    ],
    relatedFiles: ["packages/interface/src/pages/ModelRankings.tsx"],
    needsSamplePages: false,
    setup: async (ctx) => {
      await ctx.page.evaluate(() => {
        window.location.hash = "/model-rankings";
      });
      await ctx.page.waitForTimeout(600);
    },
    crop: { mode: "viewport" },
  },
];
