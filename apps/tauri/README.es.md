# KŌMA Studio

> **Un toolkit de escritorio libre y de código abierto para scanlation**: detección, OCR, traducción, limpieza, tipografía y exportación, ejecutándose localmente en tu máquina.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20us-5865F2?logo=discord)](https://discord.gg/tzaV2efD4e)
[![Website](https://img.shields.io/badge/website-koma--studio.site-111827)](https://koma-studio.site/)

[English](./README.md) · [Português (BR)](./README.pt-BR.md) · **Español** · [日本語](./README.ja.md)

> ### 🚀 Shell de Escritorio Activo (v2 · `1.6.0`)
> KŌMA Studio v2 funciona con **Tauri 2 + React 19**, sidecar Python de IA en 2 capas,
> actualizaciones híbridas OTA de UI/backend y deltas binarios Zstd.

---

## Qué es

KŌMA Studio es una aplicación de escritorio para traducir cómics, manga, manhwa y manhua. Reúne todo
el pipeline de scanlation en un solo espacio de trabajo: sueltas las páginas y detecta el texto, lo
lee, lo traduce, borra el rotulado original y te ayuda a componer el resultado.

**100% gratis.** No hay planes, niveles, cuotas, créditos, pruebas ni funciones de pago. Todo lo que
está en el repositorio está disponible para cualquiera. Si usas tu propia clave de API de un
proveedor de IA en la nube, hablas directamente con ese proveedor. Nada se intermedia ni se mide.

**Local primero.** Detección, OCR, inpainting, segmentación y traducción sin conexión se ejecutan en
tu propia máquina mediante un sidecar de Python. Los pesos de los modelos se descargan bajo demanda
desde repositorios públicos (Hugging Face, ModelScope, releases de GitHub) y quedan en caché local.

**Sin telemetría.** La app no recoge analíticas, estadísticas de uso ni datos de comportamiento.
Consulta [Privacidad y telemetría](#privacidad-y-telemetría) para la lista exhaustiva de llamadas.

## Funcionalidades

| Etapa | Qué hace |
| --- | --- |
| **Ingesta** | Importa imágenes, PDF, PSD, CBZ/7z, proyectos `.koma` (SQLite) y tiras webtoon (`VirtualPage`) con Smart Split y alineación ORB+RANSAC |
| **Detección** | `RT-DETR v2`, `Koharu Layout HighRes`, `Split Detector CPU`, `YSGYolo OBB` y `Text Style Classifier 8-Head` |
| **OCR** | `Hayai OCR v2.7`, `Baberu OCR v1.2`, `PP-OCRv6`, `PaddleOCR-VL 1.6`, `HunyuanOCR 1.5 GGUF`, `Qwen3-VL 4B`, `Manga OCR Mobile`, `CharSpot`, `Meiki OCR`, `OSD Script Router` |
| **Traducción** | Offline GGUF/CT2 (`Hy-MT3`, `Gemma 4`, `Qwen3 8B`, `EuroLLM 9B`, `TranslateGemma 4B`, `GalTransl v4`, `Sakura 14B`) o nube BYOK con contexto VLM en mosaico, memoria compacta, atribución ILP de hablantes, auto-glosario y pool de 30 claves |
| **Segmentación y limpieza** | `Koharu Hi-SAM (PageGlyphMap)`, `SAM 2.1 Tiny`, `CTD Text Mask` y limpieza en 3 niveles matemática + neural (`LaMa Large Dynamic`, `LaMa Manga INT8`, `MI-GAN`, edición local `sd.cpp`) |
| **Tipografía y revisión** | Tipografía v2 (curvo/arco, degradados, sombra 3D, presets), herramientas manuales de scanlator, Compare Review de 5 modos, Buscar/Reemplazar por lotes, lector Book-Spread y Colorizer |
| **Exportación y automatización** | PSD bidireccional, interoperabilidad `BallonsTranslator`/`comic-translate`/`LabelPlus`/`.koma`, servidor MCP Streamable HTTP, CLI headless y extensión MV3 para navegador |
| **AIO** | Pipeline Fork-Join por lotes con etiquetas de VRAM por hardware (`Por encima de tu hardware`), respaldo automático para baja VRAM y control por etapa |

Además: 14 idiomas de interfaz, feed comunitario, guías de recursos, Model Vault con directorio personalizable,
atajos de teclado, Discord Rich Presence y actualizador híbrido OTA/Zstd.

## Arquitectura

```
┌───────────────────────────────────────────────────────────┐
│ Shell de escritorio — Tauri 2 (Rust)                      │
│  · ventana/updater/deep links · IPC seguro · cert pinning │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ UI — React 19 + Vite 8 + TypeScript + Zustand       │  │
│  └─────────────────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ Sidecar — FastAPI "mini-backend" (127.0.0.1)        │  │
│  │  detección · OCR · traducción · inpainting · export  │  │
│  └─────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────┘
             ▲ opcional, self-hosted
             └── auth-server (cuentas, JWT) — incluido en apps/auth-server/
```

| Directorio | Contenido |
| --- | --- |
| `../../packages/interface/` | Aplicación React (páginas, domains, hooks, i18n, stores) |
| `src-tauri/` | Shell Rust, comandos IPC, supervisión del sidecar, updater |
| `scripts/` | Herramientas de build, auditoría y QA (Node ESM) |
| `resources/` | Fuentes, plantillas, assets de ejemplo |
| `tests/e2e/` | Escenarios de Playwright y la matriz de QA |

## Requisitos

- **[Bun](https://bun.sh) ≥ 1.4**: el único gestor de paquetes y ejecutor de scripts soportado
- **Node.js ≥ 22.18**: usado por los scripts de `scripts/`
- **Rust ≥ 1.89** + los [prerrequisitos de Tauri 2](https://v2.tauri.app/start/prerequisites/)
- **Python 3.11+** — para el sidecar mini-backend (la CI usa 3.12)
- La GPU es opcional; todo tiene respaldo en CPU (más lento)

## Primeros pasos

```bash
git clone https://github.com/klaus-2/koma-studio.git
cd koma-studio
cd apps/tauri

# 1. Dependencias del frontend
bun install

# 2. Entorno
cp .env.example .env        # todos los valores son opcionales en local

# 3. Ejecutar
bun run dev                 # solo la UI, en el navegador
bun run tauri:dev           # app de escritorio completa (aprovisiona el sidecar en la 1.ª ejecución)
```

`bun run tauri:dev` aprovisiona el sidecar de Python automáticamente la primera vez: crea
`.venv-mini` e instala `packages/mini-backend/requirements.txt`. Las ejecuciones posteriores comparan un
SHA-256 de `requirements.txt` con `.venv-mini/.koma-install-stamp.json` y se saltan la instalación por
completo, así que solo un cambio de dependencias provoca una reinstalación.

> El primer aprovisionamiento descarga PyTorch y compañía. Espera varios GB. Las descargas se cachean en
> `.cache/pip`, de modo que una reinstalación posterior las reutiliza. Define `MINI_BACKEND_PYTHON`
> para apuntar a un intérprete concreto si no hay un `python3` adecuado en el `PATH`.

Control manual, cuando lo quieras:

```bash
bun run mini:check          # ¿está listo el sidecar? salida 0 = sí, 1 = hay que aprovisionar; 4 = inutilizable (tauri:dev se niega a arrancar)
bun run mini:ensure         # aprovisiona solo si hace falta (lo que dev:desktop lanza en paralelo; tauri:dev llama al gate)
bun run mini:install-deps   # fuerza una reinstalación completa; un venv demostradamente inutilizable se borra y se recrea una vez, solo

# Aprovisiona un perfil de GPU en vez del conjunto de CPU (ver "Builds de release" abajo)
bun run mini:install-deps --profile nvidia-cuda

KOMA_SKIP_MINI_BOOTSTRAP=1 bun run tauri:dev   # solo el frontend, sin el sidecar
```

## Scripts

| Comando | Para qué |
| --- | --- |
| `bun run dev` | Servidor de desarrollo Vite |
| `bun run tauri:dev` | App de escritorio en desarrollo |
| `bun run build` | `tsc --noEmit` + bundle de producción |
| `bun run tauri:build` | Instaladores de escritorio |
| `bun run test` | Vitest (jsdom) |
| `bun run test:browser` | Vitest en navegador real |
| `bun run test:e2e` | Playwright de extremo a extremo |
| `bun run lint` / `lint:strict` | ESLint (baseline / cero warnings) |
| `bun run typecheck` | Solo TypeScript |
| `bun run audit:lines` | Techo duro de 1000 líneas por archivo |
| `bun run audit:deps` | Fronteras de dependency-cruiser |
| `bun run qa:e2e-plan` | Valida la matriz de escenarios E2E |

Tests del mini-backend:

```bash
cd packages/mini-backend
python -m pytest tests -q
```

## Builds de release y perfiles de hardware

Los instaladores de escritorio son thin: `bun run release:win` (y los
equivalentes `release:linux` / `release:mac`) ejecutan `tauri build` sin un
sidecar mini-backend incrustado — el sidecar se instala después como un runtime
artifact.

El sidecar se compila por perfil de aceleración de hardware. Un perfil determina
qué `packages/mini-backend/requirements*.txt` se aprovisiona en `.venv-mini`, y ese venv
es el que PyInstaller congela, así que las bibliotecas nativas del perfil (las DLL
de CUDA, el execution provider de ROCm o de OpenVINO) se compilan **dentro** del
sidecar `mini-backend` emitido para ese perfil. El perfil **sustituye** al
conjunto de CPU en lugar de extenderlo.

| Perfil | Windows | macOS | Linux | Instala |
| --- | :-: | :-: | :-: | --- |
| `cpu` *(por defecto)* | ✅ | ✅ | ✅ | Solo el conjunto base; portátil, sin drivers de GPU |
| `nvidia-cuda` | ✅ | — | ✅ | `onnxruntime-gpu` + runtime CUDA 12 (RTX 20xx+) |
| `nvidia-cuda-legacy` | ✅ | — | ✅ | La misma stack CUDA 12, ajustada para Pascal (GTX 10xx) |
| `nvidia-tensorrt` | ✅ | — | ✅ | Stack CUDA con el provider TensorRT |
| `amd-rocm` | — | — | ✅ | `onnxruntime-rocm` (no existe build de ROCm para Windows) |
| `intel-openvino` | ✅ | — | ✅ | `onnxruntime-openvino` para iGPU/NPU/CPU de Intel |
| `apple-mps` | — | ✅ | — | Apple Silicon; Metal ya viene en la wheel por defecto de PyTorch |

Todo archivo de perfil empieza con `-r requirements.txt`, así que un build
acelerado es siempre el conjunto base **más** las wheels nativas de ese perfil,
nunca un árbol de dependencias divergente.

### Elegir un perfil

```bash
# Flag explícito
bun run mini:install-deps --profile nvidia-cuda

# O una variable de entorno
KOMA_BUILD_PROFILE=nvidia-cuda bun run mini:install-deps
```

La precedencia es `--profile` › `$KOMA_BUILD_PROFILE` › el valor del `.env` ›
`cpu`. Una ejecución sin ninguno de estos aprovisiona `cpu`, lo que mantiene
reproducibles las ejecuciones desatendidas.

`.venv-mini/.koma-install-stamp.json` registra el perfil con el que se
aprovisionó el venv. Compilar CUDA sobre un venv de CPU reinstala en vez de
reutilizarlo.

`bun run tauri:dev` no se ve afectado: el desarrollo usa el venv tal como se
aprovisionó. Para desarrollar contra un venv acelerado, pasa el perfil
explícitamente:

```bash
bun run mini:install-deps --profile nvidia-cuda
```

## Configuración

Todo se controla desde `.env` (ignorado por git). Consulta [`.env.example`](./.env.example) para la
lista comentada. Nada es obligatorio para ejecutarlo en local. Destacados:

| Variable | Significado |
| --- | --- |
| `VITE_AUTH_API_URL` | Auth server self-hosted; la app funciona sin él |
| `VITE_AUTH_DISABLED` | modo local; `true` o ausente en dev = sin pantallas de inicio, funciones de auth ocultas; `false` requiere el auth server, y `dev:desktop` lo arranca |
| `VITE_LOCAL_API_URL` | Dirección del mini-backend (por defecto `http://localhost:8001`) |
| `KOMA_MODELS_ROOT` | Dónde se guardan los pesos de IA; vacío = directorio de datos de la app |
| `KOMA_EXTERNAL_STORAGE_ROOT` | Raíz externa opcional para datos grandes de proyecto |
| `VITE_BUG_REPORT_API_URL` | Endpoint HTTPS que recibe los reportes de errores; vacío = envío desactivado |
| `MINI_BACKEND_*_API_KEY` | Tus claves de proveedores en la nube, usadas directamente por el sidecar |

### Opcional: el auth server

Las cuentas, el inicio de sesión y el feed comunitario los sirve **el auth server que viene en `apps/auth-server/`**.
KŌMA Studio funciona completamente en modo local sin él — solo lo necesitas para funciones autenticadas.
Define `VITE_AUTH_DISABLED=false` para exigir el auth server; `dev:desktop` lee la misma flag y arranca
el servidor por ti. Emite JWTs con audience `"koma-studio-backend"`; consulta [`apps/auth-server/.env.example`](../../apps/auth-server/.env.example)
para la lista completa de variables y [`apps/auth-server/README.md`](../../apps/auth-server/README.md) para la configuración.

## Privacidad y telemetría

KŌMA Studio **no incluye analíticas ni telemetría**. No hay seguimiento de eventos, informes de uso
ni beaconing en segundo plano. El conjunto completo de peticiones salientes que puede hacer:

| Llamada | Cuándo | Cómo desactivarla |
| --- | --- | --- |
| Descarga de modelos | Instalas un modelo en el Gestor de Modelos | No lo instales |
| Proveedores de IA en la nube | Configuras tu clave y ejecutas una etapa en la nube | No configures ninguna |
| Informe de errores | Envías el formulario (texto + capturas que adjuntes) | Deja el webhook vacío |
| Comprobación de updates | Al iniciar, consulta la última versión | Desactívalo en Ajustes |
| Discord Rich Presence | Si lo activas; envía solo la actividad actual | Desactivado por defecto |
| Auth server | Solo si configuras uno e inicias sesión | No configures ninguno |

Los logs de error se escriben **localmente** (winston/`tauri-plugin-log`) y nunca se suben
automáticamente. Las comprobaciones antiabuso de `interface/security/` y el handshake de registro del
escritorio son señales locales de integridad para instalaciones self-hosted, no seguimiento de
usuarios.

## Modelos de terceros y licencias

El código de la aplicación es MIT. **Los modelos de IA se descargan en tiempo de ejecución y tienen
sus propias licencias**, que eres responsable de respetar. Algunas son más restrictivas que MIT y
podrían no permitir uso comercial. En particular:

| Componente | Origen | Licencia |
| --- | --- | --- |
| Comic Text Detector | [dmMaze/comic-text-detector](https://github.com/dmMaze/comic-text-detector) | **GPL-3.0** |
| Manga OCR | [kha-white/manga-ocr](https://github.com/kha-white/manga-ocr) | Apache-2.0 |
| Pororo / brainOCR | [kakaobrain/pororo](https://github.com/kakaobrain/pororo) | Apache-2.0 |
| Pesos PaddleOCR / RapidOCR | ModelScope `RapidAI/RapidOCR` | Apache-2.0 |
| Inpainting LaMa | [advimman/lama](https://github.com/advimman/lama) | Apache-2.0 |
| EasyOCR | [JaidedAI/EasyOCR](https://github.com/JaidedAI/EasyOCR) | Apache-2.0 |

⚠️ Parte del código adaptador en `packages/mini-backend/models/` deriva de esos proyectos. Si redistribuyes una
build, revisa cada licencia. **Los componentes GPL-3.0 en particular tienen obligaciones de
copyleft** que una distribución downstream debe cumplir. Consulta
[`docs/THIRD-PARTY-NOTICES.md`](../../docs/THIRD-PARTY-NOTICES.md).

## Contribuir

Las contribuciones son bienvenidas. Lee [CONTRIBUTING.md](../../CONTRIBUTING.md) para el flujo de trabajo
y [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md) para las expectativas de la comunidad. Problemas de
seguridad: consulta [SECURITY.md](../../SECURITY.md). Por favor no abras una issue pública para una
vulnerabilidad.

## Comunidad

- Discord: <https://discord.gg/tzaV2efD4e>
- Web: <https://koma-studio.site/>
- Correo: <klaus@koma-studio.site>

## Licencia

[MIT](../../LICENSE) © Klaus