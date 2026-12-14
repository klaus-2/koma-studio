from __future__ import annotations

import ctypes
import os
from pathlib import Path
import tempfile
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch


MINI_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(MINI_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(MINI_BACKEND_DIR))

from core import device as device_module


class DeviceInfoTests(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
        os.environ.pop("KOMA_RUNTIME_FALLBACK_REASON", None)
        device_module.reset_device_runtime_cache()
        self.addCleanup(device_module.reset_device_runtime_cache)

    @patch("platform.machine", return_value="x86_64")
    @patch("platform.system", return_value="Linux")
    @patch.object(
        device_module, "_detect_torch_device", return_value=(False, "CPU", None)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CPUExecutionProvider",), False),
    )
    def test_broken_onnx_cuda_runtime_falls_back_to_cpu(self, *_mocks: object) -> None:
        info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.available_onnx_providers, ("CPUExecutionProvider",))
        self.assertEqual(info.acceleration_profile, "cpu")
        self.assertIsNone(info.fallback_reason)
        self.assertIn("ocr", info.supported_model_families)
        self.assertEqual(
            device_module.get_onnx_execution_providers(info), ["CPUExecutionProvider"]
        )

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "RTX Test", 8.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CPUExecutionProvider",), False),
    )
    def test_torch_gpu_does_not_force_broken_onnx_cuda_provider(
        self, *_mocks: object
    ) -> None:
        info = device_module.get_device_info()

        self.assertTrue(info.has_gpu)
        self.assertEqual(info.name, "RTX Test")
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.acceleration_profile, "nvidia-cuda")
        self.assertEqual(info.fallback_reason, "onnx_cuda_provider_unavailable")
        self.assertEqual(
            device_module.get_onnx_execution_providers(info), ["CPUExecutionProvider"]
        )

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "GTX 1050 Ti", 4.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CPUExecutionProvider",), False),
    )
    def test_legacy_cuda_profile_reports_legacy_fallback_reason(
        self, *_mocks: object
    ) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda-legacy"
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-cuda-legacy")
        self.assertEqual(info.fallback_reason, "onnx_cuda_legacy_provider_unavailable")

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "GTX 1050 Ti", 4.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
    )
    def test_legacy_profile_uses_cuda_on_windows(self, *_mocks: object) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda-legacy"
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-cuda-legacy")
        self.assertEqual(info.onnx_provider, "CUDAExecutionProvider")
        providers = device_module.get_onnx_execution_providers(info)
        self.assertEqual(len(providers), 2)
        cuda_entry = providers[0]
        self.assertIsInstance(cuda_entry, tuple)
        self.assertEqual(cuda_entry[0], "CUDAExecutionProvider")
        self.assertEqual(cuda_entry[1]["cudnn_conv_algo_search"], "HEURISTIC")
        self.assertEqual(cuda_entry[1]["arena_extend_strategy"], "kSameAsRequested")
        self.assertEqual(providers[1], "CPUExecutionProvider")

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "GTX 1650", 4.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
    )
    def test_low_vram_modern_cuda_sets_same_as_requested_arena_strategy(
        self, *_mocks: object
    ) -> None:
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-cuda")
        self.assertTrue(device_module.is_low_vram_gpu(info))
        providers = device_module.get_onnx_execution_providers(info)
        self.assertEqual(
            providers,
            [
                ("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested", "device_id": "0"}),
                "CPUExecutionProvider",
            ],
        )

    def test_eight_gb_cuda_uses_exact_arena_without_changing_low_vram_threshold(self) -> None:
        eight_gb = device_module.DeviceInfo(
            name="RTX 5060 Laptop",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=7.96,
            acceleration_profile="nvidia-cuda",
        )

        self.assertFalse(device_module.is_low_vram_gpu(eight_gb))
        self.assertTrue(device_module.should_use_exact_cuda_arena(eight_gb))
        self.assertEqual(
            device_module.get_onnx_execution_providers(eight_gb),
            [
                ("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"}),
                "CPUExecutionProvider",
            ],
        )

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "RTX 4090", 24.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
    )
    def test_high_vram_modern_cuda_keeps_plain_provider_name(
        self, *_mocks: object
    ) -> None:
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-cuda")
        self.assertFalse(device_module.is_low_vram_gpu(info))
        self.assertEqual(
            device_module.get_onnx_execution_providers(info),
            [
                ("CUDAExecutionProvider", {"device_id": "0"}),
                "CPUExecutionProvider",
            ],
        )

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "RTX 4090", 24.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(
            (
                "TensorrtExecutionProvider",
                "CUDAExecutionProvider",
                "CPUExecutionProvider",
            ),
            True,
        ),
    )
    def test_tensorrt_profile_prioritizes_tensorrt_then_cuda_then_cpu(
        self, *_mocks: object
    ) -> None:
        with patch.dict(
            os.environ,
            {"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-tensorrt"},
            clear=False,
        ):
            device_module.reset_device_runtime_cache()
            info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-tensorrt")
        self.assertEqual(info.onnx_provider, "TensorrtExecutionProvider")
        self.assertEqual(
            device_module.get_onnx_execution_providers(info),
            [
                ("TensorrtExecutionProvider", {"device_id": "0"}),
                ("CUDAExecutionProvider", {"device_id": "0"}),
                "CPUExecutionProvider",
            ],
        )

    @patch.object(
        device_module, "_detect_torch_device", return_value=(True, "RTX 4090", 24.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(
            (
                "TensorrtExecutionProvider",
                "CUDAExecutionProvider",
                "CPUExecutionProvider",
            ),
            True,
        ),
    )
    def test_auto_profile_does_not_prioritize_listed_tensorrt_over_cuda(
        self, *_mocks: object
    ) -> None:
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        device_module.reset_device_runtime_cache()
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "nvidia-cuda")
        self.assertEqual(info.onnx_provider, "CUDAExecutionProvider")

    @patch("platform.machine", return_value="x86_64")
    @patch("platform.system", return_value="Linux")
    @patch.object(
        device_module, "_detect_torch_device", return_value=(False, "CPU", None)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
    )
    @patch.object(
        device_module,
        "probe_openvino_targets",
        return_value=("CPU",),
    )
    def test_auto_profile_does_not_prioritize_openvino_without_gpu_target(
        self, *_mocks: object
    ) -> None:
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        device_module.reset_device_runtime_cache()
        info = device_module.get_device_info()

        self.assertEqual(info.acceleration_profile, "cpu")
        self.assertFalse(info.has_gpu)

    @patch.object(
        device_module, "_detect_torch_device", return_value=(False, "Intel Arc", 16.0)
    )
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
    )
    @patch.object(
        device_module,
        "probe_openvino_targets",
        return_value=("CPU", "GPU"),
    )
    def test_openvino_profile_is_selected_for_intel_runtime(
        self, *_mocks: object
    ) -> None:
        info = device_module.get_device_info()

        self.assertTrue(info.has_gpu)
        self.assertEqual(info.acceleration_profile, "intel-openvino")
        self.assertEqual(info.onnx_provider, "OpenVINOExecutionProvider")
        self.assertEqual(info.device_identity, "openvino:GPU")
        self.assertEqual(
            device_module.get_onnx_execution_providers(info),
            [("OpenVINOExecutionProvider", {"device_type": "GPU"}), "CPUExecutionProvider"],
        )

    @patch("platform.machine", return_value="AMD64")
    @patch("platform.system", return_value="Windows")
    @patch.object(device_module, "_probe_fallback_vram_gb", return_value=8.0)
    @patch.object(
        device_module,
        "_probe_dxgi_adapters",
        return_value=(
            device_module.DxgiAdapterInfo(0, "NVIDIA GeForce GTX 1050 Ti", "LUID-0", 2 * 1024**3, 0),
            device_module.DxgiAdapterInfo(1, "AMD Radeon RX", "LUID-1", 8 * 1024**3, 0),
        ),
    )
    @patch.object(device_module, "_probe_dxgi_best_adapter", return_value=(1, 8 * 1024**3))
    @patch.object(device_module, "_detect_torch_device", return_value=(False, "AMD Radeon", None))
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("WebGpuExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"), False),
    )
    def test_windows_directml_profile_prefers_directml_with_discrete_adapter(self, *_mocks: object) -> None:
        info = device_module.get_device_info()

        self.assertTrue(info.has_gpu)
        self.assertEqual(info.acceleration_profile, "windows-directml")
        self.assertEqual(info.onnx_provider, "DmlExecutionProvider")
        self.assertEqual(
            device_module.get_onnx_execution_providers(info),
            [
                ("DmlExecutionProvider", {"device_id": "1"}),
                "WebGpuExecutionProvider",
                "CPUExecutionProvider",
            ],
        )

    @patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None))
    @patch.object(
        device_module,
        "_detect_onnx_providers",
        return_value=(("CPUExecutionProvider",), False),
    )
    def test_windows_directml_missing_provider_falls_back_cleanly(self, *_mocks: object) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "windows-directml"
        info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.fallback_reason, "onnx_directml_provider_unavailable")

    @unittest.skipUnless(os.name == "nt", "Windows-only DLL path")
    @patch.object(device_module.Path, "exists", return_value=True)
    @patch.object(
        device_module.ctypes,
        "WinDLL",
        side_effect=OSError("missing transitive dependency"),
    )
    def test_detect_onnx_providers_uses_capi_when_module_api_missing(
        self, *_mocks: object
    ) -> None:
        fake_state = type(
            "FakePybindState",
            (),
            {
                "get_available_providers": staticmethod(
                    lambda: ["CUDAExecutionProvider", "CPUExecutionProvider"]
                )
            },
        )()
        fake_ort = type(
            "FakeOrt",
            (),
            {
                "__file__": "C:\\fake\\onnxruntime\\__init__.py",
                "capi": type("FakeCapi", (), {"_pybind_state": fake_state})(),
            },
        )()

        with patch.object(device_module, "ort", fake_ort):
            providers, has_cuda = device_module._detect_onnx_providers()

        self.assertEqual(providers, ("CUDAExecutionProvider", "CPUExecutionProvider"))
        self.assertTrue(has_cuda)

    @patch.object(device_module, "_preload_onnx_runtime_gpu_dlls")
    @patch.object(
        device_module.ort, "__file__", "C:\\fake\\onnxruntime\\__init__.py", create=True
    )
    @unittest.skipUnless(os.name == "nt", "Windows-only DLL path")
    @patch.object(
        device_module.ort,
        "get_available_providers",
        return_value=["CUDAExecutionProvider", "CPUExecutionProvider"],
        create=True,
    )
    @patch.object(device_module.Path, "exists", return_value=True)
    @patch.object(
        device_module.ctypes,
        "WinDLL",
        side_effect=OSError("missing transitive dependency"),
    )
    def test_detect_onnx_providers_keeps_cuda_when_ort_reports_provider(
        self, *_mocks: object
    ) -> None:
        providers, has_cuda = device_module._detect_onnx_providers()

        self.assertEqual(providers, ("CUDAExecutionProvider", "CPUExecutionProvider"))
        self.assertTrue(has_cuda)

    @patch.dict(sys.modules, {"torch": SimpleNamespace()})
    @patch.object(device_module.ort, "preload_dlls", create=True)
    def test_preload_onnx_runtime_gpu_dlls_prefers_nvidia_site_packages(
        self, preload_mock: object
    ) -> None:
        device_module._preload_onnx_runtime_gpu_dlls()
        preload_mock.assert_any_call(directory="")


