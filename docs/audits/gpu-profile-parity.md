# Auditoria Consolidada — Matriz de Suporte e Prova Ponta a Ponta de Perfis GPU (Item 16)

- **Data:** 2026-12-13
- **Base avaliada (`HEAD`):** `84f789e275f1be7123c29e107676c312077187c5` (itens 01–13 concluídos)
- **Baseline de comparação:** `v1.7.1` (`430f23eb6e029bfec91f3c405bd369cdd8a59481`)
- **Estado dos itens 14 e 15 (AMD Linux x64):** **BLOQUEADOS / PENDENTES DE HARDWARE FÍSICO** conforme veredito **NO-GO** do item 13 ([gpu-amd-linux-qualification.md](./gpu-amd-linux-qualification.md)). A matriz publicada e a recomendação automática **não** incluem `amd-rocm` Linux.

---

## 1. Matriz consolidada de suporte

Esta tabela separa explicitamente **configuração de desenvolvimento**, **engine Layer-1 distribuído em manifestos assinados** e **execução verificada** (distinguindo `VERIFIED_PHYSICAL`, `PHYSICAL_STAGE_ONLY`, `SIMULATED_UNIT`, `PENDING_PHYSICAL_HOST` e `UNAVAILABLE_UNPUBLISHED`). Validação de pacote em CI ou teste unitário **nunca** certifica hardware físico.

| Perfil | Configuração dev (`ensure-mini-deps.py` / `HARDWARE_PROFILES`) | Engine distribuído (`PROFILES_BY_PLATFORM` / CI / manifestos) | Estado de execução verificada |
| --- | --- | --- | --- |
| `cpu` (padrão) | Windows, Linux, macOS | Windows x64, Linux x64, macOS arm64 | `SIMULATED_UNIT` + `PHYSICAL_STAGE_ONLY` (Windows x64: estágio auxiliar CPU-only `style_classifier_8head` em lote real + controle CPU) · execução completa do perfil `cpu` ponta a ponta e Linux/macOS `PENDING_PHYSICAL_HOST` |
| `nvidia-cuda` | Windows, Linux | Windows x64, Linux x64 | `SIMULATED_UNIT` + contratos de pacote/worker/payload · RTX 5060 (CUDA 13 / `sm_120`) e Linux x64 NVIDIA `PENDING_PHYSICAL_HOST` |
| `nvidia-cuda-legacy` | Windows, Linux (compartilha reqs NVIDIA no dev) | **Somente Windows x64** (sem shard Legacy Linux) | `VERIFIED_PHYSICAL` (Windows x64, GTX 1050 Ti 4 GiB, cuDNN 8, `arena_extend_strategy=kSameAsRequested`, 1 frio + 3 quentes sem erro) |
| `windows-directml` | Windows | Windows x64 | `SIMULATED_UNIT` + contratos de pacote/worker/payload · Radeon discreta / Intel integrada / UMA `PENDING_PHYSICAL_HOST` |
| `intel-openvino` | Windows, Linux | Windows x64, Linux x64 | `SIMULATED_UNIT` + contratos de pacote/worker/payload · Intel Arc/iGPU Windows e Linux `PENDING_PHYSICAL_HOST` |
| `apple-mps` | macOS | macOS arm64 | `SIMULATED_UNIT` + contratos de pacote/worker/payload · Apple Silicon (CoreML/MPS independentes) `PENDING_PHYSICAL_HOST` |
| `nvidia-tensorrt` | Windows, Linux | `UNAVAILABLE_UNPUBLISHED` (somente dev) | `SIMULATED_UNIT` (fallback `TRT -> CUDA -> CPU`); nenhum shard distribuído |
| `amd-rocm` | Linux (spec legado dev-only) | `UNAVAILABLE_UNPUBLISHED` (**NO-GO**, itens 14–15 bloqueados) | `PENDING_PHYSICAL_HOST` em Radeon Linux x64 (`docs/audits/gpu-amd-linux-qualification.md`); Linux AMD permanece em CPU/candidato seguro |

### Reconciliação automatizada das fontes de verdade

