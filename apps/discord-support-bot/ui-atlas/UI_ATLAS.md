# KŌMA Studio UI Visual Atlas (Discord Support Bot Knowledge Base)

Generated from KŌMA Studio **v1.9.2-beta.7** (theme: `noir-dark`, locale: `en`).

To regenerate after UI changes or when adding new screens, edit `scripts/ui-atlas/shots.mjs` and run:

```bash
bun run ui-atlas:capture
```

## Step-by-Step Visual Guides

### How to Configure and Download AI Models (`download-models`)

Open Manage Models in the right AIO sidebar, browse the Model Vault, and click Install on a model card.

- **Keywords:** download models, install model, baixar modelos, instalar modelo, configurar modelos, onde baixar, aonde baixo, gerenciar modelos, manage models, model vault, model manager
- **Steps:** 1. `aio-sidebar-manage-models` -> 2. `model-manager-modal` -> 3. `model-card-install`

### How to Change the Model Storage Folder (`change-model-storage`)

Open Model Manager from the right sidebar and use the Change Folder / Open Folder controls in the bottom disk bar.

- **Keywords:** model folder, storage folder, change folder, pasta dos modelos, mudar pasta, diretorio modelos, model vault path, disk space, espaco em disco, KOMA_MODELS_ROOT
- **Steps:** 1. `aio-sidebar-manage-models` -> 2. `model-manager-storage-folder`

### How to Configure Cloud / Free API Keys and Custom LLM Providers (`configure-cloud-providers`)

Open the Translation or OCR Model Manager and configure Free Cloud Providers (BYOK) or add a Custom OpenAI-compatible LLM profile.

- **Keywords:** api key, chave api, gemini, groq, openrouter, ollama, free provider, cloud provider, custom llm, provedor gratuito, byok
- **Steps:** 1. `aio-sidebar-manage-models` -> 2. `model-manager-cloud-providers`

### How to Import Pages and Run the AIO Pipeline (`import-and-run-aio`)

Drop manga/webtoon pages in the left sidebar, pick source/target languages and stage models in the AIO panel, and run the pipeline.

- **Keywords:** import pages, upload, importar paginas, adicionar imagens, run aio, rodar aio, traduzir automatico, pipeline, comecar, getting started
- **Steps:** 1. `left-sidebar-import` -> 2. `aio-panel-overview`

### How to Export Finished Pages, Archives (ZIP/CBZ/PDF), or PSD (`export-pages-and-psd`)

Open the topbar Export menu to choose PNG/JPG/WebP, bundle format (ZIP/CBZ/CB7/PDF), naming pattern, or layered PSD export.

- **Keywords:** export, exportar, download, salvar, psd, photoshop, cbz, pdf, zip, webp, naming pattern
- **Steps:** 1. `topbar-export-button` -> 2. `topbar-download-menu` -> 3. `topbar-download-psd`

### Remove Watermarks Before AIO (`remove-watermarks`)

Mark a few sample pages, estimate the watermark and find matching areas across the chapter. Review the boxes and protect any text. Run Qwen on the marked pages. To repeat one page, save its result and redo that page. Review the result before sending it to the workspace.

- **Keywords:** dewatermark, remove watermark, remover marca d'água, pré-AIO, manual
- **Steps:** 1. `aio-dewatermark-entry` -> 2. `mode-dewatermark-manual` -> 3. `mode-dewatermark-samples` -> 4. `mode-dewatermark-qwen` -> 5. `mode-dewatermark-retry`

### How to Use the Cleaner Mode (Auto AI Clean & Manual Brush) (`clean-pages`)

Switch to Cleaner in the topbar and use automatic inpainting or manual brush/healing/eraser tools in the right sidebar.

- **Keywords:** cleaner, clean, limpar, limpeza, inpaint, inpainting, redraw, brush, pincel, lama
- **Steps:** 1. `topbar-navigation` -> 2. `mode-cleaner-panel` -> 3. `aio-clean-qwen`

### How to Use the Typesetter Mode (Fonts, Styles & Text Effects) (`typeset-text`)

Switch to Typesetter in the topbar to edit fonts, sizing, outlines, shadows, effects, and typography presets.

