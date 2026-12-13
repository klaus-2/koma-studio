import { test } from "vitest";
import assert from "node:assert/strict";

import {
  formatRuntimeProfileCompactLabel,
  formatRuntimeProfileLabel,
  resolveRecommendedSelectableProfile,
} from "./runtime-profile-selection.ts";

test("resolveRecommendedSelectableProfile returns the exact recommended profile when it exists in the artifacts list", () => {
  const profile = resolveRecommendedSelectableProfile(
    [
      { profile: "cpu", recommended: false },
      { profile: "nvidia-cuda-legacy", recommended: true },
    ],
    "nvidia-cuda-legacy",
  );

  assert.equal(profile, "nvidia-cuda-legacy");
});

test("resolveRecommendedSelectableProfile falls back to the manifest recommended entry when the explicit recommendation is unavailable", () => {
  const profile = resolveRecommendedSelectableProfile(
    [
      { profile: "cpu", recommended: false },
      { profile: "intel-openvino", recommended: true },
    ],
    "nvidia-cuda-legacy",
  );

  assert.equal(profile, "intel-openvino");
});

test("resolveRecommendedSelectableProfile returns null when the artifact list is empty", () => {
  assert.equal(resolveRecommendedSelectableProfile([], "nvidia-cuda"), null);
  assert.equal(resolveRecommendedSelectableProfile([], "cpu"), null);
});

test("centralized profile formatters cover all eight official IDs and never turn unknown into CPU", () => {
  const expected: ReadonlyArray<readonly [string, string, string]> = [
    ["cpu", "CPU", "CPU"],
    ["nvidia-cuda", "NVIDIA CUDA", "CUDA"],
    ["nvidia-cuda-legacy", "NVIDIA CUDA Legacy", "CUDA Legacy"],
    ["nvidia-tensorrt", "NVIDIA TensorRT", "TensorRT"],
    ["apple-mps", "Apple MPS", "Apple MPS"],
    ["amd-rocm", "AMD ROCm", "AMD ROCm"],
    ["intel-openvino", "Intel OpenVINO", "OpenVINO"],
    ["windows-directml", "Windows DirectML", "DirectML"],
  ];

  for (const [id, fullLabel, compactLabel] of expected) {
    assert.equal(formatRuntimeProfileLabel(id), fullLabel);
    assert.equal(formatRuntimeProfileCompactLabel(id), compactLabel);
  }

  assert.equal(formatRuntimeProfileLabel("vulkan-experimental"), "vulkan-experimental");
  assert.equal(formatRuntimeProfileCompactLabel("vulkan-experimental"), "vulkan-experimental");
  assert.notEqual(formatRuntimeProfileLabel("vulkan-experimental"), "CPU");
  assert.notEqual(formatRuntimeProfileCompactLabel(""), "CPU");
  assert.notEqual(formatRuntimeProfileLabel(null), "CPU");
});