- `packages/mini-backend/tests/test_gpu_profile_parity.py` valida em conjunto:
  1. Catálogo dev (`packages/mini-backend/scripts/ensure-mini-deps.py`),
  2. Matriz publicada (`scripts/release/build-engine-base.mjs` `PROFILES_BY_PLATFORM` + `.github/workflows/runtime-artifacts.yml` + fixtures mínimas de manifesto `win32-x64`, `linux-x64`, `darwin-arm64`),
  3. Contratos do worker isolado (`core/gpu_probe.py` `_PROFILE_CAPABILITY_MATRIX`, `_validate_success_payload`, rejeição de `CPUExecutionProvider` para perfis GPU),
  4. Payloads `/device/info` (`core/device.py` `build_device_payload`, allowlist `ALLOWED_FALLBACK_REASONS`, sanitização de motivos, limites `LOW_VRAM_THRESHOLD_GB == 6.0` e `CUDA_EXACT_ARENA_THRESHOLD_GB == 8.5`),
  5. Paridade textual com `packages/mini-backend/README.md`.
- `scripts/release/release-tools.test.mjs` reconcilia `PROFILES_BY_PLATFORM`, `.github/workflows/runtime-artifacts.yml`, `ensure-mini-deps.py` e `packages/mini-backend/README.md` no lado Node/release.

---

## 2. Prova ponta a ponta executada em hardware físico (Windows x64 — GTX 1050 Ti 4 GiB)

### Ambiente de execução (sem identificadores pessoais do equipamento)

- **Sistema operacional:** Windows x64 (`win32`)
- **GPU física:** NVIDIA GeForce GTX 1050 Ti (4 GiB VRAM dedicada)
- **Driver NVIDIA:** `582.66`
- **Engine Python utilizado:** `apps/tauri/.venv-mini` — Python `3.12.10`, PyTorch `2.6.0+cu124`, ONNX Runtime `1.18.1` (`['TensorrtExecutionProvider', 'CUDAExecutionProvider', 'CPUExecutionProvider']`)
- **Overlay / código avaliado:** `HEAD` (`84f789e275f1be7123c29e107676c312077187c5`) vs. baseline `v1.7.1` (`430f23eb6e029bfec91f3c405bd369cdd8a59481` em worktree git temporário isolado, removido após o ensaio)
- **Isolamento:** `KOMA_APP_DATA_DIR` em diretório temporário limpo por execução; `KOMA_LOCAL_API_SESSION_SECRET` efêmero (não registrado); `MINI_BACKEND_EXPOSE_MEMORY_ENDPOINTS=0`; `MINI_BACKEND_ACCELERATION_PROFILE=nvidia-cuda-legacy`; 2 páginas PNG sintéticas (768×1024, 4 balões por página, sem imagens privadas)
- **Modelos fixos nos dois lados:** `detect=comic_text_detector`, `ocr=manga_ocr_mobile`, `segment=ctd_text_seg`, `clean=migan_onnx` (`bypass_cache=true`, `concurrency=1`), com estágio auxiliar CPU-only `style_classifier_8head` (`CPUExecutionProvider`) executado dentro de cada lote

### Prova do worker isolado (`core.gpu_probe`)

Comando executado em `packages/mini-backend`:

```powershell
$env:MINI_BACKEND_ACCELERATION_PROFILE = "nvidia-cuda-legacy"
& "C:\Github\koma-studio\apps\tauri\.venv-mini\Scripts\python.exe" -s -B -m core.gpu_probe nvidia-cuda-legacy
```

Resultado (exit `0`; campo `device_identity` omitido por política de privacidade):
- `schema`: `koma.gpu_probe.v1`
- `profile`: `nvidia-cuda-legacy`, `ordinal`: `0`, `device_name`: `NVIDIA GeForce GTX 1050 Ti`, `vram_gb`: `4.0`
- `onnx_ok`: `true` (`onnx_status: "verified"`, `onnx_provider: "CUDAExecutionProvider"`)
- `torch_ok`: `true` (`torch_status: "verified"`, `torch_backend: "cuda"`)

### Contratos HTTP autenticados e provedores por estágio (`HEAD`)

- `GET /health` → `200` (`15.947 s`)
- `GET /ready` → `503` durante warmup → `200` (`35.620 s`; `warmup.elapsed_s: 20.52 s`, `profile: "nvidia-cuda-legacy"`, `error: null`)
- `GET /device/info` sem token → `403` (autenticação preservada)
- `GET /device/info` autenticado → `200`:
  - `profile`: `nvidia-cuda-legacy`, `has_gpu`: `true`, `provider`: `CUDAExecutionProvider`, `vram_gb`: `4.0`, `fallback_reason`: `null`
  - `torch_gpu_available`: `true`, `onnx_gpu_available`: `true` (campos novos em `HEAD`, ausentes em `v1.7.1`)