- **Keywords:** typesetter, typeset, tipografia, fonte, font, texto, outline, contorno, shadow, sombra, vertical text
- **Steps:** 1. `topbar-navigation` -> 2. `mode-typesetter-panel` -> 3. `settings-typographer`

### How to Use the Translator Mode (`translate-pages`)

Switch to Translator in the topbar to translate detected regions or raw text in Visual or Text workspace mode.

- **Keywords:** translator, tradutor, traduzir, translation, traducao, glossary, glossario, sfx
- **Steps:** 1. `topbar-navigation` -> 2. `mode-translator-panel`

### How to Change Theme (Noir / Classic / Dark / Light) and Language (`change-theme-and-language`)

Open the User Menu in the top-right corner for quick dark/light & language switching, or open Settings -> General for Noir/Classic theme and accent colors.

- **Keywords:** theme, tema, noir, classic, dark mode, light mode, idioma, language, portugues, english, accent color, cor, ui scale
- **Steps:** 1. `topbar-user-menu` -> 2. `settings-general-appearance`

### How to Check App Updates & Configure the AI Runtime (CUDA / DirectML / CPU) (`configure-runtime-and-updates`)

Open the User Menu -> Settings and switch to the Runtime tab to check updates, switch Stable/Beta channel, or install/repair the Python AI runtime profile.

- **Keywords:** runtime, sidecar, python, cuda, directml, amd, nvidia, gpu, update, atualizar, beta, stable, updater
- **Steps:** 1. `topbar-user-menu` -> 2. `settings-runtime`

### How to Tune Performance, GPU/VRAM, Threads, and Cache (`configure-performance-and-cache`)

Open Settings -> Performance to configure sidecar CPU threads, GPU offload, workspace autosave, and clear caches.

- **Keywords:** performance, desempenho, vram, memoria, memory, cache, threads, autosave, lento, slow, oom
- **Steps:** 1. `settings-nav-tabs` -> 2. `settings-performance`

### How to View and Customize Keyboard Shortcuts (`customize-shortcuts`)

Click the Keyboard icon in the topbar to open the Shortcut Center modal and search or rebind hotkeys.

- **Keywords:** shortcut, shortcuts, atalho, atalhos, hotkey, keybind, teclado, keyboard
- **Steps:** 1. `topbar-shortcuts-button` -> 2. `shortcut-center-modal`

### How to Access Utilities (Stitch, Split, Watermark, Enhance, Optimizer) (`utilities-webtoon-and-enhance`)

Open the Utilities dropdown in the topbar to switch to Stitch, Split, Watermark, Enhance/Upscaler, Optimizer, Blogger, or Imgur.

- **Keywords:** utilities, utilitarios, stitch, juntar, split, cortar, fatiar, watermark, marca dagua, enhance, upscale, melhorar, optimizer, otimizar, webtoon
- **Steps:** 1. `topbar-utilities-menu` -> 2. `mode-enhance-panel`

### How to Configure Integrations (Discord RPC, Webhook, Blogger, Imgur) or AIO Presets (`integrations-and-presets`)

Open Settings -> Integrations for Discord Rich Presence, webhooks, and publishing, or Settings -> Presets to save default AIO model combinations.

- **Keywords:** integrations, integracoes, discord rpc, rich presence, webhook, blogger, imgur, mcp, presets, predefinicoes
- **Steps:** 1. `settings-presets` -> 2. `settings-integrations`

## Captured UI Screenshots

### KŌMA Studio Main Workspace Overview (`dashboard-overview`)

- **Category:** `navigation`
- **File:** `apps/discord-support-bot/ui-atlas/images/dashboard-overview.png` (2300x1250)
- **Description:** Full KŌMA Studio dashboard showing the top navigation bar (AIO, Cleaner, Typesetter, Translator, Utilities, Export, User Menu), left page sidebar, center canvas stage, and right tools panel.
- **Keywords:** dashboard, overview, interface, workspace, main screen, tela inicial, visao geral, layout
- **Related source:** `packages/interface/src/pages/Dashboard.tsx`

### Top Navigation Bar (Modes, Utilities, Info, View & Export) (`topbar-navigation`)

