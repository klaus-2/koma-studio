# Auditoria de Qualificação — AMD Linux x64 (Item 13)

- **Data:** 2026-12-13
- **Base analisada:** `08e7d229d3b8c99ae0a3d402071b1e0a477d9ff5`
- **Veredito atual (Go / No-Go):** **NO-GO — PENDENTE DE QUALIFICAÇÃO FÍSICA EM HARDWARE AMD RADEON LINUX x64**
- **Impacto no plano:** Sem combinação AMD Linux x64 comprovada em hardware físico, **a matriz publicada permanece inalterada** (`linux: ["cpu", "intel-openvino", "nvidia-cuda"]`), a recomendação automática continua bloqueada em CPU/candidato seguro no Linux AMD, e **os itens 14 e 15 ficam pulados/bloqueados** até execução positiva em máquina Radeon Linux x64 (prosseguir para o item 16 com status pendente explícito). O suporte AMD no Windows permanece coberto por `windows-directml`.

---

## 1. Comparação técnica: caminho legado ROCm EP vs. stack suportada MIGraphX

| Dimensão | Caminho legado (`ROCMExecutionProvider`) | Caminho recomendado pelo fornecedor (`MIGraphXExecutionProvider`) |
| --- | --- | --- |
| **Estado upstream** | **Removido no ONNX Runtime a partir da versão 1.23.** | **Ativo e recomendado** pela Microsoft ONNX Runtime e AMD ROCm AI Ecosystem. |
| **Referência atual no repo** | `packages/mini-backend/requirements-linux-amd.txt:1-3` (`onnxruntime-rocm==1.22.0`, `numpy>=2.0.0`, sem índice Torch HIP). | Ainda não provisionado (bloqueado até qualificação). |
| **Empacotamento ORT** | Wheel monolítico `onnxruntime-rocm==1.22.0` (acoplado à série ROCm 6.x; não se deve presumir disponibilidade universal para Python 3.12 em `repo.radeon.com` ou PyPI). | Dois modelos upstream:<br>1. **ORT 1.23.x monolítico:** `onnxruntime-migraphx` + `migraphx` + `migraphx-libs`.<br>2. **ORT 1.24+ Plugin ABI:** `onnxruntime` core + plugin `onnxruntime-ep-migraphx`, exigindo registro explícito via `ort.register_execution_provider_library(name, path)` (`onnxruntime_ep_migraphx.get_ep_names()` / `get_library_paths()`). |
| **Torch / torchvision HIP** | Sem índice configurado em `packages/mini-backend/mini_backend_tools/torch_wheels.py:66-81` (`torch_index_url_for_profile("amd-rocm", platform_name="linux")` retorna `None`). | Requer índice explícito PyTorch ROCm (`https://download.pytorch.org/whl/rocmX.Y`) compatível com a mesma série ROCm do MIGraphX e com Python 3.12 / NumPy `>=2.0.0`. |
| **Compatibilidade com parser do KŌMA** | `read_requirements` (`packages/mini-backend/mini_backend_tools/requirements.py:98-113`) aceita apenas `--index-url` único e specs PEP 508. | **Impedimento de infraestrutura a resolver no item 14 (se qualificado):** guias oficiais da AMD usam `--extra-index-url`, `-f`/`--find-links` ou URLs diretas de wheel (`repo.radeon.com` / `rocm.frameworks.amd.com` / `stable.repo.amd.com`), diretivas **rejeitadas intencionalmente** por `requirements.py:105-113`. Exige fluxo de lock explícito sem relaxar validação. |
| **Relocação (Layer-1 engine)** | Requer validação de `libonnxruntime_providers_rocm.so` e bibliotecas ROCm após mover diretório. | Requer validação de `LD_LIBRARY_PATH`/RPATH (`libonnxruntime.so.1`, `migraphx_libs`, bibliotecas HIP/ROCm) após mover o engine para outro diretório sem vazar venv global. |
| **Código atual do backend** | `core/device_providers.py` e `core/gpu_probe.py` reconhecem apenas `ROCMExecutionProvider`. | Ainda não suporta `MIGraphXExecutionProvider` nem registro de plugin EP. |
| **Preferência** | Somente baseline comparativo, se reproduzível. | **Preferido**, sujeito à prova física em Radeon Linux x64 e verificação de redistribuição. |

---

## 2. Referências oficiais e pré-requisitos a confirmar

### URLs oficiais consultadas (documentação dos fornecedores)