- `GET /memory/stats` autenticado → `200`
- **EP e opções observados nos logs por estágio (`HEAD`):**
  - `detect` (`comic_text_detector` + `yolo_bubble`): `CUDAExecutionProvider` (`provider_status: "matched"`), `arena_extend_strategy: "kSameAsRequested"`, `cudnn_conv_algo_search: "HEURISTIC"`, `cudnn_conv_use_max_workspace: "0"`, `device_id: "0"` (10 ocorrências confirmadas)
  - `style_classifier_8head` (modelo CPU-only): `CPUExecutionProvider` (`provider_status: "matched"`)
  - `ocr` (`manga_ocr_mobile`: `encoder`, `decoder_init`, `decoder_step`): `CUDAExecutionProvider` (`provider_status: "matched"`)
  - `segment` (`ctd_text_seg` / `comictextdetector.pt.onnx`): `CUDAExecutionProvider` (`provider_status: "matched"`)
  - `clean` (`migan_onnx`): `CUDAExecutionProvider` (`provider_status: "matched"`)
  - Eviction (`engine_cache.cleared`) observado entre estágios; `runtime.falling_back_to_cpu`: `0` ocorrências; erros por página: `0` em todas as 8 páginas (4 rodadas × 2 páginas).
- **Observação de memória / carga:** o extrator do script de smoke leu chaves planas de `/memory/stats`, enquanto o endpoint retorna estrutura aninhada — portanto as amostras numéricas de pico RSS/VRAM via `/memory/stats` ficam registradas como `UNOBSERVED_SCHEMA_NESTED` (sem valores inventados). Em medição pontual via `nvidia-smi` no mesmo host, a VRAM dedicada total é `4096 MiB` (com ~`1484 MiB` ocupados pelo compositor/ambiente gráfico antes do servidor).

### Comparação direta `HEAD` vs. `v1.7.1` (mesma máquina, mesmas 2 páginas, mesmos modelos)

| Métrica | `v1.7.1` (`430f23eb`) | `HEAD` (`84f789e2`) | Observação factual |
| --- | --- | --- | --- |
| Tempo até `/health` | `12.993 s` | `15.947 s` | Servidor HTTP disponível |
| Tempo até `/ready` | `25.501 s` (`warmup 14.11 s`) | `35.620 s` (`warmup 20.52 s`) | `HEAD` executa probe isolado real (`gpu_probe`: Torch + ONNX Conv2D estrito) no boot |
| `/device/info` auth (sem token / com token) | `403` / `200` | `403` / `200` | `HEAD` adiciona `torch_gpu_available` e `onnx_gpu_available` |
| Rodada fria (2 págs total / média pág) | `66.581 s` / `33.290 s` | `144.272 s` / `72.136 s` | `HEAD` inclui 1ª serialização do cache de grafo ONNX (`segment` P1 `61.3 s` → P2 `9.3 s`) |
| Rodada quente 1 (2 págs / média pág) | `52.029 s` / `26.015 s` | `82.047 s` / `41.024 s` | `0` falhas em ambos |
| Rodada quente 2 (2 págs / média pág) | `44.325 s` / `22.163 s` | `81.936 s` / `40.968 s` | `0` falhas em ambos |
| Rodada quente 3 (2 págs / média pág) | `42.736 s` / `21.368 s` | `69.255 s` / `34.627 s` | `0` falhas em ambos |
| `stage_timings` quente 3 (P1 / P2) | `detect 14.8/14.8`, `ocr 1.3/1.3`, `segment 4.1/4.2`, `clean 0.7/0.7` s | `detect 25.2/22.2`, `ocr 2.4/2.9`, `segment 6.3/7.0`, `clean 1.1/0.9` s | Diferença de latência bruta não implica regressão funcional; não se afirma ganho de desempenho |
| Pico RSS / VRAM (`/memory/stats`) | `UNOBSERVED_SCHEMA_NESTED` | `UNOBSERVED_SCHEMA_NESTED` | Amostra desconhecida separada explicitamente; VRAM total física `4096 MiB` |
| Falhas nos lotes de 2 páginas | `0` | `0` | 8/8 páginas concluídas em ambos |
| `runtime.falling_back_to_cpu` | `0` | `0` | Sem loop nem degradação indevida |