- **Category:** `navigation`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-navigation.png` (1563x100)
- **Description:** Close-up of the topbar showing main production tabs (AIO, Cleaner, Typesetter, Translator), Utilities & Info dropdowns, Zoom, Batch Threads, Paginated/Long-Strip view toggle, Undo/Redo, Export, Shortcuts, and User Menu.
- **Keywords:** topbar, navigation, tabs, modes, barra superior, menu, aio, cleaner, typesetter, translator, zoom, batch threads, long strip, paginated
- **Related source:** `packages/interface/src/pages/KomaTopbarNoir.tsx`

### Topbar Utilities Dropdown (Stitch, Split, Watermark, Enhance, Optimizer, Blogger, Imgur) (`topbar-utilities-menu`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-utilities-menu.png` (480x620)
- **Description:** The Utilities dropdown open in the topbar, listing Stitch, Split, Watermark, Enhance (Upscaler), Optimizer, Blogger, and Imgur.
- **Keywords:** utilities, utilitarios, stitch, split, watermark, enhance, upscale, optimizer, blogger, imgur, menu utilitarios
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaNavGroupDropdownNoir.tsx`

### Topbar Info Dropdown (Guides & Resources) (`topbar-info-menu`)

- **Category:** `navigation`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-info-menu.png` (480x295)
- **Description:** The Info dropdown in the topbar providing quick access to built-in Guides and Scanlation Resources.
- **Keywords:** info, guides, guias, resources, recursos, tutoriais, ajuda, help
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaNavGroupDropdownNoir.tsx`

### Top-Right User Menu (Language, Theme, Settings, Workspace Export/Import, Rankings) (`topbar-user-menu`)

- **Category:** `navigation`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-user-menu.png` (455x579)
- **Description:** Top-right user menu open, showing quick Language switcher, Dark/Light theme buttons, Settings/Profile, Export/Import/Close Workspace, Onboarding, Replay Tour, Scanlation Feed, and Model Rankings.
- **Keywords:** user menu, profile, settings, configuracoes, language, idioma, dark mode, light mode, export workspace, import workspace, onboarding, tour, rankings
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaTopbarUserMenuNoir.tsx`

### Topbar Keyboard Shortcuts Button (`topbar-shortcuts-button`)

- **Category:** `shortcuts`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-shortcuts-button.png` (515x103)
- **Description:** Close-up of the top-right topbar controls highlighting the Keyboard Shortcuts button next to Export and User Menu.
- **Keywords:** shortcuts button, keyboard icon, atalhos, onde ficam os atalhos, keybinds
- **Related source:** `packages/interface/src/pages/KomaTopbarNoir.tsx`

### Left Sidebar — Page List, Upload Dropzone & Watch Folder (`left-sidebar-import`)

- **Category:** `workspace`
- **File:** `apps/discord-support-bot/ui-atlas/images/left-sidebar-import.png` (400x1250)
- **Description:** Left sidebar showing loaded chapter pages (reorder, rotate, remove, multi-select), the drag-and-drop image/archive upload zone (PNG/JPG/WebP/ZIP/CBZ/PDF), and Watch Folder toggle.
- **Keywords:** left sidebar, sidebar esquerda, upload, import, importar, adicionar imagens, dropzone, watch folder, monitorar pasta, pages, paginas, chapters, capitulos, reorder
- **Related source:** `packages/interface/src/components/dashboard/noir/DashboardLeftSidebarNoir.tsx`

### Link pages in the AIO sidebar (`aio-link-pages`)

- **Category:** `aio`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-link-pages.png` (353x225)
- **Description:** Click the link to join the next page, or drag it to the last page in the group. AIO processes the strip and splits it back into pages on export.
- **Keywords:** link pages, link page, merge pages, join pages, page link, page group, linked pages, unlink pages, aio page linking, same chapter, contiguous pages, vertical strip, vincular paginas, vincular pagina, unir paginas, juntar paginas, agrupar paginas, grupo de paginas, desvincular paginas, paginas vinculadas
- **Related source:** `packages/interface/src/components/dashboard/noir/DashboardLeftSidebarNoir.tsx`, `packages/interface/src/components/dashboard/DashboardLeftSidebarClassic.tsx`, `packages/interface/src/pages/dashboard/lib/aio-page-links.ts`

### Review translations and retouch pages (`aio-review-tools`)

- **Category:** `aio`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-review-tools.png` (834x188)
- **Description:** Use Original, Cleaned and Translated above the AIO preview to compare layers. Inpaint brushes away leftover marks on the background. Use Ctrl+Z to undo a stroke. Text labels toggles the dark captions. Chapter preview displays pages edge to edge for review without changing exports.
- **Keywords:** inpaint, undo, ctrl z, chapter preview, text labels, original, cleaned, retocar, desfazer, ver capítulo, rótulos, tira contínua
- **Related source:** `packages/interface/src/pages/dashboard/sections/stage-grid/AioReviewBar.tsx`