- ONNX Runtime ROCm EP (remoção a partir de 1.23): `https://onnxruntime.ai/docs/execution-providers/ROCm-ExecutionProvider.html`
- ONNX Runtime MIGraphX EP (matriz de builds incluindo Python 3.12): `https://onnxruntime.ai/docs/execution-providers/MIGraphX-ExecutionProvider.html`
- AMD ROCm AI Ecosystem — ONNX Runtime / MIGraphX: `https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/inference/onnxruntime.html`
- Repositórios de wheels AMD ROCm:
  - `https://repo.radeon.com/rocm/manylinux/`
  - `https://rocm.frameworks.amd.com/whl-multi-arch/`
  - `https://stable.repo.amd.com/rocm/onnxruntime/whl-next/`
- PyTorch HIP / ROCm notes & wheels:
  - `https://docs.pytorch.org/docs/main/notes/hip.html`
  - `https://download.pytorch.org/whl/` (índices `rocmX.Y`)

### Itens factuais pendentes de confirmação em ambiente Linux x64 descartável

| Item de verificação | Estado atual | Evidência exigida para Go |
| --- | --- | --- |
| Distribuição Linux x64 e versão `glibc` | `PENDING_PHYSICAL_HOST` | Ex.: Ubuntu 22.04/24.04 x86_64, `ldd --version`, kernel `uname -r`. |
| Python 3.12 e NumPy `>=2.0.0` | `PENDING_PHYSICAL_HOST` | `python3.12 --version`, `numpy.__version__`, zero conflito ABI com ORT/Torch. |
| Torch / torchvision HIP | `PENDING_PHYSICAL_HOST` | Versões exatas, índice oficial, hashes SHA-256 públicos dos wheels, `torch.version.hip`. |
| ORT + biblioteca real do EP (monolítico vs. plugin) | `PENDING_PHYSICAL_HOST` | Versão ORT, nome do wheel (`onnxruntime-migraphx` vs `onnxruntime-ep-migraphx`), hashes SHA-256 públicos, confirmação se `register_execution_provider_library` é obrigatório. |
| Driver `amdgpu`, permissões `/dev/kfd` e alvo `gfx` | `PENDING_PHYSICAL_HOST` | `/dev/kfd` acessível (`render`/`video`), nome da GPU **Radeon** e `gcnArchName` (`gfx*`). **Instinct isolada não qualifica Radeon.** |
| Bibliotecas de sistema exigidas após relocação | `PENDING_PHYSICAL_HOST` | `ldd` nos `.so` do EP e `libtorch_hip.so` no diretório movido, sem `VIRTUAL_ENV`/`PYTHONPATH` global. |
| Compatibilidade de redistribuição e licenças | `PENDING_CONFIRMATION` | Confirmar termos de redistribuição dos wheels `migraphx-libs` / ROCm user-space antes de empacotar em shard Layer-1 público. |
| Caso positivo: tensor HIP + Conv ONNX + 2 páginas relocadas | `PENDING_PHYSICAL_HOST` | Tensor HIP sincronizado (`cuda:0`), Conv2D ONNX no EP AMD com `session.disable_cpu_ep_fallback=1`, e 2 páginas no engine movido para outro diretório. |
| Limite de suporte parcial (HIP-only) | **Regra ativa** | Se apenas Torch HIP funcionar e o EP ONNX AMD falhar, registrar a limitação e manter a distribuição automática bloqueada até decisão explícita sobre suporte parcial. |

---

## 3. Evidências coletadas neste ambiente (Controle CPU — Windows x64)

Ambiente de execução desta auditoria:
- **Sistema:** Windows x64 (`win32`), sem máquina Linux x64 nem GPU AMD ROCm/KFD.
- **Python:** `3.12.10` (`pytest 8.4.2`).
- **Mudança em dependências/matriz publicada:** **Nenhuma.**

### Cobertura executada localmente (`packages/mini-backend/tests/test_amd_runtime_qualification.py`)

1. **Contrato Go/No-Go (`evaluate_amd_qualification`):**
   - Aprova apenas com Linux x64 + Python 3.12 + `/dev/kfd` acessível + GPU **Radeon** com alvo `gfx*` + Torch HIP sincronizado + Conv2D ONNX atribuída ao EP AMD (`MIGraphXExecutionProvider` ou `ROCMExecutionProvider`) + smoke de 2 páginas em engine relocado isolado de venv global + `pip check` limpo.
   - Rejeita hardware Instinct isolado (`non_radeon_hardware_cannot_enable_radeon`).
   - Rejeita caso parcial HIP-only sem EP ONNX AMD (`partial_hip_only_blocks_auto_distribution`).
   - Rejeita vazamento de venv global, ausência de `/dev/kfd`, falta de smoke de 2 páginas ou `pip check` com erro.