> **Nota de transparência:** Não há afirmação de ganho de desempenho em relação à `v1.7.1`. O ganho comprovado desta entrega é a eliminação de recomendações inválidas, falsos positivos de GPU por import, seleção cruzada de adaptador/memória e divergência entre perfil solicitado e ativo.

---

## 3. Matriz mínima de aceitação física (Seção 5 do plano)

| # | Cenário | Estado | Cobertura atual (simulada vs. física) | Comando exato para validação física pendente |
| --- | --- | --- | --- | --- |
| 1 | **Windows, GTX 1050 Ti 4 GiB** | `VERIFIED_PHYSICAL` | **Executado fisicamente** nesta máquina (seção 2): Legacy, cuDNN 8, `kSameAsRequested`, 2 páginas (1 frio + 3 quentes) sem erro, eviction entre estágios, modelo CPU-only em lote real. | Concluído nesta máquina (reproduzível com `core.gpu_probe nvidia-cuda-legacy` + lote HTTP de 2 páginas). |
| 2 | **Windows, RTX 5060 e driver compatível** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: contratos CUDA 13 / `sm_120`, controle negativo de wheel incompatível e driver antigo (`test_gpu_probe.py`, `test_device.py`, `test_ensure_mini_deps.py`). | PowerShell (em `packages/mini-backend`): `$env:MINI_BACKEND_ACCELERATION_PROFILE="nvidia-cuda"; python -s -B -m core.gpu_probe nvidia-cuda` + protocolo HTTP de 2 páginas (Windows) abaixo. |
| 3 | **Windows, Intel integrada + Radeon discreta (+ UMA sem VRAM dedicada)** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: ranking DXGI preservando índices, VRAM dedicada vs. UMA desconhecida (`None`), OCR Torch CPU (`runtime::profiles`, `test_device.py`, `test_gpu_probe.py`). | PowerShell (em `packages/mini-backend`): `$env:MINI_BACKEND_ACCELERATION_PROFILE="windows-directml"; python -s -B -m core.gpu_probe windows-directml` + protocolo HTTP de 2 páginas (Windows) abaixo + conferir `/device/info` e UI Classic/Noir. |
| 4 | **Windows, Intel Arc ou iGPU** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: OpenVINO com alvo `openvino:GPU*`, fallback CPU sem plugin GPU, oferta DML condicionada ao manifesto (`test_gpu_probe.py`, `runtime-banner-state.test.ts`). | PowerShell (em `packages/mini-backend`): `$env:MINI_BACKEND_ACCELERATION_PROFILE="intel-openvino"; python -s -B -m core.gpu_probe intel-openvino` + protocolo HTTP de 2 páginas (Windows) abaixo. |
| 5 | **Windows, duas NVIDIA de gerações diferentes** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: moderna vence se elegível, `device_id` unificado entre Torch/ORT/NVML mesmo com ordem invertida (`runtime::profiles`, `test_device.py`). | PowerShell: `cargo test --manifest-path apps/tauri/src-tauri/Cargo.toml --lib runtime::profiles` + em `packages/mini-backend`: `$env:MINI_BACKEND_ACCELERATION_PROFILE="nvidia-cuda"; python -s -B -m core.gpu_probe nvidia-cuda` (confirmar ordinal/nome) + protocolo HTTP de 2 páginas (Windows) abaixo. |
| 6 | **Linux x64 NVIDIA e Intel** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: matriz Linux `["cpu", "intel-openvino", "nvidia-cuda"]` sem Legacy fictício (`test_gpu_profile_parity.py`, `release-tools.test.mjs`). | POSIX (Linux x64): `node scripts/release/build-engine-base.mjs --engine-version 0.0.0-test.1 --profiles nvidia-cuda` (ou `intel-openvino`), relocar diretório, `MINI_BACKEND_ACCELERATION_PROFILE=<perfil> python3.12 -s -B -m core.gpu_probe <perfil>` + protocolo HTTP de 2 páginas (POSIX) abaixo. |
| 7 | **Linux x64 AMD** | `UNAVAILABLE_UNPUBLISHED` / `PENDING_PHYSICAL_HOST` | **NO-GO (item 13):** itens 14–15 bloqueados. Caminho seguro sem download ROCm inexistente coberto em `runtime::profiles` e `test_amd_runtime_qualification.py`. | POSIX (Linux x64 Radeon descartável): executar protocolo completo de `docs/audits/gpu-amd-linux-qualification.md` (seção 4). |
| 8 | **macOS arm64** | `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: CoreML e MPS independentes, memória unificada sem VRAM dedicada fictícia, modelo sem suporte em CPU (`test_acceleration_payloads.py`, `test_gpu_probe.py`). | POSIX (macOS arm64, em `packages/mini-backend`): `MINI_BACKEND_ACCELERATION_PROFILE=apple-mps python3.12 -s -B -m core.gpu_probe apple-mps` + protocolo HTTP de 2 páginas (POSIX) abaixo. |
| 9 | **CPU, software, fabricante desconhecido ou driver indisponível** | `SIMULATED_UNIT` + `PHYSICAL_STAGE_ONLY` / `PENDING_PHYSICAL_HOST` | `PHYSICAL_STAGE_ONLY` (estágio CPU-only `style_classifier_8head` validado no Windows); `SIMULATED_UNIT` (sem loop, `vram_gb: null`, CTA DML manual condicionado ao manifesto). Execução completa do perfil `cpu` ponta a ponta pendente. | PowerShell (Windows sem GPU, em `packages/mini-backend`): `$env:MINI_BACKEND_ACCELERATION_PROFILE="cpu"; $env:KOMA_LOCAL_API_SESSION_SECRET="dev-smoke"; $env:KOMA_APP_DATA_DIR="$env:TEMP\koma-cpu-smoke"; python -s -B app.py` e em outro terminal `curl.exe -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:8001/device/info` (`vram_gb: null`) + protocolo HTTP de 2 páginas (Windows) abaixo. |
| 10 | **Offline, perfil manual e falha de runtime** | `SIMULATED_UNIT` / `PENDING_PHYSICAL_HOST` | `SIMULATED_UNIT`: reaproveitamento de engine íntegro offline, distinção CPU voluntária vs. fallback, rollback sem rebaixar confiança de manifesto (`runtime::layered`, `test_device_info_route.py`). | PowerShell (Windows): `cargo test --manifest-path apps/tauri/src-tauri/Cargo.toml --lib runtime::layered` + seguir o protocolo passo a passo da subseção **Cenário 10 (Offline, perfil manual, falha e rollback)** abaixo. |

### Protocolo reproduzível de smoke HTTP de 2 páginas

Os dois blocos abaixo fixam exatamente os quatro modelos da prova física na GTX 1050 Ti 4 GiB (`comic_text_detector`, `manga_ocr_mobile`, `ctd_text_seg` e `migan_onnx`), evitando exceder a VRAM disponível por troca de modelos maiores. O estágio auxiliar CPU-only `style_classifier_8head` (`CPUExecutionProvider`) é acionado automaticamente durante `detect`.

**Windows (PowerShell):**

```powershell
# Terminal 1 (em packages/mini-backend)
$env:MINI_BACKEND_ACCELERATION_PROFILE = "<perfil>"
$env:KOMA_LOCAL_API_SESSION_SECRET = "dev-smoke"
$env:KOMA_APP_DATA_DIR = "$env:TEMP\koma-smoke"
python -s -B app.py