### AIO Right Sidebar — Languages, Presets & Pipeline Stages (`aio-panel-overview`)

- **Category:** `aio`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-panel-overview.png` (448x1250)
- **Description:** Full right sidebar in AIO mode showing source/target language selectors, pipeline presets, Auto/Manual mode toggle, stage toggles, and the Run AIO button.
- **Keywords:** aio, all in one, pipeline, right sidebar, painel direito, source language, target language, idioma, run aio, rodar, presets
- **Related source:** `packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx`, `packages/interface/src/components/dashboard/noir/DashboardRightSidebarNoir.tsx`

### Step 1: 'Manage Models' Button in the Right AIO Sidebar (`aio-sidebar-manage-models`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-sidebar-manage-models.png` (440x683)
- **Description:** Zoomed-in view of the right AIO sidebar around the stage model selector, highlighting the 'Manage Models' button that opens the Model Vault for downloading and configuring AI models.
- **Keywords:** manage models, gerenciar modelos, baixar modelos, configurar modelos, download models, onde baixar, aonde baixo, sidebar, model selector, aio models
- **Related source:** `packages/interface/src/components/AioStageModelControls/StageModelSelect.tsx`, `packages/interface/src/components/AioStageModelControls/TranslationModelControl.tsx`

### Step 2: Model Manager (Model Vault) Open (`model-manager-modal`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-manager-modal.png` (1340x1195)
- **Description:** The Model Vault modal open showing installed count, Benchmark Explorer button, hardware compatibility bar, source/language/status filters, local model cards, and bottom disk space + storage folder bar.
- **Keywords:** model manager, model vault, gerenciador de modelos, baixar modelos, instalar modelos, hardware compatibility, filters, install all, check updates, benchmarks
- **Related source:** `packages/interface/src/components/ModelManagerModal/noir/ModelManagerModalNoir.tsx`, `packages/interface/src/components/ModelManagerModal/noir/ModelManagerHeaderNoir.tsx`

### Step 3: Model Card & 'Install' Button (`model-card-install`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-card-install.png` (663x315)
- **Description:** Close-up of an uninstalled AI model card inside the Model Vault showing model name, stage, GPU/CPU tag, file size, hardware fit, and the highlighted crimson 'Install' button.
- **Keywords:** install model, instalar modelo, baixar modelo, download button, botao instalar, model card, card do modelo, vram, recommended
- **Related source:** `packages/interface/src/components/ModelManagerModal/noir/ModelCardNoir.tsx`

### Installed Model Card — 'Use / Active' & 'Remove' Controls (`model-card-installed-select`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-card-installed-select.png` (681x350)
- **Description:** Close-up of an already-installed model card inside the Model Vault highlighting the 'Use / Active' selection button and the 'Remove' (uninstall) button.
- **Keywords:** select model, selecionar modelo, ativar modelo, uninstall, desinstalar, remover modelo, installed model
- **Related source:** `packages/interface/src/components/ModelManagerModal/noir/ModelCardNoir.tsx`

### Model Vault Footer — Disk Space & Custom Storage Folder ('Change Folder') (`model-manager-storage-folder`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-manager-storage-folder.png` (1318x160)
- **Description:** Close-up of the Model Manager footer highlighting free disk space, installed model count, current Model Vault folder path, and the 'Change' / 'Reset' / 'Open Folder' buttons plus 'Check Updates' and 'Install All'.
- **Keywords:** storage folder, change folder, mudar pasta, pasta dos modelos, diretorio, disk space, espaco em disco, model vault path, open folder, abrir pasta, install all
- **Related source:** `packages/interface/src/components/ModelManagerModal/noir/DiskSpaceIndicatorNoir.tsx`

