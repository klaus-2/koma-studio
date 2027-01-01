# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.9.2-beta.9] - 2027-01-01

This beta includes a desktop updater fix. Install the full update and restart KŌMA Studio. For pages processed on an earlier beta, run AIO again from Detect Text with "Fit text to speech bubble" enabled. You can keep your existing models.

### Fixed

- **Beta updates now keep the interface and local backend in sync.** An update could reload the interface while the previous translator and detector kept running. KŌMA now checks that the signed packages match and restarts when the backend changes. Thanks to @KudouEMA for the report. ([#69](https://github.com/klaus-2/koma-studio/issues/69), [`3697fb7`](https://github.com/klaus-2/koma-studio/commit/3697fb714577fa5349de2626059b0438fe173d0f))

- **AIO fits styled text to detected speech bubbles.** Running Render again now uses the available space even when a text box already has a font or style. Boxes you moved or locked keep their positions. Detection also preserves bubble boundaries when it scales or rotates a page. ([#69](https://github.com/klaus-2/koma-studio/issues/69), [`3697fb7`](https://github.com/klaus-2/koma-studio/commit/3697fb714577fa5349de2626059b0438fe173d0f))

- **Re-running translation refreshes automatic lettering and keeps manual corrections.** Index-Translate checks for repeated lines across different speech bubbles, retries suspicious results individually and ignores translations cached with the previous dialogue format. ([#69](https://github.com/klaus-2/koma-studio/issues/69), [`3697fb7`](https://github.com/klaus-2/koma-studio/commit/3697fb714577fa5349de2626059b0438fe173d0f))

## [1.9.2-beta.8] - 2027-01-01

This update is available through the beta channel. If you are installing KŌMA Studio for the first time or using an older build, install [1.9.2-beta.7](https://github.com/klaus-2/koma-studio/releases/tag/v1.9.2-beta.7) first, then check for updates on the beta channel.

### Added

- **Fit text to speech bubble.** AIO detection now computes the safe interior of detected speech bubbles (trimming spikes and tails and avoiding overlaps inside shared bubbles) and expands rendered text boxes to fit the bubble so longer English translations stay readable instead of shrinking to the tight original text bounds. Enabled by default and toggleable under **Settings -> Presets** and **Models & Config -> Render**. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Tilt and size fitting in Match original lettering.** Right-clicking a text box and choosing **Match original lettering** now detects rotated or tilted lettering (such as angled phone screens or signs), measures the unrotated ink bounds, and auto-fits both the text rotation and box size without manual resizing. Still fully undoable with Ctrl+Z. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

### Fixed

- **Index-Translate 9B context leakage and hallucinated words.** Multi-bubble pages now use Bilibili's structured JSON dialogue batch prompt with cross-bubble contamination guards and clean single-bubble fallback for any drifted slot, preventing neighbor lines from bleeding into other bubbles. Context cache keys were bumped so cached beta.7 outputs refresh automatically. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Removed stray green QA boxes from canvas and exports.** Internal translation QA warnings no longer feed into Translator's Notes or render as green boxes on the canvas or exported PNGs. Legacy cached QA notes are filtered out automatically, and actual Translator's Notes only appear when the Translator's Notes setting is turned on. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Translator's Notes now match the target language.** LLM prompts, note parsers, overlay badges (`TN:`, `NT:`, `訳注:`, `역주:`, etc.), and QA diagnostics now follow the selected target language instead of defaulting to Portuguese.

## [1.9.2-beta.7] - 2026-12-31

This prerelease includes native desktop updates (with small binary deltas for existing beta testers) alongside frontend and Python backend improvements.

### Added

- **Match original lettering in AIO.** Right-click any text box in Manual mode and choose **Match original lettering** to sample the original bubble's text color, stroke weight, contrasting outline, and size without changing the translated text. The change is undoable with Ctrl+Z. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Global fixed font size up to 512px.** Raised the font size cap from 160px to 512px across the floating dock and presets, and added a **Global fixed font size** setting under **Settings -> Presets** so new AIO boxes start at your chosen size while keeping manual and locked edits untouched. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Glossary library in Settings and preset selector in Translation.** Manage your Global glossary and separate per-series glossaries under **Settings -> Presets**, then pick **Automatic by chapter**, **Global only**, or a specific series preset under **Models & Config -> Translation** (and the standalone Translator panel). Series terms take priority over global terms. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **WildWords font search helper.** Typing `CCWildWords` or `CCWildWoods` in the font picker matches locally installed or imported WildWords variants and points to the font import option when none is installed (the commercial font itself cannot be bundled). ([#69](https://github.com/klaus-2/koma-studio/issues/69))

### Fixed

- **OS drag-and-drop onto Files and upload dropzone.** Dropping image files from Explorer or Finder onto the left Files sidebar or the drag-and-drop area now imports them properly, including after Alt+Tabbing back into KŌMA Studio. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Clicking a page under Files jumps to that page.** Selecting an image in the Files list now scrolls the main canvas directly to that page in short lists, virtualized multi-page lists, and Chapter preview, accounting for the sticky AIO review bar. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Page dialogue context for Index-Translate 9B.** Local GGUF Index-Translate runs now pass nearby dialogue from the same page (matching how page-level context resolves omitted Korean/Japanese subjects) with separate context-scoped cache keys, while keeping reasoning disabled per the model's recommendation. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Lower CPU spike at the end of multi-page AIO batches.** Removed redundant region cloning across every finished page and deduplicated identical cleaned PNG blobs during workspace serialization (3x down to 1x). ([#69](https://github.com/klaus-2/koma-studio/issues/69))

## [1.9.2-beta.6] - 2026-12-31

This update is available through the beta channel. If you are installing KŌMA Studio for the first time or using an older build, install [1.9.2-beta.4](https://github.com/klaus-2/koma-studio/releases/tag/v1.9.2-beta.4) first, then check for updates on the beta channel.

### Added

- **Review bar above the AIO canvas.** Switch between Original, Cleaned, and Translated layers, retouch leftover background marks with the Inpaint brush without disturbing rendered text, toggle box text labels, and open Chapter preview to read pages edge to edge with page names moved to the left margin. Exporting stays unchanged. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Unified Cleaner and Qwen repair controls in Remove Watermark.** Pick Cleaner or Qwen-Image under Repair model, toggle Include all pages with boxes on or off (turning it off restores your previous selection), and run single-page or batch repairs with the selected model. Protect text now applies to both Cleaner and Qwen. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

### Fixed

- **Watermark actions stay visible across modes.** Find matching areas and repair controls no longer disappear when switching watermark position modes or re-adding pages; they stay in place and enable once prerequisites are met. The batch summary now splits included, done, and pending counts per model so the batch button number matches the remaining work. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Step-by-step Ctrl+Z undo and margin deselect in AIO.** Consecutive text edits and inpaint brush strokes now record separate undo steps immediately, including in guest sessions, while native Ctrl+Z remains intact while typing. Clicking the blank margins beside a page saves inline text edits and deselects the active box. Text overlay labels now start hidden so they do not cover translated lettering. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

## [1.9.2-beta.5] - 2026-12-30

This update is available through the beta channel. If you're installing KŌMA Studio for the first time or using an older build, install [1.9.2-beta.4](https://github.com/klaus-2/koma-studio/releases/tag/v1.9.2-beta.4) first, then check for updates on the beta channel.

### Added

- **Select a range of pages from the thumbnails.** Choose "Samples" or "Qwen batch" above the thumbnails. Ctrl-click a page (Cmd-click on Mac), then Shift-click the other end of the range. The checkboxes are larger, and a plain click still opens the page. In "Only my boxes", the checkboxes control the Qwen batch directly. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

### Fixed

- **Qwen now repairs only the pages you include.** Drawing a repair box adds that page to the batch. "Find matching areas" still searches the entire chapter, but the other matches remain suggestions. Choose "Include all pages with boxes" to accept them all. If you cancel, you can resume with just the remaining pages. Thanks to @KudouEMA for the report. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **"Redo this page with Qwen" now starts from the latest result.** You can run a second pass without saving or sending the page back to AIO. "Undo last pass" lets you compare the result with the previous pass. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

- **Isolated rectangular logos on light, grainy paper can now be removed in one pass.** When the surrounding paper is clear, the repair uses its texture to fill the area. If the tool detects lines or text crossing the edges, it leaves the repair to Qwen. Use "Protect text from Qwen" to keep lettering or fine details intact. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

## [1.9.2-beta.4] - 2026-12-30

### Added

- **Run another pass on one page.** In Remove Watermark, choose Save current result and then Redo this page with Qwen. The next pass uses the saved pixels and keeps your orange repair boxes and green exclusions. Undo last pass returns to the previous result. Restore original page starts over on that page. Saved copies last for the current editing session. Export or send to the workspace to keep them.
- **Use Qwen in Clean Image.** The installed Qwen-Image 2.1 Turbo model is available in AIO and Assisted Cleaner with Automatic AI Clean off. It edits only the cleanup mask, processes pages sequentially and requires no second model download. CPU runs can be slow. The model is licensed for research and evaluation only unless separately authorized.

### Changed

- Chapters with more than five pages start with no samples checked in the watermark editor. Draw boxes or tick thumbnails on a few pages, then estimate the watermark. Clear samples leaves the repair boxes intact. Find matching areas searches the entire chapter regardless of the sample count and works without installing Qwen.
- Find matching areas also checks for resized logos in Anywhere on the page. Review the suggested boxes before batch repair. The standard removal pass keeps the original template size to avoid applying a stretched opacity mask to artwork.

### Fixed

- Use all pages now includes the full chapter in estimation. The local backend processes matches in memory-bounded groups instead of dropping samples after page 32.
- Improved alignment of repeated marks on light and dark panels, reduced residual color on translucent logos and rejected more false matches near page edges. Overlapping text and fine artwork still need review.

## [1.9.2-beta.3] - 2026-12-29

This beta updates watermark removal in Classic and Noir. Test on copies and review faces, speech bubbles and linework before exporting. ([#69](https://github.com/klaus-2/koma-studio/issues/69))

### Added

- **Install Qwen-Image 2.1 Turbo directly from Remove Watermark.** The optional download includes the four model files (11.18 GB) and installs a verified sd-cli runtime when needed. CPU repairs can take 30 minutes or more per box. The Qwen license covers noncommercial research and evaluation unless separately authorized.
- **Repair a batch with Qwen in any position mode.** For a moving logo, choose Anywhere on the page, mark an example, estimate the watermark, then click Find matching areas. Review the orange boxes before starting Repair marked pages with Qwen. Canceling keeps completed pages. The next batch skips unchanged Qwen repairs.
- **Protect text from Qwen.** Draw green boxes around lettering or details you want to keep. Those pixels stay unchanged, including any overlapping part of the watermark. Automatic protection also looks for high-contrast text lines crossing a selection. It can miss stylized or fully covered letters.

### Fixed

- Colored logos and narrow frames are easier to remove on light and dark backgrounds. Turn off Monochrome watermark for a colored logo. Start with 100% removal strength and a 3% alpha threshold.
- A blank area beside a watermark could hide the correct match. The detector now ignores these false peaks before choosing a position.
- Qwen now handles non-square crops and rejects large changes to the background of detected dialogue. Selections stay locked while the batch runs.
- A failed repair now identifies the previous result and asks whether to keep or discard it before export. Cleaner warns before filling large selections. The AIO entry is visible before pages are loaded.

## [1.9.2-beta.1] - 2026-12-28

This experimental desktop build adds optional watermark removal before AIO. Test on copies of your pages and review the artwork before exporting. Faint marks can remain, and generative repair can redraw details inside a selection.

### Added

- **Remove repeated watermarks before detection and OCR.** Enable automatic cleanup for one AIO run, or open Watermark → Remove to select areas, compare results and send the cleaned pages back to your workspace. You can also export a ZIP. ([#70](https://github.com/klaus-2/koma-studio/pull/70))
- **Repair individual selections.** Use Cleaner, import a same-size edit or try Qwen-Image 2.1 Turbo for research and evaluation. Qwen requires the four model files and a separate `sd-cli` executable. It is optional and can take several minutes per image on CPU. ([`44d5f906`](https://github.com/klaus-2/koma-studio/commit/44d5f906))
- **Link consecutive pages in AIO** and split them again on export. ([#73](https://github.com/klaus-2/koma-studio/pull/73))

### Fixed

- Legacy OPUS-MT translation checkpoints load under PyTorch 2.16. ([#71](https://github.com/klaus-2/koma-studio/pull/71))

## [1.9.1] - 2026-12-20

This native release ports the Hibi OCR path into KŌMA, expands source and target languages, and rebuilds the model vault around the measured benchmark. Older desktop binaries need the new installer because the native model catalog now recognizes Index-Translate 9B.

### Added

- **KŌMA can now run the Hibi global OCR engine on a page.** Bubble geometry, structured WinRT and Tesseract providers, per-region script routing, and empty-page recovery are available as `hibi_global`. Optional OCR.Space and Google Lens providers stay opt-in and require the user's own key. ([`fad5ef8a`](https://github.com/klaus-2/koma-studio/commit/fad5ef8a), [`53a782ca`](https://github.com/klaus-2/koma-studio/commit/53a782ca), [`4580aa3e`](https://github.com/klaus-2/koma-studio/commit/4580aa3e), [`35142143`](https://github.com/klaus-2/koma-studio/commit/35142143), [`9b93157b`](https://github.com/klaus-2/koma-studio/commit/9b93157b), [`9dd0e852`](https://github.com/klaus-2/koma-studio/commit/9dd0e852))

- **Source and target selectors now expose 107 language codes.** The backend, OCR and translation support matrix, and interface presets share the same expanded list. ([`d0d34122`](https://github.com/klaus-2/koma-studio/commit/d0d34122), [`75b94a4b`](https://github.com/klaus-2/koma-studio/commit/75b94a4b), [`fa7c17de`](https://github.com/klaus-2/koma-studio/commit/fa7c17de))

- **Index-Translate 9B is available as a local translation model.** The Q4_K_M weights are registered in the native model catalog and the interface. ([`1a7bb47e`](https://github.com/klaus-2/koma-studio/commit/1a7bb47e), [#68](https://github.com/klaus-2/koma-studio/pull/68))

- **Glossary terms are enforced during translation.** User glossary entries are applied instead of being left as suggestions. ([`e42c88dc`](https://github.com/klaus-2/koma-studio/commit/e42c88dc), [#67](https://github.com/klaus-2/koma-studio/pull/67))

- **The model vault now shows benchmark quality and opens an interactive explorer.** Cards show measured quality by language or translation pair, and the explorer lists the published benchmark dataset, charts, and sanitized visual comparisons. ([`96d264df`](https://github.com/klaus-2/koma-studio/commit/96d264df), [`4fa64e52`](https://github.com/klaus-2/koma-studio/commit/4fa64e52), [`a22715e7`](https://github.com/klaus-2/koma-studio/commit/a22715e7), [`2de57c79`](https://github.com/klaus-2/koma-studio/commit/2de57c79))

- **Batch translation can choose CPU or GPU per request.** `/pipeline/batch` accepts optional `use_gpu_translation` and keeps the previous behavior when the field is omitted. ([`5cb919f4`](https://github.com/klaus-2/koma-studio/commit/5cb919f4))

### Changed

- **Default models, presets, and recommendations now follow the measured benchmark.** Weak or untested models are no longer marked recommended, and a model receives `REC` only when its measured score is at least `0.70` for the active language or pair and it fits the machine. ([`20c53ddd`](https://github.com/klaus-2/koma-studio/commit/20c53ddd), [`afe0a4b7`](https://github.com/klaus-2/koma-studio/commit/afe0a4b7), [`2624779b`](https://github.com/klaus-2/koma-studio/commit/2624779b))

- **Published model notes and the benchmark matrix document the measured ratings.** `docs/MODEL-GUIDE.md` and `docs/model-benchmarks.csv` record quality, coverage, and models that were not tested. ([`b38aa268`](https://github.com/klaus-2/koma-studio/commit/b38aa268), [`4ade7789`](https://github.com/klaus-2/koma-studio/commit/4ade7789))

### Fixed

- **Hibi OCR no longer drops the script detector or clipped bubbles.** OSD decoding now follows the CTC path, bubbles split across overlapping bands are recovered, and detection thresholds that ignored NMS no longer leave duplicate boxes. ([`624da844`](https://github.com/klaus-2/koma-studio/commit/624da844), [`a7f4446f`](https://github.com/klaus-2/koma-studio/commit/a7f4446f), [`3a7768fa`](https://github.com/klaus-2/koma-studio/commit/3a7768fa))

- **Grouped Hunyuan translation and echoed source text no longer skip regions.** Missing grouped blocks are recovered, and a second pass retries regions that came back identical to the source. ([`624da844`](https://github.com/klaus-2/koma-studio/commit/624da844), [`5cb919f4`](https://github.com/klaus-2/koma-studio/commit/5cb919f4))

## [1.8.0] - 2026-12-15

This OTA release adds Persian (Farsi) target language support, bundles the Vazirmatn font family, and introduces right-to-left typography across the canvas renderer, text editors, and export pipelines.

### Added

- **Persian (Farsi) is now a supported target language across translation pipelines.** Users can pick Persian (`fa`) in the interface and translate through cloud AIO, local NLLB (`pes_Arab`), CTranslate2 (with Persian question-mark sentence splitting and non-CJK spacing), and Hy-MT3 models. Thanks to @Chibitales for the report. ([`98b85ece`](https://github.com/klaus-2/koma-studio/commit/98b85ece), [#63](https://github.com/klaus-2/koma-studio/issues/63), [#64](https://github.com/klaus-2/koma-studio/pull/64))

- **RTL typography and bundled Vazirmatn fonts render Persian text across the canvas, editors, and exports.** `Vazirmatn-Regular.ttf` and `Vazirmatn-Bold.ttf` (SIL OFL 1.1) ship out of the box alongside custom Unicode font imports, and render styles, presets, settings, and Classic and Noir Type Docks expose `auto`, `LTR`, and `RTL` text direction controls. Canvas measurement, alignment, underline placement, text effects, OCR and translation editors, and inline editing apply per-paragraph direction without hyphenating Arabic or Persian words, keep mixed RTL and LTR runs in visual order, emit RTL attributes in SVG handoff exports, and keep RTL PSD layers rasterized so Photoshop preserves connected glyphs. ([`98b85ece`](https://github.com/klaus-2/koma-studio/commit/98b85ece), [#64](https://github.com/klaus-2/koma-studio/pull/64))

## [1.7.3] - 2026-12-15

This native release hardens cross-platform runtime installation, Linux AppImage sidecar launch, process-tree shutdown, and updater checks after `v1.7.1`. Pascal GPUs keep the CUDA 11.8 engine, and a half-installed development backend can no longer crash-loop the desktop shell.

### Fixed

- **Linux AppImage sidecar starts cleanly without host Python or loader leakage.** Ambient `PYTHON*`, virtualenv, Conda/Mamba, Pyenv, and package-manager variables—including AppImage `AppRun`'s `PYTHONHOME`—are stripped before launching the Python sidecar, and AppImage `APPDIR` entries are scrubbed from `LD_LIBRARY_PATH`, `LD_PRELOAD`, and `PATH` in both sidecar startup and engine probes while preserving `XDG_*_HOME`, `CUDA_HOME`, `HF_HOME`, `TORCH_HOME`, and host library paths.
- **Runtime installs survive relocation, cancellation, and reuse.** Bundled resources resolve without depending on the working directory, resumed downloads are validated before they replace a partial file, each user gets an isolated download cache, and a relocated Python runtime is checked for executability before it is reused.
- **The Python sidecar shuts down its process tree.** On Unix, a verified process group is terminated and descendants are reaped instead of being left behind after the app exits.
- **A broken development venv no longer crash-loops the app.** The launcher refuses to start `.venv-mini` until the sidecar modules, including `psutil`, import. The `nvidia-cuda-legacy` profile, used by Pascal GPUs such as the GTX 1050 Ti, installs PyTorch from the CUDA 11.8 index instead of CUDA 13, and `pip` retries long wheel downloads.
- **macOS WebKit IPC cancellation stays fixed.** The Wry cancellation patch is pinned, with a regression harness for issue `#61`.
- **Model manifests, PSD export, and speaker attribution match their current libraries.** The asset manifest generator checks the real upstream files, PSD layers move with `group.append`, and speaker attribution uses SciPy MILP when the legacy PuLP CBC solver is unavailable.
- **Signed release feeds are checked before publication.** The updater matrix and the three runtime manifests must agree on version, architecture, and signatures.

### Changed

- **Release CI verifies real desktop launches across Windows, Linux, and macOS.** Linux Xvfb smoke runs under an isolated D-Bus session bus with receive-reply policy and preflight verification, Windows smoke avoids masking dead-process diagnostics, and desktop E2E installs the pinned Playwright Chromium revision.

## [1.7.2] - 2026-12-15

This native release hardens engine installation, sidecar shutdown, and updater checks after `v1.7.1`. Pascal GPUs keep the CUDA 11.8 engine, and a half-installed development backend can no longer crash-loop the desktop shell.

### Fixed

- **Runtime installs survive relocation, cancellation, and reuse.** Bundled resources resolve without depending on the working directory, resumed downloads are validated before they replace a partial file, each user gets an isolated download cache, and a relocated Python runtime is checked for executability before it is reused.
- **The Python sidecar shuts down its process tree.** On Unix, a verified process group is terminated and descendants are reaped instead of being left behind after the app exits.
- **A broken development venv no longer crash-loops the app.** The launcher refuses to start `.venv-mini` until the sidecar modules, including `psutil`, import. The `nvidia-cuda-legacy` profile, used by Pascal GPUs such as the GTX 1050 Ti, installs PyTorch from the CUDA 11.8 index instead of CUDA 13, and `pip` retries long wheel downloads.
- **macOS WebKit IPC cancellation stays fixed.** The Wry cancellation patch is pinned, with a regression harness for issue `#61`.
- **Model manifests, PSD export, and speaker attribution match their current libraries.** The asset manifest generator checks the real upstream files, PSD layers move with `group.append`, and speaker attribution uses SciPy MILP when the legacy PuLP CBC solver is unavailable.
- **Signed release feeds are checked before publication.** The updater matrix and the three runtime manifests must agree on version, architecture, and signatures.

### Changed

- **Release CI installs the Chromium revision the tests actually run.** Native package smoke still runs before upload, and the desktop E2E job no longer downloads a newer Playwright browser than the pinned test runner.

## [1.7.1] - 2026-12-09

This native release repairs startup crashes on recent NVIDIA GPUs, adds a CUDA 13 engine for Blackwell and newer cards, restores broken model downloads, removes the GitHub API rate-limit failure from update checks, and hardens workspace staging and local API security.

### Added

- **Native CUDA 13 engine for modern GPUs.** The new `runtime-engine-v1-1.1.0` Layer-1 engine ships PyTorch `2.14.1+cu130` and ONNX Runtime `1.32.0`, adding native support for Blackwell (`sm_120`) and newer NVIDIA GPUs. Older engines remain installed until the user accepts the update, including Maxwell, Pascal and Volta through the CUDA 11.8 legacy profile.
  ([`701cffa9`](https://github.com/klaus-2/koma-studio/commit/701cffa9))
- **One-click recovery from GPU incompatibilities.** Severe runtime fallbacks now offer an engine update or, on Windows, a DirectML switch instead of silently using CPU. Driver and GPU capability checks run before inference and report an actionable reason when an update is needed.
  ([`2df2943f`](https://github.com/klaus-2/koma-studio/commit/2df2943f))

### Changed

- **Faster and more honest dashboard rendering.** Dashboard data URLs use managed blob URLs, action slices stay stable across renders, twin controllers are shared, and thumbnails and exports use bounded parallel work and pre-compressed archives.
  ([`b831c5ab`](https://github.com/klaus-2/koma-studio/commit/b831c5ab), [`330b82eb`](https://github.com/klaus-2/koma-studio/commit/330b82eb), [`46679ff5`](https://github.com/klaus-2/koma-studio/commit/46679ff5), [`9cbe45ab`](https://github.com/klaus-2/koma-studio/commit/9cbe45ab))
- **Unified model install manifest and clearer progress.** Managed models now share one install manifest with startup reconciliation and self-test, and incomplete downloads expose Resume and Remove actions instead of leaving opaque cards.
  ([`bfe75615`](https://github.com/klaus-2/koma-studio/commit/bfe75615), [`395932ef`](https://github.com/klaus-2/koma-studio/commit/395932ef))

### Fixed

- **Startup no longer crashes on NVIDIA cuDNN mixups.** The CUDA runtime now uses one authoritative cuDNN DLL family, validates GPU architecture inside an isolated subprocess probe, and switches safely to CPU when the GPU runtime cannot run. Native aborts no longer restart the backend five times before recovery.
  ([`2df2943f`](https://github.com/klaus-2/koma-studio/commit/2df2943f))
- **EasyOCR and other backend-managed models download again.** Requests carrying the legacy zero checksum now start a managed download, while direct-download models keep strict checksum validation. Transfers use smaller read chunks, a stall watchdog with `Range` resume, mirror latency ranking, and bounded parallel ranges for large files. The update checker no longer relies on anonymous GitHub API requests that return `403`.
  ([`c5138426`](https://github.com/klaus-2/koma-studio/commit/c5138426))
- **Cached staged workspace assets are validated before reuse.** A staged workspace backed by modified or truncated assets is rejected instead of silently opening with damaged content.
  ([`7899dea5`](https://github.com/klaus-2/koma-studio/commit/7899dea5))
- **Local API, OTA staging and release artifacts are harder to abuse.** Session IDs are bound to real desktop operations, JWT revocation is enforced, unauthenticated local API access is restricted to non-production builds, archives are size-bounded and digest-verified, and workflow shell arguments are no longer interpolated into expressions.
  ([`767727d0`](https://github.com/klaus-2/koma-studio/commit/767727d0), [`f9533152`](https://github.com/klaus-2/koma-studio/commit/f9533152), [`09e95f6e`](https://github.com/klaus-2/koma-studio/commit/09e95f6e))
- **CUDA engine installs complete on Windows and Linux.** The engine build no longer removes the Linux CUDA shared libraries needed by PyTorch, and NVIDIA profiles install CUDA torch before probing the runtime. Provisioning failures now report the missing provider or DLL on stderr instead of failing with an empty diagnostic.
  ([`f7eddf19`](https://github.com/klaus-2/koma-studio/commit/f7eddf19))
- **UI and pipeline races no longer stall batch runs.** Worker pool, SSE, AIO re-entrancy, download cancellation and hydration races were repaired, textless pages and cancellation now propagate cleanly, and GPU memory is released only after active inference leases exit.
  ([`a2a611d0`](https://github.com/klaus-2/koma-studio/commit/a2a611d0), [`914087dc`](https://github.com/klaus-2/koma-studio/commit/914087dc), [`8fea45a1`](https://github.com/klaus-2/koma-studio/commit/8fea45a1))

### Removed

- **Dead Electron-era workspace code.** Obsolete workspace writers, response types and updater bridge remnants were removed after the staged workspace path became authoritative.
  ([`84207cfc`](https://github.com/klaus-2/koma-studio/commit/84207cfc), [`3aab1647`](https://github.com/klaus-2/koma-studio/commit/3aab1647))

## [1.6.0] - 2026-12-06

This native release (65 commits since `v1.5.2`) delivers live per-stage AIO batch canvas overlays, hardened in-process GGUF/OCR/translation/layout runtimes on low-VRAM GPUs, major startup and post-batch UI performance gains, full 14-locale i18n completion with RTL logical properties, and Tauri v2 workspace/updater improvements.

### Added

- **Live Per-Stage AIO Batch Canvas Overlays.** Streamed per-stage completion events (`event: stage`) over SSE from `BatchOrchestrator` so detection boxes, OCR text, translations, segmentation masks, and cleaned pages appear on the canvas in real time as each stage finishes, with retry-resilient SSE startup and non-rewinding updates for concurrent `translation` and `segment` stages.
- **Automatic Extensions Section in Model Vault.** Separated `Text Style Classifier 8-Head (EdgeNeXt)` into a dedicated top "Automatic Extensions" section in both Classic and Noir Model Manager modals with localized descriptions across all 14 locales.
- **14-Locale i18n & RTL Support.** Modularized all 14 locale catalogs by namespace, translated remaining strings across 13 locales with a CI guard test, added `Intl.PluralRules` `tPlural`, replaced `t(... as any)` casts with typed `TranslationKey`, and converted horizontal spacing utilities to CSS logical properties.
- **Workspace Validation & Test Coverage.** Added `parseWorkspaceDocument` runtime validation, Playwright E2E smoke gates, Vitest 4 node/jsdom project split, and expanded Rust Tauri unit tests (layered install, model storage, auth, LLM, Imgur, Blogger, and runtime profiles).

### Changed

- **Startup, Build & Post-Batch UI Performance.** Configured Vite 8 Rolldown chunk groups, lazy-loaded Noir CSS, startup modules, routes, and `driver.js`, memoized `RenderTextPreview` and virtualized sidebar items to eliminate post-batch UI lag, offloaded workspace serialization to a Web Worker, added background staging and thumbnail cache garbage collection in Rust, and retired Electron from CI and workspaces.

### Fixed

- **Local GGUF, OCR, Translation & Layout Runtimes.** Moved GGUF translation/OCR to in-process `llama.cpp` with direct release CDN URLs (eliminating GitHub API `403` rate limits), added token-streaming cooperative cancellation (`< 0.3s` abort) and degenerate-repetition early stop, capped GGUF `n_ctx` to `2048` on `<= 6 GB` GPUs, fixed `release_onnx_gpu_memory(exclude=...)` self-eviction in `local_gguf`, `hunyuan_gguf`, and `hayai`, serialized `segment -> translate` with the GPU lease on low-VRAM GPUs, repaired `PP-OCRv6 Medium` / `OSD Script Router` weights, fixed `NLLB-200` `ko -> pt-BR` source echoing, enforced accurate language-pair filtering (`m2m100_1_2b_ct2` and `[Cloud]` labels), and added CPU fallback time budgets and cancellation checks to `PP-DocLayout V3`.
- **AIO Cache Invalidation & Local Stats Persistence.** Bypassed stage caches when the selected model changes on stage or full-pipeline re-runs, and persisted Local Stats across app updates via a stable local user scope.
- **Desktop Shell & Security.** Hardened Tauri IPC secrets, streaming updater and `ui_hotswap`, native save cancel handling, and workspace close/autosave flush, while removing dead in-memory workspace commands.

## [1.5.2] - 2026-12-03

This OTA update fixes `tok/s` estimation for MoE and CPU-offloaded models in the Model Vault and restores explicit semantic red/orange/amber/green color coding for VRAM usage, grades, and speed indicators.

### Fixed

- **Model Vault MoE & Offload `tok/s` Estimation.** Accounted for full resident MoE weight footprint (`residentModelGB`) and System RAM bandwidth caps when experts spill off GPU VRAM, so offloading MoE models (e.g. 200% VRAM) no longer report faster speeds than fitting dense models, and `cannot-run` models omit speed estimates.
- **Semantic Red VRAM & Danger Badges in Noir/Classic.** Replaced user-customizable `--noir-crimson` accent bindings on `>100%` VRAM pills, `F` grades, and `Above Your Hardware` badges with explicit semantic red/orange/amber/green colors, and color-coded `tok/s` speed labels.

## [1.5.1] - 2026-12-03

This native release brings `canirun.ai`-style hardware detection, `S`–`F` compatibility grading, color-coded VRAM/RAM usage indicators, and manual hardware configuration across all 7 Model Vault stages, along with single-file combined text export, offline runtime overlay promotion, model runtime fixes, and security hardening.

### Added

- **Model Vault Hardware Compatibility & Manual Hardware Config (All 7 Stages).** Added hybrid backend + WebGL/WebGPU hardware detection (with `system_ram_gb` from `/device/info`), full desktop/Apple Silicon/SBC GPU catalog, `S`–`F` compatibility grading, estimated `tok/s` for LLMs, color-coded VRAM/RAM usage pills (`green` / `amber` / `orange` / `red`) with localized user-friendly copy across all 14 languages, hardware-aware `REC` badges and Install Recommended selection, compatibility filter/sort, and a persistent searchable `HardwareProfileBar` (GPU/chip picker, GPU count, VRAM, bandwidth, system RAM, custom numeric inputs, and reset) in both Classic and Noir themes.
- **Single-File Combined Text Export.** Added an optional single-file combined text export with page separators in the download menu and export store.
- **Offline Runtime Overlay Promotion & Layer-1 Update Notifications.** Added local bundled overlay reconciliation in the Tauri layered runtime and Layer-1 engine update notices in the runtime banner and profile sections.
- **Discord Support Bot Release Announcements.** Added release announcement commands, hourly GitHub release watcher, and automatic replies in bot-opened threads.

### Fixed

- **Local Model Runtimes & Batch Execution.** Repaired GGUF (`llama-server` auto-provisioning and `hunyuan_gguf`), `YSGYolo OBB`, `Split Detector`, `SAM 2.1`, and `LaMa Large ONNX` runtimes; prevented skipped stages and cleaning deadlocks under concurrent batch load; and reflected live execution stages on the canvas for single and batch runs.
- **Security & Local API.** Remediated OpenVuln audit findings across services (`auth-server`, `tauri`, `electron`, `mini-backend`), updated vulnerable dependencies, and allowed local loopback custom LLM endpoints without a cloud session.

## [1.5.0] - 2026-12-02

This native release delivers Phases 1–5 of the KŌMA Studio roadmap alongside real-weight model runtime fixes, hardware-calibrated VRAM/REC badges, UI refinements, and updated multilingual documentation.

### Added

- **SOTA Local OCR, Vision, Inpainting & GGUF Translation Engines.** Added `Hayai OCR v2.7 Supernova`, `Baberu OCR v1.2`, `PP-OCRv6 Manga/Medium`, `PaddleOCR-VL 1.6`, `HunyuanOCR 1.5 (GGUF)`, `Qwen3-VL 4B`, `Manga OCR Mobile (ONNX)`, `CharSpot (ONNX)`, `OSD Script Router (ONNX)`, `Koharu Layout HighRes (RF-DETR Seg)`, `Split Detector CPU`, `YSGYolo OBB`, `Text Style Classifier 8-Head`, `Koharu Hi-SAM (PageGlyphMap)`, `SAM 2.1 Tiny`, `LaMa Large Dynamic (ONNX)`, `LaMa Manga INT8`, `MI-GAN`, `Real-CUGAN SE`, `ClearRealityV1`, `AnimeSharpV4`, `SCUNet`, local `sd.cpp` editors, and `Hy-MT3` / `Gemma 4` / `Qwen3 8B` / `EuroLLM 9B` / `TranslateGemma 4B` / `GalTransl v4` / `Sakura 14B` GGUF translators.
- **Pipeline, Studio, Automation & Interop.** Added ORB+RANSAC alignment, Smart Splitter, 3-tier mathematical + neural cleaning, Fork-Join batching, VLM mosaic context, compact chapter memory, ILP speaker attribution, auto-glossary, 30-key pool, Typography v2 (curved/arch, gradients, 3D shadow, presets), 5-mode Compare Review, Search/Replace & Batch Editor, Book-Spread Reader, Colorizer, Webtoon `VirtualPage`, deduplicated `.koma` SQLite project format with Rust sparse tiles, bidirectional PSD + scanlation interop, Streamable HTTP MCP server, Headless CLI, and MV3 Browser Companion.

### Fixed

- **Real-weight OCR & Inpainting Runtimes.** Fixed `HayaiOcrEngine` (`model.ocr()` + `valid_indices` + Pascal/low-VRAM fp32 safety), `MangaOcrMobileEngine` (static KV-cache + `position_ids` + `L -> RGB`), `CharspotOcrEngine` (`ORT_DISABLE_ALL` + 4-tensor decoder + `vocab["characters"]`), `OsdScriptRouter` (`CPUExecutionProvider` default, `-1..1` normalization, `low_vram` fallback away from PyTorch models, and `aioStageCatalog` / Model Vault selection), and `LaMaLargeOnnxInpainter` (automatic `DOUBLE -> FLOAT32` ONNX graph patching + `mod 8` reflect padding).
- **Hardware Calibration & UI Polish.** Calibrated VRAM floors and `REC` badges across all model registries and backend factories, suppressed `REC` when a model exceeds device VRAM, moved Koma Mascot below modals (`z-[40]`), prevented the Text Render Preview Type Dock from disappearing when expanding `Adjustments`, and eliminated browser CORS errors on `koma-release-manifest.json`.

## [1.4.9] - 2026-12-01

This OTA release stops background AI inference and releases GPU VRAM on completion, errors, timeouts, and cancellations across every workflow, and upgrades the Discord support bot with agentic repository inspection.

### Fixed

- **Stalled or timed-out AI workflows no longer keep running silently and consuming 100% GPU VRAM in the background.** Added cooperative cancellation (`core/cancellation.py`, `models/execution.py`), HTTP disconnect monitoring across all inference routers, interruption inside diffusion denoising, VLM/LLM token generation, and tiled enhance loops, non-blocking `llama-server` shutdown, idle GPU cache eviction with `exempt_mru=False` across all model factories, and frontend `releaseBackendExecutionResources` cleanup with automatic `restartLocalBackend` fallback when native kernels remain stuck.
  ([`6a6099ab`](https://github.com/klaus-2/koma-studio/commit/6a6099ab))

### Added

- **Discord support bot now uses agentic tool-calling and identifier-aware Hybrid RAG v2.** Added OpenAI-compatible repository tools (`get_release_info`, `search_codebase`, `grep_repo`, `list_files`, `read_file_lines`), `camelCase`/`snake_case` FTS5 indexing with bilingual synonyms, strict `@mention`/`/ask` triggering, Discord-native Markdown formatting with `-#` subtext sources, periodic RAG sync, and per-user cooldowns.
  ([`db8362b2`](https://github.com/klaus-2/koma-studio/commit/db8362b2))

## [1.4.8] - 2026-12-01

This native release adds custom Model Vault storage directory selection across Classic and Noir themes, aligns EasyOCR and all local model disk space estimates with actual asset manifests, and resolves `FLUX.2 Klein 4B (GGUF Q2_K)` and other local image-edit failures in AIO AI mode.

### Added

- **Custom Model Vault storage folder.** Added `desktop-models:get-storage-config`, `desktop-models:choose-storage-dir`, and `desktop-models:reset-storage-dir` Tauri commands backed by persistent `models-storage.json`, live sidecar `KOMA_MODELS_ROOT` restart (keeping `KOMA_APP_DATA_DIR` isolated), and folder controls in `DiskSpaceIndicatorClassic`, `DiskSpaceIndicatorNoir`, and `EnhanceImageModelManagerModal` with translations across all 14 locale files.

### Fixed

- **EasyOCR and model registry disk space sizing.** Updated `estimateModelRequiredDiskBytes` with language-aware EasyOCR sizing (`90 MB` base / `290 MiB` for CJK, Arabic, and Thai packs instead of `800 MB` / `880 MiB`) and aligned `requirements.diskSpace` and `fileSize` across `LOCAL_AIO_MODELS_REGISTRY` with `model-assets.json`.
- **AIO AI local image-edit pipelines and error reporting.** Switched `flux2_klein*`, `qwen_image_edit_plus*`, and low-VRAM `sdxl_instruct_pix2pix` to leaf-level group offload (with GGUF `enable_model_cpu_offload()` fallback), fixed `vae.enable_slicing()` / `vae.enable_tiling()`, passed `feature_extractor=None` for SD 1.5 pipelines, capped `longcat_image_edit_turbo` AIO prompts to `<= 240` words, evicted competing ONNX GPU caches, added a 15-minute `localImageEdit` stage timeout, and surfaced per-page failure reasons inline in the UI.

## [1.4.7] - 2026-12-01

4 commits since v1.4.6. This native release standardizes **KŌMA Studio** branding across Windows, macOS, Linux, UI, and landing fonts, adds 6 lightweight 4 GB / 8 GB VRAM local image-edit models, restricts AIO AI selectors to compatible instruction editors, and resolves latest-installer links on the landing page and OTA release notes.

### Added

- **6 lightweight local image-edit models for 4 GB and 8 GB VRAM GPUs.** Added `MagicBrush LCM (SD 1.5)`, `HQ-Edit (SD 1.5)`, `FLUX.2 Klein 4B (GGUF Q2_K)`, `FLUX.2 Klein 4B (GGUF Q8_0)`, `Qwen-Image-Edit 2511 (GGUF Q2_K)`, and `FireRed-Image-Edit 1.1 (GGUF Q3_K_S)` across `packages/mini-backend`, Tauri payload validation, frontend registries, and all 14 locale files, with automatic sequential CPU offload and VAE tiling on low-VRAM GPUs.
- **Native OS and landing branding as KŌMA Studio.** Added Windows NSIS UTF-8 BOM hooks for Start Menu/Desktop shortcuts and Add/Remove Programs `DisplayName`, macOS `Info.plist`, Linux `.desktop` template, UI/i18n/auth-server/README copy updates, and re-subsetted local `.woff2` landing fonts with `Ō`/`ō` glyphs.
- **Smart installer discovery on landing and OTA release notes.** `LatestDownloadButton` and `landing-enhance.js` now resolve the newest stable release containing a Windows installer across `/releases?per_page=20`, and OTA-only CI draft releases prepend direct installer links from the latest native release.

### Fixed

- **Model Manager and AIO AI selectors exclude `clean_only` models.** Filtered `CleanerAiRecognizeTextModelManagerModal`, `AioAiConfigPanel`, and `LlmManagerSections` when configuring `AIO AI` so text-removal-only models (`InstructPix2Pix`, `SDXL InstructPix2Pix 768`, `MagicBrush LCM`, `HQ-Edit`, and `clean_only` cloud endpoints) appear only under `AI Clean`.
- **Hardened local image-edit downloads and inference.** Fixed >4 GiB `u32` progress overflow, Range-ignored `200`/`206` handling, progress-aware retries, Tauri orphan-job cancellation on timeout/poll failure, and SDXL InstructPix2Pix pipeline kwargs.
- **Landing prerender and CI native-change detection.** Moved `AppPreview.tsx` tablist keyboard handling into `landing-enhance.js` so Next.js static export builds cleanly, and added `scripts/release/detect-native-changes.mjs` so `mode=auto` skips native builds on version-only manifest bumps.

## [1.4.6] - 2026-11-29

5 commits since v1.4.5. This release unblocks the local image-edit model installs that failed on the first click, and stops the model downloads that stalled midway or finished with a truncated file.

### Fixed

- **Local image-edit models install again instead of failing on the first click.** The FLUX.2 Klein 4B and Qwen-Image-Edit 2511 GGUF bundles were looked up in the model asset manifest by the name they have in the upstream repository, while the installer looks them up by the path they are written to, so the install failed before any byte was downloaded. The manifest now resolves every asset under both names. ([`c74b81b4`](https://github.com/klaus-2/koma-studio/commit/c74b81b4))
- **Model downloads no longer stall or finish with a truncated file.** A server that answers a resumed request without a total size made a half-received body pass as a finished download, and a server that ignores the resume request made every retry start over from the first byte, so the transfer never moved forward. The total size now accounts for the resumed offset, the bytes on disk are checked when the server announces no length, and a partial that no longer matches the remote file is discarded. ([`17ab9eba`](https://github.com/klaus-2/koma-studio/commit/17ab9eba))
- **InstructPix2Pix runs AI Clean instead of failing to load its image processor.** The bundle never shipped the `feature_extractor` folder the pipeline builds its image processor from, so the first inference failed even though the install reported success. The desktop shells now check for that file before reporting the model as installed, and existing installs are repaired with a 518 byte download instead of a full reinstall. ([`e3a674bc`](https://github.com/klaus-2/koma-studio/commit/e3a674bc), [`c514571b`](https://github.com/klaus-2/koma-studio/commit/c514571b))

## [1.4.5] - 2026-11-28

1 commit since v1.4.4. This OTA release polishes the Noir updater modal and download progress bar, fixes low-VRAM CUDA exhaustion with LaMa Manga Dynamic, and keeps AIO stage pills and progress tracking accurate during live runs.

### Fixed

- **Noir updater modal and download progress bar follow Noir design primitives without duplicate percentages.** Split `UpdaterDownloadProgress` via `createFamilyComponent` into `UpdaterDownloadProgressNoir` and `UpdaterDownloadProgressClassic`, using Noir's cut panel and crimson striped progress bar with speed readout, added `update.modal.downloadingProgress` in `en.ts` and `ptBR.ts` to eliminate the `0%0%` duplicate percentage, and updated `UpdateModalNoir`, `SyncPanelNoir`, and `SettingsRuntimeTabNoir` to use `<KomaDialog>`, column footer layout, Noir alerts, and `koma-noir-scrollbar`.
- **Low-VRAM (`<= 6.0 GB`) CUDA GPUs avoid silent WDDM shared-memory thrashing during LaMa Manga Dynamic inpainting.** Added `LOW_VRAM_THRESHOLD_GB` / `is_low_vram_gpu` in `core/device.py` with `arena_extend_strategy: "kSameAsRequested"` for CUDA sessions and `release_onnx_gpu_memory(exclude=...)` stage cache eviction before `clean` and before page 2+ `segment` in `models/inpainting/factory.py`, `pipelines/batch/stages.py`, and `pipelines/batch/orchestrator.py`.
- **AIO live stage pills update as stages complete and progress no longer stalls at `99%` entering the last stage.** Updated `StageGrid.tsx`, `stageItemRenderer.tsx`, `aio-live-stage-advance.ts`, `aio-pipeline.ts`, `Dashboard.tsx`, and `local-aio-batch.ts` to sync active and non-active page snapshot indices and completed stage statuses across `StageGrid`, remove the `economic.hidden` early return blocking stage updates, and hold unfinished `stageUnitsStarted` 0.5 unit short until final stage completion.
  ([`1eff2812`](https://github.com/klaus-2/koma-studio/commit/1eff2812))

## [1.4.4] - 2026-11-28

1 commit since v1.4.3. This native updater release fixes UI OTA bundle loading in Tauri so staged updates and the v1.4.3 dynamic sidecar session fix take effect.

### Fixed

- **UI OTA bundles now load in the desktop WebView, resolving instant AIO and footer 403 failures.** `apps/tauri/src-tauri/src/lib.rs` registered `HotswapAssets` on a local `context` variable before calling `.build(tauri::generate_context!())`, causing installed builds to discard the hotswap asset provider, ignore downloaded UI bundles such as v1.4.3, and continue serving embedded v1.4.2 assets whose stale sidecar base URL omitted `x-koma-local-session`. Passing that configured `context` into `.build(context)` and calling idempotent `HotswapHandle::resolve_startup_if_needed` before `app.run(...)` activates staged UI bundles prior to main window creation, while requiring native v1.4.4 upgrades installed binaries with both the working hotswap loader and the embedded dynamic `localApiUrl` fix.
  ([`9c251a9c`](https://github.com/klaus-2/koma-studio/commit/9c251a9c))

## [1.4.3] - 2026-11-28

1 commit since v1.4.2. This UI OTA release fixes AIO pipeline and footer memory requests failing with HTTP 403 when the local sidecar binds to an ephemeral port after initial boot.

### Fixed

- **AIO pipeline and footer requests now attach `x-koma-local-session` against dynamic sidecar ports.** Removed permanent `cachedLocalApiBase` memoization in `register.ts` so `window.fetch` resolves the live `localUrl` after `desktop:runtime-config:updated` updates the ephemeral sidecar port, and removed the stale `useMemo` in `DashboardFooter` so the memory stats meter tracks the active backend URL.
  ([`5553fdce`](https://github.com/klaus-2/koma-studio/commit/5553fdce))

## [1.4.2] - 2026-11-28

1 commit since v1.4.1. This native updater release migrates v1.3.x installations automatically to the Layer-1 Python runtime engine on startup and fixes sidecar port detection fallback for legacy binaries.

### Fixed

- **Legacy v1.3.x upgrades now migrate automatically to Layer-1 Python runtimes instead of stalling on startup.** Updated `ensure_startup_runtime` to install the layered runtime engine before falling back to any pre-existing PyInstaller `mini-backend.exe` binary (preserving offline fallback when layered downloads cannot complete), extended `parse_listening_port` to detect Uvicorn stderr and JSON `msg` bind lines when `{"event":"listening"}` is absent, and updated `release-desktop.yml` to pick the latest release containing native installers as the delta baseline after OTA-only releases.
  ([`8514c87c`](https://github.com/klaus-2/koma-studio/commit/8514c87c))

## [1.4.1] - 2026-11-28

7 commits since v1.4.0. This UI OTA release makes first-run onboarding skippable and dismissible from any step so users are never trapped, alongside Windows runtime and release pipeline fixes.

### Changed

- **First-run setup can now be skipped or closed from any step.** Decoupled dismissal (`canDismiss`) from the interactive-tools forward gate (`canBypassToolsGate`) in `useOnboardingModalController` and `OnboardingRail`, keeping the footer skip button, header close button, and `Escape` shortcut enabled on initial onboarding so users are never trapped at step 5 (`tools-healing`), with wrapping footer layout support on narrow viewports.
  ([`1f564f35`](https://github.com/klaus-2/koma-studio/commit/1f564f35))

### Fixed

- **Windows Layer-1 runtime builds and release publishing reliability.** Pinned the valid `onnxruntime-directml==1.22.0` wheel in `requirements-windows-directml.txt`, resolved Windows 8.3 short paths (`RUNNER~1`) during standalone Python provisioning, switched Windows desktop CI bundling to NSIS while awaiting smoke child exit before cleanup, and avoided downloading multi-gigabyte engine shards in `sign-and-publish.mjs` when `--skip-attestation` is used.
  ([`d30c5d8b`](https://github.com/klaus-2/koma-studio/commit/d30c5d8b),
  [`be25402c`](https://github.com/klaus-2/koma-studio/commit/be25402c),
  [`2426883b`](https://github.com/klaus-2/koma-studio/commit/2426883b),
  [`67fbc08c`](https://github.com/klaus-2/koma-studio/commit/67fbc08c),
  [`e348c9bc`](https://github.com/klaus-2/koma-studio/commit/e348c9bc),
  [`fbcd66e1`](https://github.com/klaus-2/koma-studio/commit/fbcd66e1))

## [1.4.0] - 2026-11-28

330 commits since v1.3.1. This release introduces the hybrid Tauri v2 updater with UI OTA hotswap and Zstd binary deltas, replaces PyInstaller runtime bundles with a 2-layer relocatable Python 3.12 engine and hot-reconcilable backend overlay, adds AIO AI image editing with local Hugging Face models, and brings a mandatory setup wizard with interactive tool labs, Koma Neeko animations, bilingual sheet workflows, and major inference and UI performance upgrades.

### Added

- **Hybrid Tauri v2 updater with UI OTA hotswap and Zstd binary deltas.** Frontend and Python backend overlay releases now update via signed `koma-ui-<version>.tar.zst` bundles served by `HotswapAssets` with crash-safe watchdog rollback (`desktop:updater:ack-ui-ready`), while native upgrades attempt Zstd dictionary delta reconstruction before falling back to full installer downloads and installing cleanly on quit instead of forcing immediate restarts. Beta opt-in updates resolve against the rolling `beta` release feed, and release manifests are signed with Minisign version comments (`requireSignedVersion: true`).
  ([`de4fac4c`](https://github.com/klaus-2/koma-studio/commit/de4fac4c),
  [`1c06e6f2`](https://github.com/klaus-2/koma-studio/commit/1c06e6f2),
  [`13a1ace8`](https://github.com/klaus-2/koma-studio/commit/13a1ace8),
  [`d6624c84`](https://github.com/klaus-2/koma-studio/commit/d6624c84))

- **Two-layer Python 3.12 runtime with DirectML for Windows AMD GPUs.** PyInstaller runtime archives are replaced by a relocatable Layer-1 Python 3.12 engine built with `uv` and hardlink-deduplicated `.tar.zst` shards paired with an independently reconcilable Layer-2 `koma-backend-overlay` bundled inside the app for offline boot. Native DXGI and DRM GPU probing selects `windows-directml` automatically on AMD GPUs under Windows, and `Settings.standalone_python` provisions relocatable layouts without a `pyvenv.cfg` while guarding CPU profiles against accidental CUDA PyPI wheels.
  ([`de4fac4c`](https://github.com/klaus-2/koma-studio/commit/de4fac4c),
  [`d304c119`](https://github.com/klaus-2/koma-studio/commit/d304c119),
  [`8660245e`](https://github.com/klaus-2/koma-studio/commit/8660245e),
  [`4d30ada0`](https://github.com/klaus-2/koma-studio/commit/4d30ada0))

- **AIO AI all-in-one image editing and eight local Hugging Face models.** A dedicated AIO AI strategy (`direct`, `hybrid_guided`, `script_guided`) and standalone AI Clean integration support InstructPix2Pix, SDXL InstructPix2Pix, FLUX.2 Klein 4B (Q4 and BF16), LongCat-Image-Edit, Qwen-Image-Edit 2511 (Q4 and BF16), and FireRed-Image-Edit 1.1 across Classic and Noir workspaces, including `images/edits` endpoint negotiation for custom profiles.
  ([`c9e3319b`](https://github.com/klaus-2/koma-studio/commit/c9e3319b),
  [`280ceb1f`](https://github.com/klaus-2/koma-studio/commit/280ceb1f),
  [`15ca04c4`](https://github.com/klaus-2/koma-studio/commit/15ca04c4),
  [`70a6caa2`](https://github.com/klaus-2/koma-studio/commit/70a6caa2))

- **Mandatory onboarding wizard, interactive tool labs, and Koma Neeko HyperFrames studio.** First-run setup guides users through language, visual theme, Noir accent color, hardware tiers, background model downloads, and interactive Healing, Refine Text, and Area & Canvas labs powered by live `RenderTextPreview` and `TypeDock` instances across all 14 locales. Koma Neeko gains 13 poses rendered as 60fps VP9 alpha animations and 17 tool demos that can be dragged anywhere on the dashboard.
  ([`bc635a23`](https://github.com/klaus-2/koma-studio/commit/bc635a23),
  [`b4dbb18d`](https://github.com/klaus-2/koma-studio/commit/b4dbb18d),
  [`c3878ef4`](https://github.com/klaus-2/koma-studio/commit/c3878ef4),
  [`2ceaa6a1`](https://github.com/klaus-2/koma-studio/commit/2ceaa6a1),
  [`585fa0a1`](https://github.com/klaus-2/koma-studio/commit/585fa0a1),
  [`68733945`](https://github.com/klaus-2/koma-studio/commit/68733945))

- **Local `llama-server` backend, LibreTranslate, DeepL, and per-work glossary.** Local GGUF models can now run via `llama-server` with token-budget chunking, while Integrations adds configurable LibreTranslate and DeepL engines. AIO translation gains a per-work glossary merged with global rules, `translation_source` provenance with translation memory hit readouts, and automatic stage model resolution.
  ([`41c6784b`](https://github.com/klaus-2/koma-studio/commit/41c6784b),
  [`06c0ef61`](https://github.com/klaus-2/koma-studio/commit/06c0ef61),
  [`efe1d0a6`](https://github.com/klaus-2/koma-studio/commit/efe1d0a6),
  [`3d77d208`](https://github.com/klaus-2/koma-studio/commit/3d77d208),
  [`07d1ac87`](https://github.com/klaus-2/koma-studio/commit/07d1ac87),
  [`f15011c5`](https://github.com/klaus-2/koma-studio/commit/f15011c5),
  [`e1dace8f`](https://github.com/klaus-2/koma-studio/commit/e1dace8f))

- **Side-by-side render compare, QA review panels, and bilingual CSV/XLSX roundtrip.** Reviewers can compare original and rendered pages side by side with synchronized zoom and pan, inspect balloon overflow and leftover-text issues in a dedicated review panel with bounded auto-adjust, export bilingual CSV or XLSX sheets via worker, and reimport edited translations.
  ([`f645a9b6`](https://github.com/klaus-2/koma-studio/commit/f645a9b6),
  [`625c7a41`](https://github.com/klaus-2/koma-studio/commit/625c7a41),
  [`fec365f5`](https://github.com/klaus-2/koma-studio/commit/fec365f5),
  [`20e8c073`](https://github.com/klaus-2/koma-studio/commit/20e8c073))

- **Rebuilt text effects engine, font previews, SFX presets, and Photoshop PSD layers.** Both effect popovers and canvas rendering share one Canvas 2D engine with snapshot restoration on clearing effects and bleed-padded raster layers on PSD export. The typography toolbar adds font picker previews, favorites, a style eyedropper popover, seeded SFX presets with hover preview, and per-field region locks with overlap selection.
  ([`d0b54541`](https://github.com/klaus-2/koma-studio/commit/d0b54541),
  [`cb9f2d8c`](https://github.com/klaus-2/koma-studio/commit/cb9f2d8c),
  [`3b1b8aa9`](https://github.com/klaus-2/koma-studio/commit/3b1b8aa9),
  [`9b2d51c0`](https://github.com/klaus-2/koma-studio/commit/9b2d51c0),
  [`0ab1e34a`](https://github.com/klaus-2/koma-studio/commit/0ab1e34a))

- **Batch SSE streaming, pause/resume, priority queue, economic mode, and cache controls.** Batch execution adds Server-Sent Events streaming, cleaned-page routes, pause boundaries that preserve editor state, economic mode, stage timing panels, cloud preview popouts, per-stage CPU thread overrides, idle-unload and working-resolution settings, and a cache usage/prune/vacuum manager.
  ([`6d87d450`](https://github.com/klaus-2/koma-studio/commit/6d87d450),
  [`1084ca09`](https://github.com/klaus-2/koma-studio/commit/1084ca09),
  [`d00ca61f`](https://github.com/klaus-2/koma-studio/commit/d00ca61f),
  [`a9146239`](https://github.com/klaus-2/koma-studio/commit/a9146239),
  [`b10fe458`](https://github.com/klaus-2/koma-studio/commit/b10fe458),
  [`b0153af5`](https://github.com/klaus-2/koma-studio/commit/b0153af5))

- **Command palette, custom Noir RGB accent, workspace import/export, and desktop shell tools.** Users gain a `Ctrl+K` command palette, custom Noir RGB accent customization, discrete interface scale and compact density options, drag-reordering for sidebar pages, `Ctrl+V` clipboard page import, hold-to-peek original page shortcut, marquee multi-select for regions, on-demand CBZ/ZIP extraction, OPFS WebP thumbnail caching, folder watch streaming, tray/keep-awake/close-guard integration, and text-only or pattern-named export bundles.
  ([`295c0e18`](https://github.com/klaus-2/koma-studio/commit/295c0e18),
  [`09bf9bc4`](https://github.com/klaus-2/koma-studio/commit/09bf9bc4),
  [`cb87683f`](https://github.com/klaus-2/koma-studio/commit/cb87683f),
  [`4ad16054`](https://github.com/klaus-2/koma-studio/commit/4ad16054),
  [`d7713687`](https://github.com/klaus-2/koma-studio/commit/d7713687),
  [`8d21d920`](https://github.com/klaus-2/koma-studio/commit/8d21d920),
  [`41d038cc`](https://github.com/klaus-2/koma-studio/commit/41d038cc),
  [`975c37fe`](https://github.com/klaus-2/koma-studio/commit/975c37fe),
  [`c18f51c5`](https://github.com/klaus-2/koma-studio/commit/c18f51c5),
  [`60cf9602`](https://github.com/klaus-2/koma-studio/commit/60cf9602),
  [`0ab78db2`](https://github.com/klaus-2/koma-studio/commit/0ab78db2),
  [`675d618e`](https://github.com/klaus-2/koma-studio/commit/675d618e),
  [`1de8feda`](https://github.com/klaus-2/koma-studio/commit/1de8feda))

- **Per-file model download progress with ETA, curated model guides, and diagnostics reporting.** The model vault now reports per-file progress, completed counts, ETA, disk slack estimates, and backend-managed IDs, alongside curated local model comparison guides and AIO benchmarks. Bug reports submit rotating JSONL runtime logs to the bug-report endpoint with Discord notification attachments and an Open Logs Folder action.
  ([`15fafe1a`](https://github.com/klaus-2/koma-studio/commit/15fafe1a),
  [`1aa8623d`](https://github.com/klaus-2/koma-studio/commit/1aa8623d),
  [`c886b04f`](https://github.com/klaus-2/koma-studio/commit/c886b04f),
  [`4ebb29a0`](https://github.com/klaus-2/koma-studio/commit/4ebb29a0),
  [`2b5a6f2b`](https://github.com/klaus-2/koma-studio/commit/2b5a6f2b),
  [`52466ed7`](https://github.com/klaus-2/koma-studio/commit/52466ed7),
  [`3caf268a`](https://github.com/klaus-2/koma-studio/commit/3caf268a),
  [`9abdad73`](https://github.com/klaus-2/koma-studio/commit/9abdad73))

- **Support Discord bot rewritten in Rust.** The community support bot moved to Rust with RAG documentation search, moderation controls, GitHub triage commands, and dedicated CI Clippy/test checks.
  ([`6f98796c`](https://github.com/klaus-2/koma-studio/commit/6f98796c),
  [`47e5573f`](https://github.com/klaus-2/koma-studio/commit/47e5573f))

### Changed

- **Frontend build migrated to Vite 8 with React Compiler and native binary IPC.** Upgrading to Vite 8 and React Compiler replaced SheetJS `xlsx` and circular package imports while adopting raw binary IPC, thumbnail caching, native Windows Job Object sidecar supervision, ephemeral sidecar ports, and decoupled `/ready` warmup checks for faster desktop startup.
  ([`e22049f9`](https://github.com/klaus-2/koma-studio/commit/e22049f9),
  [`4e5cf695`](https://github.com/klaus-2/koma-studio/commit/4e5cf695),
  [`d2b59aac`](https://github.com/klaus-2/koma-studio/commit/d2b59aac),
  [`342db5b4`](https://github.com/klaus-2/koma-studio/commit/342db5b4),
  [`bf4d096d`](https://github.com/klaus-2/koma-studio/commit/bf4d096d))

- **OCR, bubble detection, segmentation, and inpainting pipelines tuned for throughput and VRAM.** Manga-OCR and Meiki-OCR run batched inference with KV-caching, ONNX graphs cache on disk, CPU sessions flush denormals, event-loop stalls are offloaded under GPU VRAM leases, blank webtoon bands are skipped, and bubble shape detection plus neural segmentation defaults were upgraded.
  ([`1925a86b`](https://github.com/klaus-2/koma-studio/commit/1925a86b),
  [`d21057d7`](https://github.com/klaus-2/koma-studio/commit/d21057d7),
  [`9ef45ec0`](https://github.com/klaus-2/koma-studio/commit/9ef45ec0),
  [`16d27646`](https://github.com/klaus-2/koma-studio/commit/16d27646),
  [`42534571`](https://github.com/klaus-2/koma-studio/commit/42534571),
  [`9c8f015a`](https://github.com/klaus-2/koma-studio/commit/9c8f015a),
  [`57a9f40f`](https://github.com/klaus-2/koma-studio/commit/57a9f40f))

- **Dashboard UI, Settings, AIO pipeline toggle, and app icons refreshed.** Settings is reorganized into six tabs with sticky navigation, AIO AI lives directly inside the pipeline toggle with dynamic stage disabling, footer stats use compact badges with a RAM/VRAM meter and CPU fallback shortcut, Noir workspaces and modals are deduplicated, and app icons are updated across Windows, macOS, Linux, mobile, and web.
  ([`f0470364`](https://github.com/klaus-2/koma-studio/commit/f0470364),
  [`fa551722`](https://github.com/klaus-2/koma-studio/commit/fa551722),
  [`53921d89`](https://github.com/klaus-2/koma-studio/commit/53921d89),
  [`5eef4f70`](https://github.com/klaus-2/koma-studio/commit/5eef4f70),
  [`ddfd655a`](https://github.com/klaus-2/koma-studio/commit/ddfd655a),
  [`1dce0141`](https://github.com/klaus-2/koma-studio/commit/1dce0141))

- **Release CI moved to Tauri-only draft builds with OIDC build provenance.** Desktop and runtime workflows build unsigned draft artifacts attested via `actions/attest-build-provenance` with zero signing keys in CI, while a local signing CLI verifies provenance and publishes signed manifests in seconds.
  ([`2e17e30f`](https://github.com/klaus-2/koma-studio/commit/2e17e30f),
  [`1c06e6f2`](https://github.com/klaus-2/koma-studio/commit/1c06e6f2))

### Fixed

- **Native webview zoom, replay tour, and auth-disabled UI visibility.** UI scaling uses native Tauri `setZoom` so custom cursors, preview pointers, and region focus scrolling stay aligned. Replay Tour now works when auth is disabled by falling back to a local id while hiding Rankings, Scanlation Feed, Travel Token, and Account ID surfaces.
  ([`080a1005`](https://github.com/klaus-2/koma-studio/commit/080a1005),
  [`109bcd63`](https://github.com/klaus-2/koma-studio/commit/109bcd63))

- **Model download resume, `ctd_text_seg` payload markers, and TensorRT fallback.** Interrupted server responses now raise `IncompleteRead` so large weights resume via Range requests instead of failing SHA-256 and deleting `.part` files, `ctd_text_seg` writes `segmenter.meta` with aligned payload checks, and TensorRT EP creation failures fall back cleanly to CUDA.
  ([`51fadee8`](https://github.com/klaus-2/koma-studio/commit/51fadee8),
  [`68824049`](https://github.com/klaus-2/koma-studio/commit/68824049),
  [`dd202bc6`](https://github.com/klaus-2/koma-studio/commit/dd202bc6))

- **Deliberate mini-backend stops, Discord RPC lifecycle, and auth/security hardening.** Planned mini-backend shutdowns log as info rather than crashes, Discord Rich Presence syncs reliably on startup, provider API keys are redacted from echoed backend errors, auth-server login stays operational when Redis is unavailable, and Tauri thumbnail serving enforces `MediaScope` path allowlists.
  ([`3df43003`](https://github.com/klaus-2/koma-studio/commit/3df43003),
  [`60408d32`](https://github.com/klaus-2/koma-studio/commit/60408d32),
  [`1eca6fac`](https://github.com/klaus-2/koma-studio/commit/1eca6fac),
  [`1cd2a223`](https://github.com/klaus-2/koma-studio/commit/1cd2a223),
  [`dadddfa0`](https://github.com/klaus-2/koma-studio/commit/dadddfa0))

- **Dock, settings, typography, and WCAG 2.2 AA interface fixes.** Fixed Noir render-dock grid alignment and transform reset, shipped the Free typography preset without rotation or skew, kept settings tab navigation pinned on scroll, prevented page transition overlays from sticking, coordinated topbar portal menus and overlays, and closed WCAG 2.2 AA accessibility gaps in dialogs, tabs, and forms.
  ([`2ebff8b2`](https://github.com/klaus-2/koma-studio/commit/2ebff8b2),
  [`e257d949`](https://github.com/klaus-2/koma-studio/commit/e257d949),
  [`252b5d87`](https://github.com/klaus-2/koma-studio/commit/252b5d87),
  [`3244b7d8`](https://github.com/klaus-2/koma-studio/commit/3244b7d8),
  [`855b28bb`](https://github.com/klaus-2/koma-studio/commit/855b28bb),
  [`244538f4`](https://github.com/klaus-2/koma-studio/commit/244538f4),
  [`03a3db95`](https://github.com/klaus-2/koma-studio/commit/03a3db95))

### Removed

- **Retired `koma-build-tool` and Electron installer release builds.** Removed `apps/tools/koma-build-tool` from the workspace, retired Electron installer CI pipelines while keeping `SyncPanel` gated to unpackaged dev builds, and removed the legacy remote content catalog and hardened release scripts.
  ([`b781da7a`](https://github.com/klaus-2/koma-studio/commit/b781da7a),
  [`2e17e30f`](https://github.com/klaus-2/koma-studio/commit/2e17e30f),
  [`2d77d970`](https://github.com/klaus-2/koma-studio/commit/2d77d970),
  [`5dc2e8f1`](https://github.com/klaus-2/koma-studio/commit/5dc2e8f1))

## [1.3.1] - 2026-11-02

19 commits since v1.3.0, focused on stability fixes behind the local runtime. The release resolves cases where a 1.3.0 install could report a backend crash on normal shutdown, show "CPU (forced)" even with CUDA loaded, or fail at boot when a bundled data file was missing.

### Changed

- **The release build boots every packaged runtime profile before shipping it.** The smoke check that extracts parts into a clean tree and waits for `/health` used to run only in CI for Linux and macOS, leaving Windows artifacts unbooted; the release build now runs it locally across profiles.
  ([`de0c326`](https://github.com/klaus-2/koma-studio/commit/de0c326))

- **Release builds reuse matching runtime parts already built.** A fresh output directory previously triggered a full PyInstaller rebuild of every profile; builds now adopt intact sibling copies when source hashes and environments match, lock directories cleanly, and support `MINI_BACKEND_MANIFEST_ONLY=1`.
  ([`91132ca`](https://github.com/klaus-2/koma-studio/commit/91132ca),
  [`766c2e5`](https://github.com/klaus-2/koma-studio/commit/766c2e5))

### Fixed

- **A packaged backend no longer dies at boot when a data file is missing from the bundle.** The paddleocr module read its manifest on import, crashing all local features with a `FileNotFoundError` dialog when absent. Manifests now build on first use and release verification refuses incomplete bundles.
  ([`2db1b80`](https://github.com/klaus-2/koma-studio/commit/2db1b80),
  [`584d5b4`](https://github.com/klaus-2/koma-studio/commit/584d5b4),
  [`83e8946`](https://github.com/klaus-2/koma-studio/commit/83e8946))

- **The packaged app no longer forces the cpu profile over user selection and GPU detection.** Release builds baked `MINI_BACKEND_ACCELERATION_PROFILE=cpu` into runtime config, overriding manual choices and CUDA detection. The baked override was removed while preserving explicit environment overrides.
  ([`604b1df`](https://github.com/klaus-2/koma-studio/commit/604b1df))

- **Closing the app no longer reports a backend crash.** The Tauri supervisor filed ordinary shutdowns as unexpected exits with post-mortem logs; deliberate stops now report as normal stops without error codes.
  ([`ad96f31b`](https://github.com/klaus-2/koma-studio/commit/ad96f31b),
  [`5a034f2`](https://github.com/klaus-2/koma-studio/commit/5a034f2))

- **A missing detection model no longer downgrades the runtime to CPU.** Warmup smoke failures from missing models previously downgraded CUDA profiles to "CPU (forced)"; warmup is skipped cleanly and the requested profile is preserved.
  ([`9589c44`](https://github.com/klaus-2/koma-studio/commit/9589c44))

- **An interrupted runtime install reinstalls instead of booting a broken tree.** Both shells now require the runtime launch manifest, matching profile, and declared data files before spawning so partial trees trigger a clean reinstall.
  ([`2e35ee9`](https://github.com/klaus-2/koma-studio/commit/2e35ee9),
  [`544b3ac`](https://github.com/klaus-2/koma-studio/commit/544b3ac),
  [`9676e62`](https://github.com/klaus-2/koma-studio/commit/9676e62))

## [1.3.0] - 2026-11-01

172 commits since v1.2.0. AIO gains a sequential chapter batch mode with per-chapter presets and ETA, translation gains a glossary with never-translate masking, opt-in translation memory, and persistent SQLite cache, and render-performance passes keep high-frequency dashboard ticks scoped to leaf components.

### Added

- **AIO batch mode with editable chapters and an ETA.** Batch Mode runs loaded chapters sequentially over the local batch transport with per-chapter options, failure isolation, abort handling, capacity preflight, and per-chapter ETA tracking.
  ([`dd17d5a`](https://github.com/klaus-2/koma-studio/commit/dd17d5a),
  [`1f3eac1`](https://github.com/klaus-2/koma-studio/commit/1f3eac1),
  [`331ff9e`](https://github.com/klaus-2/koma-studio/commit/331ff9e),
  [`9a3ff14`](https://github.com/klaus-2/koma-studio/commit/9a3ff14))

- **Glossary terms reach local translation engines.** The AIO glossary editor feeds terms into LLM request settings, translation stages, and context prompts, running mandatory post-checks and masking never-translate terms.
  ([`c953be4`](https://github.com/klaus-2/koma-studio/commit/c953be4),
  [`38c2fe9`](https://github.com/klaus-2/koma-studio/commit/38c2fe9),
  [`575af64`](https://github.com/klaus-2/koma-studio/commit/575af64),
  [`69f8c89`](https://github.com/klaus-2/koma-studio/commit/69f8c89),
  [`91d77d3`](https://github.com/klaus-2/koma-studio/commit/91d77d3),
  [`f5cf8eb`](https://github.com/klaus-2/koma-studio/commit/f5cf8eb),
  [`0920d2e`](https://github.com/klaus-2/koma-studio/commit/0920d2e))

- **Opt-in translation memory and a persistent cache.** A SQLite store persists across restarts keyed by model, languages, mode, normalized text, and glossary hash while invalidating masked hits that omit required verbatim terms.
  ([`ca87f32`](https://github.com/klaus-2/koma-studio/commit/ca87f32),
  [`b5a1a5d`](https://github.com/klaus-2/koma-studio/commit/b5a1a5d),
  [`3d55274`](https://github.com/klaus-2/koma-studio/commit/3d55274))

- **Translation QA detectors.** Deterministic echo collapse, doubled-word flagging, symbol-only bypass, and per-request seed deduplication harden local translation output and custom profile stores.
  ([`b5cc3f2`](https://github.com/klaus-2/koma-studio/commit/b5cc3f2),
  [`f87e966`](https://github.com/klaus-2/koma-studio/commit/f87e966),
  [`0a27ad4`](https://github.com/klaus-2/koma-studio/commit/0a27ad4),
  [`dd35934`](https://github.com/klaus-2/koma-studio/commit/dd35934),
  [`62494de`](https://github.com/klaus-2/koma-studio/commit/62494de),
  [`d3ac6f7`](https://github.com/klaus-2/koma-studio/commit/d3ac6f7))

- **Custom GGUF models load from a manifest.** The backend lists custom GGUF models from a manifest and refreshes when models change on disk.
  ([`8d41ff0`](https://github.com/klaus-2/koma-studio/commit/8d41ff0),
  [`aa861b4`](https://github.com/klaus-2/koma-studio/commit/aa861b4))

- **Custom cursor toggle.** Users can disable the animated cursor overlay from App settings in both theme families across all 14 locales, restoring the native system pointer live.
  ([`3808c82`](https://github.com/klaus-2/koma-studio/commit/3808c82))

- **The NLLB int8 and 1.3B variants are runnable.** Full weight manifests now install and execute on CPU engines (CTranslate2 int8 and transformers fp32) with slug aliases preventing unwanted Google fallback.
  ([`abb4af7`](https://github.com/klaus-2/koma-studio/commit/abb4af7))

- **Terms of service and privacy policy on the landing.** Static legal routes ship without regenerating `dateModified` on every deploy, pointing contact references to Discord and GitHub.
  ([`1b3b384`](https://github.com/klaus-2/koma-studio/commit/1b3b384))

- **An e2e main-flow regression harness.** Playwright main-flow suites and isolated harness helpers validate core desktop user journeys.
  ([`c1ec553`](https://github.com/klaus-2/koma-studio/commit/c1ec553),
  [`425b3c0`](https://github.com/klaus-2/koma-studio/commit/425b3c0))

- **CI gates.** Mini-backend pytest suites and line-count ratchets enforce test health and file size limits on pull requests.
  ([`e9c683a`](https://github.com/klaus-2/koma-studio/commit/e9c683a),
  [`cf11364`](https://github.com/klaus-2/koma-studio/commit/cf11364),
  [`1ced177`](https://github.com/klaus-2/koma-studio/commit/1ced177))

### Changed

- **Six large files split into focused modules.** The noir chapter optimizer, V2 blogger workspace, settings sections, dashboard hooks, Tauri command helpers, and model manager download state moved into cohesive modules.
  ([`fb21fc2`](https://github.com/klaus-2/koma-studio/commit/fb21fc2),
  [`d47ff4c`](https://github.com/klaus-2/koma-studio/commit/d47ff4c),
  [`f3ad75d`](https://github.com/klaus-2/koma-studio/commit/f3ad75d),
  [`9ada4dc`](https://github.com/klaus-2/koma-studio/commit/9ada4dc),
  [`f6edccd`](https://github.com/klaus-2/koma-studio/commit/f6edccd),
  [`ccd248c`](https://github.com/klaus-2/koma-studio/commit/ccd248c))

- **Dashboard re-renders stop at leaf components.** Stage zoom, AIO progress labels, preset/LLM drafts, and rAF-coalesced drag/wheel updates avoid full-page re-renders during interactive work.
  ([`0c92093`](https://github.com/klaus-2/koma-studio/commit/0c92093),
  [`5da43ec`](https://github.com/klaus-2/koma-studio/commit/5da43ec),
  [`58a074c`](https://github.com/klaus-2/koma-studio/commit/58a074c),
  [`2210833`](https://github.com/klaus-2/koma-studio/commit/2210833),
  [`112cbee`](https://github.com/klaus-2/koma-studio/commit/112cbee),
  [`6a710c2`](https://github.com/klaus-2/koma-studio/commit/6a710c2))

- **First-load payload cut across app and landing.** Lazy-loaded markdown/PDF dependencies, unified `LazyMotion`, native `crypto.randomUUID`, and compressed landing assets cut bundle and media sizes.
  ([`a1d7300`](https://github.com/klaus-2/koma-studio/commit/a1d7300),
  [`a2c8a6d`](https://github.com/klaus-2/koma-studio/commit/a2c8a6d),
  [`3056ab0`](https://github.com/klaus-2/koma-studio/commit/3056ab0),
  [`bf68f3f`](https://github.com/klaus-2/koma-studio/commit/bf68f3f),
  [`649e8ba`](https://github.com/klaus-2/koma-studio/commit/649e8ba))

- **CSS animation moved onto compositor properties.** Keyframes, noir transitions, and progress bars animate `transform` and `opacity` instead of layout properties.
  ([`6133414`](https://github.com/klaus-2/koma-studio/commit/6133414),
  [`8f5ec52`](https://github.com/klaus-2/koma-studio/commit/8f5ec52),
  [`3176cb9`](https://github.com/klaus-2/koma-studio/commit/3176cb9),
  [`e38a41c`](https://github.com/klaus-2/koma-studio/commit/e38a41c))

- **Dependencies refreshed.** Updated `better-auth`, `drizzle-orm`, `next`, `vite`, `vitest`, `zod`, `python-multipart`, `rustls`, Rust crates, and GitHub Actions.
  ([`250f615`](https://github.com/klaus-2/koma-studio/commit/250f615))

### Fixed

- **A dead backend no longer keeps the model download queue latched forever.** Poll failures are bounded and surfaced as retryable network errors, uninstalls stay removed, cancellations land cleanly between retries, and indeterminate downloads stay indeterminate.
  ([`4f1ab2a`](https://github.com/klaus-2/koma-studio/commit/4f1ab2a),
  [`6764c74`](https://github.com/klaus-2/koma-studio/commit/6764c74),
  [`cc97bd7`](https://github.com/klaus-2/koma-studio/commit/cc97bd7),
  [`7063fc0`](https://github.com/klaus-2/koma-studio/commit/7063fc0),
  [`8ff6149`](https://github.com/klaus-2/koma-studio/commit/8ff6149),
  [`f068639`](https://github.com/klaus-2/koma-studio/commit/f068639))

- **Provisioned venvs keep their CUDA provider.** NVIDIA profiles assert `CUDAExecutionProvider` after installation and install CUDA PyTorch builds cleanly without CPU wheel clobbering.
  ([`5e243a1`](https://github.com/klaus-2/koma-studio/commit/5e243a1),
  [`3ac9c2d`](https://github.com/klaus-2/koma-studio/commit/3ac9c2d),
  [`ef2a12f`](https://github.com/klaus-2/koma-studio/commit/ef2a12f))

- **CB7 ingest works on py7zr 1.0.** Replaced removed `SevenZipFile.read()` calls with bounded `BytesIOFactory` reads and request-wide output budgets.
  ([`d7e1381`](https://github.com/klaus-2/koma-studio/commit/d7e1381),
  [`2aba874`](https://github.com/klaus-2/koma-studio/commit/2aba874),
  [`24283f7`](https://github.com/klaus-2/koma-studio/commit/24283f7))

- **Transient gateway errors retry on the shared HTTP client.** HTTP 502, 503, and 504 responses retry alongside 429 with `Retry-After` backoff while keeping 500 terminal.
  ([`b9b4532`](https://github.com/klaus-2/koma-studio/commit/b9b4532))

- **Glossary editor rows keep their identity.** Stable row ids and content-compared draft resyncs preserve focus and prevent shifted deletes.
  ([`697eda0`](https://github.com/klaus-2/koma-studio/commit/697eda0))

- **Interface fixes.** Fixed non-passive stage zoom wheel listeners, region removal snapshot patches, optimizer scrolling, untrusted LLM payload parsing, and managed font detector installs.
  ([`8594b95`](https://github.com/klaus-2/koma-studio/commit/8594b95),
  [`140ce11`](https://github.com/klaus-2/koma-studio/commit/140ce11),
  [`8115365`](https://github.com/klaus-2/koma-studio/commit/8115365),
  [`68a5290`](https://github.com/klaus-2/koma-studio/commit/68a5290),
  [`89b92a2`](https://github.com/klaus-2/koma-studio/commit/89b92a2),
  [`1f9e3dd`](https://github.com/klaus-2/koma-studio/commit/1f9e3dd))

- **Defaults.** Defaulted theme to dark, defaulted updater channel to `stable`, and bound Discord Rich Presence updates to the dashboard route.
  ([`cb9cf54`](https://github.com/klaus-2/koma-studio/commit/cb9cf54),
  [`4e19ea3`](https://github.com/klaus-2/koma-studio/commit/4e19ea3),
  [`0925e06`](https://github.com/klaus-2/koma-studio/commit/0925e06),
  [`c9b14ef`](https://github.com/klaus-2/koma-studio/commit/c9b14ef))

## [1.2.0] - 2026-10-26

278 commits since v1.1.0. This is the first release with compiled artifacts on GitHub, shipping Windows installers alongside signed multi-part mini-backend downloads fetched on demand.

### Added

- **Compiled releases with a multi-part runtime feed.** Mini-backend runtimes publish as signed per-part zips under 2 GiB described by `mini-backend-latest-{platform}-{arch}.json` with Range resume, per-part SHA-512 verification, and atomic commit.
  ([`a7b690c`](https://github.com/klaus-2/koma-studio/commit/a7b690c),
  [`8912445`](https://github.com/klaus-2/koma-studio/commit/8912445),
  [`d7a24f6`](https://github.com/klaus-2/koma-studio/commit/d7a24f6))

- **Runtime release choreography.** `publish-runtime-artifacts.mjs` coordinates draft `runtime-v<version>` uploads with CI smoke checks and remote release validation via `verify-release.mjs`.
  ([`3d6b238`](https://github.com/klaus-2/koma-studio/commit/3d6b238),
  [`080a431`](https://github.com/klaus-2/koma-studio/commit/080a431))

- **Security hardening of the local API and runtime feed.** The local API gate fails closed under `x-koma-local-session`, runtime manifests carry Ed25519 signatures, and archive URLs stay pinned to HTTPS manifest origins.
  ([`79dfa60`](https://github.com/klaus-2/koma-studio/commit/79dfa60))

- **Inline text editing with formatting.** Inline canvas editing renders bold, italic, and underline live in both Classic and Noir skins.
  ([`e3143ab`](https://github.com/klaus-2/koma-studio/commit/e3143ab),
  [`b3b3167`](https://github.com/klaus-2/koma-studio/commit/b3b3167))

- **AIO translation stages.** OPUS-MT and NLLB run as pipeline stages with per-stage batch progress and automatic sidecar crash recovery.
  ([`c5d45c3`](https://github.com/klaus-2/koma-studio/commit/c5d45c3),
  [`dfa239d`](https://github.com/klaus-2/koma-studio/commit/dfa239d))

### Changed

- **The mini-backend dev/runtime pipeline.** Contaminated venvs recreate cleanly, provisioner scripts bootstrap dependencies deterministically, and opencv/pip/certifi pins prevent broken installs.
  ([`f56161f`](https://github.com/klaus-2/koma-studio/commit/f56161f),
  [`42861b4`](https://github.com/klaus-2/koma-studio/commit/42861b4),
  [`f31bb34`](https://github.com/klaus-2/koma-studio/commit/f31bb34),
  [`076a17d`](https://github.com/klaus-2/koma-studio/commit/076a17d))

- **The runtime feed moved to GitHub Releases.** Default artifacts URL moved from `api.koma-studio.site` to `https://github.com/klaus-2/koma-studio/releases/latest/download/`.
  ([`d4a8538`](https://github.com/klaus-2/koma-studio/commit/d4a8538))

### Fixed

- **Packaged runtimes booted into a crash.** Bundled `model-assets.json` across every runtime profile so packaged executables pass `/health` startup checks.
  ([`38f7eae`](https://github.com/klaus-2/koma-studio/commit/38f7eae))

- **Multi-part extraction became deterministic.** Electron extraction reads central directories directly instead of failing on the trailing zip entry.
  ([`6354b57`](https://github.com/klaus-2/koma-studio/commit/6354b57))

- **The hardened Tauri build referenced a removed helper.** Dropped stale `updater-tools` / `make_bsdiff` references from the release script.
  ([`0fbdc32`](https://github.com/klaus-2/koma-studio/commit/0fbdc32))

- **The CI interface job and the release embed chain.** Fixed CI `changes` filters, Windows-portable script tests, and build ordering for embedded cores.
  ([`44b4c1a`](https://github.com/klaus-2/koma-studio/commit/44b4c1a),
  [`0f968f9`](https://github.com/klaus-2/koma-studio/commit/0f968f9),
  [`b91e401`](https://github.com/klaus-2/koma-studio/commit/b91e401))

- **Small backend and download fixes landed together.** Restored partial venv rebuilds, ModelScope/GitHub model downloads, GPU-OOM CPU fallback, and CPU-fallback notifications.
  ([`6970aaf`](https://github.com/klaus-2/koma-studio/commit/6970aaf),
  [`affa058`](https://github.com/klaus-2/koma-studio/commit/affa058),
  [`e8005a3`](https://github.com/klaus-2/koma-studio/commit/e8005a3),
  [`3b4d160`](https://github.com/klaus-2/koma-studio/commit/3b4d160))

- **The packaged Tauri shell opened a blank window.** Declared `scheduler` cleanly, enforced unresolved import checks, allowed Windows IPC in CSP, and stopped reporting an unconfigured runtime as ready.
  ([`20e0114`](https://github.com/klaus-2/koma-studio/commit/20e0114),
  [`cb57f80`](https://github.com/klaus-2/koma-studio/commit/cb57f80),
  [`20d1591`](https://github.com/klaus-2/koma-studio/commit/20d1591))

## [1.1.0] - 2026-10-10

90 commits since v1.0.3. Added the Noir theme family across the app and landing page, alongside the initial release-helper app.

### Added

- **The app ships two theme families, Classic and Noir.** Theme state persists in `koma_theme` with CSP-safe pre-paint bootstrap across all 14 locales.
  ([`ae4267b`](https://github.com/klaus-2/koma-studio/commit/ae4267b))

- **Most of the app gained a Noir view: 79 components and 12 stylesheets.** Splitter, Stitch, Translator, Cleaner, Enhance, AIO, Optimizer, Shortcuts, Watermark, Modals, and Auth views support Noir styling.
  ([`260bcf4`](https://github.com/klaus-2/koma-studio/commit/260bcf4),
  [`eaedb42`](https://github.com/klaus-2/koma-studio/commit/eaedb42),
  [`e1bb175`](https://github.com/klaus-2/koma-studio/commit/e1bb175),
  [`1fbd0ca`](https://github.com/klaus-2/koma-studio/commit/1fbd0ca))

- **The landing page reads in the same language as the app.** Rebuilt on Noir ink, paper, crimson, and gold tokens with a 4-mode manga markup preview.
  ([`d4f5548`](https://github.com/klaus-2/koma-studio/commit/d4f5548))

- **A Tauri app drives the release steps.** Added the initial `koma-build-tool` orchestrator for local builds and deployments.
  ([`e5b1bcf`](https://github.com/klaus-2/koma-studio/commit/e5b1bcf))

- **Bundle analysis on the electron vite build, opt-in.** Promoted `scheduler` to a direct dependency matching `vite.config.mts`.
  ([`8a73a33`](https://github.com/klaus-2/koma-studio/commit/8a73a33))

### Changed

- **The promo clip and the stage order moved above the fold in the README.** Reordered landing documentation to highlight the demo and workflow immediately.
  ([`ab800aa`](https://github.com/klaus-2/koma-studio/commit/ab800aa))

- **The model manager bars scale instead of re-laying out.** `DiskSpaceIndicator` and `ModelProgressBar` animate via `scaleX` transforms rather than `width`.
  ([`7a066ac`](https://github.com/klaus-2/koma-studio/commit/7a066ac))

- **The stitch render job and export handlers moved into a hook.** Extracted stitch orchestration so workspace views keep thin boundaries.
  ([`b95a4f8`](https://github.com/klaus-2/koma-studio/commit/b95a4f8))

### Fixed

- **Three stylesheet references left dangling by the noir move.** Fixed stale `App.css` imports and duplicate `enhance-noir` stylesheet loading.
  ([`d34162d`](https://github.com/klaus-2/koma-studio/commit/d34162d))

- **`ModelRankingsNoir.tsx` imported `./ModelRankings.css` instead of its own noir sheet.** Corrected the import to load the Noir stylesheet.
  ([`c17dff8`](https://github.com/klaus-2/koma-studio/commit/c17dff8))

- **The noir auth block read four tokens nothing defined.** Added the missing dark and light `--auth-*` backing tokens to `noir.css`.
  ([`b9237da`](https://github.com/klaus-2/koma-studio/commit/b9237da))

### Removed

- **Unused noir views and sheets are gone.** Removed `MangaScene`, `app-preview/shared`, `three`, `drei`, and `zustand` after the landing preview rewrite.
  ([`e884dc9`](https://github.com/klaus-2/koma-studio/commit/e884dc9),
  [`d4f5548`](https://github.com/klaus-2/koma-studio/commit/d4f5548))

## [1.0.3] - 2026-10-02

14 commits since v1.0.2, focused on Rust input validation, typed errors, and filesystem/network hardening in the Tauri shell.

### Changed

- **Rust error handling became typed across the Tauri shell.** Migrated shell services from `Result<_, String>` to `AppResult` / `AppError` and `RuntimeError`.
  ([`b19047b`](https://github.com/klaus-2/koma-studio/commit/b19047b),
  [`4cfd212`](https://github.com/klaus-2/koma-studio/commit/4cfd212),
  [`1e049c8`](https://github.com/klaus-2/koma-studio/commit/1e049c8),
  [`25c434c`](https://github.com/klaus-2/koma-studio/commit/25c434c))

- **Command files are thin typed layers now.** Extracted services and shared `ModelDownloadStore` mutexes out of Tauri IPC command entry points.
  ([`4cfd212`](https://github.com/klaus-2/koma-studio/commit/4cfd212),
  [`81b5bff`](https://github.com/klaus-2/koma-studio/commit/81b5bff))

- **Session logging stopped holding the log file open for the process lifetime.** Stopped opening and closing log files per line on the main thread.
  ([`ff91eea`](https://github.com/klaus-2/koma-studio/commit/ff91eea))

- **Both Tauri crates moved from Rust edition 2021 to edition 2024, with MSRV 1.85.** Updated Rust crate editions while staying on Tauri 2.11.5.
  ([`85e2766`](https://github.com/klaus-2/koma-studio/commit/85e2766))

- **Blocking probes moved off the async runtime.** Offloaded stale-instance and dev-venv probes to `spawn_blocking` and unified port parsing.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b))

### Fixed

- **A workspace manifest declaring 10k assets of 512 MiB each can no longer make the app buffer 5 TB.** Read paths now share `validate_manifest_entries` and bound reads to declared sizes.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b))

- **Certificate pins are anchored against the full presented chain.** Unified the pinned client builder with chain verification instead of checking only the leaf certificate.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795))

- **`api_client.method()` accepts only an allowlist of HTTP methods.** Rejected `TRACE`, `CONNECT`, and custom HTTP verbs from frontend IPC calls.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795))

- **Imgur delete hashes are validated before they reach a URL.** Enforced alphanumeric validation and a 128-character limit before keychain lookup and URL construction.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795))

- **Font installs check the file signature, not the extension.** Shared magic-byte verification covers TTF, OTF, WOFF, and WOFF2 fonts under a 64 MiB cap.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795),
  [`4cfd212`](https://github.com/klaus-2/koma-studio/commit/4cfd212))

- **Base URLs are HTTPS-only with loopback exempt.** Responses are capped at 8 MiB and deep links pass through an allowlist rejecting duplicate query keys.
  ([`4cfd212`](https://github.com/klaus-2/koma-studio/commit/4cfd212))

- **Renderer log lines are sanitized.** Control characters are stripped and lines cap at 8 KiB on character boundaries.
  ([`ff91eea`](https://github.com/klaus-2/koma-studio/commit/ff91eea))

- **Keychain inputs are validated and secrets zeroized.** Account names are validated before blocking keychain calls and secrets zeroized after use.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b),
  [`4cfd212`](https://github.com/klaus-2/koma-studio/commit/4cfd212))

- **Model download retry logic was backwards.** Transport and transient HTTP errors retry while integrity and local I/O failures fail immediately.
  ([`25c434c`](https://github.com/klaus-2/koma-studio/commit/25c434c))

- **Custom LLM API keys came back empty after saving on Tauri.** Added `desktop-api:llm-profiles:resolve-key` to hydrate keychain secrets for custom LLM bridge calls.
  ([`9fbcc47`](https://github.com/klaus-2/koma-studio/commit/9fbcc47))

- **Model downloads sat at 0%.** Throttled progress events to ~10/sec over a buffered 256 KiB writer with explicit flush before SHA-512 verification.
  ([`25c434c`](https://github.com/klaus-2/koma-studio/commit/25c434c))

- **Two concurrent sidecar starts can no longer fight over the port.** Added a single-flight atomic guard with exited checks before health polling.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b))

- **One corrupted profile no longer bricks the profile store.** Invalid entries are dropped cleanly under a store mutex while preserving valid profiles.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b))

- **`atomic_replace` no longer fails a completed save over backup cleanup.** Backup cleanup failures now warn while parent directories are fsynced.
  ([`82c274b`](https://github.com/klaus-2/koma-studio/commit/82c274b))

- **A failed font rename no longer leaves the `.tmp` file behind.** Stray corrupt fonts no longer abort manifest reconciliation.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795))

- **`load_or_create_fallback_id` no longer swallows the real I/O error.** Hardware profile detection also stopped walking the full process table.
  ([`af96795`](https://github.com/klaus-2/koma-studio/commit/af96795))

- **Listing a folder for images no longer freezes the webview.** Moved directory scanning off the main thread via `spawn_blocking` and skipped non-UTF-8 paths.
  ([`ff91eea`](https://github.com/klaus-2/koma-studio/commit/ff91eea))

- **A failed extraction no longer leaks the temp zip.** Cleaned up temporary download archives on every extraction error path.
  ([`25c434c`](https://github.com/klaus-2/koma-studio/commit/25c434c))

- **`dev:electron` stopped failing with `mini_backend_health_timeout` on a healthy CUDA machine.** Raised cold dev startup timeout from 120s to 360s.
  ([`04d6c3e`](https://github.com/klaus-2/koma-studio/commit/04d6c3e))

- **The bug report and Discord command rewrite compiles.** Fixed `#[serde(other)]` placement on the last enum variant.
  ([`537f638`](https://github.com/klaus-2/koma-studio/commit/537f638))

- **OCR fallback gamma is applied in the right domain.** Replaced eager fallback upscaling with lazy variants and a shared 256-entry `gamma_normalize` LUT off the event loop.
  ([`0165fff`](https://github.com/klaus-2/koma-studio/commit/0165fff))

## [1.0.2] - 2026-10-01

22 commits since v1.0.1, decomposing the Python mini-backend into modular packages and fixing security, memory, and inference bugs.

### Changed

- **PSD export stopped allocating a page-sized RGBA canvas for every text layer.** `_alpha_paste_with_bounds` composes each layer's bounding window only.
  ([`23ad7aa`](https://github.com/klaus-2/koma-studio/commit/23ad7aa))

- **Batch uploads stopped holding `batch_size x 32MiB` of image bytes in RAM.** Batch tasks read spooled files inside each concurrency slot and clean up temporary files in `finally`.
  ([`6099806`](https://github.com/klaus-2/koma-studio/commit/6099806))

- **`_build_segment_alpha` is a vectorized numpy column repeat now.** Replaced Python pixel loops with vectorized numpy operations pinned by an oracle test.
  ([`5cb9d72`](https://github.com/klaus-2/koma-studio/commit/5cb9d72))

- **`_detect_content_boxes` runs one labelling pass per polarity.** Replaced repeated per-component masks with a LUT over label indices.
  ([`9ec51e1`](https://github.com/klaus-2/koma-studio/commit/9ec51e1))

- **Segmentation runs off the event loop.** Synchronous `_segment` implementations run through `asyncio.to_thread`.
  ([`9ec51e1`](https://github.com/klaus-2/koma-studio/commit/9ec51e1))

- **The sidebar resize drag is imperative and commits on mouseup.** Eliminated 228ms per-pixel React re-renders during sidebar resizing.
  ([`bf11b38`](https://github.com/klaus-2/koma-studio/commit/bf11b38))

- **Tauri serves media through `koma-image://` and `koma-font://` custom URI schemes instead of base64 over IPC.** Enforces Rust-observed `MediaScope` allowlists, Range 206 streaming, and ETag/304 caching.
  ([#30](https://github.com/klaus-2/koma-studio/pull/30),
  [`21fd916`](https://github.com/klaus-2/koma-studio/commit/21fd916))

- **Large mini-backend routers moved into focused packages and services.** Split `routers/pipeline.py`, `providers.py`, and inpainting execution into modular packages, moving splitter and typography algorithms into testable services.
  ([`951897e`](https://github.com/klaus-2/koma-studio/commit/951897e),
  [`4de6136`](https://github.com/klaus-2/koma-studio/commit/4de6136),
  [`d924021`](https://github.com/klaus-2/koma-studio/commit/d924021),
  [`6099806`](https://github.com/klaus-2/koma-studio/commit/6099806))

- **Typed error taxonomies and wire TypedDicts across caches and writers.** Narrowed broad exception handlers across Hugging Face downloads, translation, and Photoshop output while adding `app.py` `create_app()`, `/diagnostics/memory`, and structured client 400 errors.
  ([`23ad7aa`](https://github.com/klaus-2/koma-studio/commit/23ad7aa),
  [`1e90fdc`](https://github.com/klaus-2/koma-studio/commit/1e90fdc),
  [`95c402e`](https://github.com/klaus-2/koma-studio/commit/95c402e),
  [`fb3032c`](https://github.com/klaus-2/koma-studio/commit/fb3032c),
  [`ef77bb0`](https://github.com/klaus-2/koma-studio/commit/ef77bb0),
  [`d5b91e6`](https://github.com/klaus-2/koma-studio/commit/d5b91e6),
  [`6099806`](https://github.com/klaus-2/koma-studio/commit/6099806))

### Fixed

- **`_download_remote_image` no longer follows any URL a model returned.** Resolves every redirect hop against global IPs, streams up to 32 MiB, and sniffs magic bytes.
  ([`5cb9d72`](https://github.com/klaus-2/koma-studio/commit/5cb9d72))

- **The Gemini key moved from a `?key=` query string to the `x-goog-api-key` header.** Prevented API key leaks into exception traces and access logs.
  ([`1e90fdc`](https://github.com/klaus-2/koma-studio/commit/1e90fdc))

- **Uploads answer 413 at the limit instead of loading the body first.** Chunked ingest adds zip-bomb guards (64 MB/entry, 2000 entries, 200 MB per upload).
  ([`1e90fdc`](https://github.com/klaus-2/koma-studio/commit/1e90fdc))

- **Splitter blur runs on the right axis.** Fixed axis orientation so horizontal strip detection smooths across cut positions properly.
  ([`6099806`](https://github.com/klaus-2/koma-studio/commit/6099806))

- **The baka segmenter partitions with `<= t` and `> t`.** Fixed empty-class edge cases when Otsu returns `t = 0`.
  ([`9ec51e1`](https://github.com/klaus-2/koma-studio/commit/9ec51e1))

- **Two different pages can no longer collide in the cache and serve each other's OCR.** Replaced sampled byte hashing with full blake2b digests and monotonic TTL clocks.
  ([`9ec51e1`](https://github.com/klaus-2/koma-studio/commit/9ec51e1))

- **Paddle CTC dictionaries with CRLF line endings are read correctly.** Stripped `\r\n` cleanly instead of leaving `\r` on entries.
  ([`15218a7`](https://github.com/klaus-2/koma-studio/commit/15218a7))

- **Comic NMS indexes the right list.** Fixed index alignment after size filtering so recall passes preserve valid boxes.
  ([`e2cba5d`](https://github.com/klaus-2/koma-studio/commit/e2cba5d))

- **Local translators await correctly.** Wrapped blocking inference in `asyncio.to_thread` under per-instance locks for ctranslate2 and llama.cpp thread safety.
  ([`fb3032c`](https://github.com/klaus-2/koma-studio/commit/fb3032c))

- **`OCRPipeline.last_model_key` is no longer mutable singleton state.** `run()` returns the model key directly per call.
  ([`23ad7aa`](https://github.com/klaus-2/koma-studio/commit/23ad7aa))

- **The export temp directory no longer leaks on failure.** `_run_export` cleans up temporary directories on all `BaseException` paths and returns 422 on non-numeric manifest fields.
  ([`23ad7aa`](https://github.com/klaus-2/koma-studio/commit/23ad7aa))

- **External cancellation propagates through the queue processor.** Rewrote queue execution on `asyncio.TaskGroup` and `asyncio.timeout`.
  ([`9ec51e1`](https://github.com/klaus-2/koma-studio/commit/9ec51e1))

- **The packaged runtime starts on pydantic 2.9.** Replaced PEP 695 `TypeAliasType` definitions with plain aliases compatible with pydantic 2.9.
  ([`3e4f879`](https://github.com/klaus-2/koma-studio/commit/3e4f879),
  [`c70c46e`](https://github.com/klaus-2/koma-studio/commit/c70c46e))

- **The dashboard builds again.** Restored missing `KomaTopbar` download and export props so Babel builds succeed.
  ([`7a63b42`](https://github.com/klaus-2/koma-studio/commit/7a63b42))

### Removed

- **The dead base64 image IPC is gone from both shells.** Removed unused `read-file` and `read-buffer` handlers.
  ([`41e3d22`](https://github.com/klaus-2/koma-studio/commit/41e3d22))

## [1.0.1] - 2026-09-24

Performance release. 23 commits since v1.0.0 in the desktop interface and dev tooling, with source-only release archives on GitHub.

### Changed

- **The marching-ants loop stopped pushing a full 1600x1200 pixel buffer through `putImageData` every 120ms tick.** Precomputed frames swap via `drawImage` on the GPU.
  ([`80f8aa9`](https://github.com/klaus-2/koma-studio/commit/80f8aa9))

- **Route-swap worst long task dropped from 940ms to 589ms and layout render from 14ms to 7ms.** Auth cover cards decode lazily and asynchronously.
  ([`a313688`](https://github.com/klaus-2/koma-studio/commit/a313688))

- **React Doctor diagnostics on `packages/interface` dropped from 58 errors to 0.** Eliminated 20 `ObjectURL` leaks and 22 layout-animation warnings by switching animations to `transform` and `opacity`.
  ([`91da2ec`](https://github.com/klaus-2/koma-studio/commit/91da2ec),
  [`92ad19c`](https://github.com/klaus-2/koma-studio/commit/92ad19c))

- **The Dashboard was split into domain modules.** Added a Playwright smoke spec covering all 9 protected routes.
  ([`147c78b`](https://github.com/klaus-2/koma-studio/commit/147c78b),
  [`e8bc97d`](https://github.com/klaus-2/koma-studio/commit/e8bc97d))

### Fixed

- **Dragging the render box no longer re-renders the whole page per frame.** Box drags coalesce via `requestAnimationFrame` and commit on pointerup while redrawing canvas text smoothly per frame.
  ([`fc1a6cf`](https://github.com/klaus-2/koma-studio/commit/fc1a6cf),
  [`17cda44`](https://github.com/klaus-2/koma-studio/commit/17cda44))

- **Selecting a region for the first time no longer re-renders the entire page.** Memoized workspace history handles and callbacks, cutting selection page renders to zero.
  ([`92a661c`](https://github.com/klaus-2/koma-studio/commit/92a661c),
  [`27305ea`](https://github.com/klaus-2/koma-studio/commit/27305ea))

- **Stage mounts no longer block the main thread.** Mode switching uses `useDeferredValue`, shared `Suspense` lazy caches eliminate fallback flashes, and same-value store writes bail out early.
  ([`5c20e54`](https://github.com/klaus-2/koma-studio/commit/5c20e54),
  [`1b7f22a`](https://github.com/klaus-2/koma-studio/commit/1b7f22a),
  [`a313688`](https://github.com/klaus-2/koma-studio/commit/a313688),
  [`75d5457`](https://github.com/klaus-2/koma-studio/commit/75d5457),
  [`80f8aa9`](https://github.com/klaus-2/koma-studio/commit/80f8aa9))

- **CTRL+C in the dev terminal kills child listeners without leaving orphaned ports.** Added stale stack markers and pidfile ownership checks across both Electron and Tauri dev stacks.
  ([`51e46e2`](https://github.com/klaus-2/koma-studio/commit/51e46e2),
  [`665a692`](https://github.com/klaus-2/koma-studio/commit/665a692))

- **Invalid hook call on Dashboard render is gone and `react-scan` is opt-in.** Deduplicated React across Vite pre-bundles and gated `react-scan` behind `VITE_REACT_SCAN=1`.
  ([`faac80f`](https://github.com/klaus-2/koma-studio/commit/faac80f),
  [`80f8aa9`](https://github.com/klaus-2/koma-studio/commit/80f8aa9))

## [1.0.0] - 2026-09-09

Initial public release.