def _winner(selection: object) -> object:
    winner = getattr(selection, "winner", selection)
    if winner is not None:
        return winner
    return SimpleNamespace(has_gpu=False, backend="cpu", device_name="CPU", vram_gb=None)


class DeviceProfileIsolationTests(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
        device_module.reset_device_runtime_cache()
        self.addCleanup(device_module.reset_device_runtime_cache)

    def test_non_nvidia_profiles_report_installed_cuda_without_loading_it(self) -> None:
        providers = ("CUDAExecutionProvider", "CPUExecutionProvider")
        with tempfile.TemporaryDirectory() as tmp_dir:
            site = Path(tmp_dir) / "Lib" / "site-packages"
            runtime_dll = site / "nvidia/cuda_runtime/bin/cudart64_12.dll"
            provider_dll = site / "onnxruntime/capi/onnxruntime_providers_cuda.dll"
            for dll in (runtime_dll, provider_dll):
                dll.parent.mkdir(parents=True)
                dll.touch()
            for profile in (
                "cpu", "windows-directml", "intel-openvino", "amd-rocm", "apple-mps",
                None, "nvidia-cuda",
            ):
                env = (
                    {"MINI_BACKEND_ACCELERATION_PROFILE": profile}
                    if profile else {"MINI_BACKEND_FORCE_DEVICE": "cpu"}
                )
                fake_os = SimpleNamespace(
                    name="nt", environ={}, getenv=os.getenv, pathsep=";", add_dll_directory=Mock()
                )
                fake_ort = SimpleNamespace(
                    __file__=str(site / "onnxruntime" / "__init__.py"),
                    preload_dlls=Mock(),
                    get_available_providers=Mock(return_value=providers),
                )
                with (
                    self.subTest(env=env),
                    patch.dict(os.environ, env),
                    patch.dict(sys.modules, {"torch": SimpleNamespace()}),
                    patch.object(sys, "prefix", tmp_dir),
                    patch.object(device_module, "os", fake_os),
                    patch.object(device_module, "ort", fake_ort),
                    patch.object(ctypes, "WinDLL", create=True) as load,
                ):
                    device_module.reset_device_runtime_cache()
                    device_module._preload_nvidia_dlls()
                    device_module._add_nvidia_dll_directories()
                    detected = device_module._detect_onnx_providers()
                    fake_ort.get_available_providers.assert_called_once_with()
                    if profile == "nvidia-cuda":
                        load.assert_any_call(str(runtime_dll))
                        load.assert_any_call(str(provider_dll.resolve()))
                        fake_ort.preload_dlls.assert_called_once_with(directory="")
                        fake_os.add_dll_directory.assert_any_call(str(runtime_dll.parent))
                        self.assertEqual(detected, (providers, True))
                        continue
                    load.assert_not_called()
                    fake_ort.preload_dlls.assert_not_called()
                    fake_os.add_dll_directory.assert_not_called()
                    self.assertNotIn("PATH", fake_os.environ)
                    self.assertEqual(detected, (providers, False))

    def test_forced_cpu_skips_torch_probe_and_preserves_provider_inventory(self) -> None:
        providers = ("CUDAExecutionProvider", "CPUExecutionProvider")
        for key in ("MINI_BACKEND_ACCELERATION_PROFILE", "MINI_BACKEND_FORCE_DEVICE"):
            with (
                self.subTest(key=key),
                patch.dict(os.environ, {key: "cpu"}),
                patch.object(device_module, "_detect_onnx_providers", return_value=(providers, False)),
                patch.object(device_module, "_detect_torch_device") as detect,
            ):
                device_module.reset_device_runtime_cache()
                info = device_module.get_device_info()
                detect.assert_not_called()
                self.assertFalse(info.has_gpu)
                self.assertEqual(info.available_onnx_providers, providers)
                self.assertEqual(device_module.get_onnx_execution_providers(info), ["CPUExecutionProvider"])

    def test_non_nvidia_providers_avoid_cuda_memory_fallback(self) -> None:
        for profile, provider in (
            ("windows-directml", "DmlExecutionProvider"),
            ("intel-openvino", "OpenVINOExecutionProvider"),
            ("amd-rocm", "ROCMExecutionProvider"),
            ("apple-mps", "CoreMLExecutionProvider"),
        ):
            with (
                self.subTest(profile=profile),
                patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": profile}),
                patch.object(device_module, "_detect_onnx_providers", return_value=((provider,), False)),
                patch.object(device_module, "_probe_fallback_vram_gb") as fallback,
                patch.object(device_module, "_probe_dxgi_vram_bytes", return_value=None),
                patch.object(device_module, "probe_openvino_targets", return_value=("CPU", "GPU")),
                patch.dict(sys.modules, {"torch": None}),
            ):
                device_module.reset_device_runtime_cache()
                self.assertEqual(device_module.get_device_info().onnx_provider, provider)
                fallback.assert_not_called()

    def test_rocm_skips_cuda_wheel_before_import(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "amd-rocm"
        with (
            tempfile.TemporaryDirectory() as tmp_dir,
            patch("platform.system", return_value="Linux"),
            patch.object(sys, "path", [tmp_dir, *sys.path]),
            patch.dict(sys.modules),
        ):
            sys.modules.pop("torch", None)
            package = Path(tmp_dir) / "torch"
            (package / "lib").mkdir(parents=True)
            (package / "lib/libtorch_cuda.so").touch()
            (package / "__init__.py").touch()
            self.assertFalse(_winner(device_module._detect_torch_device()).has_gpu)
            self.assertIsNone(sys.modules.get("torch"))

    def test_mps_and_hip_only_probe_the_matching_backend(self) -> None:
        cuda = Mock()
        cuda.is_available.return_value = True
        cuda.device_count.return_value = 1
        cuda.get_device_properties.return_value = SimpleNamespace(name="AMD", total_memory=4 * 1024**3)
        torch = SimpleNamespace(
            version=SimpleNamespace(hip=None), cuda=cuda,
            backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)),
        )
        with patch.dict(sys.modules, {"torch": torch}), patch("platform.system") as system:
            system.return_value = "Darwin"
            os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "apple-mps"
            self.assertEqual(_winner(device_module._detect_torch_device()).backend, "mps")
            system.return_value = "Linux"
            os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "amd-rocm"
            self.assertFalse(_winner(device_module._detect_torch_device()).has_gpu)
            cuda.is_available.assert_not_called()
            torch.version.hip = "6.2"
            self.assertEqual(_winner(device_module._detect_torch_device()).backend, "rocm")
            cuda.get_device_properties.assert_called_once_with(0)

    def test_property_error_does_not_confirm_cuda(self) -> None:
        cuda = Mock()
        cuda.is_available.return_value = True
        cuda.device_count.return_value = 1
        cuda.get_device_properties.side_effect = RuntimeError("device unavailable")
        torch = SimpleNamespace(cuda=cuda, version=SimpleNamespace(hip=None))
        with patch.dict(sys.modules, {"torch": torch}):
            self.assertFalse(_winner(device_module._detect_torch_device()).has_gpu)
            self.assertGreaterEqual(cuda.get_device_properties.call_count, 1)

    def test_cpu_transition_releases_only_initialized_cuda(self) -> None:
        os.environ["MINI_BACKEND_FORCE_DEVICE"] = "cpu"
        cuda = Mock()
        with patch.dict(sys.modules, {"torch": SimpleNamespace(cuda=cuda)}):
            cuda.is_initialized.return_value = False
            device_module.release_gpu_memory(force=True)
            cuda.empty_cache.assert_not_called()
            cuda.ipc_collect.assert_not_called()
            cuda.is_initialized.return_value = True
            device_module.release_gpu_memory(force=True)
            cuda.empty_cache.assert_called_once_with()
            cuda.ipc_collect.assert_called_once_with()
            cuda.is_available.assert_not_called()


class SystemRamPayloadTests(unittest.TestCase):
    def _device(self, system_ram_gb: float | None) -> device_module.DeviceInfo:
        return device_module.DeviceInfo(
            name="CPU",
            has_gpu=False,
            onnx_provider="CPUExecutionProvider",
            available_onnx_providers=("CPUExecutionProvider",),
            vram_gb=None,
            system_ram_gb=system_ram_gb,
        )

    def test_payload_includes_system_ram_when_known(self) -> None:
        payload = device_module.build_device_payload(self._device(31.8))

        self.assertEqual(payload["system_ram_gb"], 31.8)

    def test_payload_omits_system_ram_when_unknown(self) -> None:
        payload = device_module.build_device_payload(self._device(None))

        self.assertNotIn("system_ram_gb", payload)

    def test_detect_system_ram_returns_positive_or_none(self) -> None:
        value = device_module._detect_system_ram_gb()

        self.assertTrue(value is None or value > 0)