### Model Manager — Cloud / Free API Providers & Custom LLM Profiles (`model-manager-cloud-providers`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-manager-cloud-providers.png` (1330x1190)
- **Description:** Cloud Models section inside the Translation / OCR Model Manager showing Free Cloud Providers (BYOK API keys such as Gemini, Groq, OpenRouter) and the 'Add Custom' OpenAI-compatible LLM profile button.
- **Keywords:** cloud models, cloud providers, free providers, api key, chave api, byok, gemini, groq, openrouter, ollama, custom llm, provedor gratuito
- **Related source:** `packages/interface/src/components/ModelManagerModal/noir/ModelManagerModalNoir.tsx`, `packages/interface/src/components/dashboard/FreeProviderManagerSection.tsx`, `packages/interface/src/components/dashboard/CustomLlmProfilesManagerSection.tsx`

### Cleaner Mode — AI Inpainting & Manual Brush / Mask Tools (`mode-cleaner-panel`)

- **Category:** `cleaner`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-cleaner-panel.png` (488x1250)
- **Description:** Cleaner mode right sidebar showing AI inpainting model controls, mask/brush size, healing/redraw tools, and Clean controls.
- **Keywords:** cleaner, clean, limpar, limpeza, inpainting, lama, brush, pincel, mask, mascara, redraw
- **Related source:** `packages/interface/src/components/dashboard/CleanerToolsPanel.tsx`

### Typesetter Mode — Fonts, Auto-Fit, Outline, Shadow & Effects (`mode-typesetter-panel`)

- **Category:** `typesetter`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-typesetter-panel.png` (488x1250)
- **Description:** Typesetter mode right sidebar showing typography presets, font family, font size / auto-fit, color & gradient fills, outline, shadow, orientation, and text effects.
- **Keywords:** typesetter, typeset, tipografia, font, fonte, outline, contorno, shadow, sombra, effects, efeitos, vertical text, auto fit
- **Related source:** `packages/interface/src/components/dashboard/TypesetterToolsPanel.tsx`

### Translator Mode — Languages, Model Selection & Visual/Text Toggle (`mode-translator-panel`)

- **Category:** `translator`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-translator-panel.png` (488x1250)
- **Description:** Translator mode right sidebar showing Visual vs Text workspace toggle, source/target languages, translation model/provider picker, SFX/glossary options, and translate actions.
- **Keywords:** translator, tradutor, traduzir, translation, traducao, text mode, visual mode, glossary, glossario, sfx
- **Related source:** `packages/interface/src/components/dashboard/TranslatorToolsPanel.tsx`

### Step 1: Topbar Export / Download Button (`topbar-export-button`)

- **Category:** `export`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-export-button.png` (558x108)
- **Description:** Close-up of the topbar highlighting the crimson Export / Download button.
- **Keywords:** export button, download button, botao exportar, onde exportar, salvar paginas
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuNoir.tsx`

### Step 2: Export Menu — Image Format, Quality, Naming Pattern & Archive (ZIP/CBZ/CB7/PDF) (`topbar-download-menu`)

- **Category:** `export`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-download-menu.png` (500x978)
- **Description:** Export dropdown open showing Quick Export presets, image format (PNG/JPEG/WebP), quality, bundle format (PDF/CBZ/CB7/ZIP), file naming pattern, AIO text/inpainted inclusions, and Download Package button.
- **Keywords:** export menu, exportar, download, png, jpeg, webp, pdf, cbz, cb7, zip, naming pattern, padrao de nome, inpainted, text only
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuNoir.tsx`

### Export Menu — Layered PSD Export Options (`topbar-download-psd`)

- **Category:** `export`
- **File:** `apps/discord-support-bot/ui-atlas/images/topbar-download-psd.png` (460x923)
- **Description:** Lower section of the Export menu scrolled to show PSD Export settings: compression (RLE/ZIP/Raw), DPI, OCR overlay, individual crops, raw/translated text layers, Photoshop text layers, and metadata JSON.
- **Keywords:** psd, photoshop, export psd, exportar psd, camadas, layers, dpi, photoshop text layers
- **Related source:** `packages/interface/src/pages/koma-topbar/noir/KomaTopbarDownloadMenuPsdSectionNoir.tsx`

### Stitch Utility — Long-Strip / Webtoon Image Stitcher (`mode-stitch-panel`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-stitch-panel.png` (488x1250)
- **Description:** Stitch tool panel in the right sidebar for combining multiple vertical webtoon/manhwa strips into continuous images.
- **Keywords:** stitch, juntar, unir, long strip, webtoon, manhwa, vertical
- **Related source:** `packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx`

