# KŌMA Studio — Model Choice & Visual Benchmarks

Choosing the right workflow and model per stage has a major impact on cleaning fidelity, typography control, turnaround speed, and scanlation flexibility. This guide combines KŌMA Studio's **verified five-stage local benchmark matrix (December 2026)** across 32 manga, manhwa, and webtoon samples ([`model-benchmarks.csv`](model-benchmarks.csv)) with earlier **visual comparisons** of local CPU inpainting, **Automatic AI Clean (img-to-img)**, **single-pass AIO AI (img-to-img)**, text segmentation, and bubble shape classification.

---

## Batch translation device

In AIO, **Batch translation (GPU)** controls the optional multipart field `use_gpu_translation` on `POST /pipeline/batch`. Existing preferences omit this field until the first change. An omitted field keeps the engine's automatic device selection. The four image-stage switches apply independently.

- `false` selects CPU for locally managed GGUF translation, including GGUF engines in the fallback chain.
- `true` allows acceleration when the active device supports it. A forced CPU profile takes precedence. GPU initialization failures retain the engine's CPU retry.

CPU and automatic GGUF instances use separate cache entries. CPU requests also use separate batch translation result keys. Opt-in translation memory still matches by text and language pair. Use `bypass_cache=true` to measure fresh inference. CPU-only models keep their own execution mode. Cloud providers and independently hosted servers manage their own hardware. The switch applies to batch requests only.

## Quick Decision Matrix