class DllVerificationTests(unittest.TestCase):
    """Tests for verify_profile_dlls and repair_profile_dlls."""

    @unittest.skipIf(os.name != "nt", "DLL verification is Windows-only")
    @patch.object(
        device_module.ort, "__file__", "C:\\fake\\onnxruntime\\__init__.py", create=True
    )
    @patch.object(device_module.Path, "glob", return_value=iter([]))
    def test_verify_profile_dlls_reports_missing(self, _glob_mock: object) -> None:
        ok, missing = device_module.verify_profile_dlls("nvidia-cuda")
        self.assertFalse(ok)
        self.assertGreater(len(missing), 0)

    @unittest.skipIf(os.name != "nt", "DLL verification is Windows-only")
    def test_verify_profile_dlls_cpu_always_passes(self) -> None:
        ok, missing = device_module.verify_profile_dlls("cpu")
        self.assertTrue(ok)
        self.assertEqual(missing, [])

    @unittest.skipIf(os.name != "nt", "DLL verification is Windows-only")
    def test_verify_profile_dlls_apple_mps_passes(self) -> None:
        ok, missing = device_module.verify_profile_dlls("apple-mps")
        self.assertTrue(ok)
        self.assertEqual(missing, [])

    def test_verify_profile_dlls_non_windows_passes(self) -> None:
        with patch.object(device_module, "os", type("FakeOs", (), {"name": "posix"})):
            ok, missing = device_module.verify_profile_dlls("nvidia-cuda")
            self.assertTrue(ok)
            self.assertEqual(missing, [])

    def test_repair_profile_dlls_cpu_returns_true(self) -> None:
        self.assertTrue(device_module.repair_profile_dlls("cpu"))

    def test_repair_profile_dlls_apple_mps_returns_true(self) -> None:
        self.assertTrue(device_module.repair_profile_dlls("apple-mps"))

    def test_repair_profile_dlls_non_windows_returns_true(self) -> None:
        with patch.object(device_module, "os", type("FakeOs", (), {"name": "posix"})):
            self.assertTrue(device_module.repair_profile_dlls("nvidia-cuda"))

    def test_resolve_onnxruntime_site_packages_root_reports_namespace_package(
        self,
    ) -> None:
        fake_ort = SimpleNamespace(
            __file__=None,
            __spec__=SimpleNamespace(
                origin=None,
                submodule_search_locations=[r"C:\broken\site-packages\onnxruntime"],
            ),
        )

        with patch.object(device_module, "ort", fake_ort):
            resolved_root, reason = (
                device_module._resolve_onnxruntime_site_packages_root()
            )

        self.assertIsNone(resolved_root)
        self.assertIsNotNone(reason)
        self.assertIn("namespace package", reason)

    def test_purge_broken_onnxruntime_install_removes_stale_runtime_directories(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            site_packages = Path(tmp_dir)
            (site_packages / "onnxruntime" / "capi").mkdir(parents=True, exist_ok=True)
            (site_packages / "onnxruntime_gpu-1.22.0.dist-info").mkdir(
                parents=True, exist_ok=True
            )
            (site_packages / "onnxruntime.libs").mkdir(parents=True, exist_ok=True)

            removed = device_module._purge_broken_onnxruntime_install(site_packages)

            self.assertTrue(removed)
            self.assertFalse((site_packages / "onnxruntime").exists())
            self.assertFalse(
                (site_packages / "onnxruntime_gpu-1.22.0.dist-info").exists()
            )
            self.assertFalse((site_packages / "onnxruntime.libs").exists())

    @unittest.skipUnless(os.name == "nt", "Windows-only DLL path")
    @patch.object(device_module, "_reload_onnxruntime_module")
    @patch.object(device_module, "_purge_broken_onnxruntime_install", return_value=True)
    @patch.object(
        device_module.subprocess,
        "run",
        return_value=SimpleNamespace(returncode=0, stderr="", stdout=""),
    )
    @patch.object(
        device_module,
        "_resolve_onnxruntime_site_packages_root",
        return_value=(None, "namespace package detected"),
    )
    def test_repair_profile_dlls_purges_and_reloads_when_onnxruntime_is_malformed(
        self,
        _resolve_mock: object,
        _run_mock: object,
        purge_mock: object,
        reload_mock: object,
    ) -> None:
        self.assertTrue(device_module.repair_profile_dlls("nvidia-cuda-legacy"))
        purge_mock.assert_called_once()
        reload_mock.assert_called_once()

    @unittest.skipIf(os.name != "nt", "DLL verification is Windows-only")
    def test_verify_profile_dlls_accepts_single_source_torch_lib_layout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            site_packages = Path(tmp_dir)
            torch_lib = site_packages / "torch" / "lib"
            torch_lib.mkdir(parents=True)
            (site_packages / "onnxruntime" / "capi").mkdir(parents=True)
            (site_packages / "onnxruntime" / "capi" / "onnxruntime_providers_cuda.dll").touch()
            for name in (
                "cudart64_13.dll",
                "cublas64_13.dll",
                "cublasLt64_13.dll",
                "cudnn64_9.dll",
                "cudnn_ops64_9.dll",
                "cudnn_cnn64_9.dll",
                "cudnn_engines_precompiled64_9.dll",
                "cudnn_engines_runtime_compiled64_9.dll",
                "cudnn_graph64_9.dll",
                "cudnn_heuristic64_9.dll",
            ):
                (torch_lib / name).touch()

            with patch.object(
                device_module,
                "_resolve_onnxruntime_site_packages_root",
                return_value=(site_packages, None),
            ):
                ok, missing = device_module.verify_profile_dlls("nvidia-cuda")

            self.assertTrue(ok, missing)


class CudnnPreloadSelectionTests(unittest.TestCase):
    """Contract: the preloaded cuDNN generation must match the active profile.

    Mixing cuDNN 8 and 9 in one process fail-fasts natively ("Could not load
    symbol cudnnGetLibConfig. Error code 127" → exit 0xC0000409), which no
    Python handler can catch — so the legacy profile must never preload the
    cuDNN 9 facade and the modern profiles must never preload the cuDNN 8 one.
    """

    def test_legacy_profile_never_preloads_cudnn_9(self) -> None:
        dlls = device_module._cudnn_preload_dlls_for_profile("nvidia-cuda-legacy")
        self.assertTrue(dlls)
        self.assertTrue(any(rel.endswith("cudnn64_8.dll") for rel in dlls))
        self.assertFalse(any("64_9" in rel for rel in dlls))

    def test_modern_profiles_never_preload_cudnn_8(self) -> None:
        for profile in ("nvidia-cuda", "nvidia-tensorrt"):
            with self.subTest(profile=profile):
                dlls = device_module._cudnn_preload_dlls_for_profile(profile)
                self.assertEqual(
                    dlls,
                    (
                        "cudnn/bin/cudnn_ops64_9.dll",
                        "cudnn/bin/cudnn_graph64_9.dll",
                        "cudnn/bin/cudnn_heuristic64_9.dll",
                        "cudnn/bin/cudnn_engines_precompiled64_9.dll",
                        "cudnn/bin/cudnn_engines_runtime_compiled64_9.dll",
                        "cudnn/bin/cudnn_cnn64_9.dll",
                        "cudnn/bin/cudnn_adv64_9.dll",
                        "cudnn/bin/cudnn64_9.dll",
                    ),
                )
                self.assertFalse(any("64_8" in rel for rel in dlls))

    def test_modern_cuda_preloads_all_cudnn9_sub_dlls_before_facade(self) -> None:
        dlls = device_module._cudnn_preload_dlls_for_profile("nvidia-cuda")
        facade_index = dlls.index("cudnn/bin/cudnn64_9.dll")
        self.assertLess(dlls.index("cudnn/bin/cudnn_ops64_9.dll"), facade_index)
        self.assertLess(dlls.index("cudnn/bin/cudnn_graph64_9.dll"), facade_index)

    def test_incomplete_cudnn9_directory_skips_partial_facade_preload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            nvidia_root = Path(tmp_dir) / "Lib" / "site-packages" / "nvidia"
            (nvidia_root / "cudnn" / "bin").mkdir(parents=True)
            (nvidia_root / "cudnn" / "bin" / "cudnn64_9.dll").touch()
            self.assertFalse(device_module._cudnn9_preload_is_atomic(nvidia_root))

            fake_os = SimpleNamespace(
                name="nt",
                environ={"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda"},
                getenv=lambda key, default=None: fake_os.environ.get(key, default),
                add_dll_directory=lambda _path: None,
                pathsep=";",
            )
            loaded: list[str] = []
            with (
                patch.object(device_module.sys, "prefix", tmp_dir, create=True),
                patch.object(device_module.sys, "modules", {"core.device": device_module}),
                patch.object(device_module, "os", fake_os),
                patch.object(
                    device_module.ctypes,
                    "WinDLL",
                    side_effect=lambda path: loaded.append(path),
                    create=True,
                ),
            ):
                device_module._preload_nvidia_dlls()

            self.assertFalse(any(path.endswith("cudnn64_9.dll") for path in loaded))

    def test_cpu_profile_skips_nvidia_dll_preload(self) -> None:
        self.assertEqual(device_module._cudnn_preload_dlls_for_profile("cpu"), ())
        self.assertEqual(device_module._cuda_preload_dlls_for_profile("cpu"), ())

    def test_single_source_torch_lib_uses_ort_preload(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            torch_lib = Path(tmp_dir) / "Lib" / "site-packages" / "torch" / "lib"
            torch_lib.mkdir(parents=True)
            (torch_lib / "cudnn64_9.dll").touch()
            (torch_lib / "cudnn_ops64_9.dll").touch()
            (torch_lib / "cudnn_graph64_9.dll").touch()

            preload_calls: list[dict[str, bool]] = []
            fake_ort = SimpleNamespace(
                preload_dlls=lambda **kwargs: preload_calls.append(kwargs)
            )
            fake_os = SimpleNamespace(
                name="nt",
                environ={"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda"},
                getenv=lambda key, default=None: fake_os.environ.get(key, default),
                add_dll_directory=lambda _path: None,
                pathsep=";",
            )
            with (
                patch.object(device_module.sys, "prefix", tmp_dir, create=True),
                patch.object(device_module.sys, "modules", {"core.device": device_module}),
                patch.object(device_module, "os", fake_os),
                patch.object(device_module, "ort", fake_ort),
            ):
                device_module._preload_nvidia_dlls()

            self.assertEqual(
                preload_calls, [{"cuda": True, "cudnn": True, "msvc": True}]
            )

    def test_single_source_torch_lib_works_before_ort_is_imported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            torch_lib = Path(tmp_dir) / "Lib" / "site-packages" / "torch" / "lib"
            torch_lib.mkdir(parents=True)
            for name in ("cudnn_ops64_9.dll", "cudnn_graph64_9.dll", "cudnn64_9.dll"):
                (torch_lib / name).touch()

            loaded: list[str] = []
            fake_os = SimpleNamespace(
                name="nt",
                environ={"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda"},
                getenv=lambda key, default=None: fake_os.environ.get(key, default),
                add_dll_directory=lambda _path: None,
                pathsep=";",
            )
            fake_facade = SimpleNamespace(
                os=fake_os,
                ctypes=SimpleNamespace(WinDLL=lambda path: loaded.append(Path(path).name)),
            )
            with (
                patch.object(device_module.sys, "prefix", tmp_dir, create=True),
                patch.object(device_module.sys, "modules", {"core.device": fake_facade}),
            ):
                device_module._preload_nvidia_dlls()

            self.assertEqual(loaded, ["cudnn_ops64_9.dll", "cudnn_graph64_9.dll", "cudnn64_9.dll"])

    def test_legacy_cuda_still_preloads_nvidia_dir_without_cudnn9(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            cudnn_bin = Path(tmp_dir) / "Lib" / "site-packages" / "nvidia" / "cudnn" / "bin"
            cudnn_bin.mkdir(parents=True)
            (cudnn_bin / "cudnn64_8.dll").touch()

            loaded: list[str] = []
            fake_os = SimpleNamespace(
                name="nt",
                environ={"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda-legacy"},
                getenv=lambda key, default=None: fake_os.environ.get(key, default),
                add_dll_directory=lambda _path: None,
                pathsep=";",
            )
            with (
                patch.object(device_module.sys, "prefix", tmp_dir, create=True),
                patch.object(device_module.sys, "modules", {"core.device": device_module}),
                patch.object(device_module, "os", fake_os),
                patch.object(
                    device_module.ctypes,
                    "WinDLL",
                    side_effect=lambda path: loaded.append(Path(path).name),
                    create=True,
                ),
            ):
                device_module._preload_nvidia_dlls()

            self.assertIn("cudnn64_8.dll", loaded)

    def test_unknown_profile_keeps_tolerant_both_generations(self) -> None:
        dlls = device_module._cudnn_preload_dlls_for_profile("")
        self.assertIn("cudnn/bin/cudnn64_8.dll", dlls)
        self.assertIn("cudnn/bin/cudnn64_9.dll", dlls)


class GpuMemoryLeaseTests(unittest.TestCase):
    def setUp(self) -> None:
        while device_module.active_gpu_memory_leases() > 0:
            device_module.release_gpu_memory_lease()
        self._env_patcher = patch.dict(os.environ)
        self._env_patcher.start()
        self.addCleanup(self._env_patcher.stop)
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
        device_module.reset_device_runtime_cache()
        self.addCleanup(device_module.reset_device_runtime_cache)
        self._torch_patcher = patch.dict(
            sys.modules, {"torch": self._make_fake_torch()}
        )
        self._torch_patcher.start()
        self.addCleanup(self._torch_patcher.stop)

    @staticmethod
    def _make_fake_torch() -> SimpleNamespace:
        cuda = SimpleNamespace(
            is_initialized=lambda: True,
            empty_cache=lambda: None,
            ipc_collect=lambda: None,
        )
        return SimpleNamespace(cuda=cuda)

    def test_lease_blocks_deferred_release(self) -> None:
        device_module.acquire_gpu_memory_lease()
        try:
            with patch.object(device_module, "gc") as mock_gc:
                device_module.release_gpu_memory()
                mock_gc.collect.assert_not_called()
        finally:
            device_module.release_gpu_memory_lease()

    def test_zero_leases_release_still_clears(self) -> None:
        with patch.object(device_module, "gc") as mock_gc:
            device_module.release_gpu_memory()
            mock_gc.collect.assert_called_once_with(0)

    def test_final_lease_holder_release_performs_clear(self) -> None:
        device_module.acquire_gpu_memory_lease()
        device_module.acquire_gpu_memory_lease()
        with patch.object(device_module, "gc") as mock_gc:
            device_module.release_gpu_memory_lease()
            device_module.release_gpu_memory()
            mock_gc.collect.assert_not_called()
            device_module.release_gpu_memory_lease()
            device_module.release_gpu_memory()
            mock_gc.collect.assert_called_once_with(0)

    def test_ipc_collect_is_gated_behind_force(self) -> None:
        empty_calls: list[int] = []
        ipc_calls: list[int] = []
        fake_torch = SimpleNamespace(
            cuda=SimpleNamespace(
                is_initialized=lambda: True,
                empty_cache=lambda: empty_calls.append(1),
                ipc_collect=lambda: ipc_calls.append(1),
            )
        )
        with patch.dict(sys.modules, {"torch": fake_torch}):
            device_module.release_gpu_memory(force=False)
            self.assertEqual(len(empty_calls), 1)
            self.assertEqual(len(ipc_calls), 0)
            device_module.release_gpu_memory(force=True)
            self.assertEqual(len(empty_calls), 2)
            self.assertEqual(len(ipc_calls), 1)

    def test_force_release_ignores_outstanding_leases(self) -> None:
        device_module.acquire_gpu_memory_lease()
        try:
            with patch.object(device_module, "gc") as mock_gc:
                device_module.release_gpu_memory(force=True)
                mock_gc.collect.assert_called_once_with()
        finally:
            device_module.release_gpu_memory_lease()

    def test_release_onnx_gpu_memory_forces_release(self) -> None:
        device_module.acquire_gpu_memory_lease()
        try:
            releaser_calls: list[int] = []

            def fake_releaser() -> None:
                releaser_calls.append(1)

            token = device_module.register_gpu_cache_releaser(fake_releaser)
            try:
                with patch.object(device_module, "gc") as mock_gc:
                    device_module.release_onnx_gpu_memory()
                    self.assertEqual(releaser_calls, [1])
                    mock_gc.collect.assert_called_once_with()
            finally:
                device_module.unregister_gpu_cache_releaser(token)
        finally:
            device_module.release_gpu_memory_lease()

    def test_release_onnx_gpu_memory_respects_exclude(self) -> None:
        called: list[str] = []

        def keep_me() -> None:
            called.append("keep")

        def evict_me() -> None:
            called.append("evict")

        token_keep = device_module.register_gpu_cache_releaser(keep_me)
        token_evict = device_module.register_gpu_cache_releaser(evict_me)
        try:
            with patch.object(device_module, "gc"):
                device_module.release_onnx_gpu_memory(exclude=(keep_me,))
                self.assertEqual(called, ["evict"])
        finally:
            device_module.unregister_gpu_cache_releaser(token_keep)
            device_module.unregister_gpu_cache_releaser(token_evict)

    def test_conservative_low_vram_policy_and_apple_mps_exception(self) -> None:
        directml_unknown = device_module.DeviceInfo(
            name="Windows GPU",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=None,
            acceleration_profile="windows-directml",
        )
        self.assertTrue(device_module.is_low_vram_gpu(directml_unknown))

        cuda_unknown = device_module.DeviceInfo(
            name="NVIDIA CUDA",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=None,
            acceleration_profile="nvidia-cuda",
        )
        self.assertTrue(device_module.is_low_vram_gpu(cuda_unknown))

        apple_16gb = device_module.DeviceInfo(
            name="Apple Silicon GPU",
            has_gpu=True,
            onnx_provider="CoreMLExecutionProvider",
            available_onnx_providers=("CoreMLExecutionProvider", "CPUExecutionProvider"),
            vram_gb=None,
            acceleration_profile="apple-mps",
            system_ram_gb=16.0,
        )
        self.assertFalse(device_module.is_low_vram_gpu(apple_16gb))

    def test_get_device_info_uses_dxgi_nvml_fallback_when_torch_vram_none(self) -> None:
        with (
            patch("platform.system", return_value="Windows"),
            patch("platform.machine", return_value="AMD64"),
            patch.object(
                device_module,
                "_detect_torch_device",
                return_value=device_module.TorchRuntimeInfo("cpu", "CPU", None, False),
            ),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "_probe_fallback_vram_gb", return_value=8.0),
            patch.object(
                device_module,
                "_probe_dxgi_adapters",
                return_value=(
                    device_module.DxgiAdapterInfo(0, "Intel Arc", "LUID-0", 8 * 1024**3, 0),
                ),
            ),
        ):
            device_module.reset_device_runtime_cache()
            try:
                info = device_module.get_device_info()
                self.assertEqual(info.vram_gb, 8.0)
                self.assertFalse(device_module.is_low_vram_gpu(info))
            finally:
                device_module.reset_device_runtime_cache()


class BoundAdapterRound2Tests(unittest.TestCase):
    def setUp(self) -> None:
        self._previous_profile = os.environ.get("MINI_BACKEND_ACCELERATION_PROFILE")
        self._previous_visible = os.environ.get("CUDA_VISIBLE_DEVICES")
        self._previous_force = os.environ.get("KOMA_FORCE_SIMPLE_PROVIDERS")
        device_module.reset_device_runtime_cache()

    def tearDown(self) -> None:
        if self._previous_profile is None:
            os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        else:
            os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = self._previous_profile
        if self._previous_visible is None:
            os.environ.pop("CUDA_VISIBLE_DEVICES", None)
        else:
            os.environ["CUDA_VISIBLE_DEVICES"] = self._previous_visible
        if self._previous_force is None:
            os.environ.pop("KOMA_FORCE_SIMPLE_PROVIDERS", None)
        else:
            os.environ["KOMA_FORCE_SIMPLE_PROVIDERS"] = self._previous_force
        device_module.reset_device_runtime_cache()

    @staticmethod
    def _fake_torch(
        devices: tuple[tuple[int, str, float, str, tuple[int, int]], ...],
        *,
        hip: bool = False,
        device_count: int | None = None,
    ) -> SimpleNamespace:
        properties = {
            ordinal: SimpleNamespace(
                name=name, total_memory=memory, uuid=identity
            )
            for ordinal, name, memory, identity, _capability in devices
        }
        capabilities = {
            ordinal: capability
            for ordinal, _name, _memory, _identity, capability in devices
        }
        count = len(devices) if device_count is None else device_count
        return SimpleNamespace(
            version=SimpleNamespace(cuda=None if hip else "12.8", hip="6.2" if hip else None),
            cuda=SimpleNamespace(
                is_available=lambda: True,
                device_count=lambda: count,
                get_device_properties=lambda ordinal: properties[ordinal],
                get_device_capability=lambda ordinal: capabilities[ordinal],
                get_arch_list=lambda: ["sm_90"],
                mem_get_info=lambda ordinal: (1 * 1024**3, 2 * 1024**3),
            ),
        )

    def test_accelerator_identity_uses_pci_bus_id_when_uuid_missing(self) -> None:
        info = device_module.DeviceInfo(
            name="RTX A",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=12.0,
            ordinal=1,
            device_identity="0000:01:00.0",
            acceleration_profile="nvidia-cuda",
        )
        with patch.object(device_module, "get_device_info", return_value=info):
            identity = device_module.accelerator_identity()
        self.assertIn("0000:01:00.0", identity)

    def test_auto_profile_does_not_leak_cuda_metadata_to_other_backends(self) -> None:
        torch = self._fake_torch(
            ((0, "RTX 4090", 24 * 1024**3, "GPU-0000", (9, 0)),)
        )
        cases = (
            ("ROCMExecutionProvider", "amd-rocm", "AMD ROCm"),
            ("OpenVINOExecutionProvider", "intel-openvino", "Intel OpenVINO"),
            ("CoreMLExecutionProvider", "apple-mps", "Apple Silicon GPU"),
        )
        for provider, expected_profile, expected_name in cases:
            with self.subTest(provider=provider):
                device_module.reset_device_runtime_cache()
                with (
                    patch.dict(os.environ, {}, clear=False),
                    patch.dict(sys.modules, {"torch": torch}),
                    patch("platform.system", return_value="Linux" if provider == "ROCMExecutionProvider" else "Darwin" if provider == "CoreMLExecutionProvider" else "Windows"),
                    patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
                    patch.object(
                        device_module,
                        "_detect_onnx_providers",
                        return_value=((provider, "CPUExecutionProvider"), False),
                    ),
                    patch.object(
                        device_module,
                        "probe_openvino_targets",
                        return_value=("CPU", "GPU"),
                    ),
                ):
                    os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
                    os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
                    device_module.reset_device_runtime_cache()
                    info = device_module.get_device_info()
                    providers = device_module.get_onnx_execution_providers(info)
                self.assertEqual(info.acceleration_profile, expected_profile)
                self.assertIsNone(info.vram_gb)
                self.assertIsNone(info.ordinal)
                expected_identity = (
                    "openvino:GPU" if provider == "OpenVINOExecutionProvider" else None
                )
                self.assertEqual(info.device_identity, expected_identity)
                self.assertNotEqual(info.name, "RTX 4090")
                self.assertEqual(info.name, expected_name)
                self.assertNotIn(("CUDAExecutionProvider", {"device_id": "0"}), providers)
                self.assertNotIn(("ROCMExecutionProvider", {"device_id": "0"}), providers)

    def test_auto_rocm_ep_with_cuda_torch_ignores_cuda_identity(self) -> None:
        torch = self._fake_torch(
            ((0, "RTX 4090", 24 * 1024**3, "GPU-0000", (9, 0)),)
        )
        device_module.reset_device_runtime_cache()
        with (
            patch.dict(os.environ),
            patch.dict(sys.modules, {"torch": torch}),
            patch("platform.system", return_value="Linux"),
            patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("ROCMExecutionProvider", "CPUExecutionProvider"), False),
            ),
        ):
            os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
            os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
            device_module.reset_device_runtime_cache()
            info = device_module.get_device_info()
        self.assertEqual(info.acceleration_profile, "amd-rocm")
        self.assertIsNone(info.ordinal)
        self.assertIsNone(info.device_identity)
        self.assertNotEqual(info.name, "RTX 4090")

    def test_accelerator_identity_stable_when_detector_changes(self) -> None:
        torch_a = self._fake_torch(
            ((0, "RTX A", 8 * 1024**3, "", (9, 0)),)
        )
        torch_b = self._fake_torch(
            ((0, "RTX B", 8 * 1024**3, "GPU-9999", (9, 0)),)
        )
        device_module.reset_device_runtime_cache()
        with (
            patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda"}),
            patch.dict(sys.modules, {"torch": torch_a}),
            patch.object(device_module, "_detect_torch_device", wraps=device_module._detect_torch_device) as detect,
            patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            info_a = device_module.get_device_info()
            identity_a = device_module.accelerator_identity()
        detect.assert_called_once_with()
        self.assertIn("RTX A", identity_a)
        # Detector later returns B, but cached DeviceInfo must still drive identity.
        with (
            patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda"}),
            patch.dict(sys.modules, {"torch": torch_b}),
            patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device_module,
                "_detect_torch_device",
                side_effect=AssertionError("identity must not redetect"),
            ),
        ):
            info_cached = device_module.get_device_info()
            identity_b = device_module.accelerator_identity()
        self.assertIs(info_cached, info_a)
        self.assertEqual(identity_a, identity_b)
        self.assertNotIn("GPU-9999", identity_b)
        self.assertNotIn("RTX B", identity_b)

    def test_directml_empty_dxgi_single_enumeration_no_device_id(self) -> None:
        calls = {"dxgi": 0}

        def first_empty_dxgi() -> tuple[object, ...]:
            calls["dxgi"] += 1
            return ()

        def later_dxgi() -> tuple[object, ...]:
            calls["dxgi"] += 1
            return (device_module.DxgiAdapterInfo(1, "Late Adapter", "LUID-1", 8 * 1024**3, 0),)

        device_module.reset_device_runtime_cache()
        with (
            patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": "windows-directml"}),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "_probe_dxgi_adapters", side_effect=first_empty_dxgi),
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
            identity = device_module.accelerator_identity()
        self.assertEqual(calls["dxgi"], 1)
        self.assertIsNone(info.dxgi_index)
        self.assertIsNone(info.luid)
        self.assertIsNone(info.vram_gb)
        self.assertEqual(providers[0], "DmlExecutionProvider")
        self.assertNotIn("device_id", str(providers[0]))
        # A later call must not re-enumerate either; cached empty decision is authoritative.
        with patch.object(device_module, "_probe_dxgi_adapters", side_effect=later_dxgi):
            providers_again = device_module.get_onnx_execution_providers(device_module.get_device_info())
        self.assertEqual(calls["dxgi"], 1)
        self.assertEqual(providers_again[0], "DmlExecutionProvider")
        self.assertNotIn("CPU", identity)

    def test_cuda_ep_and_cache_bind_to_selected_ordinal(self) -> None:
        torch = self._fake_torch(
            (
                (0, "RTX 4090", 24 * 1024**3, "GPU-0000", (7, 5)),
                (1, "GTX 1650", 4 * 1024**3, "GPU-1111", (9, 0)),
            )
        )
        with (
            patch.dict(
                os.environ,
                {
                    "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                    "KOMA_FORCE_SIMPLE_PROVIDERS": "1",
                },
            ),
            patch.dict(sys.modules, {"torch": torch}),
            patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
            identity = device_module.accelerator_identity()
        self.assertEqual(info.ordinal, 1)
        self.assertEqual(info.name, "GTX 1650")
        self.assertEqual(info.device_identity, "GPU-1111")
        self.assertEqual(
            providers,
            [
                (
                    "CUDAExecutionProvider",
                    {"arena_extend_strategy": "kSameAsRequested", "device_id": "1"},
                ),
                "CPUExecutionProvider",
            ],
        )
        self.assertIn("GPU-1111", identity)
        self.assertIn("|1|", identity)

    def test_cuda_visible_devices_remaps_local_ordinal_and_identity(self) -> None:
        torch = self._fake_torch(
            ((0, "GPU-1111", 12 * 1024**3, "GPU-1111", (9, 0)),)
        )
        with (
            patch.dict(
                os.environ,
                {
                    "MINI_BACKEND_ACCELERATION_PROFILE": "nvidia-cuda",
                    "CUDA_VISIBLE_DEVICES": "1",
                },
            ),
            patch.dict(sys.modules, {"torch": torch}),
            patch.object(device_module, "_probe_nvml_driver_version", return_value=(580, 0)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
        self.assertEqual(info.ordinal, 0)
        self.assertEqual(info.device_identity, "GPU-1111")
        self.assertEqual(providers[0][1]["device_id"], "0")

    def test_visible_devices_env_is_restored(self) -> None:
        self.assertEqual(os.environ.get("CUDA_VISIBLE_DEVICES"), self._previous_visible)

    def test_legacy_keeps_options_with_selected_ordinal(self) -> None:
        info = device_module.DeviceInfo(
            name="GTX 1050 Ti",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=4.0,
            ordinal=1,
            device_identity="GPU-1111",
            acceleration_profile="nvidia-cuda-legacy",
        )
        self.assertEqual(
            device_module.get_onnx_execution_providers(info)[0],
            (
                "CUDAExecutionProvider",
                {
                    "cudnn_conv_algo_search": "HEURISTIC",
                    "cudnn_conv_use_max_workspace": "0",
                    "arena_extend_strategy": "kSameAsRequested",
                    "device_id": "1",
                },
            ),
        )

    def test_tensorrt_binds_both_gpu_providers_to_selected_ordinal(self) -> None:
        info = device_module.DeviceInfo(
            name="RTX 5060",
            has_gpu=True,
            onnx_provider="TensorrtExecutionProvider",
            available_onnx_providers=(
                "TensorrtExecutionProvider",
                "CUDAExecutionProvider",
                "CPUExecutionProvider",
            ),
            vram_gb=24.0,
            ordinal=1,
            device_identity="GPU-1111",
            acceleration_profile="nvidia-tensorrt",
        )
        self.assertEqual(
            device_module.get_onnx_execution_providers(info),
            [
                ("TensorrtExecutionProvider", {"device_id": "1"}),
                ("CUDAExecutionProvider", {"device_id": "1"}),
                "CPUExecutionProvider",
            ],
        )

    def test_hip_ranks_devices_by_memory(self) -> None:
        torch = self._fake_torch(
            (
                (0, "Radeon 8GB", 8 * 1024**3, "GPU-0000", (9, 0)),
                (1, "Radeon 24GB", 24 * 1024**3, "GPU-1111", (9, 0)),
            ),
            hip=True,
        )
        with (
            patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": "amd-rocm"}),
            patch.dict(sys.modules, {"torch": torch}),
            patch("platform.system", return_value="Linux"),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("ROCMExecutionProvider", "CPUExecutionProvider"), False),
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
        self.assertEqual(info.ordinal, 1)
        self.assertEqual(info.name, "Radeon 24GB")
        self.assertEqual(info.device_identity, "GPU-1111")
        self.assertEqual(providers[0], ("ROCMExecutionProvider", {"device_id": "1"}))

    def test_dml_keeps_dxgi_identity_and_does_not_use_cuda(self) -> None:
        adapters = (
            device_module.DxgiAdapterInfo(0, "NVIDIA", "LUID-0", 2 * 1024**3, 0),
            device_module.DxgiAdapterInfo(1, "Intel Arc", "LUID-1", 8 * 1024**3, 0),
        )
        changed = (
            device_module.DxgiAdapterInfo(0, "NVIDIA", "LUID-0", 2 * 1024**3, 0),
            device_module.DxgiAdapterInfo(1, "AMD Radeon", "LUID-2", 24 * 1024**3, 0),
        )
        cuda_calls: list[str] = []

        def fail_cuda(*_args: object, **_kwargs: object) -> None:
            cuda_calls.append("cuda")
            raise AssertionError("DML must not query CUDA")

        with (
            patch.dict(os.environ, {"MINI_BACKEND_ACCELERATION_PROFILE": "windows-directml"}),
            patch.dict(
                sys.modules,
                {
                    "torch": SimpleNamespace(
                        version=SimpleNamespace(hip=None, cuda=None),
                        cuda=SimpleNamespace(
                            is_available=fail_cuda,
                            device_count=fail_cuda,
                            mem_get_info=fail_cuda,
                        ),
                    )
                },
            ),
            patch.object(
                device_module,
                "_select_torch_cuda_ordinal",
                side_effect=fail_cuda,
            ),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(
                device_module, "_probe_dxgi_adapters", side_effect=(adapters, changed)
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
            identity = device_module.accelerator_identity()
        self.assertEqual(info.name, "Intel Arc")
        self.assertEqual(info.dxgi_index, 1)
        self.assertEqual(info.luid, "LUID-1")
        self.assertEqual(info.device_identity, "LUID-1")
        self.assertEqual(info.vram_gb, 8.0)
        self.assertIsNone(info.ordinal)
        self.assertEqual(providers[0], ("DmlExecutionProvider", {"device_id": "1"}))
        self.assertIn("LUID-1", identity)
        self.assertIn("|none|1|8.0", identity)
        self.assertEqual(cuda_calls, [])

    def test_nvml_reads_uuid_before_memory_and_rejects_mismatch(self) -> None:
        torch_info = device_module.TorchRuntimeInfo(
            "cuda", "RTX 4090", None, True, 1, "GPU-1111"
        )
        events: list[str] = []
        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: events.append("init") or 0,
            nvmlDeviceGetHandleByIndex_v2=lambda index, pointer: events.append(f"handle:{index}") or 0,
            nvmlDeviceGetUUID=lambda handle, buffer, size: events.append("uuid") or setattr(buffer, "value", b"GPU-9999") or 0,
            nvmlDeviceGetMemoryInfo=lambda handle, info: events.append("memory") or 0,
            nvmlShutdown=lambda: events.append("shutdown") or 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            result = device_module._probe_nvml_correlated_vram(
                torch_info.ordinal, torch_info.device_identity
            )
        self.assertIsNone(result)
        self.assertEqual(events, ["init", "handle:1", "uuid", "shutdown"])

    def test_fallback_vram_keeps_unknown_when_probe_fails(self) -> None:
        torch = self._fake_torch(
            ((0, "RTX", 8 * 1024**3, "GPU-0000", (9, 0)),)
        )
        torch.cuda.mem_get_info = lambda _ordinal: (_ for _ in ()).throw(RuntimeError("driver unavailable"))  # type: ignore[method-assign]
        info = device_module.TorchRuntimeInfo(
            "cuda", "RTX", None, True, 0, "GPU-0000"
        )
        with (
            patch.dict(sys.modules, {"torch": torch}),
            patch.object(
                device_module.ctypes, "CDLL", side_effect=OSError("no nvml")
            ),
        ):
            self.assertIsNone(device_module._probe_fallback_vram_gb(info))
            self.assertIsNone(device_module.get_free_vram_bytes(info))

    def test_probes_survive_cuda_availability_failure(self) -> None:
        def fail() -> None:
            raise RuntimeError("CUDA init failed")

        torch = self._fake_torch(
            ((0, "RTX", 8 * 1024**3, "GPU-0000", (9, 0)),)
        )
        torch.cuda.is_available = fail  # type: ignore[method-assign]
        info = device_module.TorchRuntimeInfo(
            "cuda", "RTX", None, True, 0, "GPU-0000"
        )
        with (
            patch.dict(sys.modules, {"torch": torch}),
            patch.object(
                device_module.ctypes, "CDLL", side_effect=OSError("no nvml")
            ),
        ):
            self.assertIsNone(device_module._probe_fallback_vram_gb(info))
            self.assertIsNone(device_module.get_free_vram_bytes(info))

    def test_cuda_legacy_evicts_cache_on_low_free_vram(self) -> None:
        info = device_module.DeviceInfo(
            name="RTX 5060",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            ordinal=1,
            device_identity="GPU-1111",
            acceleration_profile="nvidia-cuda-legacy",
        )
        with (
            patch.dict(sys.modules, {"torch": SimpleNamespace(cuda=SimpleNamespace(
                is_available=lambda: True,
                mem_get_info=lambda ordinal: (100 * 1024**2, 8 * 1024**3),
            ))}),
            patch.object(device_module.ctypes, "CDLL", side_effect=OSError("no nvml")),
        ):
            self.assertTrue(device_module.should_evict_gpu_caches(info))

    def test_nvml_device_is_probed_directly_for_missing_uuid_remap_and_failure(self) -> None:
        events: list[str] = []

        def make_nvml(
            uuid_result: int,
            memory_result: int,
            identities: dict[int, bytes] | None = None,
        ) -> object:
            def handle(index: int, _pointer: object) -> int:
                events.append(f"handle:{index}")
                return 0 if identities is None or index in identities else 1

            def uuid(_handle: object, buffer: object, _size: object) -> int:
                events.append("uuid")
                if identities is not None:
                    indexes = [event for event in events if event.startswith("handle:")]
                    buffer.value = identities[int(indexes[-1].split(":")[1])]  # type: ignore[attr-defined]
                return uuid_result

            def memory(_handle: object, info: object) -> int:
                events.append("memory")
                target = getattr(info, "_obj", info)
                target.total = 8 * 1024**3  # type: ignore[attr-defined]
                target.free = 3 * 1024**3  # type: ignore[attr-defined]
                return memory_result

            return SimpleNamespace(
                nvmlInit_v2=lambda: 0,
                nvmlDeviceGetHandleByIndex_v2=handle,
                nvmlDeviceGetUUID=uuid,
                nvmlDeviceGetMemoryInfo=memory,
                nvmlShutdown=lambda: 0,
            )

        missing = make_nvml(1, 0)
        with patch.object(device_module.ctypes, "CDLL", return_value=missing):
            self.assertIsNone(device_module._probe_nvml_device(1, "GPU-1111"))
        self.assertEqual(events, ["handle:1", "uuid"])

        events.clear()
        remapped = make_nvml(
            0,
            0,
            identities={0: b"GPU-0000", 1: b"GPU-1111"},
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=remapped):
            result = device_module._probe_nvml_device(1, "GPU-1111")
        self.assertEqual(result, ("GPU-1111", 8 * 1024**3, 3 * 1024**3))
        self.assertEqual(events, ["handle:1", "uuid", "memory"])

        events.clear()
        failed = make_nvml(0, 1, identities={1: b"GPU-1111"})
        with patch.object(device_module.ctypes, "CDLL", return_value=failed):
            self.assertIsNone(device_module._probe_nvml_device(1, "GPU-1111"))
        self.assertIn("memory", events)

    def test_eviction_survives_free_vram_probe_failure(self) -> None:
        info = device_module.DeviceInfo(
            name="RTX 5060",
            has_gpu=True,
            onnx_provider="CUDAExecutionProvider",
            available_onnx_providers=("CUDAExecutionProvider", "CPUExecutionProvider"),
            vram_gb=8.0,
            ordinal=1,
            device_identity="GPU-1111",
            acceleration_profile="nvidia-cuda",
        )

        def fail(_info: object) -> int | None:
            raise RuntimeError("driver unavailable")

        with patch.object(device_module, "get_free_vram_bytes", side_effect=fail):
            self.assertFalse(device_module.should_evict_gpu_caches(info))

    def test_nvml_rejects_missing_uuid_without_reading_memory(self) -> None:
        events: list[str] = []
        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: events.append("init") or 0,
            nvmlDeviceGetHandleByIndex_v2=lambda _index, _pointer: 0,
            nvmlDeviceGetUUID=lambda _handle, _buffer, _size: events.append("uuid") or 1,
            nvmlDeviceGetMemoryInfo=lambda _handle, _info: events.append("memory") or 0,
            nvmlShutdown=lambda: events.append("shutdown") or 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            result = device_module._probe_nvml_correlated_vram(1, "GPU-1111")
        self.assertIsNone(result)
        self.assertEqual(events, ["init", "uuid", "shutdown"])

    @staticmethod
    def _nvml_uuid_response(identity: bytes) -> object:
        def uuid(_handle: object, buffer: object, _size: object) -> int:
            buffer.value = identity  # type: ignore[attr-defined]
            return 0

        return uuid

    @staticmethod
    def _nvml_memory_response(total: int, free: int) -> object:
        def memory(_handle: object, info: object) -> int:
            target = getattr(info, "_obj", info)
            target.total = total  # type: ignore[attr-defined]
            target.free = free  # type: ignore[attr-defined]
            return 0

        return memory

    def test_nvml_accepts_bare_uuid_from_torch(self) -> None:
        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: 0,
            nvmlDeviceGetHandleByIndex_v2=lambda _index, _pointer: 0,
            nvmlDeviceGetUUID=self._nvml_uuid_response(b"GPU-1111"),
            nvmlDeviceGetMemoryInfo=self._nvml_memory_response(8 * 1024**3, 3 * 1024**3),
            nvmlShutdown=lambda: 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            result = device_module._probe_nvml_correlated_vram(1, "1111")
        self.assertEqual(result, (8 * 1024**3, 3 * 1024**3))

    def test_nvml_finds_uuid_on_remapped_index(self) -> None:
        identities = {0: b"GPU-0000", 1: b"GPU-1111"}
        queried: list[int] = []

        def handle(index: int, _pointer: object) -> int:
            queried.append(index)
            return 0

        def memory(_handle: object, info: object) -> int:
            target = getattr(info, "_obj", info)
            total, free = {
                0: (2 * 1024**3, 1 * 1024**3),
                1: (8 * 1024**3, 3 * 1024**3),
            }[queried[-1]]
            target.total = total  # type: ignore[attr-defined]
            target.free = free  # type: ignore[attr-defined]
            return 0

        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: 0,
            nvmlDeviceGetHandleByIndex_v2=handle,
            nvmlDeviceGetUUID=lambda _handle, buffer, _size: (
                setattr(buffer, "value", identities[queried[-1]]) or 0  # type: ignore[attr-defined]
            ),
            nvmlDeviceGetMemoryInfo=memory,
            nvmlShutdown=lambda: 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            result = device_module._probe_nvml_vram_for_identity(
                "GPU-1111", (0, 1)
            )
        self.assertEqual(queried, [0, 1])
        self.assertEqual(result, (8 * 1024**3, 3 * 1024**3))

    def test_nvml_memory_failure_keeps_vram_unknown(self) -> None:
        def memory(_handle: object, _info: object) -> int:
            return 1

        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: 0,
            nvmlDeviceGetHandleByIndex_v2=lambda _index, _pointer: 0,
            nvmlDeviceGetUUID=self._nvml_uuid_response(b"GPU-1111"),
            nvmlDeviceGetMemoryInfo=memory,
            nvmlShutdown=lambda: 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            self.assertIsNone(device_module._probe_nvml_correlated_vram(1, "GPU-1111"))
            self.assertIsNone(device_module._probe_fallback_vram_gb(
                device_module.TorchRuntimeInfo("cuda", "RTX", None, True, 1, "GPU-1111")
            ))

    def test_nvml_accepts_correlated_uuid(self) -> None:
        nvml = SimpleNamespace(
            nvmlInit_v2=lambda: 0,
            nvmlDeviceGetHandleByIndex_v2=lambda _index, _pointer: 0,
            nvmlDeviceGetUUID=self._nvml_uuid_response(b"GPU-1111"),
            nvmlDeviceGetMemoryInfo=self._nvml_memory_response(8 * 1024**3, 3 * 1024**3),
            nvmlShutdown=lambda: 0,
        )
        with patch.object(device_module.ctypes, "CDLL", return_value=nvml):
            result = device_module._probe_nvml_correlated_vram(1, "GPU-1111")
        self.assertEqual(result, (8 * 1024**3, 3 * 1024**3))

    def test_eviction_does_not_import_cuda_probe_for_non_nvidia(self) -> None:
        info = device_module.DeviceInfo(
            name="Intel Arc",
            has_gpu=True,
            onnx_provider="DmlExecutionProvider",
            available_onnx_providers=("DmlExecutionProvider", "CPUExecutionProvider"),
            vram_gb=100.0,
            ordinal=None,
            device_identity="LUID-1",
            dxgi_index=1,
            acceleration_profile="windows-directml",
        )
        with patch.object(device_module, "get_free_vram_bytes") as probe:
            self.assertFalse(device_module.should_evict_gpu_caches(info))
        probe.assert_not_called()


class OpenVinoAndDirectMlParityTests(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
        device_module.reset_device_runtime_cache()
        self.addCleanup(device_module.reset_device_runtime_cache)

    def test_openvino_cpu_only_reports_cpu_with_explicit_fallback(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "probe_openvino_targets", return_value=("CPU",)),
        ):
            info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.name, "CPU")
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.fallback_reason, "openvino_gpu_unavailable")
        self.assertEqual(device_module.get_onnx_execution_providers(info), ["CPUExecutionProvider"])

    def test_openvino_auto_profile_skips_cpu_only_wheel(self) -> None:
        with (
            patch("platform.system", return_value="Linux"),
            patch("platform.machine", return_value="x86_64"),
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "probe_openvino_targets", return_value=("CPU",)),
        ):
            info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.acceleration_profile, "cpu")
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")

    def test_openvino_single_gpu_passes_device_type(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "probe_openvino_targets", return_value=("CPU", "GPU")),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)

        self.assertTrue(info.has_gpu)
        self.assertEqual(info.onnx_provider, "OpenVINOExecutionProvider")
        self.assertEqual(info.device_identity, "openvino:GPU")
        self.assertIsNone(info.fallback_reason)
        self.assertEqual(
            providers,
            [("OpenVINOExecutionProvider", {"device_type": "GPU"}), "CPUExecutionProvider"],
        )

    def test_openvino_multiple_gpus_picks_wheel_target_without_using_dxgi_index(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(
                device_module,
                "_probe_dxgi_adapters",
                return_value=(
                    device_module.DxgiAdapterInfo(2, "Intel Arc A770", "LUID-2", 16 * 1024**3, 0),
                ),
            ),
            patch.object(
                device_module,
                "probe_openvino_targets",
                return_value=("CPU", "GPU.1", "GPU.0"),
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)

        self.assertTrue(info.has_gpu)
        self.assertEqual(info.device_identity, "openvino:GPU.0")
        self.assertEqual(
            providers,
            [("OpenVINOExecutionProvider", {"device_type": "GPU.0"}), "CPUExecutionProvider"],
        )

    def test_openvino_missing_provider_does_not_leak_unrelated_cuda_torch(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(
                device_module,
                "_detect_torch_device",
                return_value=device_module.TorchRuntimeInfo("cuda", "RTX 4090", 24.0, True, 0, "GPU-0"),
            ),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CPUExecutionProvider",), False),
            ),
        ):
            info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.fallback_reason, "openvino_provider_unavailable")

    def test_openvino_absent_plugin_does_not_claim_gpu(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "probe_openvino_targets", return_value=None),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.name, "CPU")
        self.assertIsNone(info.device_identity)
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(info.fallback_reason, "openvino_runtime_unavailable")
        self.assertEqual(providers, ["CPUExecutionProvider"])

    def test_openvino_auto_profile_skips_absent_plugin(self) -> None:
        with (
            patch("platform.system", return_value="Linux"),
            patch("platform.machine", return_value="x86_64"),
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "probe_openvino_targets", return_value=None),
        ):
            info = device_module.get_device_info()

        self.assertFalse(info.has_gpu)
        self.assertEqual(info.acceleration_profile, "cpu")
        self.assertEqual(info.onnx_provider, "CPUExecutionProvider")

    def test_openvino_options_use_consolidated_device_info_without_reprobing(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "intel-openvino"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("OpenVINOExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(
                device_module,
                "probe_openvino_targets",
                return_value=("CPU", "GPU.1"),
            ),
        ):
            saved_info = device_module.get_device_info()

        self.assertEqual(saved_info.device_identity, "openvino:GPU.1")
        device_module.reset_device_runtime_cache()
        with patch.object(
            device_module,
            "probe_openvino_targets",
            side_effect=AssertionError("must not re-probe OpenVINO targets"),
        ):
            providers = device_module.get_onnx_execution_providers(saved_info)

        self.assertEqual(
            providers,
            [("OpenVINOExecutionProvider", {"device_type": "GPU.1"}), "CPUExecutionProvider"],
        )

    def test_webgpu_alternative_is_distinct_from_directml_and_does_not_leak_dxgi(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "windows-directml"
        dxgi_adapters = (
            device_module.DxgiAdapterInfo(1, "NVIDIA GeForce RTX 4060", "LUID-1", 8 * 1024**3, 0),
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(device_module, "_probe_dxgi_adapters", return_value=dxgi_adapters) as dxgi_probe,
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=((device_module.WEBGPU_PROVIDER, "CPUExecutionProvider"), False),
            ),
        ):
            info = device_module.get_device_info()
            providers = device_module.get_onnx_execution_providers(info)
            payload = device_module.build_device_payload(info)

        dxgi_probe.assert_not_called()
        self.assertEqual(device_module.WEBGPU_PROVIDER, "WebGpuExecutionProvider")
        self.assertTrue(info.has_gpu)
        self.assertEqual(info.onnx_provider, "WebGpuExecutionProvider")
        self.assertEqual(info.name, "Windows GPU (WebGPU)")
        self.assertIsNone(info.device_identity)
        self.assertIsNone(info.dxgi_index)
        self.assertIsNone(info.luid)
        self.assertIsNone(info.vram_gb)
        self.assertEqual(info.fallback_reason, "onnx_directml_fallback_to_webgpu")
        self.assertEqual(providers, ["WebGpuExecutionProvider", "CPUExecutionProvider"])
        self.assertTrue(payload["webgpu_available"])

    def test_webgpu_auto_profile_uses_runtime_provider_spelling(self) -> None:
        with (
            patch("platform.system", return_value="Windows"),
            patch("platform.machine", return_value="AMD64"),
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(device_module, "_probe_dxgi_adapters", return_value=()) as dxgi_probe,
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("WebGpuExecutionProvider", "CPUExecutionProvider"), False),
            ),
        ):
            info = device_module.get_device_info()

        dxgi_probe.assert_not_called()
        self.assertTrue(info.has_gpu)
        self.assertEqual(info.acceleration_profile, "windows-directml")
        self.assertEqual(info.onnx_provider, "WebGpuExecutionProvider")

    def test_coreml_is_independent_of_torch_mps(self) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "apple-mps"
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CoreMLExecutionProvider", "CPUExecutionProvider"), False),
            ),
        ):
            coreml_only = device_module.get_device_info()
            coreml_providers = device_module.get_onnx_execution_providers(coreml_only)

        self.assertTrue(coreml_only.has_gpu)
        self.assertEqual(coreml_only.onnx_provider, "CoreMLExecutionProvider")
        self.assertIsNone(coreml_only.fallback_reason)
        self.assertEqual(coreml_providers, ["CoreMLExecutionProvider", "CPUExecutionProvider"])

        device_module.reset_device_runtime_cache()
        with (
            patch.object(
                device_module,
                "_detect_torch_device",
                return_value=device_module.TorchRuntimeInfo("mps", "Apple Silicon GPU", None, True),
            ),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CPUExecutionProvider",), False),
            ),
        ):
            mps_only = device_module.get_device_info()
            mps_providers = device_module.get_onnx_execution_providers(mps_only)

        self.assertTrue(mps_only.has_gpu)
        self.assertEqual(mps_only.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(mps_only.fallback_reason, "coreml_only_for_onnx")
        self.assertEqual(mps_providers, ["CPUExecutionProvider"])

    def test_verified_capabilities_on_divergent_local_selection_preserves_verified_adapter_and_arena(
        self,
    ) -> None:
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda"
        local_gpu1 = device_module.TorchRuntimeInfo(
            backend="cuda",
            device_name="GPU 1",
            vram_gb=12.0,
            has_gpu=True,
            ordinal=1,
            device_identity="GPU-1111",
        )
        for device_name, vram_gb, expected_name, expected_vram in (
            ("GPU 0", 4.0, "GPU 0", 4.0),
            (None, None, "NVIDIA CUDA", None),
        ):
            with self.subTest(device_name=device_name, vram_gb=vram_gb):
                device_module.set_verified_gpu_capabilities(
                    device_module.VerifiedGpuCapabilities(
                        profile="nvidia-cuda",
                        onnx_ok=True,
                        onnx_provider="CUDAExecutionProvider",
                        torch_ok=True,
                        torch_backend="cuda",
                        ordinal=0,
                        device_identity="GPU-0000",
                        device_name=device_name,
                        vram_gb=vram_gb,
                        onnx_status="verified",
                        torch_status="verified",
                    )
                )
                with (
                    patch.object(device_module, "_detect_torch_device", return_value=local_gpu1),
                    patch.object(
                        device_module,
                        "_detect_onnx_providers",
                        return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
                    ),
                ):
                    info = device_module.get_device_info()
                    providers = device_module.get_onnx_execution_providers(info)

                self.assertEqual(info.ordinal, 0)
                self.assertEqual(info.device_identity, "GPU-0000")
                self.assertEqual(info.name, expected_name)
                self.assertEqual(info.vram_gb, expected_vram)
                self.assertNotEqual(info.name, "GPU 1")
                self.assertNotEqual(info.vram_gb, 12.0)
                self.assertEqual(
                    providers,
                    [
                        (
                            "CUDAExecutionProvider",
                            {"arena_extend_strategy": "kSameAsRequested", "device_id": "0"},
                        ),
                        "CPUExecutionProvider",
                    ],
                )

    def test_verified_directml_with_divergent_cuda_auto_redetection_does_not_publish_cuda(
        self,
    ) -> None:
        os.environ.pop("MINI_BACKEND_ACCELERATION_PROFILE", None)
        os.environ.pop("MINI_BACKEND_FORCE_DEVICE", None)
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="windows-directml",
                onnx_ok=True,
                onnx_provider="DmlExecutionProvider",
                torch_ok=False,
                torch_backend=None,
                dxgi_index=0,
                device_identity="LUID-0",
                onnx_status="verified",
                torch_status="not_applicable",
            )
        )
        local_cuda = device_module.TorchRuntimeInfo(
            backend="cuda",
            device_name="RTX 4090",
            vram_gb=24.0,
            has_gpu=True,
            ordinal=0,
            device_identity="GPU-0000",
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=local_cuda),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            diverged = device_module.get_device_info()

        self.assertNotEqual(diverged.acceleration_profile, "nvidia-cuda")
        self.assertFalse(diverged.has_gpu)
        self.assertFalse(diverged.torch_gpu_available)
        self.assertFalse(diverged.onnx_gpu_available)
        self.assertEqual(diverged.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(diverged.fallback_reason, "gpu_probe_reverification_required")

        # After a fresh CUDA probe for the new generation, CUDA publishes normally.
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="nvidia-cuda",
                onnx_ok=True,
                onnx_provider="CUDAExecutionProvider",
                torch_ok=True,
                torch_backend="cuda",
                ordinal=0,
                device_identity="GPU-0000",
                device_name="RTX 4090",
                vram_gb=24.0,
                onnx_status="verified",
                torch_status="verified",
            )
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=local_cuda),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            reverified = device_module.get_device_info()

        self.assertEqual(reverified.acceleration_profile, "nvidia-cuda")
        self.assertTrue(reverified.has_gpu)
        self.assertTrue(reverified.torch_gpu_available)
        self.assertTrue(reverified.onnx_gpu_available)

    def test_verified_onnx_only_without_identity_preserves_unknown_vram_and_conservative_arena(
        self,
    ) -> None:
        # CUDA ONNX-only child with no ordinal/identity must not inherit local GPU 1's 12 GiB.
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda"
        local_gpu1 = device_module.TorchRuntimeInfo(
            backend="cuda",
            device_name="GPU 1",
            vram_gb=12.0,
            has_gpu=True,
            ordinal=1,
            device_identity="GPU-1111",
        )
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="nvidia-cuda",
                onnx_ok=True,
                onnx_provider="CUDAExecutionProvider",
                torch_ok=False,
                torch_backend=None,
                ordinal=None,
                device_identity=None,
                device_name=None,
                vram_gb=None,
                onnx_status="verified",
                torch_status="failed",
                reason_code="gpu_probe_torch_failed_to_cpu",
            )
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=local_gpu1),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            cuda_info = device_module.get_device_info()
            cuda_providers = device_module.get_onnx_execution_providers(cuda_info)

        self.assertTrue(cuda_info.has_gpu)
        self.assertTrue(cuda_info.onnx_gpu_available)
        self.assertFalse(cuda_info.torch_gpu_available)
        self.assertEqual(cuda_info.name, "NVIDIA CUDA")
        self.assertIsNone(cuda_info.vram_gb)
        self.assertIsNone(cuda_info.ordinal)
        self.assertIsNone(cuda_info.device_identity)
        self.assertEqual(
            cuda_providers,
            [
                ("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"}),
                "CPUExecutionProvider",
            ],
        )

        # DirectML child without DXGI metadata must not inherit local DXGI 12 GiB adapter.
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "windows-directml"
        local_dxgi = (
            device_module.DxgiAdapterInfo(1, "Discrete GPU 1", "LUID-1", 12 * 1024**3, 0),
        )
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="windows-directml",
                onnx_ok=True,
                onnx_provider="DmlExecutionProvider",
                torch_ok=False,
                torch_backend=None,
                dxgi_index=None,
                device_identity=None,
                device_name=None,
                vram_gb=None,
                luid=None,
                onnx_status="verified",
                torch_status="not_applicable",
            )
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("DmlExecutionProvider", "CPUExecutionProvider"), False),
            ),
            patch.object(device_module, "_probe_dxgi_adapters", return_value=local_dxgi),
        ):
            dml_info = device_module.get_device_info()
            dml_providers = device_module.get_onnx_execution_providers(dml_info)

        self.assertTrue(dml_info.has_gpu)
        self.assertEqual(dml_info.name, "Windows GPU (DirectML)")
        self.assertIsNone(dml_info.vram_gb)
        self.assertIsNone(dml_info.dxgi_index)
        self.assertIsNone(dml_info.luid)
        self.assertIsNone(dml_info.device_identity)
        self.assertEqual(dml_providers, ["DmlExecutionProvider", "CPUExecutionProvider"])

    def test_get_device_info_race_with_set_verified_never_repopulates_stale_cache(
        self,
    ) -> None:
        import threading

        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda"
        device_module.reset_device_runtime_cache()

        entered_read = threading.Barrier(2, timeout=5.0)
        published_verified = threading.Barrier(2, timeout=5.0)

        old_gpu = device_module.TorchRuntimeInfo(
            backend="cuda",
            device_name="Stale GPU 0",
            vram_gb=12.0,
            has_gpu=True,
            ordinal=0,
            device_identity="GPU-OLD",
        )
        detect_count = 0

        def detect_torch() -> device_module.TorchRuntimeInfo:
            nonlocal detect_count
            detect_count += 1
            if detect_count == 1:
                entered_read.wait()
                published_verified.wait()
            return old_gpu

        thread_a_results: list[device_module.DeviceInfo] = []
        thread_errors: list[BaseException] = []

        def reader_thread() -> None:
            try:
                thread_a_results.append(device_module.get_device_info())
            except BaseException as exc:  # noqa: BLE001
                thread_errors.append(exc)

        with (
            patch.object(device_module, "_detect_torch_device", side_effect=detect_torch),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            reader = threading.Thread(target=reader_thread)
            reader.start()
            entered_read.wait()
            device_module.set_verified_gpu_capabilities(
                device_module.VerifiedGpuCapabilities(
                    profile="nvidia-cuda", onnx_ok=False, onnx_provider=None,
                    torch_ok=True, torch_backend="cuda", ordinal=0,
                    onnx_status="failed", torch_status="verified",
                )
            )
            device_module.set_verified_gpu_capabilities(
                device_module.VerifiedGpuCapabilities(
                    profile="nvidia-cuda",
                    onnx_ok=True,
                    onnx_provider="CUDAExecutionProvider",
                    torch_ok=True,
                    torch_backend="cuda",
                    ordinal=1,
                    device_identity="GPU-NEW",
                    device_name="Verified GPU 1",
                    vram_gb=4.0,
                    onnx_status="verified",
                    torch_status="verified",
                )
            )
            published_verified.wait()
            reader.join(timeout=5.0)
            self.assertFalse(reader.is_alive())
            self.assertEqual(thread_errors, [])
            after = device_module.get_device_info()

        self.assertIs(thread_a_results[0], after)
        self.assertEqual(after.name, "Verified GPU 1")
        self.assertEqual(after.ordinal, 1)
        self.assertEqual(after.device_identity, "GPU-NEW")
        self.assertEqual(after.vram_gb, 4.0)

    def test_verified_ep_reconciles_with_local_inventory_before_publishing(
        self,
    ) -> None:
        local_cuda = device_module.TorchRuntimeInfo(
            backend="cuda",
            device_name="RTX 4090",
            vram_gb=24.0,
            has_gpu=True,
            ordinal=0,
            device_identity="GPU-0000",
        )

        # Case 1: TRT verified + Torch CUDA verified, but local ONNX inventory only has CUDA+CPU.
        # Parent must not declare TRT active while delivering CUDA; ONNX is disabled while Torch stays valid.
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-tensorrt"
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="nvidia-tensorrt",
                onnx_ok=True,
                onnx_provider="TensorrtExecutionProvider",
                torch_ok=True,
                torch_backend="cuda",
                ordinal=0,
                device_identity="GPU-0000",
                device_name="RTX 4090",
                vram_gb=24.0,
                onnx_status="verified",
                torch_status="verified",
            )
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=local_cuda),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CUDAExecutionProvider", "CPUExecutionProvider"), True),
            ),
        ):
            trt_diverged = device_module.get_device_info()
            trt_providers = device_module.get_onnx_execution_providers(trt_diverged)

        self.assertTrue(trt_diverged.has_gpu)
        self.assertTrue(trt_diverged.torch_gpu_available)
        self.assertFalse(trt_diverged.onnx_gpu_available)
        self.assertEqual(trt_diverged.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(trt_diverged.fallback_reason, "gpu_probe_reverification_required")
        self.assertEqual(trt_providers, ["CPUExecutionProvider"])

        # Case 2: CUDA ONNX verified (Torch failed), but local ONNX inventory is CPU-only.
        # Parent must not publish has_gpu=True / onnx_gpu_available=True while delivering CPU.
        os.environ["MINI_BACKEND_ACCELERATION_PROFILE"] = "nvidia-cuda"
        device_module.set_verified_gpu_capabilities(
            device_module.VerifiedGpuCapabilities(
                profile="nvidia-cuda",
                onnx_ok=True,
                onnx_provider="CUDAExecutionProvider",
                torch_ok=False,
                torch_backend=None,
                ordinal=None,
                device_identity=None,
                onnx_status="verified",
                torch_status="failed",
                reason_code="gpu_probe_torch_failed_to_cpu",
            )
        )
        with (
            patch.object(device_module, "_detect_torch_device", return_value=(False, "CPU", None)),
            patch.object(
                device_module,
                "_detect_onnx_providers",
                return_value=(("CPUExecutionProvider",), False),
            ),
        ):
            cuda_diverged = device_module.get_device_info()
            cuda_providers = device_module.get_onnx_execution_providers(cuda_diverged)

        self.assertFalse(cuda_diverged.has_gpu)
        self.assertFalse(cuda_diverged.onnx_gpu_available)
        self.assertFalse(cuda_diverged.torch_gpu_available)
        self.assertEqual(cuda_diverged.acceleration_profile, "cpu")
        self.assertEqual(cuda_diverged.onnx_provider, "CPUExecutionProvider")
        self.assertEqual(cuda_diverged.fallback_reason, "gpu_probe_reverification_required")
        self.assertEqual(cuda_providers, ["CPUExecutionProvider"])


if __name__ == "__main__":
    unittest.main()