### Split Utility — Smart Webtoon / Tall Page Splitter (`mode-split-panel`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-split-panel.png` (488x1250)
- **Description:** Split tool panel in the right sidebar for slicing tall webtoon strips into clean pages with smart gutter detection.
- **Keywords:** split, cortar, fatiar, dividir, webtoon, gutter, slice
- **Related source:** `packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx`

### Watermark Utility — Text & Image Watermarking (`mode-watermark-panel`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-watermark-panel.png` (488x1250)
- **Description:** Watermark tool panel in the right sidebar for stamping scanlation group logos or text watermarks across pages.
- **Keywords:** watermark, marca dagua, logo, carimbo, stamp
- **Related source:** `packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx`

### AIO Sidebar — Remove Watermarks First (`aio-dewatermark-entry`)

- **Category:** `aio`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-dewatermark-entry.png` (405x440)
- **Description:** Visible even before opening a chapter. Load a page to select areas manually. With multiple pages, you can enable automatic removal before detection and OCR.
- **Keywords:** dewatermark, remove watermarks first, remover marcas d'água, antes do AIO, automatic removal, remoção automática, selecionar áreas manualmente
- **Related source:** `packages/interface/src/pages/dashboard/sections/DewatermarkEntryButton.tsx`

### Remove Watermark — Manual Selection and Repair (`mode-dewatermark-manual`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-dewatermark-manual.png` (395x1250)
- **Description:** Install Qwen-Image 2.1 Turbo directly in any position mode. The optional download includes sd-cli. Mark areas in orange and protect text in green before using Qwen. To repair repeated marks, estimate them, find matching areas and review the boxes before starting the batch. Cleaner fills the entire selection and can erase details.
- **Keywords:** dewatermark, only my boxes, marca d'água, seleção manual, retocar, edited page, Qwen-Image, sd-cli, install Qwen, instalar Qwen, protect text, proteger texto, find matching areas, buscar áreas correspondentes, repair marked pages, em lote, discard repair, descartar retoque
- **Related source:** `packages/interface/src/components/dashboard/dewatermark/DewatermarkEstimatePanel.tsx`, `packages/interface/src/components/dashboard/dewatermark/DewatermarkQwenButton.tsx`

### Choose Watermark Samples (`mode-dewatermark-samples`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-dewatermark-samples.png` (333x489)
- **Description:** In chapters over five pages, draw boxes or tick the thumbnails of at least two sample pages. Choose Samples, then Ctrl-click a thumbnail or Shift-click to select a range. Use all pages only changes samples. Clear samples keeps existing repair boxes. Find matching areas always searches every page after estimation.
- **Keywords:** watermark samples, use all pages, clear samples, shift select, amostras, todas as páginas, limpar amostras
- **Related source:** `packages/interface/src/components/dashboard/dewatermark/dewatermarkSamples.ts`

### Qwen-Image — Batch Repair and Text Protection (`mode-dewatermark-qwen`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-dewatermark-qwen.png` (370x496)
- **Description:** Estimate a logo, then use Find matching areas to suggest boxes throughout the chapter. Select Cleaner or Qwen-Image under Repair model. In Repair batch, tick pages or turn on Include all pages with boxes. The count on the batch button shows the remaining pages. Protect text keeps pixels inside green boxes. Redo this page uses the selected model.
- **Keywords:** Qwen-Image, batch, anywhere on the page, protect text, lote, proteger texto, caixas verdes, include all pages with boxes
- **Related source:** `packages/interface/src/components/dashboard/dewatermark/DewatermarkQwenButton.tsx`

### Save and Redo One Page with Qwen (`mode-dewatermark-retry`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-dewatermark-retry.png` (365x424)
- **Description:** Redo this page with Qwen starts from the latest result even before Save current result. Save marks the current result as kept for the page. Undo last pass returns to the previous result. Restore original page removes the working copy. Send to workspace or export to keep the result after leaving the editor.
- **Keywords:** Qwen, save current result, redo this page, undo last pass, second pass, salvar resultado, refazer página, segundo passe, desfazer
- **Related source:** `packages/interface/src/components/dashboard/dewatermark/DewatermarkEstimatePanel.tsx`

