from __future__ import annotations

import os
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


os.environ["MINI_BACKEND_WARMUP_DETECTOR"] = "1"

MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from _import_guard import optional_import_error
from core.gpu_probe import GpuProbeResult


_OK_PROBE = GpuProbeResult(
    ok=True, reason_code=None, detail="stub", exit_code=0, compute_capability=None
)


IMPORT_ERROR: Exception | None = None
try:
    import app as mini_app
except Exception as exc:  # pragma: no cover
    IMPORT_ERROR = optional_import_error(exc)


@unittest.skipIf(IMPORT_ERROR is not None, f"optional runtime dependencies missing: {IMPORT_ERROR}")
class RuntimeWarmupFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def test_warmup_falls_back_to_cpu_when_gpu_runtime_fails(self) -> None:
        detector_gpu = AsyncMock()
        detector_gpu.detect.side_effect = RuntimeError("gpu runtime failed")
        detector_cpu = AsyncMock()
        detector_cpu.detect.return_value = []

        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                "MINI_BACKEND_WARMUP_DETECTOR": "1",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                patch.object(
                    mini_app,
                    "get_device_info",
                    side_effect=[
                        SimpleNamespace(has_gpu=True),
                        SimpleNamespace(has_gpu=False),
                    ],
                ),
                patch.object(mini_app, "get_detector", side_effect=[detector_gpu, detector_cpu]),
                patch.object(mini_app, "probe_gpu_runtime", return_value=_OK_PROBE),
                patch.object(mini_app, "reset_device_runtime_cache") as reset_cache,
                patch.object(mini_app, "clear_detector_cache") as clear_cache,
                self.assertLogs("mini-backend", level="WARNING") as captured,
            ):
                await mini_app.warmup_text_detection_model()

            self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "cpu")
            self.assertEqual(
                os.environ["KOMA_RUNTIME_FALLBACK_REASON"], "runtime_warmup_fallback_to_cpu"
            )
            detector_gpu.detect.assert_awaited_once()
            detector_cpu.detect.assert_awaited_once()
            reset_cache.assert_called_once()
            clear_cache.assert_called_once()
            # The desktop shell raises its CPU-fallback banner by matching this
            # marker in the sidecar's stderr; the Rust side pins the other half
            # of the contract in sidecar_fallback_markers_match_backend_log_strings.
            self.assertTrue(
                any("runtime.falling_back_to_cpu" in line for line in captured.output),
                "the downgrade marker the desktop shell watches for was not logged",
            )

    async def test_warmup_keeps_the_profile_when_the_model_is_not_installed(self) -> None:
        # A missing model fails the smoke test on every profile, so the old
        # behavior (fall back to CPU) misreported the runtime: the panel showed
        # "cpu" while the CUDA runtime was loaded, and detection would raise
        # the same not-installed error on CPU too.
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda-legacy",
                "MINI_BACKEND_WARMUP_DETECTOR": "1",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                patch.object(
                    mini_app,
                    "_run_detector_smoke_test",
                    side_effect=mini_app.DetectionModelNotInstalledError("font_rtdetr_v2"),
                ),
                patch.object(mini_app, "probe_gpu_runtime", return_value=_OK_PROBE),
                patch.object(mini_app, "_switch_to_cpu_profile") as switch_to_cpu,
            ):
                await mini_app.warmup_text_detection_model()

            self.assertEqual(
                os.environ["MINI_BACKEND_ACCELERATION_PROFILE"],
                "nvidia-cuda-legacy",
                "a missing model must not downgrade the acceleration profile",
            )
            switch_to_cpu.assert_not_called()

    async def test_warmup_keeps_the_profile_when_the_model_is_corrupted(self) -> None:
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda-legacy",
                "MINI_BACKEND_WARMUP_DETECTOR": "1",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                patch.object(
                    mini_app,
                    "_run_detector_smoke_test",
                    side_effect=mini_app.DetectionModelCorruptedError(
                        "font_rtdetr_v2", Path("models/font_rtdetr_v2"), "bad zip"
                    ),
                ),
                patch.object(mini_app, "probe_gpu_runtime", return_value=_OK_PROBE),
                patch.object(mini_app, "_switch_to_cpu_profile") as switch_to_cpu,
            ):
                await mini_app.warmup_text_detection_model()

            self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "nvidia-cuda-legacy")
            switch_to_cpu.assert_not_called()


    async def test_probe_failure_downgrades_before_warmup(self) -> None:
        failed_probe = GpuProbeResult(
            ok=False,
            reason_code="cuda_arch_unsupported_to_cpu",
            detail="sm_120 unsupported",
            exit_code=42,
            compute_capability="12.0",
        )
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                "KOMA_RUNTIME_FALLBACK_REASON": "",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                patch.object(mini_app, "probe_gpu_runtime", return_value=failed_probe),
                patch.object(mini_app, "reset_device_runtime_cache"),
                patch.object(mini_app, "clear_detector_cache"),
                patch.object(mini_app, "_run_detector_smoke_test") as smoke_test,
            ):
                profile = mini_app._ensure_profile_runtime("nvidia-cuda")

            self.assertEqual(profile, "cpu")
            self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "cpu")
            self.assertEqual(
                os.environ["KOMA_RUNTIME_FALLBACK_REASON"], "cuda_arch_unsupported_to_cpu"
            )
            smoke_test.assert_not_called()

    async def test_standalone_auto_or_unset_profile_reconciles_before_probe(self) -> None:
        import core.device as device

        for raw_profile in (None, "auto"):
            with self.subTest(raw_profile=raw_profile):
                env_patch = {"MINI_BACKEND_WARMUP_DETECTOR": "0"}
                if raw_profile is not None:
                    env_patch["MINI_BACKEND_ACCELERATION_PROFILE"] = raw_profile
                with patch.dict(os.environ, env_patch, clear=False):
                    if raw_profile is None:
                        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
                    os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
                    device.reset_device_runtime_cache()
                    with (
                        patch.object(
                            mini_app,
                            "get_device_info",
                            return_value=SimpleNamespace(acceleration_profile="nvidia-cuda"),
                        ),
                        patch.object(
                            mini_app, "_ensure_profile_runtime", return_value="nvidia-cuda"
                        ) as ensure_mock,
                    ):
                        await mini_app.warmup_text_detection_model()

                ensure_mock.assert_called_once_with("nvidia-cuda")

    async def test_gpu_probe_runs_even_when_warmup_detector_is_disabled(self) -> None:
        failed_probe = GpuProbeResult(
            ok=False,
            reason_code="gpu_runtime_probe_failed_to_cpu",
            detail="Conv2D fell back to CPU",
            exit_code=1,
            compute_capability=None,
            profile="nvidia-cuda",
        )
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                "MINI_BACKEND_WARMUP_DETECTOR": "0",
                "MINI_BACKEND_GPU_PROBE": "1",
                "KOMA_RUNTIME_FALLBACK_REASON": "",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                patch.object(mini_app, "probe_gpu_runtime", return_value=failed_probe) as probe_mock,
                patch.object(mini_app, "reset_device_runtime_cache") as reset_cache,
                patch.object(mini_app, "clear_detector_cache") as clear_cache,
                patch.object(mini_app, "_run_detector_smoke_test") as smoke_test,
            ):
                await mini_app.warmup_text_detection_model()

            probe_mock.assert_called_once_with("nvidia-cuda")
            smoke_test.assert_not_called()
            reset_cache.assert_called_once()
            clear_cache.assert_called_once()
            self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "cpu")
            self.assertEqual(
                os.environ["KOMA_RUNTIME_FALLBACK_REASON"], "gpu_runtime_probe_failed_to_cpu"
            )

    async def test_apple_mps_runs_gpu_probe_without_dll_check(self) -> None:
        failed_probe = GpuProbeResult(
            ok=False,
            reason_code="gpu_runtime_probe_failed_to_cpu",
            detail="MPS and CoreML failed",
            exit_code=1,
            compute_capability=None,
            profile="apple-mps",
        )
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "apple-mps",
                "MINI_BACKEND_GPU_PROBE": "1",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls") as dll_verify,
                patch.object(mini_app, "probe_gpu_runtime", return_value=failed_probe) as probe_mock,
                patch.object(mini_app, "reset_device_runtime_cache"),
                patch.object(mini_app, "clear_detector_cache"),
            ):
                profile = mini_app._ensure_profile_runtime("apple-mps")

            dll_verify.assert_not_called()
            probe_mock.assert_called_once_with("apple-mps")
            self.assertEqual(profile, "cpu")
            self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "cpu")

    async def test_partial_probe_keeps_working_path_and_uses_cpu_for_failed_path(self) -> None:
        import core.device as device

        torch_only_probe = GpuProbeResult(
            ok=True,
            reason_code="gpu_probe_onnx_failed_to_cpu",
            detail="CUDAExecutionProvider failed",
            exit_code=0,
            compute_capability=None,
            profile="nvidia-cuda",
            ordinal=0,
            device_identity="GPU-0000",
            onnx_ok=False,
            onnx_status="failed",
            onnx_provider=None,
            torch_ok=True,
            torch_status="verified",
            torch_backend="cuda",
        )
        try:
            with patch.dict(
                os.environ,
                {
                    "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                    "MINI_BACKEND_GPU_PROBE": "1",
                },
                clear=False,
            ):
                with (
                    patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(True, [])),
                    patch.object(mini_app, "probe_gpu_runtime", return_value=torch_only_probe),
                    patch.object(device, "_detect_torch_device", return_value=(True, "RTX 4090", 24.0)),
                    patch.object(
                        device,
                        "_detect_onnx_providers",
                        return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
                    ),
                ):
                    profile = mini_app._ensure_profile_runtime("nvidia-cuda")
                    info = device.get_device_info()
                    providers = device.get_onnx_execution_providers(info)

                self.assertEqual(profile, "nvidia-cuda")
                self.assertTrue(info.has_gpu)
                self.assertTrue(info.torch_gpu_available)
                self.assertFalse(info.onnx_gpu_available)
                self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
                self.assertEqual(providers, ["CPUExecutionProvider"])
        finally:
            device.reset_device_runtime_cache()

    async def test_dll_verify_failure_preserves_reason_and_clears_caches(self) -> None:
        with patch.dict(
            os.environ,
            {
                "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                "KOMA_RUNTIME_FALLBACK_REASON": "",
            },
            clear=False,
        ):
            with (
                patch("core.app_runtime_warmup.verify_profile_dlls", return_value=(False, ["cublas.dll"])),
                patch("core.app_runtime_warmup._repair_profile_dlls", return_value=False),
                patch.object(mini_app, "reset_device_runtime_cache") as reset_cache,
                patch.object(mini_app, "clear_detector_cache") as clear_cache,
            ):
                profile = mini_app._ensure_profile_runtime("nvidia-cuda")

            self.assertEqual(profile, "cpu")
            self.assertEqual(os.environ["KOMA_RUNTIME_FALLBACK_REASON"], "dll_verify_failed_to_cpu")
            reset_cache.assert_called_once()
            clear_cache.assert_called_once()

    async def test_switch_to_cpu_sanitizes_stderr_and_sensitive_paths(self) -> None:
        for unsafe_reason in (
            r"Traceback: C:\Users\secret\koma\onnxruntime_providers_cuda.dll",
            "segfault",
            "secret_token",
        ):
            with self.subTest(unsafe_reason=unsafe_reason):
                with patch.dict(
                    os.environ,
                    {
                        "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                        "KOMA_RUNTIME_FALLBACK_REASON": "",
                    },
                    clear=False,
                ):
                    with (
                        patch.object(mini_app, "reset_device_runtime_cache"),
                        patch.object(mini_app, "clear_detector_cache"),
                    ):
                        mini_app._switch_to_cpu_profile(reason=unsafe_reason)

                    self.assertEqual(os.environ["MINI_BACKEND_ACCELERATION_PROFILE"], "cpu")
                    self.assertEqual(
                        os.environ["KOMA_RUNTIME_FALLBACK_REASON"],
                        "gpu_runtime_fallback_to_cpu",
                    )

    async def test_ready_stays_503_until_probe_completes_when_detector_warmup_disabled(self) -> None:
        import asyncio
        import httpx
        from core.warmup_state import await_startup_warmup, set_startup_warmup_task, set_warmup_state
        from models.execution import reset_inference_workers

        probe_gate = asyncio.Event()
        probe_started = asyncio.Event()

        def slow_ensure_profile(profile: str) -> str:
            probe_started.set()
            import time

            deadline = time.monotonic() + 5.0
            while not probe_gate.is_set() and time.monotonic() < deadline:
                time.sleep(0.01)
            return "cpu"

        set_startup_warmup_task(None)
        set_warmup_state(status="idle", profile=None, elapsed_s=None, error=None)
        try:
            with patch.dict(
                os.environ,
                {
                    "MINI_BACKEND_WARMUP_DETECTOR": "0",
                    "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                },
                clear=False,
            ):
                with (
                    patch.object(mini_app, "_ensure_profile_runtime", side_effect=slow_ensure_profile),
                    patch.object(mini_app, "run_startup_sweep", return_value=None),
                ):
                    async with mini_app.app.router.lifespan_context(mini_app.app):
                        async with httpx.AsyncClient(
                            transport=httpx.ASGITransport(app=mini_app.app),
                            base_url="http://127.0.0.1:8001",
                        ) as client:
                            early_ready = await client.get("/ready")
                            self.assertEqual(early_ready.status_code, 503)
                            self.assertEqual(early_ready.json()["ready"], False)

                            await asyncio.wait_for(probe_started.wait(), timeout=2.0)
                            still_warming = await client.get("/ready")
                            self.assertEqual(still_warming.status_code, 503)

                            probe_gate.set()
                            await await_startup_warmup()

                            ready_res = await client.get("/ready")
                            self.assertEqual(ready_res.status_code, 200)
                            self.assertEqual(ready_res.json()["ready"], True)
                            self.assertEqual(ready_res.json()["warmup"]["status"], "skipped")
        finally:
            reset_inference_workers()
            set_startup_warmup_task(None)
            set_warmup_state(status="idle", profile=None, elapsed_s=None, error=None)


if __name__ == "__main__":
    unittest.main()
