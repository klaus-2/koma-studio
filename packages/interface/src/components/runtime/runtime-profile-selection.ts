export const KNOWN_RUNTIME_PROFILES = [
  "cpu",
  "nvidia-cuda",
  "nvidia-cuda-legacy",
  "nvidia-tensorrt",
  "apple-mps",
  "amd-rocm",
  "intel-openvino",
  "windows-directml",
] as const;

export type KnownRuntimeProfile = (typeof KNOWN_RUNTIME_PROFILES)[number];

interface RuntimeProfileDisplayLabels {
  readonly full: string;
  readonly compact: string;
}

const RUNTIME_PROFILE_LABELS: Readonly<Record<KnownRuntimeProfile, RuntimeProfileDisplayLabels>> = {
  cpu: { full: "CPU", compact: "CPU" },
  "nvidia-cuda": { full: "NVIDIA CUDA", compact: "CUDA" },
  "nvidia-cuda-legacy": { full: "NVIDIA CUDA Legacy", compact: "CUDA Legacy" },
  "nvidia-tensorrt": { full: "NVIDIA TensorRT", compact: "TensorRT" },
  "apple-mps": { full: "Apple MPS", compact: "Apple MPS" },
  "amd-rocm": { full: "AMD ROCm", compact: "AMD ROCm" },
  "intel-openvino": { full: "Intel OpenVINO", compact: "OpenVINO" },
  "windows-directml": { full: "Windows DirectML", compact: "DirectML" },
};

export const isKnownRuntimeProfile = (profile: string): profile is KnownRuntimeProfile =>
  Object.prototype.hasOwnProperty.call(RUNTIME_PROFILE_LABELS, profile);

const normalizeProfileId = (profile: string | null | undefined): string =>
  typeof profile === "string" ? profile.trim() : "";

export const formatRuntimeProfileLabel = (profile: string | null | undefined): string => {
  const normalized = normalizeProfileId(profile);
  if (!normalized) {
    return "Unknown";
  }
  return isKnownRuntimeProfile(normalized)
    ? RUNTIME_PROFILE_LABELS[normalized].full
    : normalized;
};

export const formatRuntimeProfileCompactLabel = (profile: string | null | undefined): string => {
  const normalized = normalizeProfileId(profile);
  if (!normalized) {
    return "Unknown";
  }
  return isKnownRuntimeProfile(normalized)
    ? RUNTIME_PROFILE_LABELS[normalized].compact
    : normalized;
};

export interface RuntimeProfileSelectionOption {
  profile: string;
  recommended: boolean;
}

export const resolveRecommendedSelectableProfile = (
  artifacts: RuntimeProfileSelectionOption[],
  recommendedProfile: string | null | undefined,
): string | null => {
  if (artifacts.length === 0) {
    return null;
  }

  const normalizedRecommended = normalizeProfileId(recommendedProfile);
  if (normalizedRecommended) {
    const exactMatch = artifacts.find((artifact) => artifact.profile === normalizedRecommended);
    if (exactMatch) {
      return exactMatch.profile;
    }
  }

  const manifestRecommended = artifacts.find((artifact) => artifact.recommended);
  if (manifestRecommended) {
    return manifestRecommended.profile;
  }

  return artifacts[0]?.profile ?? null;
};