### Clean Image with the Installed Qwen Model (`aio-clean-qwen`)

- **Category:** `cleaner`
- **File:** `apps/discord-support-bot/ui-atlas/images/aio-clean-qwen.png` (375x908)
- **Description:** In the AIO Clean Image tab, leave Automatic AI Clean off. Choose the installed Qwen-Image 2.1 Turbo to clean inside the segmentation or brush mask. The same choice is available in Assisted Cleaner. Qwen processes pages sequentially and is for research and evaluation only.
- **Keywords:** Qwen, clean image, mask, assisted cleaner, limpar imagem, máscara, limpeza assistida
- **Related source:** `packages/interface/src/components/dashboard/CleanImageModelSelect.tsx`, `packages/interface/src/pages/dashboard/sections/AioStageConfigBody.tsx`

### Enhance Utility — AI Upscaler & Image Restoration (`mode-enhance-panel`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-enhance-panel.png` (488x1250)
- **Description:** Enhance tool panel in the right sidebar showing AI upscaling models, Enhance Model Manager trigger, scale factor, and denoise/sharpen options.
- **Keywords:** enhance, upscale, upscaler, melhorar, qualidade, resolucao, esrgan, real-esrgan, waifu2x
- **Related source:** `packages/interface/src/components/dashboard/EnhanceToolsPanel.tsx`

### Optimizer Utility — Batch Image Compression & Format Conversion (`mode-optimizer-panel`)

- **Category:** `utilities`
- **File:** `apps/discord-support-bot/ui-atlas/images/mode-optimizer-panel.png` (488x1250)
- **Description:** Optimizer tool panel in the right sidebar for compressing and converting pages to WebP/JPEG/PNG with target file size or quality.
- **Keywords:** optimizer, otimizar, compress, comprimir, tamanho, webp, reduce size
- **Related source:** `packages/interface/src/components/dashboard/WorkflowSidebarPanels.tsx`