2. **Controle negativo sem acesso à GPU AMD:**
   - `core.device.get_device_info()` resolve para `has_gpu=False`, `active_profile="cpu"`, `onnx_provider="CPUExecutionProvider"` e `fallback_reason` estruturado pertencente à allowlist (`ALLOWED_FALLBACK_REASONS`).
   - `core.gpu_probe.run_gpu_probe_worker("amd-rocm")` retorna código de saída diferente de zero com `onnx_ok=False` e `torch_ok=False`, sem falso positivo por execução CPU.
3. **Guarda pré-qualificação de requisitos e matriz publicada:**
   - Confirma que `scripts/release/build-engine-base.mjs` mantém `linux: ["cpu", "intel-openvino", "nvidia-cuda"]` (sem `amd-rocm`).
   - Confirma que `mini_backend_tools.requirements.read_requirements` rejeita URL direta de wheel e `--extra-index-url`.
4. **Testes físicos de integração (`@pytest.mark.integration`):**
   - Executados e **explicitamente ignorados (`SKIPPED`)** neste host Windows x64 com motivo claro via `-rs`. Testes ignorados não habilitam suporte.

---

## 4. Protocolo exato pendente em máquina AMD Radeon Linux x64 descartável

Para destravar os itens 14 e 15 futuramente, executar o ciclo fechado abaixo em um ambiente Linux x64 descartável com GPU **AMD Radeon** e driver `amdgpu`/ROCm instalado (sem usar venv global):