Verified defaults as of commit `20c53ddd` (reconciled and validated on desktop + GPU through `5cb919f4`). Translation defaults remain unchanged pending human review of local semantic scores (see [Known Limitations & Open Items](#known-limitations--open-items)).

| Profile / Content Type | Detect Text | OCR (per source language) | Translate | Segment Text | Clean / Render Mode | Recommended Settings |
|---|---|---|---|---|---|---|
| **Default / GPU (Verified Baseline)** | `font_rtdetr_v2` | `ja`: `hayai_ocr_v2_7` (`<6 GB`/CPU install fallback: `baberu_ocr_v1_2`); `en`: `baberu_ocr_v1_2`; `de`/`es`/`fr`/`id`/`it`/`nl`/`pt-br`: `paddleocr_latin_v5`; `ko`: `pororo`; `ru`: `paddleocr`; `zh-tw`: `ppocr_v6_medium` | `google_translate` (unchanged; `ko` preset: `nllb-200-1.3b-int8-ct2`) | `ctd_text_seg` | `lama_manga` | `crop`, margin `192`, trigger `512`, `mask_dilation = 3`, `conf = 0.30` |
| **CPU-Only / High Throughput** | `font_rtdetr_v2` (`split_detector_cpu` fallback) | `en`/`ja`: `baberu_ocr_v1_2` (Apache-2.0, ONNX, 0 VRAM min) | Local CT2 pending human review | `ctd_text_seg` or `baka_content_cc` (zero-download fallback) | `lama_fp32` | `crop`, margin `192`, trigger `512`, `mask_dilation = 3` |
| **Clean B&W Manga (Low Disk)** | `font_rtdetr_v2` or `comic_text_detector` | Language-matched above | Local CT2 pending human review | `baka_content_cc` (built-in) | `aot` (~22 MB) or `migan_onnx` (faster GPU) | `crop`, `mask_dilation = 3` |
| **Overlapping / Irregular Balloons** | `font_rtdetr_v2` + `yolo_bubble` *(tall strips with `height > max(1800, 2.5×width)` fail HTTP 500)* | Language-matched above | Unchanged | `ctd_text_seg` | `lama_manga` | `crop`, margin `192`, `mask_dilation = 3` |
| **Skewed Scans / Book Photos** | `pp_doclayout_v3` *(no strip slicing)* | Language-matched above | Unchanged | `comic_text_mask` or `ctd_text_seg` | `lama_manga` | `crop`, margin `192`, `mask_dilation = 3` |
| **Heavy Stylized SFX (Editable Layer)** | `font_rtdetr_v2` | Language-matched above | Unchanged | `ctd_text_seg` | **Automatic AI Clean** (`pad_unpad`) | OpenAI/Gemini/Custom image endpoint |
| **Fast One-Pass Redraw & Lettering** | Built-in or Guided (`Hybrid` / `Script`) | Integrated | Integrated | Integrated | **AIO AI (img-to-img)** (`HY-Image 3.5` / GPT Image / Gemini) | `pad_unpad`, `match_original`, `preserve_artwork` |

---

## 6-Stage Local Pipeline vs. AIO AI (img-to-img)

| Dimension | 6-Stage Pipeline (Local Inpainting + Typesetter) | 6-Stage + Automatic AI Clean | AIO AI (img-to-img · `HY-Image 3.5` / GPT / Gemini) |
|---|---|---|---|
| **Editable Text & Layered PSD Export** | **Yes** — full editable text layers, fonts, outlines, and masks | **Yes** — AI cleans the canvas, KŌMA typesets editable layers | **No** — text is baked into pixels inside the generated image |
| **Artwork Preservation Outside Text** | **Exact (`unmasked_max_diff = 0`)** outside crop masks | Subject to model decode unless masked / composited | Whole-frame redraw by default (use **Hybrid Guided + Preserve Artwork** to lock background pixels outside `bbox`) |
| **Translucent Halftones & Outlined SFX** | Good with `LaMa`; soft streaks possible with `AOT` | **Strongest raw cleanup** on rays, textures, and complex SFX | **Native typography matching** directly over SFX, gradients, and rays |
| **Glossary & Translation Memory** | Enforce selected terms during text translation | Uses the same translation stage | **`Script Guided`** supplies the translated script to the image model. **`Direct`** skips the text translation stage. |
| **White Balloon Cleanliness** | **Pure `#FFFFFF` fill** via hybrid pre-fill + `LaMa` | Occasional faint ghost stroke residue in plain white bubbles | Re-rendered cleanly while refilling translated letters |
| **Hardware & Cost** | 100% offline / zero API cost | Requires image-edit API (or local edit model) | Requires image-edit API (or local edit model), `~16–19s` per image/panel |

---

## Keeping names and honorifics consistent

Open **Glossary** in the AIO translation stage or the Translator. Select **Add term**, enter `선배` as the source and `sunbae` as the target, then select **Enforce translation**. Translate the page again to apply the rule. For example, `선배!` becomes `sunbae!`. The rule matches the Korean source, so it leaves unrelated uses of “senior” alone.

Leave both options off to suggest a translation to models that accept glossary instructions. Choose **Never translate** to keep the original spelling with a local model. Use **Work glossary** for names specific to one series. When a chapter belongs to that work, its entry takes precedence over a global entry with the same source.

When you enforce a term, the model translates the words around it separately. Check the sentence for word order and extra pronouns before typesetting.

<details>
<summary>Where to find the glossary in Get Translations</summary>

| v1.8.0 with Custom AI hidden | With the glossary available |
| --- | --- |
| ![Previous translation panel](media/glossary-v1.8.0.png) | ![Source and target fields with Enforce translation selected](media/glossary-enforce.png) |

</details>

## Clean Image Comparison (Local Inpainting vs. Automatic AI Clean)

> **Historical Environment Note:** The visual comparisons and CPU/AI-Clean timings in the next three sections preserve earlier standalone measurements taken on **ONNX Runtime CPU** with `CTD Text Mask` segmentation, hybrid solid-bubble pre-fill, `crop_margin = 192`, and `HY-Image 3.5` over an OpenAI-compatible `/images/edits` endpoint (prior to the December 2026 five-stage GPU/CPU matrix below). Their original sample labels and numbers are preserved untouched; do not mix those timings with the GTX 1050 Ti isolated latencies in the December 2026 matrix.

KŌMA Studio cleans pages deterministically inside `crop` tiles using hybrid flat-bubble pre-fill heuristics (preserving exact unmasked pixels, verified at `unmasked_max_diff = 0`) followed by neural inpainting on remaining textured regions — or via **Automatic AI Clean** (`clean_image_with_ai` with `pad_unpad`) using instruction-following img-to-img models such as `HY-Image 3.5` over an OpenAI-compatible `/images/edits` endpoint.

### 1. Colored Manhwa — Glowing HUD System Boxes & Thought Bubbles (`720 × 1465`)

![Colored manhwa cleaning comparison](media/benchmarks/cleaning-colored-manhwa.jpg)

- **LaMa Manga Dynamic** (`30.4s` CPU) and **LaMa FP32 512** (`7.6s` CPU, **4.0× faster**) cleanly remove all outlined glyphs inside both the white thought balloon and the cyan gradient HUD card while preserving exact unmasked pixels (`unmasked_max_diff = 0`).
- **Automatic AI Clean (`HY-Image 3.5`)** (`13.5s` full page) smooths the cyan gradient well, but notice faint ghost outline residue remaining inside the plain white thought bubble where KŌMA's deterministic solid pre-fill leaves `#FFFFFF` cleanly.

### 2. Detailed B&W Manga Screentones & Hatched Art (`1688 × 2400`)

![Manga screentone cleaning comparison](media/benchmarks/cleaning-manga-screentone.jpg)

- **AOT** (`96.4s` full-page CPU) leaves visible light horizontal streaks over shaded hair and shoulder lines.
- **LaMa Manga Dynamic** (`352.7s` full-page CPU) and **LaMa FP32 512** (`44.4s` full-page CPU — **8.0× faster**) reconstruct continuous hair strands and subtle halftone shading with zero outside-mask pixel drift.
- **Automatic AI Clean (`HY-Image 3.5`)** (`17.6s` on the `1430 × 750` crop) reconstructs the horizontal striped halftone behind the semi-transparent clipped balloons cleanly and even erases the stylized bottom credit mark automatically — at the tradeoff of subtle ghosting inside the left white speech bubble and mild re-encoding softening on dense diagonal hatch strokes.

### 3. Long-Strip Colored Webtoon (`720 × 18950`, 25 Regions)

![Webtoon strip cleaning comparison](media/benchmarks/cleaning-webtoon-strip.jpg)

- **Crop A (Floating SFX & speech over dark stone):** **LaMa** (`43.0s` `LaMa FP32` / `169.7s` `LaMa Manga` full-strip CPU) and **AI Clean (`HY-Image 3.5`, `12.4s` crop)** both erase floating outlined SFX and Russian dialogue cleanly without halo artifacts around the character.
- **Crop B (Outlined narration over diagonal sunbeams):** **LaMa Manga** and **LaMa FP32** keep continuous sunbeams with `unmasked_max_diff = 0`; **AI Clean (`HY-Image 3.5`, `16.8s` crop)** delivers ultra-clean multi-beam gradient reconstruction (adding only two tiny synthetic flare bokeh spots in the highlight).

---

## AIO AI (Image-to-Image) End-to-End Benchmarks

In **AIO AI** mode (`run_aio_ai_image_edit`), a single multimodal image-editing pass reads the source text, cleans the original lettering, matches comic font styling (`match_original`), aligns inside bubble boundaries (`refine_alignment`), and translates sound effects (`sfx_mode="translate"`). Kōma handles long strips automatically (`plan_segments_with_config`), protects aspect ratios via **`pad_unpad`**, and supports **`preserve_artwork`** compositing outside detected bounding boxes.

![AIO AI end-to-end img-to-img benchmarks](media/benchmarks/aio-ai-end-to-end.jpg)

### Measured AIO AI (`HY-Image 3.5`, `direct` mode, `pad_unpad`) Results

| Sample Scene | Language Pair | Input Size | Time | Visual Quality & Honest Tradeoffs |
|---|---|---|---|---|
| **Colored Manhwa HUD + Thought (`pt1.jpg`)** | `pt-br → en` | `720 × 1465` (full page) | `18.43s` | **Strongest end-to-end result.** Filigree HUD borders, cyan glow gradient, elliptical thought centering, and floating outlined aside (`What a crazy people...`) render sharply with zero spelling errors. Minor warm tone shift outside text unless `preserve_artwork` is enabled. |
| **B&W Manga Screentones (`en1.webp` panel crop)** | `en → pt-br` | `1430 × 750` | `19.25s` | Preserves panel borders and horizontal screentones behind dialogue well, while exposing typical **`direct` mode limits**: `"her" → "dele"` pronoun flip without chapter context, untranslated stylized bottom Japanese credits, and slight clipping noise in the tight half-cropped right margin balloon. |
| **Webtoon Floating SFX + Bubble (`ru1.png` Crop A)** | `ru (+ ko SFX) → en` | `640 × 575` | `19.36s` | Cleanly translates bubble dialogue and redraws both handwritten floating SFX into matching outlined comic lettering (`MUNCH` / `CRUNCH`) while keeping the dark cave wall and character sharp. Semantic SFX guesses from visual context can diverge from literal SFX script without `Script Guided` mode. |
| **Webtoon Sunbeam Narration (`ru1.png` Crop B)** | `ru → en` | `670 × 320` | `16.19s` | Replicates tall narrow white-outlined comic typography seamlessly across diagonal light rays and roof architecture (literal phrasing shows why dedicated LLM translation + `Script Guided` is preferred for literary prose). |
| **Platform Copyright Card (`kr1.png`, full page)** | `zh-tw → en` | `800 × 800` | `16.24s` | Clean English layout under intact green `WEBTOON` logo (normalizes green header lines into uniform white body color). |

### AIO AI Execution Modes in KŌMA Studio

1. **`Direct`:** Fast one-shot autonomy with zero prior stages required (`style_mode="match_original"`, `sfx_mode="translate"`). Great for stylized SFX, colored system boxes, and previewing chapters quickly.
2. **`Hybrid Guided`:** Feeds KŌMA's `RT-DETR v2` / `YOLO` region boxes (`shape_kind`, `inner_box`) and enables **`preserve_artwork`** compositing so characters, eyes, and screentones outside text boxes remain pixel-locked.
3. **`Script Guided`:** Feeds verified translations from **Stage 3 Translate** (glossary + Translation Memory intact) as exact `EXACT TRANSLATION` strings per `inner_box`, preventing pronoun flips or literal phrasing while retaining `HY-Image 3.5` / GPT Image / Gemini typography and seamless background reconstruction.

---

## Measured End-to-End Cleaning Latency (Local CPU vs. AI Clean)

Local models measured on ONNX Runtime CPU with `CTD Text Mask` segmentation, hybrid solid-bubble pre-fill, feathered crop blending, and `crop_margin = 192`; generative AI Clean (`clean_image_with_ai`) measured over OpenAI-compatible `/images/edits` with `HY-Image 3.5` (`pad_unpad`).

| Sample | Resolution | Regions | CTD / CC Mask | `AOT` (~22 MB, CPU) | `LaMa Manga` (~196.7 MB, CPU) | `LaMa FP32` (~198.4 MB, CPU) | `AI Clean` (`HY-Image 3.5`) | Unmasked Pixel Diff (Local) |
|---|---|---|---|---|---|---|---|---|
| **Manga Screentones (`en1.webp`)** | `1688 × 2400` (`1430×750` AI crop) | 13 | 8.71% / 8.19% | `96.39s` | `352.70s` | **`44.39s`** | `17.62s` *(panel crop)* | `0` (exact) |
| **Notice Graphic (`kr1.png`)** | `800 × 800` | 2 | 13.80% / 12.30% | `7.55s` | `12.92s` | **`3.69s`** | `9.19s` *(full page)* | `0` (exact) |
| **Colored HUD + Thought (`pt1.jpg`)** | `720 × 1465` | 2 | 6.65% / 5.87% | `27.29s` | `30.39s` | **`7.55s`** | `13.54s` *(full page)* | `0` (exact) |
| **Long Webtoon (`ru1.png`)** | `720 × 18950` | 25 | 2.84% / 2.54% | `120.37s` | `169.72s` | **`42.96s`** | `12.45s` / `16.81s` *(crops)* | `0` (exact) |

### Clean Image Model Breakdown

| Model | Size | Strengths | Tradeoffs / Notes |
|---|---|---|---|
| **`lama_manga`** (**Recommended**) | ~196.7 MB | Best deterministic local reconstruction on gradients, colored panels, HUD boxes, and screentones; dynamic crop dimensions. | Heavy on CPU for multi-panel pages; use GPU when available or switch to `lama_fp32` on CPU. |
| **`lama_fp32`** (**Fast CPU**) | ~198.4 MB | Full FP32 color accuracy with **2–8× faster CPU throughput** than `lama_manga`; ideal CPU default for colored comics. | Fixed 512×512 inference tile (pairs automatically with `crop` HD strategy and `192px` crop margin). |
| **`aot`** (**Lightweight**) | ~22.0 MB | Tiny download; good for flat monochrome dialog bubbles or constrained disk setups. | Can blur screentones, hair, and colored backgrounds; slower per CPU tile than `lama_fp32`. |
| **`opencv_lama`** (Legacy) | ~88.3 MB | Kept for legacy OpenCV Zoo compatibility. | **Fails on ORT `1.18.1` CPU (`DequantizeLinear` error at `onnx::Conv_20204_quantized_node`)**; marked `untested` in UI (`failed_infer`). Prefer `lama_manga`, `migan_onnx`, or `lama_fp32`. |
| **Automatic AI Clean (`HY-Image 3.5` / GPT / Gemini)** | Cloud / Custom | Superior reconstruction of huge stylized SFX, translucent sunbeams, and complex multi-object backgrounds. | Non-deterministic outside masks without compositing; can leave faint ghosting on empty white bubbles; requires API endpoint. |

**Default Clean Settings (since `20c53ddd`):** `hd_strategy = crop`, `crop_margin = 192`, `crop_trigger_size = 512`, `mask_dilation = 3` in UI controls and `InpaintOptions` / `CleanRequest` (`packages/mini-backend/schemas/inpainting.py:22,69`). `InpaintMaskForm` keeps `mask_dilation = 0` (`schemas/inpainting.py:52`) because uploaded masks are authoritative, and the independent batch route fallback (`packages/mini-backend/routers/pipeline.py:384-385`) retains `mask_dilation = 5` / `hd_strategy = "resize"` when omitted.

---

## Segment Text Model Comparison

| Model | Size | Method | When to Use |
|---|---|---|---|
| **`ctd_text_seg`** (**Recommended**) | ~90.3 MB (shared) | Neural U-Net pixel mask from Comic Text Detector | **Default choice.** Reuses `comic_text_detector` weights with zero duplicate storage; sharply isolates outlined text over colored art and HUD borders. |
| **`comic_text_mask`** | ~54.7 MB (MIT) | Standalone ResNet18 + U-Net crop segmenter | Smaller standalone download; strong per-crop precision across stylized lettering and multilingual text. |
| **`baka_content_cc`** | 0 MB (built-in) | Otsu thresholding + connected components | Instant zero-download fallback; works best on high-contrast black text inside plain white bubbles. |

---

## Detect Text & Automatic Bubble Shape Classification

![Bubble detection and structural shape classification](media/benchmarks/detection-bubble-shapes.png)

Rather than relying on brittle image-template matching alone, KŌMA combines neural detection boxes (plus optional **YOLO Bubble Seg** pixel contours) with **geometric and spectral bubble analysis** (`models/detection/bubble/shape_classifier.py`):

- **Detected & Classified Classes:** `speech`, `thought` (scalloped edges & trailing dots), `scream` (spiky/jagged perimeter), `whisper` (dashed outlines), `narration` (rectilinear narration frames), `system_box` (colored high-saturation HUD/status panels), `trembling` (wavy perimeter), and `text_outside_bubble`.
- **Inner Typography Bounds:** Distance-transform and contour refinement compute safe `inner_box` padding inside rounded, square, spiky, or cloud polygons so typeset translations sit cleanly without clipping edges.

### Detector Engine Comparison

| Model | Size | Capabilities | Best For |
|---|---|---|---|
| **`font_rtdetr_v2`** (**Recommended**) | ~160.7 MB | Single-pass bubble + inside-text + free-text detection with strip slicing (`conf = 0.30` default) | General manga, manhwa, webtoons, and Western comics (`0.7798` `ok` macro F1 across 32 pages; outside-bubble recall remains `0.3966`). |
| **`comic_text_detector`** | ~90.3 MB | Comic text box detector with strip slicing; shares weights with `ctd_text_seg` | Fast paired detection + neural segmentation from one weight file (`0.4621` `bad` macro F1). |
| **`yolo_bubble`** | ~11.3 MB | YOLOv8-seg polygon instance segmentation of speech bubbles (`Manga109`) | Overlapping balloons and pixel contours (`0.1115` `bad` macro F1; **10/32 tall strips return HTTP 500 `SliceParams`**). |
| **`pp_doclayout_v3`** | ~127.1 MB | Document layout + structural reading order *(no strip slicing)* | Camera scans, skewed pages, and multi-column layouts (`0.6273` `bad` macro F1 across 32 pages; slow cold load). |

---

## Five-Stage Local Benchmark Matrix (December 2026)

Full per-image records, non-final variants, post-fix replays (`F1`–`F3`), isolated probes, post-baseline unmeasured entries, and all `102` model summaries are published in [**`model-benchmarks.csv`**](model-benchmarks.csv) (`7,543` rows, UTF-8, sanitized — no raw OCR/translation text, prompts, credentials, or local profile paths).

### Environment & Reproducibility

Measured on **2026-12-16 through 2026-12-19** (with offline desktop + live GPU validation completed on **2026-12-20** in `5cb919f4`) directly against the checkout sidecar (`packages/mini-backend/app.py`, `overlay_hash=null`) with `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` for offline reproducibility:

| Component | Measured Value |
|---|---|
| **OS** | Microsoft Windows 11 Pro (`10.0.26200`, build `26200`) |
| **CPU / RAM** | Intel Core i5-10400 (6C / 12T, Comet Lake, no AVX-512) · `31.92 GiB` physical RAM |
| **GPU / Driver** | NVIDIA GeForce GTX 1050 Ti (`4,096 MiB` VRAM, Pascal SM `6.1`, driver `582.66`) |
| **Low-VRAM Policy** | `is_low_vram_gpu=True` (`<= 6.0 GiB`), `arena_extend_strategy="kSameAsRequested"`, serialized GPU runs with session eviction between stages |
| **Sidecar Runtime (`.venv-mini`)** | Python `3.12.10`, PyTorch `2.7.1+cu118` (CUDA `11.8`), `onnxruntime-gpu 1.18.1` (`nvidia-cudnn-cu11==8.9.5.29`, `numpy 1.26.4` — required for Pascal SM `6.1`), `transformers 5.27.1`, `ctranslate2 4.9.3`, `llama-cpp-python 0.3.38` |
| **Managed `llama.cpp` Runtime** | Portable `b12651` (`llama.dll`, `mtmd.dll`, `ggml-vulkan.dll`); wheel-embedded `llama_cpp/lib` probed unhealthy on this non-AVX-512 CPU |
| **ORT Provider Caveat** | `TensorrtExecutionProvider` is advertised by ORT `1.18.1` but fails with `LoadLibrary error 126` on first session and falls back to CPU; real GPU inference uses `CUDAExecutionProvider` |
| **Windows Native OCR Languages** | `en-US` and `pt-BR` only (`OcrEngine.AvailableRecognizerLanguages`) |
| **Test Toolchain** | Bun `1.4.5` (`vitest 4.1.12`), Node `v26.12.1`, Rust `1.96.0`, global Python `3.12.10` with `pytest 8.4.2` *(note: `requirements-test.txt` pins `pytest==9.2.0` / `pytest-asyncio==1.4.1`; global Python `cu124`/ORT `1.22.0` is not used for GPU inference)* |
| **Checkout Revisions** | Baseline KŌMA `75eef9bf` (`v1.8.0`) · Hibi reference `b52c8825` (`v1.2.0`, MIT) · 107-language & `hibi_global` integration `d0d34122`..`a7f4446f` · F1–F7 fixes `624da844` · quality badge `96d264df` · verified defaults `20c53ddd` · CTC decoding test fix `3a7768fa` · benchmark docs/CSV `b38aa268` · batch translation CPU control, echo retry, i18n allowances, CT2 timeout & desktop/GPU validation `5cb919f4` · Index-Translate 9B (`#66`) integration & benchmark `5cb919f4+issue66` |

> **Why checkout-only execution matters:** At baseline capture, the installed `1.8.0` desktop overlay differed from the `75eef9bf` checkout in 38 Python files (including `core/config.py`, `models/detection/factory.py`, `models/ocr/factory.py`, `models/ocr/registry.py`, `models/ocr/script_router.py`, and `models/translation/local_gguf.py`). All benchmark metrics below come from the checkout sidecar, never from the installed overlay.

**External primary references consulted (2026-12-19 – 2026-12-20):**
- [COMIC Translate `script_detection.py`](https://raw.githubusercontent.com/ogkalu2/comic-translate/main/modules/detection/script_detection.py) (`main` branch, `_dominant_script` CTC decoding reference for F1)
- [Hugging Face `ogkalu/image-script-identification`](https://huggingface.co/ogkalu/image-script-identification) (79-class timestep script identifier used by `osd_script_router` / `hibi_global`)
- [`llama.cpp` `b12651` `common/arg.cpp`](https://github.com/ggml-org/llama.cpp/blob/b12651/common/arg.cpp) (`--device none` reference for managed server CPU-only GGUF execution in `5cb919f4`)
- [Hugging Face `IndexTeam/Index-Translate-9B-GGUF`](https://huggingface.co/IndexTeam/Index-Translate-9B-GGUF/tree/645939fbab839a656f1bc39975a872bc8ad749f8) (official `Index-Translate-9B.Q4_K_M.gguf`, `5,780,090,304` bytes, Apache-2.0) and [`bilibili/Index-Translate`](https://github.com/bilibili/Index-Translate) (`docs/prompts.md`, `inference/llm/translate.py` for target language names and `instTrans` glossary prompts)

### Evaluation Corpus Manifest (32 Images)

Fixed local corpus spanning 9 primary languages (`tune = 24`, `val = 8`), including 10 tall webtoon strips (`pt1.jpg`–`pt3.jpg` at `5,000 px`, `kr5.jpg` at `8,000 px`, and 6 strips exceeding `10,000 px` height: `en-1.webp`, `en-2.webp`, `en-grad1.jpg`, `en-grad2.jpg`, `ru1.png`, `ru2.png`). `ko` has only 1 page (`tune`-only, no `val`) and `ru` has 2 pages.

| File | Pixels | Bytes | Lang | Split | Reading Dir | Regions | SHA-256 |
|---|---:|---:|---|---|---|---:|---|
| `du1.jpg` | 800×1240 | 71,722 | de | `tune` | webtoon_tb | 13 | `28a79a4ad32701c07251db5172af748d0db994108ae93d453054fce41cfc787f` |
| `du2.jpg` | 800×1240 | 116,463 | de | `val` | webtoon_tb | 5 | `869b64701d97c7c127f66339f87e5fd8feff934806a6510dc525c9fd46bee103` |
| `du3.jpg` | 800×1240 | 146,329 | de | `tune` | webtoon_tb | 2 | `7b97abb3f0d14ed05e1865b19bd4d97232b8b14102df8f283e36d7ec66a2ce6b` |
| `en-1.webp` | 700×11786 | 588,722 | en | `tune` | webtoon_tb | 11 | `51e7955401fe0758deea01cc7c382342dd570974372dcdeabd9d434ce940ed5c` |
| `en-2.webp` | 700×11651 | 557,510 | en | `val` | webtoon_tb | 10 | `9f8b683428ed46e72afbcfce0698c9e98b353cdeb328ef5708cd3075c489834f` |
| `en-grad1.jpg` | 800×12020 | 5,073,551 | en | `tune` | webtoon_tb | 8 | `ee506746db3c29183408740ce793bb66f500060eef7e441167d3167706b803d7` |
| `en-grad2.jpg` | 800×10494 | 1,106,610 | en | `tune` | webtoon_tb | 8 | `82b40f395ab649f767e0d22139f74f3c5916d0884a6910e1b81e9ddbd9cc00d9` |
| `en1.webp` | 1688×2400 | 744,232 | en | `tune` | rtl | 13 | `9cf5457d2566921a23a2844fd41fbea257ba0b5ea828b1df988e81d0cbec5869` |
| `en2.webp` | 1688×2400 | 514,684 | en | `tune` | rtl | 8 | `b590cf975143ce58bbe2c6ca2527b21aef0ba21a27f3a0c9a9e0311ff0830c21` |
| `en3.webp` | 1688×2400 | 419,476 | en | `tune` | rtl | 9 | `4ecdda65e798610a56033812a31c00383a8b8b59e71d66f96a2835badf7d23d0` |
| `en4.jpg` | 1080×1536 | 1,011,945 | en | `tune` | rtl | 9 | `e711475ac7d67ced2909d550f47481e01a33155c386f1f6208587da24d72c33c` |
| `es.jpg` | 1968×2624 | 555,952 | es | `tune` | rtl | 11 | `a59eb18b858609cdf815453d6141cd491c88be715aa046e3772d9998fbdd2590` |
| `es1.png` | 800×744 | 17,639 | es | `tune` | webtoon_tb | 3 | `dacf1f944a4cedb25daeadf5818834a374f98de08e54ed554c4d08212adaf965` |
| `es2.jpg` | 690×1280 | 98,170 | es | `tune` | webtoon_tb | 2 | `7717c59f18417e810415478a53e85f29648277e376e9e9d3b8e5da58edbb3ef9` |
| `es3.jpg` | 690×1280 | 55,775 | es | `val` | webtoon_tb | 2 | `2bd427b0fb7b40d9ddf41d4df1ad4009b4ecad7154d69d428cf0e598194c3c12` |
| `ind1.png` | 800×880 | 20,714 | id | `tune` | webtoon_tb | 3 | `de03254e8c954b533ac7a782d755c28998dcb97afc38b9cd7be3e057959192c3` |
| `ind2.jpg` | 700×1000 | 57,940 | id | `val` | webtoon_tb | 1 | `972c984319482cb9597c16b06f63f0cfabf90d5a8ac7d1b8817a79c1637194d9` |
| `ja.png` | 799×796 | 703,193 | ja | `tune` | rtl | 8 | `2a13e5deb9ceb6d362391b5d60c4b57e09ad024d82977e7a68be4e20614571b1` |
| `jap1.jpg` | 1131×544 | 130,379 | ja | `tune` | rtl | 8 | `baabdf8a4431d1dcc69fb7da10ce9349fcfeac272153ab904d54440e618f4bdd` |
| `jap2.jpg` | 1131×536 | 193,194 | ja | `tune` | rtl | 7 | `fbd6f6c734943c1ffc7b620401bf8133fd378a022d84ffef79308f0fc6d84f67` |
| `jap3.jpg` | 1131×536 | 114,688 | ja | `val` | rtl | 5 | `8242410dc07e58fec69ec55a77f585f2ffb69ab1242fdd7a2a52e9922a57d3b4` |
| `kr1.png` | 800×800 | 18,102 | zh-tw | `tune` | webtoon_tb | 3 | `6bd3d49805cd962c50e82f24e4f6111fc471239a7b4b617cc3612cb867c75377` |
| `kr2.png` | 690×950 | 103,151 | zh-tw | `val` | webtoon_tb | 4 | `e55819336edaf0cd1e61c46e04b29918ac94763997116e6b2099097fe988769f` |
| `kr3.png` | 690×546 | 77,037 | zh-tw | `tune` | webtoon_tb | 1 | `24cb7f4bdcedea4334c0d9e45231e30ca16ca43d1518f986d2498b763cff078d` |
| `kr4.png` | 690×950 | 222,585 | zh-tw | `tune` | webtoon_tb | 4 | `78c056c00b27b3ce41871602fb9679be9e8213e39af7089c05d466dad22c4e62` |
| `kr5.jpg` | 690×8000 | 551,700 | ko | `tune` | webtoon_tb | 10 | `3f8a62791a5503e08ed63d31e429d9b2ca4d0df52d004a78cc60bf6f864103fe` |
| `pt1.jpg` | 800×5000 | 1,074,486 | pt-br | `tune` | webtoon_tb | 9 | `02a0f5fbc0db0230cd5d31e4bcb961e53ad5decbf4268b2ecc7e8dee5cd9b15d` |
| `pt2.jpg` | 800×5000 | 1,430,066 | pt-br | `tune` | webtoon_tb | 8 | `19402ea85821b90e4b86b14bbd0f32791a42ff8344726c7b67895a0e0c27f6e2` |
| `pt3.jpg` | 800×5000 | 1,061,337 | pt-br | `val` | webtoon_tb | 4 | `28ac3623d381c89c84ac218e7b925972f2b52b465cdee7d9a4c4fe3fd7094e4e` |
| `pt4.jpg` | 720×1465 | 146,258 | pt-br | `tune` | webtoon_tb | 5 | `751595c5746a217cdf5d3341f4621c9bb18890ea6aba8587aff3f0f72c068efb` |
| `ru1.png` | 720×18950 | 6,620,765 | ru | `tune` | webtoon_tb | 35 | `50631be904f86a2c4f294c180e1c1ba613b0137572433e71a79d0cb037c929a4` |
| `ru2.png` | 720×18735 | 8,968,339 | ru | `val` | webtoon_tb | 29 | `59f696cfa0fad3b17946eb7dedb852a0bb5028ea676ded80cabe9a979f0f0520` |

### Methodology, Metrics & Rating Scale

- **Inventory reconciliation:** The frozen baseline catalog across the 5 stages has `98` keys (`detect: 8`, `ocr: 33`, `translate: 40`, `segment: 5`, `clean: 12`). Three OCR entries added after `75eef9bf` (`hibi_global`, `hibi_ocr_space`, `hibi_google_lens`) and `index_translate_9b` added for `#66` bring the matrix to **`102` model summaries** (`39` measured, `63` untested). Alias note: the backend/matrix key `deepl` maps to UI key `deepl_translate` (`packages/interface/src/models/aioStageCatalog.data.ts:537`).
- **Four distinct status concepts (never conflated):**
  1. **Installation** (`installed` SHA-verified weights vs `unavailable` missing weights vs `download_only` / `remote_unconfigured`). An installed folder does not guarantee execution.
  2. **Execution** (`measured` HTTP 200 inference vs `failed` runtime error vs `unsupported` unimplemented/pair mismatch vs `isolated_probe`).
  3. **Fallback / Substitution** (`gpu_to_cpu_fallback`, `model_substituted:lama_manga`, or child-engine dispatch inside compositions such as `hibi_global` / `osd_script_router` / `auto`). A substituted execution records `score=""` and `status=unavailable` for the requested key rather than attributing the substitute's quality.
  4. **Quality** (assigned only to verified, non-substituted runs with finite `score ∈ [0, 1]`): `excellent` ≥ `0.95` · `good` ≥ `0.85` · `ok` ≥ `0.70` · `bad` < `0.70` (e.g., `0.69` is `bad`). Catalog `speed` and `qualityTier` ratings never convert into benchmark quality grades.
- **Stage metrics & review provenance:**
  - **Detect Text:** Macro `F1` at IoU `0.50` across all 9 primary languages after UI box filtering; HTTP 500 pages on `yolo_bubble` count as `0.0`.
  - **OCR:** Macro character accuracy (`1 - edits / chars`, NFC + LF normalized) across covered languages; compositions (`auto`, `osd_script_router`, `hibi_global`) are ranked separately from leaf models.
  - **Translate:** Macro semantic rubric (`0 / 0.5 / 1`) on `group_primary` (`2,426/2,426` baseline outputs plus `894/894` scored `index_translate_9b` outputs across `group_primary`, `single_primary`, `group_en_control`, and `ocr_winner` audited by **an AI agent**, **pending human review**). Post-F3 `hunyuan_7b_mt_v1_0` outputs were checked for presence and markup only (**unreviewed** semantically, hence `untested`).
  - **Segment Text:** Mean pixel `Dice` across all 32 pages against reference glyph masks.
  - **Clean Image:** `min(removal, preservation)` averaged over 29 non-`solid_fill` pages (with `flow_32p` reported separately as a secondary metric and `critical` failure count tracked per config).
- **UI classification (`96d264df` + post-review fixes + `#66`):** `packages/interface/src/models/untested-models.ts` derives `TESTED_MODEL_KEYS` (`38` UI-catalog keys; `auto` and `craft` are backend-only) and `UNTESTED_MODEL_KEYS` (`53`, preserving `14` `imageEdit` keys in `OTHER_STAGE_UNTESTED_MODEL_KEYS`), rendering one accessible `role="note"` badge across Classic/Noir cards, tooltips, `StageModelSelect`, and `TranslationModelControl` in all 14 locales. `download_only` entries never display a measured grade; models with partial benchmark crashes (`yolo_bubble`: `10` failed out of `32` covered pages) surface the failure count via `modelCard.quality.tooltipWithFailures`.
- **Hibi native baseline check:** In offline reproduction against the same 32 images, Hibi's user-confirmed default (`Windows WinRT / OCR.Space`, without `MangaLiveView`, Google Lens, or BYOK) had only `en-US` and `pt-BR` WinRT languages installed locally and failed on all 6 strips `> 10,000 px`. WinRT achieved `50.6%` char accuracy across the 26 non-strip pages (`<= 10,000 px`), and across all 32 pages on fixed crops reached `50.2%` with `por` and `50.0%` with per-page hints. Because historical per-image execution may have routed to OCR.Space when WinRT errored, the historical executor per image remains `unknown`. Network uploads (`hibi_ocr_space`, `hibi_google_lens`, cloud OCR/MT) were excluded from the offline benchmark.

### Reconstructing Scores from `model-benchmarks.csv`

`model-benchmarks.csv` contains `7,543` rows across 7 `record_kind` values: `attempt` (`6,664` per-image records across the 5 stages, incl. `116` for `index_translate_9b`), `post_fix_f1` (`411` CTC replay rows from `624da844`), `post_fix_f2` (`236` NMS/serialization replay rows from `624da844`), `post_fix_f3` (`116` Hunyuan 7B presence/markup replay rows from `624da844`), `isolated_probe` (`12` single-region cold `hunyuan_ocr_1_5_gguf` probes), `post_impl_unmeasured` (`2` remote OCR entries added after `75eef9bf`), and `model_summary` (`102` consolidated ratings). Rows superseded by `624da844` have `final=0` while retaining their original `attempt` data (`superseded_by=624da844`). Filtering `record_kind != "model_summary"` and `final == "1"` yields `3,202` unique cell rows (`100` keys × `32` pages + `2` `post_impl_unmeasured` remote OCR keys) and reproduces all `39` measured `model_summary` scores within `0.00003` (4-decimal translate rounding) when aggregating `detect`/`ocr`/`translate` by each image's primary language (`covered_languages`, because `hibi_global` `manual_auto_gpu` records `source="auto"` as its request hint) and scoring `status == "failed"` on supported inputs (`yolo_bubble`'s 10 tall-strip HTTP 500s) as `0.0`.

### Consolidated Results by Stage

#### 1. Detect Text (`ui_default`, macro F1 IoU `0.50`, 9 languages)

Measured models (`7` measured, `1` untested):

| Model | Profile | Score | Quality | Tune / Val | Pages | Δ Default | Med ms (isol.) | VRAM MiB\* | RSS MiB | Cat spd / tier / unt | Rev |
|---|---|---:|---|---|---:|---:|---:|---:|---:|---|---|
| `font_rtdetr_v2` | `ui_default_gpu` | **0.7798** | `ok` | 0.7743 / 0.8107 | 32/32 | 0.0000 | 10,816.0 | 1,928 | 868.6 | `fast` / 9 / `false` | `624da844` |
| `pp_doclayout_v3` | `ui_default_gpu` | 0.6273 | `bad` | 0.5711 / 0.7103 | 32/32 | −0.1524 | 21,000.8 | 2,462 | 1,912.3 | `fast` / 8 / `false` | `9dd0e852` |
| `koharu_layout_highres` | `ui_default_gpu` | 0.5968 | `bad` | 0.5183 / 0.7178 | 32/32 | −0.1830 | 41,584.9 | 3,762 | 10,215.7 | `fast` / 8.5 / `false` | `9dd0e852` |
| `split_detector_cpu` | `ui_default_cpu` | 0.4956 | `bad` | 0.4951 / 0.4826 | 32/32 | −0.2842 | 1,503.4 | 1,596 | 870.0 | `excellent` / 6.5 / `false` | `624da844` |
| `comic_text_detector` | `ui_default_gpu` | 0.4621 | `bad` | 0.4393 / 0.4919 | 32/32 | −0.3177 | 26,880.9 | 3,104 | 1,000.3 | `good` / 7.5 / `false` | `9dd0e852` |
| `ysgyolo_obb` | `ui_default_gpu` | 0.1248 | `bad` | 0.1281 / 0.1566 | 32/32 | −0.6550 | 846.3 | 2,301 | 939.3 | `excellent` / 7.5 / `false` | `9dd0e852` |
| `yolo_bubble` | `ui_default_gpu` | 0.1115 | `bad` | 0.1417 / 0.0625 | 32/32 *(10 HTTP 500)* | −0.6682 | 3,019.6 | 2,156 | 1,039.4 | `excellent` / 7.5 / `false` | `9dd0e852` |

\* `VRAM MiB` is a global `nvidia-smi` device snapshot, not per-process allocation. `Cat spd / tier / unt` across all five stage tables records the frozen pre-`96d264df` baseline catalog metadata (speed rating, compatibility tier, and legacy untested flag); post-`96d264df` UI quality badges derive from `untested-models.ts`.

- **Untested (`1`):** `craft` (`unsupported`, backend-only placeholder returning HTTP 400 `MODEL_NOT_IMPLEMENTED`).
- **Key caveat:** Only `font_rtdetr_v2` and `comic_text_detector` slice tall strips; `yolo_bubble` crashed on all 10 tall strips (`SliceParams`), scored as `0.0`. `font_rtdetr_v2` leads `all`, `strip_10p`, and `regular_22p`, though outside-bubble recall remains `0.3966`.

#### 2. OCR (macro `char_acc` across covered languages; compositions separated from leaves)

Measured models (`16` measured: `13` leaf, `3` composition; `20` untested):

| Model | Kind | Profile | Score | Quality | Languages (Pages) | Med ms (isol.) | RSS MiB | Cat spd / tier / unt | Rev |
|---|---|---|---:|---|---|---:|---:|---|---|
| `hayai_ocr_v2_7` | leaf | `manual_hint_gpu` | **0.8481** | `ok` | `ja` (4) | 2,657.1 | 1,073.3 | `fast` / 9.2 / `true`\* | `a7f4446f` |
| `manga_ocr_charspot` | leaf | `manual_hint_gpu` | 0.8093 | `ok` | `ja` (4) | 850.5 | 835.9 | `excellent` / 7 / `false` | `a7f4446f` |
| `paddleocr_latin_v5` | leaf | `manual_hint_gpu` | 0.7768 | `ok` | `de,es,id,pt-br` (13) | 452.5 | 873.4 | `fast` / 7.2 / `false` | `a7f4446f` |
| `baberu_ocr_v1_2` | leaf | `manual_hint_gpu` | 0.7466 | `ok` | `en,ja,zh-tw` (16) | 4,453.4 | 933.0 | `fast` / 8.5 / `false` | `a7f4446f` |
| `pororo` | leaf | `manual_hint_gpu` | 0.7216 | `ok` | `ko` (1, `tune`-only) | 9,400.7 | 941.8 | `ok` / 7.2 / `false` | `a7f4446f` |
| `auto` | comp | `manual_hint_gpu` | 0.6467 | `bad` | 9L (32) | 1,697.5 | 2,455.3 | backend-only | `a7f4446f` |
| `manga_ocr` | leaf | `manual_hint_gpu` | 0.6449 | `bad` | `ja` (4) | 863.6 | 1,264.8 | `fast` / 8.2 / `false` | `a7f4446f` |
| `paddleocr_ch_v5` | leaf | `manual_hint_gpu` | 0.5499 | `bad` | `zh-tw` (4) | 706.5 | 932.8 | `fast` / 7.2 / `false` | `a7f4446f` |
| `ppocr_v6_medium` | leaf | `manual_hint_gpu` | 0.5073 | `bad` | `en,zh-tw` (12) | 2,370.7 | 1,091.3 | `fast` / 7.5 / `false` | `a7f4446f` |
| `paddleocr_en_v5` | leaf | `manual_hint_gpu` | 0.4695 | `bad` | `en` (8) | 1,517.3 | 879.1 | `fast` / 7.2 / `false` | `a7f4446f` |
| `hibi_global` | comp | `manual_auto_gpu` | 0.4344 | `bad` | 9L (32) | 5,174.2 | 1,778.8 | `— / — / false` | `624da844` |
| `osd_script_router` | comp | `manual_hint_gpu` | 0.4269 | `bad` | 9L (32) | 5,910.6 | 1,797.5 | `excellent` / 5 / `false` | `624da844` |
| `manga_ocr_mobile` | leaf | `manual_hint_gpu` | 0.2706 | `bad` | `ja` (4) | 2,132.1 | 896.4 | `excellent` / 7.2 / `false` | `a7f4446f` |
| `paddleocr` | leaf | `manual_hint_gpu` | 0.1243 | `bad` | `ru` (2) | 2,749.5 | 865.2 | `ok` / 7.2 / `false` | `a7f4446f` |
| `meiki_ocr` | leaf | `manual_hint_gpu` | 0.0871 | `bad` | `ja` (4) | 447.3 | 851.0 | `excellent` / 8 / `false` | `a7f4446f` |
| `easyocr` | leaf | `manual_hint_gpu` | 0.0528 | `bad` | `en,ko` (9) | 1,155.3 | 900.9 | `ok` / 6.5 / `false` | `a7f4446f` |

\* `hayai_ocr_v2_7` was `untested=true` in the frozen baseline catalog and promoted to `TESTED_MODEL_KEYS` in `96d264df`. `manga_ocr_charspot` is excluded from automatic defaults due to its CC-BY-NC-SA-4.0 non-commercial license.

- **Key per-language leaf highlights:** `en`: `baberu_ocr_v1_2` `0.8543` (`good`, `val=0.9571`) vs `paddleocr_en_v5` `0.4695` (`bad`); `ja`: `hayai_ocr_v2_7` `0.8481` (`ok`, `val=0.9574`) vs `meiki_ocr` `0.0871` (`bad`), with `baberu_ocr_v1_2` scoring `0.7085` (`ok`) on `ja` as the `<6 GB`/CPU install fallback; `id`: `paddleocr_latin_v5` `0.9223` (`good`, `val=0.8750`); `pt-br`: `paddleocr_latin_v5` `0.7192` (`ok`, `val=0.6535`); `es`: `0.7772` (`ok`, `val=0.8734`); `de`: `0.6885` (`bad`, `val=0.9762`); `zh-tw`: no safe winner (`baberu_ocr_v1_2` `0.6769` macro but `val=0.4118` on `kr2.png`, vs `ppocr_v6_medium` `0.5493` macro / `val=0.7647` and `paddleocr_ch_v5` `0.5499`).
- **Additional `hibi_global` profiles (post-F1 `624da844`):** `page_auto_gpu` `0.4029` (`bad`, 32/32), `detector_auto_gpu` `0.4012` (`bad`, 32/32), `manual_hint_gpu` `0.6156` (`bad`, 30/32 because `ru` dispatched to `hunyuan_ocr_1_5_gguf` and failed 2/2).
- **Isolated probe vs persistent sidecar (`hunyuan_ocr_1_5_gguf`):** Scored `0/32` in the persistent sidecar (`HTTP 500 mtmd_helper_eval_chunks -1` on crop #2, confirmed 4/4 after F1), while the isolated single-region cold probe (`record_kind=isolated_probe`) returned `12/12` HTTP 200 (`0.80`–`1.00`). Marked `untested` (`failed_persistent_sidecar`) so a KV-cache bug is not confused with OCR accuracy.
- **Untested (`20`):** `hunyuan_ocr_1_5_gguf` (`failed_persistent_sidecar`), `hibi_ocr_space` and `hibi_google_lens` (`post_impl_unmeasured`, offline network exclusion), `10` missing local weights (including `ppocr_v6_manga`, `got_ocr2`, `paddleocr_vl_*`, `qwen*_vl_*`, `mangalmm`, `rolmocr`, `glm_ocr_onnx`), and `7` unconfigured remote providers.

#### 3. Translate (`group_primary`, macro semantic rubric — **all 7 measured are `pending_human_review`**)

Measured models (`7` measured, **agent semantic audit only — awaiting human approval**; `34` untested):

| Model | Score | Quality | Tune / Val | Languages (Pages) | `all_to_en` (24p ctrl\*) | Med ms | RSS MiB | Cat spd / tier / unt | Review Status |
|---|---:|---|---|---|---:|---:|---:|---|---|
| `index_translate_9b` | **0.6418** | `bad` | 0.6718 / 0.6238 | 9L (32) | 0.6902 | 44,021.9† | 6,690.8 | `ok` / 8.5 / `false` | `pending_human_review` |
| `hy_mt3_1_8b` | 0.6117 | `bad` | 0.6160 / 0.6327 | 9L (32) | **0.7305** (`ok`) | 4,496.6 | 2,320.7 | `excellent` / 7.5 / `false` | `pending_human_review` |
| `lfm2_350m_enjp_mt` | 0.4577 | `bad` | 0.4587 / 0.4375 | `en,ja` (12) | 0.6052 (4p `ja→en`) | 1,392.3 | 1,008.1 | `excellent` / 6 / `false` | `pending_human_review` |
| `m2m100_1_2b_ct2` | 0.4183 | `bad` | 0.4303 / 0.4561 | 9L (32) | 0.4379 | 7,809.1 | 5,772.1 | `ok` / 6.5 / `false` | `pending_human_review` |
| `sugoi_v4_ja_en_ct2` | 0.4146 | `bad` | 0.4694 / 0.2500 | `ja→en` (4) | 0.4146 (4p `ja→en`) | 3,189.7 | 1,749.0 | `excellent` / 7.5 / `false` | `pending_human_review` |
| `nllb-200-1.3b-int8-ct2` | 0.3135 | `bad` | 0.3319 / 0.2983 | 9L (32) | 0.2489 | 6,253.8 | 2,241.4 | `good` / 7 / `false` | `pending_human_review` |
| `nllb-200-600m-int8` | 0.2768 | `bad` | 0.3447 / 0.1961 | 9L (32) | 0.2245 | 2,921.8 | 1,505.7 | `excellent` / 6 / `false` | `pending_human_review` |

\* `all_to_en` spans 24 non-English pages across 8 source languages (`20` `group_en_control` pages for `de`/`es`/`id`/`ja`/`ko`/`ru`/`zh-tw` plus the `4` `pt-br→en` pages from `group_primary`; `4p` `ja→en` only for `lfm2_350m_enjp_mt` and `sugoi_v4_ja_en_ct2`). All `7` models have macro `group_primary < 0.70` (`bad`); on `group_en_control` (20p), `index_translate_9b` reached `0.7144` (`ok`), while on `all_to_en` (24p) it scored `0.6902` (`bad`, pulled down by `pt-br→en` `0.5208` and `ko→en` `0.5000`).

† **`index_translate_9b` (`#66`) execution profile & bounds:** Official `Index-Translate-9B.Q4_K_M.gguf` (`5.78 GB`, Apache-2.0, 34 languages + `auto` source, Jinja `enable_thinking=false`, `temperature=0.0`, `n_batch=128`, `n_ctx=2048`, `instTrans` glossary + `never_translate` masking) runs with `6/34` Vulkan layers (`1,335 MiB` weights on GTX 1050 Ti 4 GiB) + CPU (`0/34` on `<4 GiB` or explicit CPU). `single_primary` matched `group_primary` deterministically (`0.6418`, median `34,526 ms`), `ocr_winner` scored `0.4908` (32p), and `group_primary` micro score was `0.6270` (`118` full / `75` partial / `55` zero, `0` empty, `20` echoes; `55` errors were SFX). In a clean isolated probe on `ja.png` (`ja→pt-br`, 8 regions, `bypass_cache=true`, zero concurrent builds), cold latency was **`58.15 s`** (`4.18 s` load) and warm median **`53.45 s`** (`53.45 / 58.33 / 51.07 s`; peak RSS `6,504.7 MiB`, global NVML `3,837.5 MiB`); `44,021.9 ms` in `group_primary` included concurrent host work (`ru1.png` 35 regions peaked at `230.8 s` `pt-br` / `165.3 s` `en`), justifying the `600 s` client timeout (`packages/interface/src/aio-stages/getTranslations.ts:84-86`, `translateText.ts:37`). Explicit CPU batch verification (`prefer_cpu=True`, `0/34` layers) preserved glossary (`Sunbae`, `Min-su`), `never_translate` (`KOMA`), negation, numerals, and empty-balloon alignment across 2 pages (`14.2 s` / `18.4 s`).

- **Untested (`34`):** `hunyuan_7b_mt_v1_0` (`post_fix_unreviewed` after F3 `624da844`; ran via `gpu_to_cpu_fallback`, isolated `ja→pt-br` cold control `65.83s` cold / `53.33s` warm / `6.93s` load — see F3 below), `18` missing local weights (including `opus-mt-ja-en`, `opus-mt-zh-en`, `nllb-200-1.3b`, `nllb-200-3.3b`), and `15` unconfigured/offline remote providers (including current default `google_translate` and `deepl` / UI alias `deepl_translate`).

#### 4. Segment Text (mean pixel `Dice` across 32 pages)

Measured models (`4` measured, `1` untested):

| Model | Profile | Dice | Quality | Tune / Val | Pages | Δ Default (`cpu_m0`) | Med ms | VRAM MiB\* | RSS MiB | Cat spd / tier / unt |
|---|---|---:|---|---|---:|---:|---:|---:|---:|---|
| `baka_content_cc` | `cpu_m0` | **0.7892** | `ok` | 0.7715 / 0.8421 | 32/32 | 0.0000 | 191.7 | 1,578 | 656.4 | `fast` / 6.5 / `false` |
| `ctd_text_seg` | `gpu` | 0.7051 | `ok` | 0.6957 / 0.7331 | 32/32 | −0.0841 | 1,807.6 | 2,575 | 955.4 | `fast` / 8.5 / `false` |
| `comic_text_mask` | `gpu` | 0.5963 | `bad` | 0.5993 / 0.5874 | 32/32 | −0.1928 | 352.8 | 1,828 | 858.4 | `good` / 8 / `false` |
| `sam2_text` | `gpu` | 0.4637 | `bad` | 0.4780 / 0.4209 | 32/32 | −0.3255 | 1,045.0 | 2,757 | 910.2 | `good` / 7.8 / `false` |

- **Untested (`1`):** `koharu_text_sam_ts_l` (`unavailable`, missing `model.safetensors`, `0` ONNX runs; `hi_sam_glyph.py` heuristic fallback is not neural execution).
- **Integration caveat:** Although `baka_content_cc` leads isolated Dice (`0.7892`, partly reflecting similarity to the CC-derived reference mask), pairing `baka_content_cc` with `clean` (`baka_crop3` / `baka_original`) degraded `flow_32p` cleaning scores by `−0.144` to `−0.167` (`−0.177` to `−0.204` on non-solid pages) with `6–7` critical failures across all 5 inpainters. `ctd_text_seg` therefore remains the UI/preset and `auto` neural leader (`+0.1087` over `comic_text_mask`), while `DEFAULT_SEGMENTATION_MODEL_KEY = "baka_content_cc"` remains the zero-download omission fallback.

#### 5. Clean Image (`min(removal, preservation)` on 29 non-`solid_fill` pages; `crop3` vs `crop5`)

Measured models (`5` measured, `7` untested):

| Model | Profile | Ind. 29p | Quality | Flow 32p | Crit (`crop3` / `crop5`) | Tune / Val | Med ms | VRAM MiB\* | RSS MiB | Cat spd / tier / unt |
|---|---|---:|---|---:|---:|---|---:|---:|---:|---|
| `migan_onnx` | `crop3_gpu` | **0.8634** | `good` | 0.8733 | 3 / 9 | 0.8614 / 0.8709 | 1,190.0 | 2,054 | 962.7 | `excellent` / 7.8 / `false` |
| `lama_manga` | `crop3_gpu` | 0.8604 | `good` | 0.8707 | **1** / 6 | 0.8509 / 0.8972 | 2,097.4 | 3,756 | 1,142.0 | `good` / 9 / `false` |
| `lama_fp32` | `crop3_cpu` | 0.8565 | `good` | 0.8671 | 2 / 6 | 0.8489 / 0.8854 | 19,353.9 | 1,052 | 1,226.4 | `good` / 8 / `false` |
| `aot` | `crop3_gpu` | 0.8553 | `good` | 0.8661 | 3 / 9 | 0.8491 / 0.8789 | 2,113.9 | 3,901 | 989.1 | `good` / 7 / `false` |
| `lama_large_onnx` | `original_gpu` | 0.8551 | `good` | 0.8658 | **1** / 5\* | 0.8499 / 0.8751 | 2,953.6 | 3,952 | 1,212.6 | `good` / 8.8 / `false` |

\* `lama_large_onnx` `crop3` scored `0.8501` (`val=0.8759`, `1` critical) vs `crop5` `0.8288` (`val=0.8776`, `5` critical).

- **Dilation sweep:** `crop3` beat `crop5` and `crop7` on overall mean, `tune`, and critical-failure count across all 5 measured models — and on `val` across 4/5 models (`lama_manga`: `0.8604` / `val=0.8972` / `1` crit vs `0.8438` / `val=0.8830` / `6` crit; `lama_large_onnx` had `5×` fewer critical failures — `1` vs `5` — with `val` nearly tied at `0.8759` vs `0.8776`). `lama_manga` remains the default over `migan_onnx` because `migan_onnx` is only `+0.0029` higher overall while trailing `−0.0263` on `val` (`0.8709` vs `0.8972`) with `3×` more critical failures (`3` vs `1`).
- **Baka CC composition (`baka_crop3` / `baka_original`, 27 non-`solid_fill` pages):** `aot` led the composition (`0.6781` 27p individual / `0.7218` `flow_32p`, `6` critical) ahead of `lama_large_onnx` (`baka_original_gpu`: `0.6673` / `0.7127`, `7` critical), `lama_manga` (`0.6646` / `0.7104`, `7` critical), `migan_onnx` (`0.6597` / `0.7063`, `7` critical), and `lama_fp32` (`0.6560` / `0.7031`, `7` critical).
- **Untested (`7`):** `opencv_lama` (`failed_infer`, F6 ORT `1.18.1` CPU error), `lama_manga_int8` (`weight_substituted`, F7 missing weight substituted by `lama_manga` on 29/32 pages + 3 `solid_fill`), and `5` unconfigured remote providers.

### Defect Fixes & Post-Fix Revisions (`624da844` → `5cb919f4`)

| ID / Commit | Scope | Before | After | Status / Verification |
|---|---|---|---|---|
| **F1** (`624da844`) | `models/ocr/script_router.py`, `hibi_global.py` | `Path` turned `str` in cache (`2,695` exceptions, `0` OSD obs on Hibi); stripping blank/control tokens before argmax assigned Arabic to empty crops | `Path` preserved; CTC argmax collapse runs before dropping non-script classes (`2,599` OSD obs, `411/411` replay cells, `0` new HTTP failures); `hibi_global` `manual_auto_gpu` `0.4172 → 0.4344`, `osd_script_router` `0.4107 → 0.4269` (`id` `0.4972 → 0.8450`, `ko` `0.2371 → 0.1031`) | Verified in `post_fix_f1`; concurrent replay timings excluded from latency benchmarks |
| **F2** (`624da844`) | `models/detection/font/detector.py`, `split_detector/detector.py`, `routers/detection.py` | NMS index misalignment (`68` dup / `267` visible on `split_detector_cpu`); empty page serialized `auto` | `greedy_nms` aligned to final coordinates (`split_detector_cpu` `0.48285 → 0.49556`, dup `68 → 46`; `font_rtdetr_v2` `0.77977`, dup `0`, visible `197`); empty page reports resolved key | Verified in `post_fix_f2` (`236/236` entries) |
| **F3** (`624da844`) | `models/translation/local_gguf.py` (`hunyuan_7b_mt_v1_0`) | Partial block replies dropped lines (`173/248` empty `group_primary`, `95/150` `en` ctrl, `23` markup in `single_primary`, `111` empty in `ocr_flow`) | Falls back to existing per-region adapter preserving IDs/order (`0/248`, `0/150`, `0` markup, `0/248` empty across `116/116` replay calls); isolated `ja→pt-br` cold control `65.83s` cold / `53.33s` warm / `6.93s` load | **Unreviewed semantically** — remains `untested` (`post_fix_unreviewed`) |
| **F4** (`624da844`) | `koharu_text_sam_ts_l` | `32/32` HTTP 400 | Classified `untested` (`missing model.safetensors`, `0` ONNX runs) | Documented limitation |
| **F5** (`624da844`) | `routers/segmentation.py` | Generic HTTP 400 on empty regions | Actionable HTTP 400 detail instructing caller to detect or supply `id` + `bbox` | Verified (`8/8` empty, `8/8` valid controls) |
| **F6** (`624da844`) | `opencv_lama` | `87` inference errors + `9` `solid_fill` | Reproduced directly outside route (`DequantizeLinear` 1D scale size 196 in ORT `1.18.1` CPU); classified `untested` | Documented runtime limitation |
| **F7** (`624da844`) | `lama_manga_int8` | `29` silent substitutions by `lama_manga` + `3` `solid_fill` | Substitute recorded explicitly; `lama_manga_int8` score stays blank (`untested`) | Documented substitution |
| **`96d264df`** | UI quality classification | Separate `untested` list only, no benchmark grades | Single accessible `role="note"` badge across Classic/Noir cards, tooltips, `StageModelSelect`, `TranslationModelControl`, and all 14 locales | Passed R3 review (`8/8` targeted tests, `14` locales) |
| **`20c53ddd`** | Presets, recommendations, stage defaults | Pre-benchmark defaults (table below) | Benchmark-verified winners applied with idempotent preset migration and `<6 GB`/CPU `ja` fallback | Passed review (`148/148` interface tests + backend factories) |
| **`3a7768fa`** | `tests/test_ocr_sota_and_postprocess.py` | Pre-existing test expected old non-CTC OSD behavior after `624da844` | Updated test fixture and added coverage for CTC script decoding and blank sequences | Verified |
| **`5cb919f4`** | Batch translation CPU control, `hy_mt3_1_8b` echo retry, i18n allowances, CT2 timeout & desktop/GPU validation | No `use_gpu_translation` batch toggle (`llama.cpp` still offloaded KQV/ops on CPU); `hy_mt3_1_8b` full-group echo yielded `no-op` clean; `126` `untranslated.test.ts` violations; `120s` AIO `/translate` timeout failed cold `kr5.jpg` CT2 | Added optional `use_gpu_translation` (`offload_kqv=False`, `op_offload=False`, `--device none`, separate CPU caches); single per-region retry on `hy_mt3_1_8b` full-group echo (`len > 1`) preserving untranslated clean masks; `126` CLDR/cognate entries in `LOCALE_ALLOW_IDENTICAL` + 14-locale GPU toggle label; `300s` CTranslate2 timeout in AIO `/translate` | Offline desktop + GTX 1050 Ti validated (`160/160` manual stages across 32 pages, mixed GPU/CPU batch, cancel/resume, legacy `.koma`, `1,973` pytest, `2,562` Vitest) |

### Effective Defaults: Before → After (`20c53ddd`)

#### Changed Fields

| Stage / Scope | File & Field | Before | After | Evidence |
|---|---|---|---|---|
| `detectText` config fallback | `packages/mini-backend/core/config.py:268` (`detection_conf_threshold`) | `0.35` | `0.30` | Aligns fallback/cache fingerprint with `FontRTDetrV2Detector` effective default (`val` F1 `0.8107` vs `0.7903`; `MINI_BACKEND_DETECTION_CONF` override preserved) |
| `recognizeText` (`en`) preset | `packages/interface/src/utils/aioModelPresetDefaults.ts` | `paddleocr_en_v5` | `baberu_ocr_v1_2` | `0.8543` (`good`, `val=0.9571`) vs `0.4695` (`bad`), Apache-2.0, ONNX, 0 VRAM min |
| `recognizeText` (`en`) install rec | `packages/interface/src/components/ModelManagerModal/recommendedInstall.ts:40` | `['paddleocr_en_v5']` | `['baberu_ocr_v1_2']` | Same verified winner |
| `recognizeText` (`en`) `AUTO_KEY` & router | `packages/mini-backend/models/ocr/registry.py:177`, `script_router.py:299-300` | `["paddleocr_en_v5"]` / `"paddleocr_en_v5"` | `["baberu_ocr_v1_2", "paddleocr_en_v5"]` (`script_router` keeps giant-banner `ppocr_v6_medium` first) | Winner first, previous kept as fallback |
| `recognizeText` (`ja`) preset | `packages/interface/src/utils/aioModelPresetDefaults.ts` | `meiki_ocr` | `hayai_ocr_v2_7` | `0.8481` (`ok`, `val=0.9574`) vs `meiki_ocr` `0.0871` (`bad`), Apache-2.0 (`manga_ocr_charspot` excluded: CC-BY-NC-SA-4.0) |
| `recognizeText` (`ja`) initial store | `packages/interface/src/pages/dashboard/stores/aio-pipeline-store.ts:116` | `'manga_ocr'` | `'hayai_ocr_v2_7'` | `0.8481` (`ok`) vs `manga_ocr` `0.6449` (`bad`) |
| `recognizeText` (`ja`) install rec & onboarding | `recommendedInstall.ts:38,62-64`, `OnboardingInstallModelsStep.tsx:162-182` | `['manga_ocr']` (onboarding omitted `hardware`) | `['hayai_ocr_v2_7']` (`<6 GB`/CPU fallback: `['baberu_ocr_v1_2']`, wired into both Model Manager and Onboarding via `useEffectiveHardware`) | Avoids falling back to failing `hunyuan_ocr_1_5_gguf` or suggesting 6 GB `hayai_ocr_v2_7` on `<6 GB`/CPU (`baberu_ocr_v1_2`: `0.7085` `ok` on `ja`, 0 VRAM min) |
| `recognizeText` (`ja`) `AUTO_KEY` & router | `packages/mini-backend/models/ocr/registry.py:171-172`, `script_router.py:279-292`, `hibi_global.py:926-927` | `hayai, baberu, ppocr_v6_manga, meiki, manga_ocr, manga_ocr_mobile` | `hayai` (GPU non-low-VRAM in router), `baberu`, `manga_ocr`, `ppocr_v6_manga`, `manga_ocr_mobile`, `meiki` | Ranks `manga_ocr` (`0.6449`) and `manga_ocr_mobile` (`0.2706`) above `meiki_ocr` (`0.0871`) across `auto`, `script_router`, and `hibi_global` unknown-script fallback |
| `recognizeText` (`zh-tw`) preset & install rec | `aioModelPresetDefaults.ts:44`, `recommendedInstall.ts:43` | *(preset absent)*; install rec `['paddleocr_ch_v5']` | `ppocr_v6_medium` (aligning preset, install rec, `ocr/registry.py:179`, and `script_router.py:295-296`; `zh`/`zh-cn` stay `['paddleocr_ch_v5']`) | Macro tied (`0.5493` vs `0.5499`) with `+0.4706` `val` advantage on `kr2.png` (`0.7647` vs `0.2941`), Apache-2.0, `0` VRAM; prevents `unappliedStages` on fresh `zh-tw` installs |
| New tested default presets (`id`, `pt-br`) | `packages/interface/src/utils/aioModelPresetDefaults.ts:37,42` | *(absent; 9 presets)* | `id` & `pt-br`: `paddleocr_latin_v5` | `id=0.9223` (`good`), `pt-br=0.7192` (`ok`) |
| Preset migration | `aioModelPresetDefaults.ts` + `aioModelPresets.ts` | `defaults-seeded-v1` (seed once) | `reconcileDefaultAioPresets` (`defaults-revision-v1 = "2"`) | Upgrades only intact factory `en`/`ja` copies; preserves user edits, IDs, `custom:` presets, and deletions |
| `segmentText` `auto` neural order | `packages/mini-backend/models/segmentation/factory.py:42-46` | `(comic_text_mask, ctd_text_seg, baka_content_cc)` | `(ctd_text_seg, comic_text_mask, baka_content_cc)` | `ctd_text_seg` `0.7051` (`ok`) vs `comic_text_mask` `0.5963` (`bad`), `+0.1087` |
| `cleanImage` `AUTO_PREFERENCE` | `packages/mini-backend/models/inpainting/registry.py:124-132` | `(lama_manga, lama_large_onnx, lama_fp32, lama_manga_int8, migan_onnx, aot, opencv_lama)` | `(lama_manga, lama_large_onnx, lama_fp32, migan_onnx, aot, lama_manga_int8, opencv_lama)` | Moves working `migan_onnx` / `aot` above `lama_manga_int8` (F7) and `opencv_lama` (F6) |
| `cleanImage` `mask_dilation` | `aio-pipeline-store.ts:208`, `CleanerToolsPanelClassic.tsx:411`, `CleanerToolsPanelNoir.tsx:171`, `AioStageConfigBody.tsx:611`, `OnboardingInstallModelsStep.tsx:136`, `schemas/inpainting.py:22,69` | `5` | `3` | `crop3` beat `crop5` and `crop7` on overall mean, `tune`, and critical count across all 5 measured inpainters (and on `val` for 4/5, incl. `lama_manga`) |

#### Intentionally Unchanged Defaults

- **`detectText` model:** `font_rtdetr_v2` retained (`pp_doclayout_v3` and `koharu_layout_highres` lack strip slicing and impose high latency / VRAM / RAM).
- **`getTranslations`:** `google_translate`, `ko` preset (`nllb-200-1.3b-int8-ct2`), `translationAutoResolution.ts`, and translation recommendations untouched because all 7 measured local translators are `<0.70` macro `group_primary` and `pending_human_review`, post-F3 `hunyuan_7b_mt_v1_0` is unreviewed semantically, and `index_translate_9b` also trails `hy_mt3_1_8b` on `val` (`0.6238` vs `0.6327`) and `all_to_en` (`0.6902` vs `0.7305`) with `5.78 GB` disk and `minVramGb=8`.
- **OCR `zh`/`zh-cn` and non-upgraded languages:** `recommendedInstall.ts:41-42` keeps `zh`/`zh-cn` at `paddleocr_ch_v5` (untested in corpus) and `ocr/registry.py:179` keeps `["ppocr_v6_medium", "paddleocr_ch_v5"]` (`baberu_ocr_v1_2` dropped to `0.4118` on `val` `kr2.png`, so no `zh-tw` winner cleared `0.70`; `recommendedInstall.ts:43` aligns `zh-tw` to `ppocr_v6_medium` to match the `zh-tw` preset and backend router). `de`, `es`, `id`, `pt-br`, `ko`, `ru`, `fr`, `it`, `nl` unchanged; `hibi_global.py:905-912` keeps `paddleocr_latin_v5` first for unknown Latin script to preserve diacritics.
- **`segmentText` omission fallback:** `DEFAULT_SEGMENTATION_MODEL_KEY = "baka_content_cc"` preserved for empty/`None` requests (`ctd_text_seg` remains UI/preset default).
- **`cleanImage` model, explicit mask, and batch route:** `lama_manga` retained #1 (`val=0.8972`, `1` critical); `InpaintMaskForm.mask_dilation = 0` preserved (`schemas/inpainting.py:52`); `routers/pipeline.py:384-385` preserves `mask_dilation = 5` and `hd_strategy = "resize"` fallback when omitted on independent batch calls.

### Known Limitations & Open Items

1. **Human semantic review pending (`translate`):** All `7` measured local translators carry `pending_human_review` (AI-agent audit only, no human sign-off yet), and post-F3 `hunyuan_7b_mt_v1_0` (`624da844`) has no semantic review at all (`untested`).
2. **Open model/runtime defects:**
   - `hunyuan_ocr_1_5_gguf`: persistent sidecar KV-cache crash (`HTTP 500 mtmd_helper_eval_chunks -1` on crop #2, `0/32` despite `12/12` isolated single-region probe success).
   - `yolo_bubble`: `HTTP 500 SliceParams` on all `10/32` tall strips.
   - `4` detectors (`pp_doclayout_v3`, `koharu_layout_highres`, `split_detector_cpu`, `ysgyolo_obb`) lack tall-strip slicing; `font_rtdetr_v2` outside-bubble recall is `0.3966`.
   - `manga_ocr_mobile` CPU `Gather` idx=`128` crash; `opencv_lama` ORT `1.18.1` CPU `DequantizeLinear` error (F6); `lama_manga_int8` missing weight (F7); `koharu_text_sam_ts_l` missing `model.safetensors` (F4).
3. **Unmeasured integration quality ablation:** `ctd_text_seg → clean` completed functional 32-page desktop/GPU validation in `5cb919f4` (`160/160` HTTP 200, `X-Mask-Dilation: 3`), but a scored pixel-quality ablation comparable to `baka_content_cc → clean` (`−0.144` to `−0.167` `flow_32p` / `−0.177` to `−0.204` non-solid) has not been run yet.
4. **Intentional path-specific contracts preserved (post-`20c53ddd` asymmetries resolved):**
   - `script_router.py` (`ja` fallback order and `en` `baberu_ocr_v1_2`), `OnboardingInstallModelsStep.tsx` (hardware-aware recommendations via `useEffectiveHardware`), and `recommendedInstall.ts:43` (`zh-tw` → `ppocr_v6_medium`) have been aligned with the verified defaults and presets.
   - Intentional differences kept intact: `script_router.py:272-277` giant-banner `ppocr_v6_medium` heuristic and low-VRAM `hayai_ocr_v2_7` guard; `hibi_global.py:905-912` `paddleocr_latin_v5`-first for unknown Latin script (diacritics preservation); `recommendedInstall.ts:41-42` `zh`/`zh-cn` left on `paddleocr_ch_v5` (untested); `routers/pipeline.py:384-385` independent batch fallback (`mask_dilation = 5`, `hd_strategy = "resize"`); `schemas/inpainting.py:52` (`InpaintMaskForm.mask_dilation = 0`); `models/segmentation/factory.py:41` (`DEFAULT_SEGMENTATION_MODEL_KEY = "baka_content_cc"`).
5. **Corpus & telemetry bounds:** `ko` has 1 page (`tune`-only, no `val`); `ru` has 2 pages; `zh`, `zh-cn`, `fr`, `it`, and `nl` are untested in the corpus. `vram_peak_mb` reflects global GPU memory (`nvidia-smi`), not per-process allocation. Concurrent replay timings (`post_fix_f1`, `post_fix_f3`) are excluded from speed comparisons.
6. **Offline desktop + GPU validation (`5cb919f4`) and residual operational bounds:** Live offline validation on Windows + GTX 1050 Ti completed all `160/160` manual stage advances across the 32 corpus pages (`35` Noir PT-BR, `125` Classic EN; offline local `hy_mt3_1_8b` substituted for `google_translate` on 31 pages, `nllb-200-1.3b-int8-ct2` on `ko`), mixed GPU/CPU batches, low-VRAM stage ordering (`segment` before `translation`), tall-strip cancellation + clean resume, legacy v1 `.koma` import/export, and Model Manager badge parity across Classic/Noir EN/PT-BR. Residual non-blocking bounds observed:
   - **CTranslate2 timeout headroom & free-text route:** Cold `kr5.jpg` translation with `nllb-200-1.3b-int8-ct2` took `290.1 s` in Noir (`258.5 s` in Classic), leaving `~10 s` headroom under the `300 s` AIO `/translate` limit (`packages/interface/src/aio-stages/transport.ts:10`, `getTranslations.ts:74-76`); the sibling free-text translator (`packages/interface/src/aio-stages/translateText.ts:37`) uses `600 s` for `index_translate_9b` and `120 s` for other models.
   - **`hy_mt3_1_8b` stochastic variance & echo retry scope:** At `temperature = 0.1`, outputs can vary slightly across runs (e.g., on mismatched-language `du1.jpg`, clean masks follow only the regions translated in that run); the single per-region retry (`packages/mini-backend/models/translation/local_gguf.py:672-675`) triggers only on full-group echoes with `len(non_empty) > 1`, leaving partial echoes untouched and excluded from clean masks (`packages/mini-backend/pipelines/batch/orchestrator.py:296-321`).
   - **UI cosmetic layout:** Minor horizontal label clipping remains on the Noir right sidebar at `1280×800`.
