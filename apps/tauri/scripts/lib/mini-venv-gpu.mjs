/**
 * GPU-specific provisioning rules the requirements files cannot express.
 *
 * Two failure modes motivated this module:
 *
 * 1. `onnxruntime` (CPU) and `onnxruntime-gpu` (GPU) share one package
 *    namespace. Installing one while the other is present silently replaces
 *    the shared `onnxruntime/` files, so a venv provisioned for a CUDA profile
 *    can import a CPU-only runtime and lose `CUDAExecutionProvider` without
 *    pip ever reporting a conflict. The conflicting variant has to be
 *    uninstalled and the pinned wheel force-reinstalled.
 * 2. PyPI's Windows torch wheels are CPU-only; CUDA builds live on the
 *    PyTorch wheel index. A CUDA-profile install that lets pip resolve
 *    `torch>=2.5.0` against PyPI on Windows bakes in a CPU torch.
 */

/** Profiles whose ONNX runtime must expose `CUDAExecutionProvider`. */
export const requiresNvidiaProviderProbe = (profile) =>
    typeof profile === "string" && profile.startsWith("nvidia-");

/**
 * The CUDA-provider assertion appended to the import probe for NVIDIA
 * profiles. Canonical copy: the Electron shell's probe
 * (apps/electron/scripts/mini-venv-probe.mjs) embeds the same snippet and a
 * parity test pins the two together.
 */
export const CUDA_PROVIDER_PROBE_SNIPPET = `
providers = onnxruntime.get_available_providers()
if "CUDAExecutionProvider" not in providers:
    raise SystemExit("onnxruntime has no CUDAExecutionProvider; providers: " + repr(providers))`;

/**
 * The ONNX Runtime requirement line a resolved requirements set pins, verbatim.
 *
 * The LAST match wins: `-r` includes are expanded before the profile file's
 * own lines, so a modern profile's `onnxruntime-gpu` pin always follows the
 * base set's CPU `onnxruntime` line. Taking the first match would read the
 * CPU pin as the profile's choice and the repair step would uninstall the
 * GPU wheel it is meant to protect.
 */
export const resolveOnnxruntimeRequirement = (lines) =>
    lines.findLast((entry) => /^onnxruntime(?:-gpu)?\b/i.test(entry)) ?? null;

/** `onnxruntime-gpu==1.18.1` → `"onnxruntime-gpu"`; unrecognized → null. */
export const onnxruntimeVariantOf = (requirement) => {
    // The lookahead keeps `onnxruntime-openvino` (a different distribution)
    // from matching as the `onnxruntime` variant.
    const match = /^(onnxruntime(?:-gpu)?)(?=[=<>!~\s]|$)/i.exec(requirement ?? "");
    return match ? match[1].toLowerCase() : null;
};

/** The ONNX Runtime distribution that must not be co-installed with *variant*. */
export const conflictingOnnxruntimeVariant = (variant) => {
    if (variant === "onnxruntime-gpu") return "onnxruntime";
    if (variant === "onnxruntime") return "onnxruntime-gpu";
    return null;
};

/** Drop the torch lines a Windows CUDA-profile install must not feed to PyPI. */
export const withoutTorchLines = (lines) =>
    lines.filter((entry) => !/^(torch|torchvision)\b/i.test(entry));

/**
 * Whether *name* resolves in the venv's installed distribution metadata.
 *
 * Deliberately dist-info presence, not importability: the clobbered state
 * keeps its dist-info readable while the shared `onnxruntime/` files belong
 * to the other variant, which is exactly the state the repair exists for.
 */
export const isPackageInstalled = ({ pythonPath, name, spawnSync }) => {
    const result = spawnSync(
        pythonPath,
        [
            "-c",
            "import importlib.metadata as metadata\nimport sys\ntry:\n    metadata.version(sys.argv[1])\nexcept metadata.PackageNotFoundError:\n    raise SystemExit(1)",
            name,
        ],
        { stdio: "ignore", timeout: 120_000 },
    );
    return !result.error && result.status === 0;
};

/**
 * CUDA 13 wheel index for modern NVIDIA GPUs (Turing and newer, plus Blackwell).
 * Pascal-era cards are not supported here: they use {@link TORCH_CUDA_LEGACY_INDEX_URL}.
 */
export const TORCH_CUDA_INDEX_URL = "https://download.pytorch.org/whl/cu130";

/** CUDA 11.8 wheel index for the `nvidia-cuda-legacy` profile (Pascal-era GPUs). */
export const TORCH_CUDA_LEGACY_INDEX_URL = "https://download.pytorch.org/whl/cu118";

/** Pinned CUDA 13 wheel specs for the modern NVIDIA profiles. */
export const TORCH_CUDA_SPECS = Object.freeze(["torch==2.14.1", "torchvision==0.29.1"]);