# Terminal 2 (aguardar /ready == 200 e enviar 2 páginas locais com os 4 modelos fixos da prova)
curl.exe -fsS http://127.0.0.1:8001/health
curl.exe -fsS http://127.0.0.1:8001/ready
curl.exe -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:8001/device/info
curl.exe -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:8001/memory/stats
curl.exe -fsS -X POST -H "x-koma-local-session: dev-smoke" `
  -F "files=@page1.png" -F "files=@page2.png" `
  -F "source_language=ja" -F "target_language=en" `
  -F "detect_model_key=comic_text_detector" -F "ocr_model_key=manga_ocr_mobile" `
  -F "segment_model_key=ctd_text_seg" -F "clean_model_key=migan_onnx" `
  -F "run_detect=true" -F "run_ocr=true" -F "run_translation=false" -F "run_segment=true" -F "run_clean=true" `
  -F "concurrency=1" -F "bypass_cache=true" `
  -o "$env:TEMP\koma-smoke-batch.zip" http://127.0.0.1:8001/pipeline/batch
```

**Linux / macOS (POSIX sh/bash):**

```bash
# Terminal 1 (em packages/mini-backend)
MINI_BACKEND_ACCELERATION_PROFILE="<perfil>" \
KOMA_LOCAL_API_SESSION_SECRET="dev-smoke" \
KOMA_APP_DATA_DIR="/tmp/koma-smoke" \
python3.12 -s -B app.py

# Terminal 2 (aguardar /ready == 200 e enviar 2 páginas locais com os 4 modelos fixos da prova)
curl -fsS http://127.0.0.1:8001/health
curl -fsS http://127.0.0.1:8001/ready
curl -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:8001/device/info
curl -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:8001/memory/stats
curl -fsS -X POST -H "x-koma-local-session: dev-smoke" \
  -F "files=@page1.png" -F "files=@page2.png" \
  -F "source_language=ja" -F "target_language=en" \
  -F "detect_model_key=comic_text_detector" -F "ocr_model_key=manga_ocr_mobile" \
  -F "segment_model_key=ctd_text_seg" -F "clean_model_key=migan_onnx" \
  -F "run_detect=true" -F "run_ocr=true" -F "run_translation=false" -F "run_segment=true" -F "run_clean=true" \
  -F "concurrency=1" -F "bypass_cache=true" \
  -o /tmp/koma-smoke-batch.zip http://127.0.0.1:8001/pipeline/batch
```

