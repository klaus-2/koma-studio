# KŌMA Studio

> **A free, open-source desktop toolkit for scanlation**: detection, OCR, translation, cleaning, typesetting and export, running locally on your machine.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20us-5865F2?logo=discord)](https://discord.gg/tzaV2efD4e)
[![Website](https://img.shields.io/badge/website-koma--studio.site-111827)](https://koma-studio.site/)
![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/klaus-2/koma-studio?utm_source=oss&utm_medium=github&utm_campaign=klaus-2%2Fkoma-studio&labelColor=171717&color=FF570A&link=https%3A%2F%2Fcoderabbit.ai&label=CodeRabbit+Reviews)

**English** · [Português (BR)](./README.pt-BR.md) · [Español](./README.es.md) · [日本語](./README.ja.md)

> ### 🚀 Active Desktop Shell (v2 · `1.5.0`)
> KŌMA Studio v2 runs on **Tauri 2 + React 19** with a 2-layer relocatable Python AI sidecar,
> hybrid OTA UI/backend updates, and Zstd binary deltas.

---

## What it is

KŌMA Studio is a desktop application for translating comics, manga, manhwa and manhua. It bundles the
whole scanlation pipeline into one workspace: you drop in pages, and it detects text, reads it,
translates it, erases the original lettering and helps you typeset the result.

**100% free.** There are no plans, tiers, quotas, credits, trials or paid features. Every capability
in the repository is available to everyone. If you bring your own API key for a cloud AI provider,
you talk to that provider directly. Nothing is brokered or metered by us.

**Local first.** Detection, OCR, inpainting, segmentation and offline translation run on your own
machine through a bundled Python sidecar. Model weights are downloaded on demand from public
repositories (Hugging Face, ModelScope, GitHub releases) and cached locally.

**No telemetry.** The app does not collect analytics, usage statistics or behavioural data. See
[Privacy & telemetry](#privacy--telemetry) for the exhaustive list of network calls it can make.

## Features

| Stage | What it does |
| --- | --- |
| **Ingest** | Import images, PDF, PSD, CBZ/7z, `.koma` SQLite projects, or webtoon `VirtualPage` strips with Smart Split & ORB+RANSAC alignment |
| **Detection** | `RT-DETR v2`, `Koharu Layout HighRes`, `Split Detector CPU`, `YSGYolo OBB`, and `Text Style Classifier 8-Head` |
| **OCR** | `Hayai OCR v2.7`, `Baberu OCR v1.2`, `PP-OCRv6`, `PaddleOCR-VL 1.6`, `HunyuanOCR 1.5 GGUF`, `Qwen3-VL 4B`, `Manga OCR Mobile`, `CharSpot`, `Meiki OCR`, `OSD Script Router` |
| **Translation** | Offline GGUF/CT2 (`Hy-MT3`, `Gemma 4`, `Qwen3 8B`, `EuroLLM 9B`, `TranslateGemma 4B`, `GalTransl v4`, `Sakura 14B`) or BYOK cloud with VLM mosaic context, compact memory, ILP speaker attribution, auto-glossary & 30-key pool |
| **Segmentation & cleaning** | `Koharu Hi-SAM (PageGlyphMap)`, `SAM 2.1 Tiny`, `CTD Text Mask`, and 3-tier mathematical + neural cleaning (`LaMa Large Dynamic`, `LaMa Manga INT8`, `MI-GAN`, `sd.cpp` edit) |
| **Typesetting & review** | Typography v2 (curved/arch, gradients, 3D shadow, presets), manual scanlator tools, 5-mode Compare Review, Search/Replace & Batch Editor, Book-Spread Reader, Colorizer |
| **Export & automation** | Bidirectional PSD, `BallonsTranslator`/`comic-translate`/`LabelPlus`/`.koma` interop, Streamable HTTP MCP server, Headless CLI, and MV3 Browser Companion |
| **AIO** | Fork-Join batch pipeline with hardware-aware VRAM badges (`Above your hardware`), automatic low-VRAM fallback, and per-stage control |

Plus: 14 UI languages, community feed, resource guides, Model Vault with custom storage directory,
keyboard shortcuts, Discord Rich Presence, and hybrid OTA UI/backend + Zstd delta updater.

## Architecture

```
┌───────────────────────────────────────────────────────────┐
│ Desktop shell — Tauri 2 (Rust)                            │
│  · window/updater/deep links · secure IPC · cert pinning  │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ UI — React 19 + Vite 6 + TypeScript + Zustand       │  │
│  └─────────────────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ Sidecar — Python FastAPI "mini-backend" (127.0.0.1) │  │
│  │  detection · OCR · translation · inpainting · export │  │
│  └─────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────┘
             ▲ optional, self-hosted
             └── auth-server (accounts, JWT) — bundled in apps/auth-server/
```

| Directory | Contents |
| --- | --- |
| `../../packages/interface/` | React application (pages, domains, hooks, i18n, stores) |
| `src-tauri/` | Rust desktop shell, IPC commands, sidecar supervision, updater |
| `scripts/` | Build, audit and QA tooling (Node ESM) |
| `resources/` | Fonts, templates, sample assets |
| `tests/e2e/` | Playwright scenarios and the QA matrix |

## Requirements

- **[Bun](https://bun.sh) ≥ 1.4**: the only supported package manager and script runner
- **Node.js ≥ 22.18**: used by the build scripts under `scripts/`
- **Rust ≥ 1.77** + the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS
- **Python 3.11+**: for the mini-backend sidecar (CI runs 3.12)
- A GPU is optional; everything falls back to CPU (slower)

## Getting started

```bash
git clone https://github.com/klaus-2/koma-studio.git
cd koma-studio
cd apps/tauri

# 1. Frontend dependencies
bun install

# 2. Environment
cp .env.example .env        # every value is optional for local use

# 3. Run
bun run dev                 # UI only, in the browser
bun run tauri:dev           # full desktop app (bootstraps the Python sidecar on first run)
```

`bun run tauri:dev` provisions the Python sidecar automatically the first time: it creates
`.venv-mini` and installs `packages/mini-backend/requirements.txt`. Later runs compare a SHA-256 of
`requirements.txt` against `.venv-mini/.koma-install-stamp.json` and skip the install entirely,
so only a dependency change triggers reinstallation.

> The first bootstrap pulls PyTorch and friends. Expect several GB. Downloads are cached in `.cache/pip`,
> so a later reinstall reuses them. Set `MINI_BACKEND_PYTHON` to point at a specific interpreter if
> a suitable `python3` is not on your `PATH`.

Manual control, when you want it:

```bash
bun run mini:check          # is the sidecar ready? exit 0 = yes, 1 = needs provisioning; 4 = unusable (tauri:dev refuses to start)
bun run mini:ensure         # provision only if needed (what dev:desktop fans out in parallel; tauri:dev calls the gate)
bun run mini:install-deps   # force a full reinstall; a provably unusable venv is deleted and recreated once, automatically

# Provision a GPU profile instead of the CPU set (see "Release builds" below)
bun run mini:install-deps --profile nvidia-cuda

KOMA_SKIP_MINI_BOOTSTRAP=1 bun run tauri:dev   # frontend only, skip the sidecar
```

## Scripts

| Command | Purpose |
| --- | --- |
| `bun run dev` | Vite dev server |
| `bun run tauri:dev` | Desktop app in development |
| `bun run build` | `tsc --noEmit` + production bundle |
| `bun run tauri:build` | Desktop installers |
| `bun run test` | Vitest (jsdom) |
| `bun run test:browser` | Vitest in a real browser |
| `bun run test:e2e` | Playwright end-to-end |
| `bun run lint` / `lint:strict` | ESLint (baseline / zero-warning) |
| `bun run typecheck` | TypeScript only |
| `bun run audit:lines` | 1000-line hard ceiling per file |
| `bun run audit:deps` | dependency-cruiser boundaries |
| `bun run qa:e2e-plan` | Validate the E2E scenario matrix |

Mini-backend tests:

```bash
cd packages/mini-backend
python -m pytest tests -q
```

## Release builds and hardware profiles

The desktop installers are thin: `bun run release:win` (and the `release:linux`
/ `release:mac` equivalents) run `tauri build` without an embedded mini-backend
sidecar — the sidecar is installed afterwards as a runtime artifact.

The sidecar is built per hardware acceleration profile. A profile selects which
`packages/mini-backend/requirements*.txt` is provisioned into `.venv-mini`, and
that venv is the one PyInstaller freezes, so the profile's native libraries (the
CUDA DLLs, the ROCm or OpenVINO execution provider) are compiled **into** the
`mini-backend` sidecar emitted for that profile. The profile **replaces** the
CPU dependency set rather than extending it.

| Profile | Windows | macOS | Linux | Installs |
| --- | :-: | :-: | :-: | --- |
| `cpu` *(default)* | ✅ | ✅ | ✅ | Base set only; portable, no GPU drivers |
| `nvidia-cuda` | ✅ | — | ✅ | `onnxruntime-gpu` + CUDA 12 runtime (RTX 20xx+) |
| `nvidia-cuda-legacy` | ✅ | — | ✅ | Same CUDA 12 stack, tuned for Pascal (GTX 10xx) |
| `nvidia-tensorrt` | ✅ | — | ✅ | CUDA stack with the TensorRT provider |
| `amd-rocm` | — | — | ✅ | `onnxruntime-rocm` (no Windows ROCm build exists) |
| `intel-openvino` | ✅ | — | ✅ | `onnxruntime-openvino` for Intel iGPU/NPU/CPU |
| `apple-mps` | — | ✅ | — | Apple Silicon; Metal ships in the default PyTorch wheel |

Every profile file begins with `-r requirements.txt`, so an accelerated build is
always the base set **plus** that profile's native wheels, never a divergent
dependency tree.

### Choosing a profile

```bash
# Explicit flag
bun run mini:install-deps --profile nvidia-cuda

# Or an environment variable
KOMA_BUILD_PROFILE=nvidia-cuda bun run mini:install-deps
```

Precedence is `--profile` › `$KOMA_BUILD_PROFILE` › the `.env` value › `cpu`. A
run with none of these set provisions `cpu`, which keeps unattended runs
reproducible.

`.venv-mini/.koma-install-stamp.json` records the profile the venv was
provisioned for. Building CUDA over a CPU venv reinstalls rather than reusing
it.

`bun run tauri:dev` is unaffected: development uses the venv as it was
provisioned. To develop against an accelerated venv, pass the profile
explicitly:

```bash
bun run mini:install-deps --profile nvidia-cuda
```

## Configuration

Everything is driven by `.env` (git-ignored). See [`.env.example`](./.env.example) for the annotated
list. Nothing is required to run locally. Highlights:

| Variable | Meaning |
| --- | --- |
| `VITE_AUTH_API_URL` | Self-hosted auth server; the app works without it |
| `VITE_AUTH_DISABLED` | local mode; `true` or unset in dev = no login screens, auth features hidden; `false` requires the auth server, and `dev:desktop` starts it |
| `VITE_LOCAL_API_URL` | Mini-backend address (default `http://localhost:8001`) |
| `KOMA_MODELS_ROOT` | Where AI weights are cached; empty = app data directory |
| `KOMA_EXTERNAL_STORAGE_ROOT` | Optional external root for large project data |
| `VITE_BUG_REPORT_API_URL` | HTTPS endpoint that receives submitted bug reports; empty = submit disabled |
| `MINI_BACKEND_*_API_KEY` | Your own cloud provider keys, used directly by the sidecar |

### Optional: the auth server

Accounts, login and the community feed are served by **the auth server bundled in `apps/auth-server/`**.
KŌMA Studio runs fully in local mode without it. You only need it
if you want authenticated features. Set `VITE_AUTH_DISABLED=false` to require the auth server instead;
`dev:desktop` reads the same flag and starts the server for you. It issues
JWTs with audience `"koma-studio-backend"`; see
[`apps/auth-server/.env.example`](../../apps/auth-server/.env.example) for the full list of env vars
and [`apps/auth-server/README.md`](../../apps/auth-server/README.md) for the setup.

## Privacy & telemetry

KŌMA Studio ships **no analytics and no telemetry**. There is no event tracking, no usage reporting
and no background beaconing. The complete set of outbound requests the app can make:

| Call | When | Opt-out |
| --- | --- | --- |
| AI model downloads | You install a model in the Model Manager | Don't install it |
| Cloud AI providers | You configure your own API key and run a cloud stage | Don't configure one |
| Bug report | You submit the in-app form (text + screenshots you attach) | Leave the webhook unset |
| Update check | On startup, asks the update server for the latest version | Disable in Settings |
| Discord Rich Presence | If you enable it; sends only the current activity | Off by default in Settings |
| Auth server | Only if you configure one and log in | Don't configure one |

Error logs are written **locally** (winston/`tauri-plugin-log`) and never uploaded automatically.
Anti-abuse checks in `interface/security/` and the desktop registration handshake are local
integrity signals for self-hosted deployments, not user tracking.

## Third-party models and licenses

The application code is MIT. **AI models are downloaded at runtime and carry their own licenses**,
which you are responsible for respecting. Some are more restrictive than MIT and may not permit
commercial use. Notably:

| Component | Upstream | License |
| --- | --- | --- |
| Comic Text Detector | [dmMaze/comic-text-detector](https://github.com/dmMaze/comic-text-detector) | **GPL-3.0** |
| Manga OCR | [kha-white/manga-ocr](https://github.com/kha-white/manga-ocr) | Apache-2.0 |
| Pororo / brainOCR | [kakaobrain/pororo](https://github.com/kakaobrain/pororo) | Apache-2.0 |
| PaddleOCR / RapidOCR weights | ModelScope `RapidAI/RapidOCR` | Apache-2.0 |
| LaMa inpainting | [advimman/lama](https://github.com/advimman/lama) | Apache-2.0 |
| EasyOCR | [JaidedAI/EasyOCR](https://github.com/JaidedAI/EasyOCR) | Apache-2.0 |

⚠️ Some adapter code under `packages/mini-backend/models/` is derived from these upstream projects. If you
redistribute a build, review each upstream license. **GPL-3.0 components in particular have
copyleft obligations** that a downstream distribution must honour. See
[`docs/THIRD-PARTY-NOTICES.md`](../../docs/THIRD-PARTY-NOTICES.md).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](../../CONTRIBUTING.md) for the workflow and
[CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md) for community expectations. Security issues: see
[SECURITY.md](../../SECURITY.md). Please don't open a public issue for a vulnerability.

## Community

- Discord: <https://discord.gg/tzaV2efD4e>
- Website: <https://koma-studio.site/>
- Email: <klaus@koma-studio.site>

## License

[MIT](../../LICENSE) © Klaus