```bash
# 1. Mover o engine Layer-1 descartável (já provisionado com Python 3.12 + MIGraphX + Torch HIP)
#    para um novo diretório e remover a origem para provar relocação real
rm -rf /tmp/koma-amd-engine-moved
mv /tmp/koma-amd-engine-build /tmp/koma-amd-engine-moved
RELOCATED_PY=/tmp/koma-amd-engine-moved/bin/python3.12

# 2. Verificar integridade de dependências dentro do próprio engine relocado (sem venv global)
env -u VIRTUAL_ENV -u PYTHONPATH -u PYTHONHOME \
  "$RELOCATED_PY" -s -B -m pip check

# 3. Executar o pipeline REAL de 2 páginas (detect -> ocr -> segment -> clean) via BatchOrchestrator
#    dentro do engine relocado sobre 2 páginas locais reais (PAGE_1 e PAGE_2).
#    Todos os campos do JSON derivam de `outcome.report` e `outcome.cleaned` — jamais chumbados.
PAGE_1=/tmp/koma-amd-pages/page1.png
PAGE_2=/tmp/koma-amd-pages/page2.png

env -u VIRTUAL_ENV -u PYTHONPATH -u PYTHONHOME \
  MINI_BACKEND_ACCELERATION_PROFILE=amd-rocm \
  KOMA_AMD_PAGE_1="$PAGE_1" \
  KOMA_AMD_PAGE_2="$PAGE_2" \
  "$RELOCATED_PY" -s -B -c '
import asyncio, hashlib, json, os, pathlib, sys
sys.path.insert(0, "packages/mini-backend")
import torch
from core.config import clamp_llm_request_settings, get_config
from core.device import get_device_info
from pipelines.batch.orchestrator import BatchImageTask, BatchOrchestrator, BatchRunConfig, GpuFlags
from pipelines.batch.stages import CleanSettings
from schemas.pipeline_batch import BatchStageConfig

page_paths = [pathlib.Path(os.environ["KOMA_AMD_PAGE_1"]).resolve(), pathlib.Path(os.environ["KOMA_AMD_PAGE_2"]).resolve()]
tasks = [BatchImageTask(index=i, filename=p.name, image_path=p) for i, p in enumerate(page_paths)]
cfg = get_config()
device_info = get_device_info()
run_config = BatchRunConfig(
    stages=BatchStageConfig(detect=True, ocr=True, translation=False, segment=True, clean=True),
    source_language="ja",
    target_language="en",
    llm_settings=clamp_llm_request_settings(None),
    extra_context="",
    custom_llm=None,
    default_detection_model=cfg.default_detection_model,
    concurrency=1,
    bypass_cache_stages=frozenset({"detect", "ocr", "segment", "clean"}),
    clean=CleanSettings(),
    gpu=GpuFlags(detect=True, ocr=True, segment=True, clean=True),
    batch_id="amd-linux-qual-smoke",
    requested_concurrency=1,
)

outcome = asyncio.run(BatchOrchestrator(run_config, asyncio.Event()).run(tasks))
report = outcome.report.model_dump(mode="json")
props = torch.cuda.get_device_properties(0) if torch.cuda.is_available() else None
gfx_target = str(getattr(props, "gcnArchName", "") or "")
device_name = str(getattr(props, "name", "") or device_info.name)
torch_device = f"cuda:{device_info.ordinal}" if device_info.ordinal is not None else "cpu"

pages = []
for item, page_path in zip(report["results"], page_paths, strict=True):
    timings = item.get("stage_timings") or {}
    errors_by_stage = {err["stage"] for err in (item.get("errors") or [])}
    skipped = set(item.get("completed_without_work") or [])
    cleaned_blob = outcome.cleaned.get(item["index"])
    stages_summary = {}
    stage_amd_eps = []
    for stage_name in ("detect", "ocr", "segment", "clean"):
        stage_payload = item.get(stage_name)
        active_providers = list(stage_payload.get("active_providers") or []) if isinstance(stage_payload, dict) else []
        provider_status = str(stage_payload.get("provider_status") or "") if isinstance(stage_payload, dict) else ""
        if stage_name in errors_by_stage or stage_payload is None:
            stage_status = "failed"
        elif stage_name in skipped:
            stage_status = "skipped"
        else:
            stage_status = "ok"
        stage_amd_ep = next(
            (ep for ep in active_providers if ep in ("MIGraphXExecutionProvider", "ROCMExecutionProvider")),
            "",
        )
        is_cpu_fallback = provider_status.lower() in ("fallback_to_cpu", "cpu_fallback") or active_providers == ["CPUExecutionProvider"]
        if is_cpu_fallback:
            stage_device = "cpu"
        elif stage_amd_ep:
            stage_device = stage_amd_ep
        else:
            stage_device = active_providers[0] if active_providers else "unknown"
        stage_amd_eps.append(stage_amd_ep if not is_cpu_fallback else "")
        stages_summary[stage_name] = {
            "status": stage_status,
            "active_providers": active_providers,
            "provider_status": provider_status,
            "device": stage_device,
            "elapsed_seconds": float(timings.get(stage_name, 0.0)),
        }
    page_amd_ep = stage_amd_eps[0] if stage_amd_eps and all(stage_amd_eps) else "CPUExecutionProvider"
    pages.append({
        "page_index": item["index"] + 1,
        "status": "ok" if item["status"] == "success" and not item.get("errors") else item["status"],
        "input_file": page_path.name,
        "input_sha256": hashlib.sha256(page_path.read_bytes()).hexdigest(),
        "cleaned_output_bytes": len(cleaned_blob) if isinstance(cleaned_blob, (bytes, bytearray)) else 0,
        "errors": item.get("errors") or [],
        "completed_without_work": item.get("completed_without_work") or [],
        "device_name": device_name,
        "amd_onnx_ep": page_amd_ep,
        "torch_device": torch_device,
        "stages": stages_summary,
    })

summary = {
    "pipeline_source": "batch_orchestrator",
    "batch_id": report["batch_id"],
    "pages_completed": sum(1 for p in pages if p["status"] == "ok"),
    "relocated_dir": str(pathlib.Path("/tmp/koma-amd-engine-moved").resolve()),
    "global_venv_used": False,
    "gpu_family": "radeon" if "radeon" in device_name.lower() or "rx " in device_name.lower() else "unknown",
    "gfx_target": gfx_target,
    "pages": pages,
}
pathlib.Path("/tmp/koma-amd-two-page-smoke.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
'

# 4. Rodar o harness de qualificação UMA vez usando o próprio Python do engine relocado
env -u VIRTUAL_ENV -u PYTHONPATH -u PYTHONHOME \
  KOMA_AMD_QUALIFICATION=1 \
  KOMA_AMD_RELOCATED_ENGINE_DIR=/tmp/koma-amd-engine-moved \
  KOMA_AMD_TWO_PAGE_EVIDENCE_JSON=/tmp/koma-amd-two-page-smoke.json \
  "$RELOCATED_PY" -s -B -m pytest packages/mini-backend/tests/test_amd_runtime_qualification.py -q -rs

# 5. Controle negativo (ambiente CPU limpo ou sem acesso a /dev/kfd — confirma fallback explicado para CPU)
python3.12 -m pytest packages/mini-backend/tests/test_amd_runtime_qualification.py -q -rs
```

Repetir os passos 1–4 em um segundo ambiente limpo e registrar neste documento: distribuição/kernel/glibc, modelo Radeon + alvo `gfx`, versões e hashes SHA-256 públicos dos wheels, modelo de carregamento do EP (monolítico vs. plugin), saída do `ldd` pós-relocação, confirmação de redistribuição e resultado de `pip check` + 2 páginas reais do pipeline. Só então reavaliar Go para o item 14.