### Protocolo reproduzível — Cenário 10 (Offline, perfil manual, falha e rollback)

Executar em host Windows x64 com instalação empacotada de teste (nunca enfraquecer ou limpar `KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY`):

```powershell
# 1. Baseline automatizado de engine layered, rollback e rota /device/info
cargo test --manifest-path apps/tauri/src-tauri/Cargo.toml --lib runtime::layered
python -m pytest packages/mini-backend/tests/test_device_info_route.py -q

# 2. Registrar estado íntegro antes da simulação offline/falha
$appData = Join-Path $env:APPDATA "com.komastudio.desktop"
$layeredState = Join-Path $appData "mini-backend-runtimes\layered-state.json"
$selectionFile = Join-Path $appData "mini-backend-runtime-selection.json"
Get-Content $layeredState
Get-Content $selectionFile

# 3. Simular modo offline / manifesto inacessível sem alterar confiança de assinatura
#    (loopback porta 9 rejeita conexões externas imediatamente; confiança do manifesto permanece intacta)
$env:HTTP_PROXY = "http://127.0.0.1:9"
$env:HTTPS_PROXY = "http://127.0.0.1:9"
$offlineProc = Start-Process -FilePath "$env:LOCALAPPDATA\KOMA Studio\koma-studio.exe" -PassThru
# Aguardar inicialização offline do app empacotado (engine local íntegro sobe sem rede,
# Settings mantém o perfil instalado e layered-state.json não é apagado nem corrompido).
Get-Content $layeredState

# 4. Validar CPU manual voluntária vs. fallback (servidor isolado em porta dedicada 18001)
$env:PORT = "18001"
$env:KOMA_APP_DATA_DIR = "$env:TEMP\koma-offline-manual-cpu"
$env:MINI_BACKEND_ACCELERATION_PROFILE = "cpu"
$env:KOMA_LOCAL_API_SESSION_SECRET = "dev-smoke"
$cpuServerProc = Start-Process -FilePath "python" -ArgumentList "-s","-B","app.py" -WorkingDirectory "packages/mini-backend" -PassThru
try {
  $cpuDeadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $cpuDeadline) {
    $null = curl.exe -fsS http://127.0.0.1:18001/ready 2>$null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 1
  }
  # Confirmar /ready == 200 e /device/info com profile="cpu" e fallback_reason=null:
  curl.exe -fsS http://127.0.0.1:18001/ready
  curl.exe -fsS -H "x-koma-local-session: dev-smoke" http://127.0.0.1:18001/device/info
} finally {
  # Encerrar e aguardar o término completo do servidor isolado ANTES do passo 5:
  if ($cpuServerProc -and -not $cpuServerProc.HasExited) {
    Stop-Process -Id $cpuServerProc.Id -Force
    Wait-Process -Id $cpuServerProc.Id -Timeout 30
  }
  Remove-Item Env:PORT, Env:KOMA_APP_DATA_DIR, Env:MINI_BACKEND_ACCELERATION_PROFILE, Env:KOMA_LOCAL_API_SESSION_SECRET -ErrorAction SilentlyContinue
}

# 5. Simular falha de startup do engine ativo e verificar rollback no app empacotado
#    (substituir <ver>/<perfil> pelo caminho ativo lido de layered-state.json; requer engine N-1 ou cpu íntegro)
#    (1) Encerrar e aguardar o término completo do processo do passo 3 antes de renomear python.exe:
if ($offlineProc -and -not $offlineProc.HasExited) {
  Stop-Process -Id $offlineProc.Id -Force
  Wait-Process -Id $offlineProc.Id -Timeout 30
}

$activePy = Join-Path $appData "mini-backend-runtimes\engines\v1-<ver>\<perfil>\python.exe"
$rollbackProc = $null
#    (2) Renomear o executável Python ativo para forçar falha determinística de startup:
Rename-Item $activePy "$activePy.bak"
try {
  #  (3) Relançar o desktop empacotado ainda em modo offline:
  $rollbackProc = Start-Process -FilePath "$env:LOCALAPPDATA\KOMA Studio\koma-studio.exe" -PassThru

  #  (4) Descobrir a porta efetiva do sidecar filho do app empacotado e aguardar /ready com timeout:
  $deadline = (Get-Date).AddSeconds(90)
  $packagedPort = $null
  $rollbackReady = $false
  while ((Get-Date) -lt $deadline) {
    $childPids = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($rollbackProc.Id)").ProcessId
    if ($childPids) {
      $conn = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $childPids -contains $_.OwningProcess -and $_.LocalAddress -eq "127.0.0.1" } |
        Select-Object -First 1
      if ($conn) { $packagedPort = $conn.LocalPort }
    }
    if ($packagedPort) {
      $null = curl.exe -fsS "http://127.0.0.1:$packagedPort/ready" 2>$null
      if ($LASTEXITCODE -eq 0) {
        $rollbackReady = $true
        break
      }
    }
    Start-Sleep -Seconds 2
  }
  if (-not $rollbackReady) { Write-Warning "Sidecar empacotado não atingiu /ready em 90 s; inspecionar logs de falha/rollback." }

  #  Confirmar falha simulada e rollback observável (estado JSON, Settings e rodapé Classic/Noir):
  #  - Sem loop infinito de restart; app recua para engine íntegro (N-1/cpu) ou expõe fallback_reason da allowlist.
  #  - layered-state.json e mini-backend-runtime-selection.json permanecem válidos (sem rebaixar confiança de manifesto).
  Get-Content $layeredState
  Get-Content $selectionFile
  Read-Host "Confirme o estado de rollback em Settings/rodapé (Classic/Noir) e pressione Enter para restaurar"
} finally {
  #  (5) Somente após a confirmação acima: encerrar app de teste, restaurar python.exe e limpar proxy:
  if ($rollbackProc -and -not $rollbackProc.HasExited) {
    Stop-Process -Id $rollbackProc.Id -Force
    Wait-Process -Id $rollbackProc.Id -Timeout 30
  }
  if (Test-Path "$activePy.bak") {
    Rename-Item "$activePy.bak" $activePy
  }
  Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY -ErrorAction SilentlyContinue
}
```