/** Unpinned specs: the legacy index only carries the cu118 build line. */
export const TORCH_CUDA_LEGACY_SPECS = Object.freeze(["torch", "torchvision"]);

/** Modern NVIDIA profiles that install the pinned CUDA 13 stack. */
const MODERN_CUDA_PROFILES = new Set(["nvidia-cuda", "nvidia-tensorrt"]);

/**
 * The PyTorch wheel index a Windows CUDA-profile install must use, or `null`
 * when the profile does not override PyPI.
 *
 * @param {string | null | undefined} profile
 * @returns {string | null}
 */
export const torchIndexUrlForProfile = (profile) => {
    if (profile === "nvidia-cuda-legacy") return TORCH_CUDA_LEGACY_INDEX_URL;
    if (typeof profile === "string" && MODERN_CUDA_PROFILES.has(profile)) {
        return TORCH_CUDA_INDEX_URL;
    }
    return null;
};

/**
 * The torch/torchvision specs a profile installs.
 *
 * Profiles without their own CUDA index keep the unpinned legacy specs, which
 * is what the requirements files pin for them.
 *
 * @param {string | null | undefined} profile
 * @returns {readonly string[]}
 */
export const torchInstallSpecsForProfile = (profile) => {
    if (typeof profile === "string" && MODERN_CUDA_PROFILES.has(profile)) {
        return TORCH_CUDA_SPECS;
    }
    return TORCH_CUDA_LEGACY_SPECS;
};

/**
 * The `torch.version.cuda` major a profile's wheel must report (`"11."`,
 * `"13."`), or `""` when the profile has no CUDA torch requirement.
 *
 * @param {string | null | undefined} profile
 * @returns {string}
 */
const torchCudaMajorPrefixForProfile = (profile) => {
    if (profile === "nvidia-cuda-legacy") return "11.";
    if (typeof profile === "string" && MODERN_CUDA_PROFILES.has(profile)) return "13.";
    return "";
};

/**
 * Whether an installed torch reports the CUDA major its profile requires.
 *
 * An empty or non-string reading (torch missing, CPU-only, or a query that
 * failed) never matches, so the caller reinstalls instead of trusting it.
 *
 * @param {string | null | undefined} profile
 * @param {unknown} torchCuda
 * @returns {boolean}
 */
export const torchCudaVersionMatchesProfile = (profile, torchCuda) => {
    const prefix = torchCudaMajorPrefixForProfile(profile);
    return prefix !== "" && typeof torchCuda === "string" && torchCuda.startsWith(prefix);
};

/**
 * Python appended to the import probe that rejects a torch whose
 * `torch.version.cuda` major disagrees with the profile. Other profiles get
 * the empty string, so the probe stays exactly the CUDA-provider assertion.
 *
 * @param {string | null | undefined} profile
 * @returns {string}
 */
export const torchCudaProbeSnippetForProfile = (profile) => {
    const prefix = torchCudaMajorPrefixForProfile(profile);
    if (prefix === "") return "";
    return `
torch_cuda = getattr(torch, "version", None) and torch.version.cuda or ""
if not str(torch_cuda).startswith(${JSON.stringify(prefix)}):
    raise SystemExit("torch CUDA " + repr(torch_cuda) + " does not match profile ${profile} (expected ${prefix}x)")`;
};

/** pip flags that keep a multi-GB wheel download alive past the 15 s default. */
export const PIP_DOWNLOAD_ARGS = Object.freeze(["--timeout", "120", "--retries", "10"]);

/** Outer attempts around one pip invocation, mirroring the backend provisioner. */
export const PIP_INSTALL_MAX_ATTEMPTS = 3;

/**
 * Run `fn` up to `maxAttempts` times, waiting `min(20 s, baseDelayMs * attempt)`
 * between failures — the same linear backoff the backend provisioner uses.
 *
 * The last error is rethrown unchanged once the attempts run out, and a
 * non-positive `maxAttempts` fails before the first call instead of looping.
 *
 * @template T
 * @param {{ maxAttempts?: number, baseDelayMs?: number, sleep: (ms: number) => void, onRetry?: (info: { attempt: number, delayMs: number, error: unknown }) => void, fn: () => T }} options
 * @returns {T}
 */
export const runWithRetries = ({
    maxAttempts = PIP_INSTALL_MAX_ATTEMPTS,
    baseDelayMs = 5000,
    sleep,
    onRetry,
    fn,
}) => {
    if (!(maxAttempts >= 1)) {
        throw new Error(`runWithRetries needs at least one attempt, got ${maxAttempts}`);
    }
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            return fn();
        } catch (error) {
            lastError = error;
            if (attempt === maxAttempts) break;
            const delayMs = Math.min(20_000, baseDelayMs * attempt);
            if (onRetry) onRetry({ attempt, delayMs, error });
            sleep(delayMs);
        }
    }
    throw lastError;
};