### Settings Navigation Sidebar (General, Presets, Typographer, Integrations, Runtime, Performance) (`settings-nav-tabs`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-nav-tabs.png` (470x586)
- **Description:** Settings page header and vertical tab bar showing all 6 configuration sections: 01 General, 02 Presets, 03 Typographer, 04 Integrations, 05 Runtime, and 06 Performance.
- **Keywords:** settings, configuracoes, preferencias, tabs, abas, general, presets, typographer, integrations, runtime, performance
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsPageShellNoir.tsx`

### Settings -> General (Language, Theme Classic/Noir, Accent Color, UI Scale) (`settings-general-appearance`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-general-appearance.png` (2300x1250)
- **Description:** Settings General tab scrolled to Language, Theme family (Noir / Classic), Dark/Light mode, Noir Accent color picker, UI Scale, Tool Tips, and Reset Local Settings.
- **Keywords:** settings general, language, idioma, theme, tema, noir, classic, accent, cor, ui scale, escala, tool tips, reset settings, backups
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsGeneralTabNoir.tsx`, `packages/interface/src/pages/settings/noir/NoirAccentSectionNoir.tsx`

### Settings -> Presets (AIO Presets, Glossaries, Bubble Fit & Fixed Font Size) (`settings-presets`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-presets.png` (2300x1250)
- **Description:** Settings Presets tab for creating AIO pipeline presets per language, managing Global and per-work comic Glossaries, toggling Fit text to speech bubble, setting a custom Fixed global font size (up to 512px) for new AIO text, and customizing Render Mode presets.
- **Keywords:** presets, predefinicoes, aio presets, default models, modelos padrao, salvar configuracao, glossary, glossario, comic glossary, global font size, tamanho fixo, font size 160
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsPresetsTabNoir.tsx`

### Settings -> Typographer (Fonts, Typography Presets & Render Modes) (`settings-typographer`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-typographer.png` (2300x1250)
- **Description:** Settings Typographer tab for importing custom fonts (.ttf/.otf), managing saved Typography Presets, and customizing auto Render Mode styles.
- **Keywords:** typographer, tipografia, custom fonts, importar fonte, adicionar fonte, ttf, otf, render mode, typography presets
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsTypographerTabNoir.tsx`

### Settings -> Integrations (Discord RPC, Webhook, Blogger, Imgur, MCP) (`settings-integrations`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-integrations.png` (2300x1250)
- **Description:** Settings Integrations tab for configuring Discord Rich Presence, Discord Webhooks, Blogger/Imgur publishing credentials, and external integrations.
- **Keywords:** integrations, integracoes, discord rpc, rich presence, webhook, blogger, imgur, mcp
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsIntegrationsTabNoir.tsx`

### Settings -> Runtime (App Updates, Stable/Beta Channel & Python AI Engine) (`settings-runtime`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-runtime.png` (2300x1250)
- **Description:** Settings Runtime tab showing App Updates (Check Now, Stable vs Beta channel) and the local Python AI Runtime Engine profile installer (NVIDIA CUDA, DirectML, CPU).
- **Keywords:** runtime, updates, atualizacao, atualizar, check for updates, beta, stable, python, sidecar, cuda, directml, gpu, engine
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsRuntimeTabNoir.tsx`, `packages/interface/src/components/runtime/RuntimeProfileSection.tsx`

### Settings -> Performance (CPU Threads, VRAM / Working Resolution, Cache & Calibration) (`settings-performance`)

- **Category:** `settings`
- **File:** `apps/discord-support-bot/ui-atlas/images/settings-performance.png` (2300x1250)
- **Description:** Settings Performance tab for tuning sidecar CPU threads, idle engine timeout, working resolution megapixels, hardware calibration, and clearing local caches.
- **Keywords:** performance, desempenho, threads, vram, working resolution, cache, limpar cache, idle timeout, calibration, slow, lento, gpu
- **Related source:** `packages/interface/src/pages/settings/noir/SettingsPerformanceTabNoir.tsx`, `packages/interface/src/pages/settings/noir/SettingsCacheSectionNoir.tsx`

### Keyboard Shortcuts Center Modal (`shortcut-center-modal`)

- **Category:** `shortcuts`
- **File:** `apps/discord-support-bot/ui-atlas/images/shortcut-center-modal.png` (1020x1200)
- **Description:** Shortcut Center modal showing searchable keyboard shortcuts across workspace, canvas, tools, and modes with custom rebinding and reset controls.
- **Keywords:** shortcut center, keyboard shortcuts, atalhos, hotkeys, rebind, remapeamento, teclado
- **Related source:** `packages/interface/src/components/ShortcutCenterModalNoir.tsx`

### Command Palette (Ctrl+K) (`command-palette-modal`)

- **Category:** `shortcuts`
- **File:** `apps/discord-support-bot/ui-atlas/images/command-palette-modal.png` (800x1060)
- **Description:** Quick Command Palette modal opened with Ctrl+K for jumping to modes, settings, actions, and workspace commands from the keyboard.
- **Keywords:** command palette, ctrl+k, paleta de comandos, quick search, busca rapida
- **Related source:** `packages/interface/src/components/CommandPaletteNoir.tsx`

### Studio Setup / Onboarding Wizard (Style, Tiers, Models, Stages, Tools) (`onboarding-modal`)

- **Category:** `onboarding`
- **File:** `apps/discord-support-bot/ui-atlas/images/onboarding-modal.png` (1460x1095)
- **Description:** The 7-step Studio Setup wizard for first-time configuration of Visual Style (Classic/Noir), Accent Color, Color Mode, Interface Language, Hardware Tiers, and Recommended Models.
- **Keywords:** onboarding, studio setup, wizard, first run, configuracao inicial, guia inicial, setup
- **Related source:** `packages/interface/src/components/onboarding/OnboardingModal.tsx`

### Model Rankings & Quality Benchmarks Page (`model-rankings-page`)

- **Category:** `models`
- **File:** `apps/discord-support-bot/ui-atlas/images/model-rankings-page.png` (2300x1250)
- **Description:** Model Rankings page comparing detection, OCR, translation, segmentation, and cleaning models across languages, quality scores, and latency.
- **Keywords:** rankings, model rankings, benchmark, benchmarks, qual melhor modelo, best model, comparacao, compare models
- **Related source:** `packages/interface/src/pages/ModelRankings.tsx`