---

## 4. Limitações conhecidas e itens fora de escopo

- **Itens 14 e 15 (AMD Linux x64):** permanecem pendentes de qualificação física em hardware Radeon Linux x64; nenhuma dependência, manifesto publicado ou recomendação automática foi alterada para `amd-rocm`.
- **Pendências físicas multiplataforma:** cenários 2–6 e 8–10 da matriz física exigem máquinas físicas (RTX 5060, Windows dual-GPU/Radeon/Intel, Linux x64 NVIDIA/Intel/AMD, macOS arm64) não disponíveis neste host Windows GTX 1050 Ti.
- **Falhas pré-existentes fora de escopo (observadas na verificação V3, não introduzidas pelo item 16):**
  - `apps/tauri/tests/unit/mini-venv-gpu.test.ts` (1 falha pré-existente: `cu130` vs. `cu124` em `TORCH_CUDA_INDEX_URL`).
  - `cargo clippy --all-targets -- -D warnings` (25 avisos pré-existentes `clippy::collapsible_if` em Rust 1.96.0 em arquivos fora do escopo do item 16).
  - Follow-ups já registrados no plano: grafia WebGPU antiga em `packages/mini-backend/mini_backend_tools/dependencies.py:79`; mock `fake_torch.cuda` em `packages/mini-backend/tests/test_local_image_edit.py`.
