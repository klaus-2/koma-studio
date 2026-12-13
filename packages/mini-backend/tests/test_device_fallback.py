from __future__ import annotations

import unittest
import unittest.mock
from typing import cast

import services.device_fallback as fallback
from core.cancellation import ExecutionCancelledError
from core.device import DeviceInfo
from core.runtime_errors import (
    GpuRuntimeFallbackError,
    is_gpu_runtime_fallback_error,
    is_insufficient_memory_error,
)
from models import onnx_utils
from models.errors import (
    GpuOutOfMemoryError,
    IncompatibleModelError,
    InvalidModelOutputError,
)
from models.execution import InferenceBusyError
from services.device_fallback import (
    CpuFallbackFailedError,
    ExecutionFailedError,
    ONNX_EP_CPU_FALLBACK_REASON,
    run_with_cpu_fallback,
)


class _OOM(RuntimeError):
    ...


class DeviceFallbackTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        gpu = cast(DeviceInfo, type("D", (), {"has_gpu": True, "name": "cuda"})())
        cpu = cast(DeviceInfo, type("D", (), {"has_gpu": False, "name": "cpu"})())
        self._cpu = cpu
        # Patch at the consumer module: the runner resolves these names there.
        for patcher in (
            unittest.mock.patch.object(fallback, "build_cpu_device_info", lambda _d, *, fallback_reason: cpu),
            unittest.mock.patch.object(fallback, "release_gpu_memory", lambda *, force=False: None),
            unittest.mock.patch.object(
                fallback, "is_insufficient_memory_error", lambda e: isinstance(e, _OOM)
            ),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.device = gpu

    async def test_success_keeps_device(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            return f"{device.name}:{has_gpu}"

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")
        self.assertEqual(outcome.result, "cuda:True")
        self.assertFalse(outcome.fell_back_to_cpu)
        self.assertEqual(outcome.fallback_headers(model_key="m"), {})

    async def test_oom_falls_back_to_cpu(self) -> None:
        calls: list[bool] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                raise _OOM("CUDA out of memory")
            return device.name

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")
        self.assertEqual(calls, [True, False])
        self.assertEqual(outcome.result, "cpu")
        self.assertEqual(
            outcome.fallback_headers(model_key="m")["X-Koma-Execution-Fallback"],
            "gpu_oom_to_cpu",
        )

    async def test_cuda_kernel_error_falls_back_to_cpu(self) -> None:
        calls: list[bool] = []
        reasons: list[str | None] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                raise RuntimeError(
                    "CUDA error: no kernel image is available for execution on the device"
                )
            reasons.append(getattr(device, "fallback_reason", None))
            return device.name

        with unittest.mock.patch.object(
            fallback,
            "build_cpu_device_info",
            side_effect=lambda _d, *, fallback_reason: type(
                "D", (), {"has_gpu": False, "name": "cpu", "fallback_reason": fallback_reason}
            )(),
        ):
            outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")

        self.assertEqual(calls, [True, False])
        self.assertEqual(reasons, ["gpu_runtime_error_to_cpu"])
        self.assertTrue(outcome.fell_back_to_cpu)

    async def test_non_oom_raises_execution_failed(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            raise ValueError("bad tensor")

        with self.assertRaises(ExecutionFailedError) as ctx:
            await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")
        self.assertIsInstance(ctx.exception.original, ValueError)

    async def test_cpu_failure_after_oom(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            raise _OOM("oom") if has_gpu else RuntimeError("cpu broke")

        with self.assertRaises(CpuFallbackFailedError) as ctx:
            await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")
        self.assertIsInstance(ctx.exception.gpu_error, _OOM)
        self.assertEqual(str(ctx.exception.cpu_error), "cpu broke")

    async def test_file_not_found_propagates(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            raise FileNotFoundError("weights missing")

        with self.assertRaises(FileNotFoundError):
            await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")

    async def test_cancellation_on_gpu_attempt_propagates_unwrapped(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            raise ExecutionCancelledError("cancelled")

        with self.assertRaises(ExecutionCancelledError):
            await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")

    async def test_cancellation_during_cpu_fallback_propagates_unwrapped(self) -> None:
        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            if has_gpu:
                raise _OOM("CUDA out of memory")
            raise ExecutionCancelledError("cancelled during fallback")

        with self.assertRaises(ExecutionCancelledError) as ctx:
            await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="t")
        self.assertEqual(str(ctx.exception), "cancelled during fallback")

    async def test_silent_onnx_cpu_fallback_does_not_duplicate_or_report_gpu(self) -> None:
        class CpuOnlySession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        calls: list[bool] = []
        oom_releasers: list[str] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            session = onnx_utils.create_session_with_trt_fallback(
                "model.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CpuOnlySession(),
            )
            session.run(None, {})
            return f"{device.name}:{has_gpu}"

        with unittest.mock.patch.object(
            fallback,
            "run_oom_transition_releasers",
            side_effect=lambda: oom_releasers.append("released"),
        ):
            outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")

        self.assertEqual(calls, [True])
        self.assertEqual(oom_releasers, [])
        self.assertTrue(outcome.fell_back_to_cpu)
        self.assertFalse(outcome.device.has_gpu)
        self.assertEqual(outcome.device.name, "cpu")
        self.assertEqual(outcome.fallback_reason, ONNX_EP_CPU_FALLBACK_REASON)
        self.assertIs(outcome.provider_status, onnx_utils.SessionProviderStatus.FALLBACK_TO_CPU)
        self.assertEqual(outcome.active_providers, ("CPUExecutionProvider",))
        self.assertEqual(
            outcome.fallback_headers(model_key="m")["X-Koma-Execution-Fallback"],
            ONNX_EP_CPU_FALLBACK_REASON,
        )

    async def test_silent_onnx_cpu_session_error_does_not_retry_or_release_gpu(self) -> None:
        class CpuOnlySession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                raise _OOM("already running on cpu")

        calls: list[bool] = []
        oom_releasers: list[str] = []

        async def op(_device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            session = onnx_utils.create_session_with_trt_fallback(
                "model.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CpuOnlySession(),
            )
            session.run(None, {})
            return "unreachable"

        with unittest.mock.patch.object(
            fallback,
            "run_oom_transition_releasers",
            side_effect=lambda: oom_releasers.append("released"),
        ):
            with self.assertRaises(ExecutionFailedError) as ctx:
                await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")

        self.assertIsInstance(ctx.exception.original, _OOM)
        self.assertEqual(calls, [True])
        self.assertEqual(oom_releasers, [])

    async def test_trt_to_cuda_degradation_stays_gpu_without_cpu_fallback(self) -> None:
        class CudaSession:
            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        calls: list[bool] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            session = onnx_utils.create_session_with_trt_fallback(
                "model.onnx",
                ["TensorrtExecutionProvider", "CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: CudaSession(),
            )
            session.run(None, {})
            return f"{device.name}:{has_gpu}"

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")

        self.assertEqual(calls, [True])
        self.assertFalse(outcome.fell_back_to_cpu)
        self.assertIs(outcome.device, self.device)
        self.assertIsNone(outcome.fallback_reason)
        self.assertIs(outcome.provider_status, onnx_utils.SessionProviderStatus.DEGRADED_GPU)
        self.assertEqual(
            outcome.active_providers, ("CUDAExecutionProvider", "CPUExecutionProvider")
        )
        self.assertEqual(outcome.unavailable_providers, ("TensorrtExecutionProvider",))
        self.assertEqual(outcome.fallback_headers(model_key="m"), {})

    async def test_typed_gpu_runtime_error_falls_back_once_and_sets_reason_header(self) -> None:
        calls: list[bool] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                raise GpuRuntimeFallbackError("EP execution failed", code="ONNX_EP_FAIL")
            return device.name

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="ocr")

        self.assertEqual(calls, [True, False])
        self.assertTrue(outcome.fell_back_to_cpu)
        self.assertEqual(outcome.fallback_reason, "gpu_runtime_error_to_cpu")
        self.assertEqual(
            outcome.fallback_headers(model_key="m")["X-Koma-Execution-Fallback"],
            "gpu_runtime_error_to_cpu",
        )

    async def test_generic_model_errors_do_not_trigger_gpu_fallback(self) -> None:
        oom_releasers: list[str] = []
        for err in (
            IncompatibleModelError("Inputs must be float32 NCHW tensors"),
            InvalidModelOutputError("Model output contains NaN or infinity"),
            RuntimeError("unexpected tensor rank for model output"),
        ):
            self.assertFalse(is_insufficient_memory_error(err))
            self.assertFalse(is_gpu_runtime_fallback_error(err))
            calls: list[bool] = []

            async def op(_device: DeviceInfo, has_gpu: bool, exc: Exception = err) -> str:
                calls.append(has_gpu)
                raise exc

            with unittest.mock.patch.object(
                fallback,
                "run_oom_transition_releasers",
                side_effect=lambda: oom_releasers.append("released"),
            ):
                with self.assertRaises(ExecutionFailedError) as ctx:
                    await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="clean")
            self.assertIs(ctx.exception.original, err)
            self.assertEqual(calls, [True])
        self.assertEqual(oom_releasers, [])

    async def test_typed_oom_and_ep_fail_classification(self) -> None:
        import onnxruntime.capi.onnxruntime_pybind11_state as ort_state

        self.assertTrue(is_insufficient_memory_error(GpuOutOfMemoryError("alloc failed")))
        ep_fail = ort_state.EPFail("provider crashed")
        self.assertTrue(is_gpu_runtime_fallback_error(ep_fail))
        wrapped = RuntimeError("inference failed")
        wrapped.__cause__ = ep_fail
        self.assertTrue(is_gpu_runtime_fallback_error(wrapped))

    async def test_busy_cancel_and_missing_file_never_release_caches_or_retry(self) -> None:
        for exc_type, exc in (
            (InferenceBusyError, InferenceBusyError("pool saturated")),
            (ExecutionCancelledError, ExecutionCancelledError("user cancelled")),
            (FileNotFoundError, FileNotFoundError("weights missing")),
        ):
            calls: list[bool] = []
            releasers: list[str] = []
            gpu_releases: list[bool] = []

            async def op(_device: DeviceInfo, has_gpu: bool, error: Exception = exc) -> str:
                calls.append(has_gpu)
                raise error

            with (
                unittest.mock.patch.object(
                    fallback,
                    "run_oom_transition_releasers",
                    side_effect=lambda: releasers.append("oom"),
                ),
                unittest.mock.patch.object(
                    fallback,
                    "release_gpu_memory",
                    side_effect=lambda *, force=False: gpu_releases.append(force),
                ),
            ):
                with self.assertRaises(exc_type):
                    await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")

            self.assertEqual(calls, [True])
            self.assertEqual(releasers, [])
            self.assertEqual(gpu_releases, [])

    async def test_reused_cpu_only_session_memory_error_stops_after_one_attempt(self) -> None:
        """P0-3: A cached CPU-only session raising MemoryError inside run() must not
        retry on CPU or release GPU caches, preserving the original MemoryError."""

        class ReusedCpuSession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                raise MemoryError("RAM exhausted on CPU")

        # Created BEFORE run_with_cpu_fallback (simulates cached detector/OCR/segment/clean)
        reused = onnx_utils.create_session_with_trt_fallback(
            "cached_det.onnx",
            ["CUDAExecutionProvider", "CPUExecutionProvider"],
            session_factory=lambda *_args, **_kwargs: ReusedCpuSession(),
        )
        calls: list[bool] = []
        releasers: list[str] = []

        async def op(_device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            reused.run(None, {})
            return "unreachable"

        with (
            unittest.mock.patch.object(
                fallback, "is_insufficient_memory_error", is_insufficient_memory_error
            ),
            unittest.mock.patch.object(
                fallback,
                "run_oom_transition_releasers",
                side_effect=lambda: releasers.append("oom"),
            ),
        ):
            with self.assertRaises(ExecutionFailedError) as ctx:
                await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")

        self.assertIsInstance(ctx.exception.original, MemoryError)
        self.assertEqual(calls, [True])
        self.assertEqual(releasers, [])

    async def test_unexecuted_cpu_session_does_not_suppress_real_gpu_retry(self) -> None:
        """P0-4: A CPU session created but never run must not block CPU retry of a real GPU OOM."""

        class UnusedCpuSession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        class FailingCudaSession:
            def get_providers(self) -> list[str]:
                return ["CUDAExecutionProvider", "CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                raise _OOM("CUDA out of memory")

        calls: list[bool] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                # Created, NEVER executed:
                onnx_utils.create_session_with_trt_fallback(
                    "unused.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_args, **_kwargs: UnusedCpuSession(),
                )
                gpu_session = onnx_utils.create_session_with_trt_fallback(
                    "gpu.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_args, **_kwargs: FailingCudaSession(),
                )
                gpu_session.run(None, {})
            return device.name

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="detect")
        self.assertEqual(calls, [True, False])
        self.assertTrue(outcome.fell_back_to_cpu)
        self.assertEqual(outcome.fallback_reason, "gpu_oom_to_cpu")

    async def test_mixed_stage_failure_follows_the_backend_that_raised(self) -> None:
        """P0-4: When both CPU and CUDA sessions execute in one stage, a failure from the
        CUDA session retries on CPU, while a failure from the CPU session stops in 1 attempt."""

        class OkSession:
            def __init__(self, providers: list[str]) -> None:
                self._providers = providers

            def get_providers(self) -> list[str]:
                return list(self._providers)

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        class FailingSession(OkSession):
            def run(self, _outputs: object, _inputs: object) -> list[object]:
                raise _OOM("oom during run")

        # 1) CPU session runs ok, then CUDA session fails -> MUST retry on CPU
        gpu_fail_calls: list[bool] = []

        async def op_gpu_fails(device: DeviceInfo, has_gpu: bool) -> str:
            gpu_fail_calls.append(has_gpu)
            if has_gpu:
                cpu_s = onnx_utils.create_session_with_trt_fallback(
                    "a.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: OkSession(["CPUExecutionProvider"]),
                )
                cuda_s = onnx_utils.create_session_with_trt_fallback(
                    "b.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: FailingSession(
                        ["CUDAExecutionProvider", "CPUExecutionProvider"]
                    ),
                )
                cpu_s.run(None, {})
                cuda_s.run(None, {})
            return device.name

        outcome = await run_with_cpu_fallback(
            op_gpu_fails, device=self.device, use_gpu=True, stage="ocr"
        )
        self.assertEqual(gpu_fail_calls, [True, False])
        self.assertTrue(outcome.fell_back_to_cpu)

        # 2) CUDA session runs ok, then CPU session fails -> MUST NOT retry
        cpu_fail_calls: list[bool] = []

        async def op_cpu_fails(_device: DeviceInfo, has_gpu: bool) -> str:
            cpu_fail_calls.append(has_gpu)
            cuda_s = onnx_utils.create_session_with_trt_fallback(
                "a.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_a, **_k: OkSession(
                    ["CUDAExecutionProvider", "CPUExecutionProvider"]
                ),
            )
            cpu_s = onnx_utils.create_session_with_trt_fallback(
                "b.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_a, **_k: FailingSession(["CPUExecutionProvider"]),
            )
            cuda_s.run(None, {})
            cpu_s.run(None, {})
            return "unreachable"

        with self.assertRaises(ExecutionFailedError) as ctx:
            await run_with_cpu_fallback(
                op_cpu_fails, device=self.device, use_gpu=True, stage="ocr"
            )
        self.assertIsInstance(ctx.exception.original, _OOM)
        self.assertEqual(cpu_fail_calls, [True])

    async def test_explicit_cpu_request_reports_cpu_device_without_fallback_warning(self) -> None:
        """P1-2: use_gpu=False with an explicit CPU session must publish CPU device,
        matched status, and no fallback warning."""

        class ExplicitCpuSession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        seen_devices: list[tuple[str, bool]] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            seen_devices.append((device.name, device.has_gpu))
            session = onnx_utils.create_session_with_trt_fallback(
                "cpu_only.onnx",
                ["CPUExecutionProvider"],
                session_factory=lambda *_args, **_kwargs: ExplicitCpuSession(),
            )
            session.run(None, {})
            return f"{device.name}:{has_gpu}"

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=False, stage="detect")

        self.assertEqual(seen_devices, [("cpu", False)])
        self.assertEqual(outcome.device.name, "cpu")
        self.assertFalse(outcome.device.has_gpu)
        self.assertFalse(outcome.fell_back_to_cpu)
        self.assertIsNone(outcome.fallback_reason)
        self.assertIs(outcome.provider_status, onnx_utils.SessionProviderStatus.MATCHED)
        self.assertEqual(outcome.active_providers, ("CPUExecutionProvider",))
        self.assertEqual(outcome.fallback_headers(model_key="m"), {})

    async def test_special_signals_on_cpu_retry_propagate_unwrapped_with_gpu_context(self) -> None:
        """P1-3: InferenceBusyError and FileNotFoundError on the 2nd (CPU) attempt
        must propagate unwrapped, preserve gpu_error as __context__, and never run a 3rd time."""
        for exc_type, retry_exc in (
            (InferenceBusyError, InferenceBusyError("pool busy on cpu retry")),
            (FileNotFoundError, FileNotFoundError("cpu weights missing")),
        ):
            calls: list[bool] = []
            gpu_oom = _OOM("CUDA out of memory")

            async def op(
                _device: DeviceInfo,
                has_gpu: bool,
                err: Exception = retry_exc,
                first_err: Exception = gpu_oom,
            ) -> str:
                calls.append(has_gpu)
                if has_gpu:
                    raise first_err
                raise err

            with self.assertRaises(exc_type) as ctx:
                await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="ocr")

            self.assertIs(ctx.exception, retry_exc)
            self.assertIs(ctx.exception.__context__, gpu_oom)
            self.assertEqual(calls, [True, False])

    async def test_typed_gpu_device_error_precedes_memory_text_and_respects_suppress_context(
        self,
    ) -> None:
        """P1-4: Typed GPU_DEVICE_ERROR containing 'not enough memory' must classify as
        runtime error (not OOM); InvalidModelOutputError raised 'from None' after a GPU
        error must not trigger retry."""
        typed_err = GpuRuntimeFallbackError(
            "CUDA driver error: not enough memory for kernel launch",
            code="GPU_DEVICE_ERROR",
        )
        self.assertFalse(is_insufficient_memory_error(typed_err))
        self.assertTrue(is_gpu_runtime_fallback_error(typed_err))

        calls: list[bool] = []

        async def op_typed(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                raise typed_err
            return device.name

        with unittest.mock.patch.object(
            fallback, "is_insufficient_memory_error", is_insufficient_memory_error
        ):
            outcome = await run_with_cpu_fallback(
                op_typed, device=self.device, use_gpu=True, stage="ocr"
            )
        self.assertEqual(calls, [True, False])
        self.assertEqual(outcome.fallback_reason, "gpu_runtime_error_to_cpu")

        suppressed_calls: list[bool] = []

        async def op_suppressed(_device: DeviceInfo, has_gpu: bool) -> str:
            suppressed_calls.append(has_gpu)
            try:
                raise GpuOutOfMemoryError("handled GPU OOM")
            except GpuOutOfMemoryError:
                raise InvalidModelOutputError("bad output shape") from None

        with unittest.mock.patch.object(
            fallback, "is_insufficient_memory_error", is_insufficient_memory_error
        ):
            with self.assertRaises(ExecutionFailedError) as ctx:
                await run_with_cpu_fallback(
                    op_suppressed, device=self.device, use_gpu=True, stage="clean"
                )
        self.assertIsInstance(ctx.exception.original, InvalidModelOutputError)
        self.assertEqual(suppressed_calls, [True])

    async def test_causal_retry_follows_propagated_exception_across_handled_secondary_failures(
        self,
    ) -> None:
        """P0-1: Retry decision must follow the causal chain of the escaping exception,
        not failed_reports[-1], respecting __suppress_context__."""

        class RaisingSession:
            def __init__(self, providers: list[str], exc: Exception) -> None:
                self._providers = providers
                self._exc = exc

            def get_providers(self) -> list[str]:
                return list(self._providers)

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                raise self._exc

        # 1) CUDA fails -> caught -> secondary CPU fails (swallowed) -> original CUDA error re-raised
        # MUST retry on CPU.
        cuda_primary_calls: list[bool] = []
        cuda_err = _OOM("cuda oom primary")
        cpu_secondary_err = _OOM("secondary cpu fail")

        async def op_cuda_then_swallowed_cpu(device: DeviceInfo, has_gpu: bool) -> str:
            cuda_primary_calls.append(has_gpu)
            if has_gpu:
                cuda_s = onnx_utils.create_session_with_trt_fallback(
                    "cuda.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: RaisingSession(
                        ["CUDAExecutionProvider", "CPUExecutionProvider"], cuda_err
                    ),
                )
                cpu_s = onnx_utils.create_session_with_trt_fallback(
                    "cpu.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: RaisingSession(
                        ["CPUExecutionProvider"], cpu_secondary_err
                    ),
                )
                try:
                    cuda_s.run(None, {})
                except _OOM as primary:
                    try:
                        cpu_s.run(None, {})
                    except _OOM:
                        pass
                    raise primary
            return device.name

        outcome = await run_with_cpu_fallback(
            op_cuda_then_swallowed_cpu, device=self.device, use_gpu=True, stage="detect"
        )
        self.assertEqual(cuda_primary_calls, [True, False])
        self.assertTrue(outcome.fell_back_to_cpu)

        # 2) CPU fails -> caught -> secondary CUDA fails (swallowed) -> original CPU error re-raised
        # MUST NOT retry or release caches.
        cpu_primary_calls: list[bool] = []
        releasers: list[str] = []
        cpu_err = _OOM("cpu oom primary")
        cuda_secondary_err = _OOM("secondary cuda fail")

        async def op_cpu_then_swallowed_cuda(_device: DeviceInfo, has_gpu: bool) -> str:
            cpu_primary_calls.append(has_gpu)
            cpu_s = onnx_utils.create_session_with_trt_fallback(
                "cpu.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_a, **_k: RaisingSession(
                    ["CPUExecutionProvider"], cpu_err
                ),
            )
            cuda_s = onnx_utils.create_session_with_trt_fallback(
                "cuda.onnx",
                ["CUDAExecutionProvider", "CPUExecutionProvider"],
                session_factory=lambda *_a, **_k: RaisingSession(
                    ["CUDAExecutionProvider", "CPUExecutionProvider"], cuda_secondary_err
                ),
            )
            try:
                cpu_s.run(None, {})
            except _OOM as primary:
                try:
                    cuda_s.run(None, {})
                except _OOM:
                    pass
                raise primary
            return "unreachable"

        with unittest.mock.patch.object(
            fallback,
            "run_oom_transition_releasers",
            side_effect=lambda: releasers.append("oom"),
        ):
            with self.assertRaises(ExecutionFailedError) as ctx:
                await run_with_cpu_fallback(
                    op_cpu_then_swallowed_cuda, device=self.device, use_gpu=True, stage="detect"
                )
        self.assertIs(ctx.exception.original, cpu_err)
        self.assertEqual(cpu_primary_calls, [True])
        self.assertEqual(releasers, [])

        # 3) CPU fails -> caught -> replaced with 'from None' GPU OOM -> respects __suppress_context__
        suppressed_calls: list[bool] = []

        async def op_cpu_suppressed_then_gpu_oom(device: DeviceInfo, has_gpu: bool) -> str:
            suppressed_calls.append(has_gpu)
            if has_gpu:
                cpu_s = onnx_utils.create_session_with_trt_fallback(
                    "cpu.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: RaisingSession(
                        ["CPUExecutionProvider"], _OOM("cpu fail")
                    ),
                )
                try:
                    cpu_s.run(None, {})
                except _OOM:
                    raise _OOM("unrelated gpu oom") from None
            return device.name

        outcome_sup = await run_with_cpu_fallback(
            op_cpu_suppressed_then_gpu_oom, device=self.device, use_gpu=True, stage="ocr"
        )
        self.assertEqual(suppressed_calls, [True, False])
        self.assertTrue(outcome_sup.fell_back_to_cpu)

    async def test_cpu_only_device_with_use_gpu_true_runs_once_without_gpu_oom_retry(
        self,
    ) -> None:
        """P0-3: When global device has_gpu=False, passing use_gpu=True must clamp to CPU
        before the 1st call and never retry or release caches on RAM MemoryError."""
        calls: list[bool] = []
        releasers: list[str] = []

        async def op(_device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            raise MemoryError("host RAM exhausted")

        with (
            unittest.mock.patch.object(
                fallback, "is_insufficient_memory_error", is_insufficient_memory_error
            ),
            unittest.mock.patch.object(
                fallback,
                "run_oom_transition_releasers",
                side_effect=lambda: releasers.append("oom"),
            ),
        ):
            with self.assertRaises(ExecutionFailedError) as ctx:
                await run_with_cpu_fallback(op, device=self._cpu, use_gpu=True, stage="detect")

        self.assertIsInstance(ctx.exception.original, MemoryError)
        self.assertEqual(calls, [False])
        self.assertEqual(releasers, [])

    async def test_successful_cpu_onnx_session_does_not_suppress_independent_gpu_retry(
        self,
    ) -> None:
        """R4-1: A successful CPU-only ONNX execution must not suppress CPU retry for an
        independent GPU failure that escapes the operation."""

        class CpuFallbackSession:
            def get_providers(self) -> list[str]:
                return ["CPUExecutionProvider"]

            def run(self, _outputs: object, _inputs: object) -> list[object]:
                return ["ok"]

        calls: list[bool] = []

        async def op(device: DeviceInfo, has_gpu: bool) -> str:
            calls.append(has_gpu)
            if has_gpu:
                cpu_session = onnx_utils.create_session_with_trt_fallback(
                    "helper.onnx",
                    ["CUDAExecutionProvider", "CPUExecutionProvider"],
                    session_factory=lambda *_a, **_k: CpuFallbackSession(),
                )
                cpu_session.run(None, {})
                raise _OOM("independent torch CUDA OOM")
            return device.name

        outcome = await run_with_cpu_fallback(op, device=self.device, use_gpu=True, stage="ocr")
        self.assertEqual(calls, [True, False])
        self.assertTrue(outcome.fell_back_to_cpu)
        self.assertEqual(outcome.fallback_reason, "gpu_oom_to_cpu")


if __name__ == "__main__":
    unittest.main()
