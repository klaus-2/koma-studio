import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ENGINE_ABI_VERSION, buildBackendOverlay, computeRequirementsSha256 } from "./build-backend-overlay.mjs";
import { computeContentTreeHash } from "./hash-tree.mjs";
import { extractTarZst, packShardedTarZst } from "./tar-zst.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
const MINI_BACKEND_DIR = path.join(REPO_ROOT, "packages", "mini-backend");

export const ENGINE_PART_BUDGET_BYTES = Math.floor(1.85 * 1024 * 1024 * 1024);

export const PROFILES_BY_PLATFORM = Object.freeze({
  win32: ["cpu", "windows-directml", "intel-openvino", "nvidia-cuda", "nvidia-cuda-legacy"],
  linux: ["cpu", "intel-openvino", "nvidia-cuda"],
  darwin: ["cpu", "apple-mps"],
});

export const validateEngineProfile = (profile, platform = process.platform) => {
  const allowed = PROFILES_BY_PLATFORM[platform];
  if (!allowed) {
    throw new Error(`Unsupported engine build platform "${platform}".`);
  }
  const normalized = String(profile ?? "").trim().toLowerCase();
  if (!normalized || !allowed.includes(normalized)) {
    throw new Error(
      `Invalid or unpublished engine profile "${profile}" for platform "${platform}". ` +
        `Allowed profiles: ${allowed.join(", ")}.`,
    );
  }
  return normalized;
};

export const validateEngineProfiles = (profiles, platform = process.platform) => {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new Error(`At least one engine profile is required for platform "${platform}".`);
  }
  const seen = new Set();
  const validated = [];
  for (const raw of profiles) {
    const normalized = validateEngineProfile(raw, platform);
    if (seen.has(normalized)) {
      throw new Error(`Duplicate engine profile "${normalized}" for platform "${platform}".`);
    }
    seen.add(normalized);
    validated.push(normalized);
  }
  return validated;
};

const RELOCATABLE_PYTHON_VERSION = "3.12";

const resolveUvExecutable = () => {
  const probe = spawnSync("uv", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  if (probe.status !== 0) {
    throw new Error("`uv` executable is required on PATH to build Layer-1 runtime engines.");
  }
  return "uv";
};

const resolvePythonEntryRelative = (platform = process.platform) =>
  platform === "win32" ? "python.exe" : "bin/python3.12";

const runChecked = (cmd, args, { cwd = REPO_ROOT, env = process.env } = {}) => {
  const result = spawnSync(cmd, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Command failed (${result.status}): ${cmd} ${args.join(" ")}`);
  }
};

export const computeEngineInputHash = (
  profile,
  miniBackendDir = MINI_BACKEND_DIR,
  { platform = process.platform, arch = process.arch } = {},
) => {
  const targets = [
    path.join(miniBackendDir, "scripts", "ensure-mini-deps.py"),
    path.join(miniBackendDir, "mini_backend_tools"),
  ];
  for (const entry of fs.readdirSync(miniBackendDir, { withFileTypes: true })) {
    if (entry.isFile() && /^requirements.*\.txt$/.test(entry.name)) {
      targets.push(path.join(miniBackendDir, entry.name));
    }
  }
  const treeHash = computeContentTreeHash(targets, {
    baseDir: miniBackendDir,
    excludeTests: true,
  });
  return createHash("sha256")
    .update(`${ENGINE_ABI_VERSION}:${profile}:${platform}:${arch}:${treeHash}`)
    .digest("hex")
    .slice(0, 16);
};

export const isEngineLedgerCacheHit = (
  ledger,
  { contentHash, environmentFingerprint, profile, engineVersion, requirementsSha256, outputDir },
) => {
  if (!ledger || typeof ledger !== "object") return false;
  if (
    ledger.contentHash !== contentHash ||
    ledger.environmentFingerprint !== environmentFingerprint ||
    ledger.profile !== profile ||
    ledger.engineVersion !== engineVersion ||
    ledger.requirementsSha256 !== requirementsSha256
  ) {
    return false;
  }
  if (!Array.isArray(ledger.parts) || ledger.parts.length === 0) {
    return false;
  }
  return ledger.parts.every((part) => {
    if (!part || typeof part.file !== "string" || typeof part.size !== "number") {
      return false;
    }
    const partPath = path.join(outputDir, part.file);
    if (!fs.existsSync(partPath)) return false;
    return fs.statSync(partPath).size === part.size;
  });
};

export const pruneEngineBloat = (engineRoot, { platform = process.platform } = {}) => {
  let removedBytes = 0;
  let removedFiles = 0;

  const removeTree = (targetPath) => {
    if (!fs.existsSync(targetPath)) return;
    const stat = fs.lstatSync(targetPath);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(targetPath)) {
        removeTree(path.join(targetPath, child));
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else {
      removedBytes += stat.size;
      removedFiles += 1;
      fs.rmSync(targetPath, { force: true });
    }
  };

  const sitePackages = platform === "win32"
    ? path.join(engineRoot, "Lib", "site-packages")
    : path.join(engineRoot, "lib", "python3.12", "site-packages");

  if (!fs.existsSync(sitePackages)) {
    return { removedBytes, removedFiles };
  }

  for (const entry of fs.readdirSync(sitePackages, { withFileTypes: true })) {
    const abs = path.join(sitePackages, entry.name);
    if (
      entry.name === "pip" ||
      entry.name.startsWith("pip-") ||
      entry.name === "setuptools" ||
      entry.name.startsWith("setuptools-") ||
      entry.name === "wheel" ||
      entry.name.startsWith("wheel-") ||
      entry.name === "PyInstaller" ||
      entry.name.startsWith("pyinstaller")
    ) {
      removeTree(abs);
    }
  }

  for (const pkg of ["torch", "scipy", "numpy", "cv2", "PIL"]) {
    for (const sub of ["test", "tests", "include"]) {
      const candidate = path.join(sitePackages, pkg, sub);
      if (fs.existsSync(candidate)) {
        removeTree(candidate);
      }
    }
  }

  const walkPrune = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") {
          removeTree(abs);
          continue;
        }
        const relPosix = path.relative(sitePackages, abs).replaceAll("\\", "/");
        if (
          (relPosix.startsWith("nvidia/") || relPosix.startsWith("triton/")) &&
          (entry.name === "include" || (platform === "win32" && entry.name === "lib"))
        ) {
          removeTree(abs);
          continue;
        }
        walkPrune(abs);
      } else if (entry.isFile()) {
        if (entry.name.endsWith(".lib") || entry.name.endsWith(".a") || entry.name.endsWith(".pdb")) {
          removeTree(abs);
        }
      }
    }
  };

  walkPrune(sitePackages);
  return { removedBytes, removedFiles };
};

const installStandalonePython = (stageEngineDir, pythonCacheDir) => {
  const uv = resolveUvExecutable();
  fs.mkdirSync(pythonCacheDir, { recursive: true });
  runChecked(uv, ["python", "install", RELOCATABLE_PYTHON_VERSION], {
    env: { ...process.env, UV_PYTHON_INSTALL_DIR: pythonCacheDir },
  });

  const findResult = spawnSync(uv, ["python", "find", RELOCATABLE_PYTHON_VERSION], {
    encoding: "utf8",
    env: { ...process.env, UV_PYTHON_INSTALL_DIR: pythonCacheDir, UV_PYTHON_PREFERENCE: "only-managed" },
  });
  if (findResult.status !== 0 || !findResult.stdout.trim()) {
    throw new Error(`uv python find failed: ${findResult.stderr}`);
  }
  const foundExe = findResult.stdout.trim().split(/\r?\n/)[0];
  const pythonInstallRoot = process.platform === "win32"
    ? path.dirname(foundExe)
    : path.dirname(path.dirname(foundExe));

  fs.rmSync(stageEngineDir, { recursive: true, force: true });
  fs.cpSync(pythonInstallRoot, stageEngineDir, { recursive: true, dereference: true });

  const cfgPath = path.join(stageEngineDir, "pyvenv.cfg");
  if (fs.existsSync(cfgPath)) {
    fs.rmSync(cfgPath, { force: true });
  }
  return path.join(stageEngineDir, resolvePythonEntryRelative());
};

export const LOCAL_API_SESSION_HEADER = "x-koma-local-session";
const DEFAULT_LISTENING_TIMEOUT_MS = 90_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 200;
const MAX_DIAGNOSTIC_OUTPUT_CHARS = 4_000;

const DISALLOWED_SMOKE_FALLBACK_REASONS = new Set([
  "dll_verify_failed_to_cpu",
  "runtime_warmup_fallback_to_cpu",
  "gpu_native_crash_to_cpu",
  "gpu_runtime_fallback_to_cpu",
  "cuda_arch_unsupported_to_cpu",
  "cuda_properties_unreadable_to_cpu",
  "nvidia_driver_too_old_to_cpu",
  "gpu_runtime_probe_failed_to_cpu",
  "gpu_probe_timeout_to_cpu",
  "gpu_probe_unverified_to_cpu",
  "gpu_probe_invalid_output_to_cpu",
  "gpu_probe_onnx_failed_to_cpu",
  "gpu_probe_onnx_unverified_to_cpu",
  "gpu_probe_torch_failed_to_cpu",
  "gpu_probe_reverification_required",
]);
const CPU_FALLBACK_REASONS_BY_PROFILE = Object.freeze({
  "nvidia-cuda": ["onnx_cuda_provider_unavailable", "onnx_provider_unavailable"],
  "nvidia-cuda-legacy": ["onnx_cuda_legacy_provider_unavailable", "onnx_provider_unavailable"],
  "nvidia-tensorrt": [
    "onnx_tensorrt_provider_unavailable",
    "onnx_cuda_provider_unavailable",
    "onnx_provider_unavailable",
  ],
  "windows-directml": ["onnx_directml_provider_unavailable", "onnx_provider_unavailable"],
  "intel-openvino": [
    "openvino_provider_unavailable",
    "openvino_gpu_unavailable",
    "openvino_runtime_unavailable",
    "onnx_provider_unavailable",
  ],
  "apple-mps": ["coreml_only_for_onnx", "onnx_provider_unavailable"],
  "amd-rocm": ["onnx_rocm_provider_unavailable", "onnx_provider_unavailable"],
});
const ALLOWED_SMOKE_FALLBACK_REASONS = new Set([
  ...Object.values(CPU_FALLBACK_REASONS_BY_PROFILE).flat(),
  "onnx_directml_fallback_to_webgpu",
]);
const EXPECTED_GPU_PROVIDERS_BY_PROFILE = Object.freeze({
  "nvidia-cuda": ["CUDAExecutionProvider"],
  "nvidia-cuda-legacy": ["CUDAExecutionProvider"],
  "nvidia-tensorrt": ["TensorrtExecutionProvider", "CUDAExecutionProvider"],
  "windows-directml": ["DmlExecutionProvider", "WebGpuExecutionProvider"],
  "intel-openvino": ["OpenVINOExecutionProvider"],
  "apple-mps": ["CoreMLExecutionProvider"],
  "amd-rocm": ["ROCMExecutionProvider"],
});

export const redactSessionSecrets = (text, sessionSecret) => {
  let sanitized = String(text ?? "");
  if (typeof sessionSecret === "string" && sessionSecret.length > 0) {
    sanitized = sanitized.replaceAll(sessionSecret, "[redacted]");
  }
  sanitized = sanitized.replace(
    /("x-koma-local-session"\s*:\s*")([^"]*)(")/gi,
    "$1[redacted]$3",
  );
  sanitized = sanitized.replace(
    /(x-koma-local-session\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    "$1[redacted]",
  );
  sanitized = sanitized.replace(
    /(KOMA_LOCAL_API_SESSION_SECRET\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    "$1[redacted]",
  );
  return sanitized;
};

export const buildRelocatedHealthEnv = ({
  overlayDir,
  port = 0,
  profile,
  baseEnv = process.env,
  disableGpuProbe = true,
  warmupDetector = false,
  sessionSecret = randomBytes(32).toString("hex"),
}) => {
  if (typeof sessionSecret !== "string" || sessionSecret.trim().length < 16) {
    throw new Error("Relocated smoke sessionSecret must be a non-empty ephemeral secret (>= 16 chars).");
  }
  const env = {
    ...baseEnv,
    PORT: String(port),
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONPATH: overlayDir,
    MINI_BACKEND_ACCELERATION_PROFILE: profile,
    MINI_BACKEND_WARMUP_DETECTOR: warmupDetector ? "1" : "0",
    MINI_BACKEND_GPU_PROBE: disableGpuProbe ? "0" : "1",
    KOMA_LOCAL_API_SESSION_SECRET: sessionSecret,
    KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API: "0",
  };
  delete env.KOMA_RUNTIME_FALLBACK_REASON;
  delete env.MINI_BACKEND_FORCE_DEVICE;
  return env;
};

export const parseListeningEventLine = (rawLine) => {
  const trimmed = String(rawLine ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.event !== "listening") {
    return null;
  }
  const { port } = parsed;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return null;
  }
  return port;
};

const appendDiagnosticTail = (current, chunk) => {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_DIAGNOSTIC_OUTPUT_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_DIAGNOSTIC_OUTPUT_CHARS);
};

const formatProcessDiagnostics = ({ stdout = "", stderr = "" }) => {
  const parts = [];
  if (stdout.trim()) parts.push(`stdout=${stdout.trim()}`);
  if (stderr.trim()) parts.push(`stderr=${stderr.trim()}`);
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
};

export const waitForListeningEvent = (
  child,
  { timeoutMs = DEFAULT_LISTENING_TIMEOUT_MS, getDiagnostics = () => "", sessionSecret } = {},
) => {
  const redact = (value) => redactSessionSecrets(value, sessionSecret);
  if (!child || !child.stdout) {
    return Promise.reject(new Error("Relocated engine child process does not expose a readable stdout pipe."));
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(
      new Error(
        redact(
          `Relocated engine exited prematurely before emitting listening event ` +
            `(code=${child.exitCode}, signal=${child.signalCode})${getDiagnostics()}`,
        ),
      ),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let lineBuffer = "";
    let localStdoutTail = "";
    let eofTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (eofTimer !== null) {
        clearTimeout(eofTimer);
        eofTimer = null;
      }
      child.stdout.off("data", onData);
      child.stdout.off("end", onEnd);
      child.off("error", onError);
      child.off("exit", onExit);
    };

    const fail = (message) => {
      if (settled) return;
      settled = true;
      cleanup();
      const extra = getDiagnostics() || formatProcessDiagnostics({ stdout: localStdoutTail });
      reject(new Error(redact(`${message}${extra}`)));
    };

    const succeed = (port) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(port);
    };

    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      localStdoutTail = appendDiagnosticTail(localStdoutTail, text);
      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const port = parseListeningEventLine(line);
        if (port !== null) {
          succeed(port);
          return;
        }
      }
    };

    const onEnd = () => {
      if (lineBuffer.length > 0) {
        const port = parseListeningEventLine(lineBuffer);
        lineBuffer = "";
        if (port !== null) {
          succeed(port);
          return;
        }
      }
      eofTimer = setTimeout(() => {
        fail("Relocated engine closed stdout before emitting JSON listening event");
      }, 100);
      eofTimer.unref?.();
    };

    const onError = (error) => {
      fail(`Failed to spawn relocated engine process: ${error.message}`);
    };

    const onExit = (code, signal) => {
      fail(
        `Relocated engine exited prematurely before emitting listening event ` +
          `(code=${code}, signal=${signal})`,
      );
    };

    const timer = setTimeout(() => {
      fail(`Timed out after ${timeoutMs}ms waiting for relocated engine JSON listening event`);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", onData);
    child.stdout.on("end", onEnd);
    child.once("error", onError);
    child.once("exit", onExit);
  });
};

export const validateHealthResponse = ({ status, body }) => {
  if (status === 401 || status === 403) {
    throw new Error(`Relocated engine /health rejected session credentials (HTTP ${status}).`);
  }
  if (status !== 200) {
    throw new Error(`Relocated engine /health returned unexpected HTTP ${status}: ${JSON.stringify(body)}`);
  }
  if (!body || typeof body !== "object" || body.healthy !== true) {
    throw new Error(
      `Relocated engine /health returned unexpected payload (wrong process or unhealthy): ${JSON.stringify(body)}`,
    );
  }
  return body;
};

export const evaluateReadyResponse = ({ status, body, allowSkipped = true }) => {
  if (status === 401 || status === 403) {
    throw new Error(`Relocated engine /ready rejected session credentials (HTTP ${status}).`);
  }
  if (status === 503) {
    if (
      body &&
      typeof body === "object" &&
      body.ready === false &&
      body.warmup &&
      typeof body.warmup === "object"
    ) {
      if (body.warmup.status === "warming") {
        return { state: "retry", reason: "warming" };
      }
      if (body.warmup.status === "failed") {
        throw new Error(
          `Relocated engine /ready reported warmup failure (HTTP 503): ${body.warmup.error || "unknown error"}`,
        );
      }
    }
    throw new Error(
      `Relocated engine /ready returned unexpected HTTP 503 payload (wrong process): ${JSON.stringify(body)}`,
    );
  }
  if (status !== 200) {
    throw new Error(`Relocated engine /ready returned unexpected HTTP ${status}: ${JSON.stringify(body)}`);
  }
  if (
    !body ||
    typeof body !== "object" ||
    body.ready !== true ||
    !body.warmup ||
    typeof body.warmup !== "object"
  ) {
    throw new Error(
      `Relocated engine /ready returned malformed payload (wrong process): ${JSON.stringify(body)}`,
    );
  }
  const warmupStatus = body.warmup.status;
  if (warmupStatus === "ready") {
    return { state: "ready", body };
  }
  if (warmupStatus === "skipped") {
    if (!allowSkipped) {
      throw new Error('Relocated engine /ready reported warmup.status="skipped" while warmup was required.');
    }
    return { state: "ready", body };
  }
  if (warmupStatus === "idle") {
    throw new Error('Relocated engine /ready reported warmup.status="idle" (startup warmup never ran).');
  }
  if (warmupStatus === "failed") {
    throw new Error(
      `Relocated engine /ready reported warmup.status="failed": ${body.warmup.error || "unknown error"}`,
    );
  }
  if (warmupStatus === "warming") {
    throw new Error('Relocated engine /ready returned HTTP 200 with ready=true while warmup.status="warming".');
  }
  throw new Error(
    `Relocated engine /ready returned unknown warmup.status=${JSON.stringify(warmupStatus)}: ${JSON.stringify(body)}`,
  );
};

export const validateDeviceInfoPayload = (payload, expectedProfile) => {
  if (!payload || typeof payload !== "object") {
    throw new Error(`Relocated engine /device/info returned non-object payload: ${JSON.stringify(payload)}`);
  }
  if (typeof payload.name !== "string" || payload.name.trim().length === 0) {
    throw new Error(`Relocated engine /device/info missing non-empty device name: ${JSON.stringify(payload)}`);
  }
  if (typeof payload.has_gpu !== "boolean") {
    throw new Error(`Relocated engine /device/info missing boolean has_gpu: ${JSON.stringify(payload)}`);
  }
  if (typeof payload.provider !== "string" || payload.provider.trim().length === 0) {
    throw new Error(`Relocated engine /device/info missing non-empty provider: ${JSON.stringify(payload)}`);
  }
  if (
    !Array.isArray(payload.available_providers) ||
    payload.available_providers.length === 0 ||
    !payload.available_providers.every((provider) => typeof provider === "string" && provider.length > 0)
  ) {
    throw new Error(
      `Relocated engine /device/info missing valid available_providers list: ${JSON.stringify(payload)}`,
    );
  }
  if (!payload.available_providers.includes(payload.provider)) {
    throw new Error(
      `Relocated engine /device/info reported active provider "${payload.provider}" ` +
        `not listed in available_providers=${JSON.stringify(payload.available_providers)}.`,
    );
  }
  if (payload.profile !== expectedProfile) {
    throw new Error(
      `Relocated engine /device/info profile mismatch: expected "${expectedProfile}", ` +
        `got ${JSON.stringify(payload.profile)} (fallback_reason=${JSON.stringify(payload.fallback_reason ?? null)}).`,
    );
  }

  const fallbackReason = payload.fallback_reason;
  if (fallbackReason !== null) {
    if (typeof fallbackReason !== "string") {
      throw new Error(
        `Relocated engine /device/info returned invalid fallback_reason: ${JSON.stringify(fallbackReason)}`,
      );
    }
    if (DISALLOWED_SMOKE_FALLBACK_REASONS.has(fallbackReason)) {
      throw new Error(
        `Relocated engine /device/info reported fatal runtime/packaging fallback "${fallbackReason}" ` +
          `for profile "${expectedProfile}".`,
      );
    }
    if (!ALLOWED_SMOKE_FALLBACK_REASONS.has(fallbackReason)) {
      throw new Error(
        `Relocated engine /device/info returned unknown or disallowed fallback_reason: ${JSON.stringify(fallbackReason)}`,
      );
    }
  }

  if (
    payload.active_profile !== undefined &&
    (typeof payload.active_profile !== "string" || payload.active_profile.trim().length === 0)
  ) {
    throw new Error(
      `Relocated engine /device/info returned invalid active_profile: ${JSON.stringify(payload.active_profile)}`,
    );
  }
  const effectiveActiveProfile = payload.active_profile ?? payload.profile;

  if (expectedProfile === "cpu") {
    if (payload.has_gpu !== false) {
      throw new Error(`Relocated engine /device/info reported has_gpu=true for cpu profile.`);
    }
    if (payload.provider !== "CPUExecutionProvider") {
      throw new Error(
        `Relocated engine /device/info reported provider="${payload.provider}" for cpu profile (expected CPUExecutionProvider).`,
      );
    }
    if (fallbackReason !== null) {
      throw new Error(
        `Relocated engine /device/info reported unexpected fallback_reason="${fallbackReason}" for cpu profile.`,
      );
    }
    if (effectiveActiveProfile !== "cpu") {
      throw new Error(
        `Relocated engine /device/info reported active_profile="${payload.active_profile}" for cpu profile.`,
      );
    }
  } else if (effectiveActiveProfile === "cpu" || payload.has_gpu === false) {
    if (payload.has_gpu !== false) {
      throw new Error(
        `Relocated engine /device/info reported contradictory has_gpu=true with active_profile="cpu" ` +
          `for "${expectedProfile}" (provider=${JSON.stringify(payload.provider)}).`,
      );
    }
    if (payload.provider !== "CPUExecutionProvider") {
      throw new Error(
        `Relocated engine /device/info reported contradictory provider="${payload.provider}" ` +
          `with CPU execution for "${expectedProfile}" (has_gpu=${payload.has_gpu}, active_profile=${JSON.stringify(effectiveActiveProfile)}).`,
      );
    }
    if (payload.active_profile !== "cpu") {
      throw new Error(
        `Relocated engine /device/info diverged to CPU for "${expectedProfile}" without active_profile="cpu" ` +
          `(got ${JSON.stringify(payload.active_profile)}).`,
      );
    }
    if (fallbackReason === null) {
      throw new Error(
        `Relocated engine /device/info reported CPU execution for "${expectedProfile}" without a coherent fallback_reason.`,
      );
    }
    const allowedCpuFallbacks = CPU_FALLBACK_REASONS_BY_PROFILE[expectedProfile] ?? [];
    if (!allowedCpuFallbacks.includes(fallbackReason)) {
      throw new Error(
        `Relocated engine /device/info reported incoherent CPU fallback_reason="${fallbackReason}" ` +
          `for profile "${expectedProfile}" (expected ${allowedCpuFallbacks.join(" or ")}).`,
      );
    }
  } else {
    // Active GPU profile (has_gpu === true and effectiveActiveProfile !== "cpu").
    if (payload.provider === "CPUExecutionProvider") {
      if (effectiveActiveProfile !== expectedProfile) {
        throw new Error(
          `Relocated engine /device/info reported contradictory active_profile="${effectiveActiveProfile}" ` +
            `for partial GPU profile "${expectedProfile}".`,
        );
      }
      if (fallbackReason === null) {
        throw new Error(
          `Relocated engine /device/info reported partial GPU (provider=CPUExecutionProvider) for "${expectedProfile}" without fallback_reason.`,
        );
      }
      const allowedCpuFallbacks = CPU_FALLBACK_REASONS_BY_PROFILE[expectedProfile] ?? [];
      if (!allowedCpuFallbacks.includes(fallbackReason)) {
        throw new Error(
          `Relocated engine /device/info reported incoherent partial-GPU fallback_reason="${fallbackReason}" ` +
            `for profile "${expectedProfile}" (expected ${allowedCpuFallbacks.join(" or ")}).`,
        );
      }
    } else {
      const allowedProviders = EXPECTED_GPU_PROVIDERS_BY_PROFILE[expectedProfile];
      if (allowedProviders && !allowedProviders.includes(payload.provider)) {
        throw new Error(
          `Relocated engine /device/info reported incompatible GPU provider "${payload.provider}" ` +
            `for profile "${expectedProfile}" (expected ${allowedProviders.join(" or ")}).`,
        );
      }
      if (expectedProfile === "nvidia-tensorrt" && payload.provider === "CUDAExecutionProvider") {
        if (effectiveActiveProfile !== "nvidia-cuda") {
          throw new Error(
            `Relocated engine /device/info degraded nvidia-tensorrt to CUDAExecutionProvider ` +
              `without active_profile="nvidia-cuda" (got ${JSON.stringify(effectiveActiveProfile)}).`,
          );
        }
        if (fallbackReason !== "onnx_tensorrt_provider_unavailable") {
          throw new Error(
            `Relocated engine /device/info degraded nvidia-tensorrt to CUDAExecutionProvider ` +
              `with incoherent fallback_reason=${JSON.stringify(fallbackReason)} (expected "onnx_tensorrt_provider_unavailable").`,
          );
        }
      } else if (expectedProfile === "windows-directml" && payload.provider === "WebGpuExecutionProvider") {
        if (effectiveActiveProfile !== expectedProfile) {
          throw new Error(
            `Relocated engine /device/info reported contradictory active_profile="${effectiveActiveProfile}" ` +
              `for active GPU provider "${payload.provider}" on profile "${expectedProfile}".`,
          );
        }
        if (fallbackReason !== "onnx_directml_fallback_to_webgpu") {
          throw new Error(
            `Relocated engine /device/info degraded windows-directml to WebGpuExecutionProvider ` +
              `with incoherent fallback_reason=${JSON.stringify(fallbackReason)} (expected "onnx_directml_fallback_to_webgpu").`,
          );
        }
      } else {
        if (effectiveActiveProfile !== expectedProfile) {
          throw new Error(
            `Relocated engine /device/info reported contradictory active_profile="${effectiveActiveProfile}" ` +
              `for active GPU provider "${payload.provider}" on profile "${expectedProfile}".`,
          );
        }
        if (fallbackReason !== null) {
          throw new Error(
            `Relocated engine /device/info reported contradictory fallback_reason="${fallbackReason}" ` +
              `while primary GPU provider "${payload.provider}" is active for profile "${expectedProfile}".`,
          );
        }
      }
    }
  }

  return payload;
};

export const formatRelocatedSessionSmokeLog = (session, sessionSecret) =>
  redactSessionSecrets(
    `[release:engine] ${session.profile} relocated session smoke passed ` +
      `(VALIDATION_LAYER=${session.validationLayer}, HARDWARE_VALIDATED=${session.hardwareValidated}, ` +
      `port=${session.port}, warmup=${session.ready?.warmup?.status ?? "unknown"}, ` +
      `provider=${session.device?.provider ?? "unknown"}, ` +
      `fallback_reason=${session.device?.fallback_reason ?? "none"})`,
    sessionSecret,
  );

const readJsonResponse = async (url, { headers = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) => {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body = null;
  if (text.trim().length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text.slice(0, 300);
    }
  }
  return { status: res.status, body };
};

export const stopChildProcess = async (
  child,
  { isClosed = () => false, graceMs = 2_000, killTimeoutMs = 3_000 } = {},
) => {
  if (!child || !child.pid) return;
  const isExited = () => isClosed() || child.exitCode !== null || child.signalCode !== null;
  if (isExited()) {
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }

  const waitForClose = (timeoutMs) =>
    new Promise((resolve) => {
      if (isExited()) {
        resolve(true);
        return;
      }
      const onClose = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("close", onClose);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      child.once("close", onClose);
    });

  const killErrors = [];
  const sendSignal = (sig) => {
    try {
      return child.kill(sig);
    } catch (error) {
      if (error?.code === "ESRCH" || isExited()) {
        return false;
      }
      killErrors.push(`${sig ?? "default"}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  try {
    const graceSig = process.platform === "win32" ? undefined : "SIGTERM";
    const signalledGrace = sendSignal(graceSig);
    const exitedGracefully = signalledGrace ? await waitForClose(graceMs) : isExited();
    if (!exitedGracefully && !isExited()) {
      const signalledKill = sendSignal("SIGKILL");
      const exitedAfterKill = signalledKill ? await waitForClose(killTimeoutMs) : isExited();
      if (!exitedAfterKill && !isExited()) {
        const errorDetail = killErrors.length > 0 ? ` (kill errors: ${killErrors.join("; ")})` : "";
        throw new Error(
          `Failed to terminate child process (pid=${child.pid}) within ${killTimeoutMs}ms after SIGKILL${errorDetail}.`,
        );
      }
    }
    if (!isExited() && killErrors.length > 0) {
      throw new Error(
        `Failed to terminate child process (pid=${child.pid}): ${killErrors.join("; ")}.`,
      );
    }
  } finally {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
};

const sleepMs = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * Validate a relocated engine process session end-to-end (PORT=0 -> JSON
 * `listening` handshake -> authenticated `/health`, `/ready`, and `/device/info`).
 *
 * Scope boundary: this is PACKAGE validation (`validationLayer: "package"`,
 * `hardwareValidated: false`), proving interpreter startup, overlay imports,
 * session auth, warmup lifecycle, and device reporting with GPU probing disabled.
 * Physical GPU hardware qualification is a separate step on target GPU hardware.
 */
export const runRelocatedSessionSmoke = async ({
  command,
  args,
  cwd,
  env,
  profile,
  platform = process.platform,
  sessionSecret,
  allowWarmupSkipped = true,
  listeningTimeoutMs = DEFAULT_LISTENING_TIMEOUT_MS,
  healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  cleanupGraceMs = 2_000,
  cleanupKillTimeoutMs = 3_000,
  spawnProcess = spawn,
}) => {
  const validatedProfile = validateEngineProfile(profile, platform);
  const resolvedSecret = sessionSecret ?? env?.KOMA_LOCAL_API_SESSION_SECRET;
  if (typeof resolvedSecret !== "string" || resolvedSecret.trim().length < 16) {
    throw new Error("runRelocatedSessionSmoke requires an ephemeral sessionSecret (>= 16 chars).");
  }
  if (String(env?.PORT ?? "") !== "0") {
    throw new Error(
      `runRelocatedSessionSmoke requires PORT=0 for dynamic port binding (got PORT=${JSON.stringify(env?.PORT)}).`,
    );
  }
  if (String(env?.MINI_BACKEND_GPU_PROBE ?? "") !== "0") {
    throw new Error(
      "runRelocatedSessionSmoke is package-only validation and requires MINI_BACKEND_GPU_PROBE=0 (HARDWARE_VALIDATED=false).",
    );
  }

  const redact = (value) => redactSessionSecrets(value, resolvedSecret);
  const child = spawnProcess(command, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let closed = false;
  child.once("close", () => {
    closed = true;
  });

  let stdoutTail = "";
  let stderrTail = "";
  child.stdout?.on("data", (chunk) => {
    stdoutTail = appendDiagnosticTail(stdoutTail, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk) => {
    stderrTail = appendDiagnosticTail(stderrTail, chunk.toString("utf8"));
  });

  const getDiagnostics = () => redact(formatProcessDiagnostics({ stdout: stdoutTail, stderr: stderrTail }));
  const assertChildAlive = (phase) => {
    if (closed || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        redact(
          `Relocated engine exited prematurely during ${phase} ` +
            `(code=${child.exitCode}, signal=${child.signalCode})${getDiagnostics()}`,
        ),
      );
    }
  };

  const authHeaders = { [LOCAL_API_SESSION_HEADER]: resolvedSecret };
  let primaryError = null;
  let smokeResult = null;

  try {
    const port = await waitForListeningEvent(child, {
      timeoutMs: listeningTimeoutMs,
      getDiagnostics,
      sessionSecret: resolvedSecret,
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Authenticated /health check (401/403 or wrong-process payload fail immediately).
    const healthDeadline = Date.now() + healthTimeoutMs;
    let health = null;
    let lastHealthNetworkError = null;
    while (Date.now() <= healthDeadline) {
      assertChildAlive("/health");
      try {
        const res = await readJsonResponse(`${baseUrl}/health`, {
          headers: authHeaders,
          timeoutMs: requestTimeoutMs,
        });
        health = validateHealthResponse(res);
        break;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Relocated engine /health")) {
          throw new Error(redact(`${error.message}${getDiagnostics()}`));
        }
        assertChildAlive("/health");
        lastHealthNetworkError = error;
      }
      if (Date.now() >= healthDeadline) break;
      await sleepMs(pollIntervalMs);
    }
    if (health === null) {
      assertChildAlive("/health");
      throw new Error(
        redact(
          `Relocated engine /health timed out after ${healthTimeoutMs}ms on port ${port}: ` +
            `${lastHealthNetworkError instanceof Error ? lastHealthNetworkError.message : String(lastHealthNetworkError)}` +
            `${getDiagnostics()}`,
        ),
      );
    }

    // 2. Authenticated /ready check: retries ONLY transient HTTP 503 warming;
    //    transport errors and any other status/state fail immediately.
    const readyDeadline = Date.now() + readyTimeoutMs;
    let ready = null;
    let lastReadyReason = "timeout";
    while (Date.now() <= readyDeadline) {
      assertChildAlive("/ready");
      let res;
      try {
        res = await readJsonResponse(`${baseUrl}/ready`, {
          headers: authHeaders,
          timeoutMs: requestTimeoutMs,
        });
      } catch (error) {
        assertChildAlive("/ready");
        throw new Error(
          redact(
            `Relocated engine /ready transport error (no retry outside HTTP 503 warming): ` +
              `${error instanceof Error ? error.message : String(error)}${getDiagnostics()}`,
          ),
        );
      }
      let evaluation;
      try {
        evaluation = evaluateReadyResponse({
          status: res.status,
          body: res.body,
          allowSkipped: allowWarmupSkipped,
        });
      } catch (error) {
        throw new Error(redact(`${error instanceof Error ? error.message : String(error)}${getDiagnostics()}`));
      }
      if (evaluation.state === "ready") {
        ready = evaluation.body;
        break;
      }
      lastReadyReason = evaluation.reason;
      if (Date.now() >= readyDeadline) break;
      await sleepMs(pollIntervalMs);
    }
    if (ready === null) {
      assertChildAlive("/ready");
      throw new Error(
        redact(
          `Relocated engine /ready timed out after ${readyTimeoutMs}ms on port ${port} ` +
            `(last_state=${lastReadyReason})${getDiagnostics()}`,
        ),
      );
    }

    // 3. Enforce session auth on /device/info: unauthenticated requests MUST be rejected (401/403).
    assertChildAlive("/device/info (unauthenticated check)");
    let unauthDeviceRes;
    try {
      unauthDeviceRes = await readJsonResponse(`${baseUrl}/device/info`, {
        timeoutMs: requestTimeoutMs,
      });
    } catch (error) {
      assertChildAlive("/device/info (unauthenticated check)");
      throw new Error(
        redact(
          `Relocated engine /device/info unauthenticated check failed: ` +
            `${error instanceof Error ? error.message : String(error)}${getDiagnostics()}`,
        ),
      );
    }
    if (unauthDeviceRes.status !== 401 && unauthDeviceRes.status !== 403) {
      throw new Error(
        redact(
          `Relocated engine /device/info did not reject unauthenticated request ` +
            `(expected HTTP 401/403, got ${unauthDeviceRes.status})${getDiagnostics()}`,
        ),
      );
    }

    // 4. Authenticated /device/info check: validate profile & coherent fallback_reason.
    assertChildAlive("/device/info");
    let deviceRes;
    try {
      deviceRes = await readJsonResponse(`${baseUrl}/device/info`, {
        headers: authHeaders,
        timeoutMs: requestTimeoutMs,
      });
    } catch (error) {
      assertChildAlive("/device/info");
      throw new Error(
        redact(
          `Relocated engine /device/info request failed: ` +
            `${error instanceof Error ? error.message : String(error)}${getDiagnostics()}`,
        ),
      );
    }
    if (deviceRes.status === 401 || deviceRes.status === 403) {
      throw new Error(
        redact(
          `Relocated engine /device/info rejected valid session credentials (HTTP ${deviceRes.status})${getDiagnostics()}`,
        ),
      );
    }
    if (deviceRes.status !== 200) {
      throw new Error(
        redact(
          `Relocated engine /device/info returned unexpected HTTP ${deviceRes.status}: ` +
            `${JSON.stringify(deviceRes.body)}${getDiagnostics()}`,
        ),
      );
    }
    let device;
    try {
      device = validateDeviceInfoPayload(deviceRes.body, validatedProfile);
    } catch (error) {
      throw new Error(redact(`${error instanceof Error ? error.message : String(error)}${getDiagnostics()}`));
    }

    smokeResult = {
      validationLayer: "package",
      packageValidated: true,
      hardwareValidated: false,
      pid: child.pid ?? null,
      profile: validatedProfile,
      port,
      health,
      ready,
      device,
    };
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    try {
      await stopChildProcess(child, {
        isClosed: () => closed,
        graceMs: cleanupGraceMs,
        killTimeoutMs: cleanupKillTimeoutMs,
      });
    } catch (cleanupError) {
      const cleanupMsg = redact(
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      );
      if (primaryError) {
        primaryError = new Error(`${redact(primaryError.message)}; cleanup error: ${cleanupMsg}`);
      } else {
        primaryError = new Error(cleanupMsg);
      }
    }
  }

  if (primaryError) {
    throw new Error(redact(primaryError.message));
  }
  return smokeResult;
};

export const parsePackageValidationOutput = (stdout) => {
  const parsed = {};
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (/^[A-Z0-9_]+$/.test(key)) {
      parsed[key] = value;
    }
  }
  return parsed;
};

export const runRelocatedPackageValidation = ({
  pythonBin,
  overlayDir,
  profile,
  platform = process.platform,
  baseEnv = process.env,
}) => {
  const validatedProfile = validateEngineProfile(profile, platform);
  const runner = [
    "import sys",
    "from mini_backend_tools.dependencies import run_package_validation_cli",
    "raise SystemExit(run_package_validation_cli(sys.argv[1:]))",
  ].join("; ");
  const result = spawnSync(pythonBin, ["-s", "-B", "-c", runner, validatedProfile], {
    cwd: overlayDir,
    env: {
      ...baseEnv,
      PYTHONNOUSERSITE: "1",
      PYTHONPATH: overlayDir,
      MINI_BACKEND_ACCELERATION_PROFILE: validatedProfile,
      MINI_BACKEND_GPU_PROBE: "0",
    },
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `Relocated engine package validation failed for ${validatedProfile} (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  const parsed = parsePackageValidationOutput(result.stdout);
  if (
    parsed.VALIDATION_LAYER !== "package" ||
    parsed.PACKAGE_VALIDATED !== "true" ||
    parsed.HARDWARE_VALIDATED !== "false"
  ) {
    throw new Error(
      `Relocated engine package validation returned invalid layer contract for ${validatedProfile}: ${result.stdout}`,
    );
  }
  return {
    profile: validatedProfile,
    stdout: result.stdout.trim(),
    parsed,
  };
};

const smokeRelocatedEngine = async ({
  parts,
  overlayArchivePath,
  pythonEntry,
  profile,
}) => {
  const validatedProfile = validateEngineProfile(profile);
  const smokeRoot = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "koma-engine-smoke-")),
  );
  const relocatedEngineDir = path.join(smokeRoot, "engine-relocated");
  const overlayDir = path.join(smokeRoot, "overlay");
  try {
    for (const part of parts) {
      extractTarZst(part.path, relocatedEngineDir);
    }
    extractTarZst(overlayArchivePath, overlayDir);

    const pythonBin = path.join(relocatedEngineDir, pythonEntry);
    if (!fs.existsSync(pythonBin)) {
      throw new Error(`Relocated engine missing python entry: ${pythonBin}`);
    }

    const sessionSecret = randomBytes(32).toString("hex");
    const session = await runRelocatedSessionSmoke({
      command: pythonBin,
      args: ["-s", "-B", path.join(overlayDir, "app.py")],
      cwd: overlayDir,
      env: buildRelocatedHealthEnv({
        overlayDir,
        port: 0,
        profile: validatedProfile,
        disableGpuProbe: true,
        warmupDetector: false,
        sessionSecret,
      }),
      profile: validatedProfile,
      sessionSecret,
      allowWarmupSkipped: true,
    });
    console.log(formatRelocatedSessionSmokeLog(session, sessionSecret));

    const validation = runRelocatedPackageValidation({
      pythonBin,
      overlayDir,
      profile: validatedProfile,
    });
    console.log(
      redactSessionSecrets(
        `[release:engine] ${validatedProfile} package validation (package only; hardware probe disabled): ${validation.stdout}`,
        sessionSecret,
      ),
    );
  } finally {
    try {
      fs.rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch {
      console.warn(`[release:engine] warning: could not remove temp smoke dir ${smokeRoot}`);
    }
  }
};

export const buildEngineProfiles = async ({
  profiles = PROFILES_BY_PLATFORM[process.platform] ?? ["cpu"],
  engineVersion,
  outputDir = path.join(REPO_ROOT, "release-artifacts", "engine"),
  skipSmoke = false,
} = {}) => {
  if (!engineVersion) {
    throw new Error("--engine-version is required (e.g. 1.0.0)");
  }

  const validatedProfiles = validateEngineProfiles(profiles, process.platform);
  fs.mkdirSync(outputDir, { recursive: true });
  const overlayBuild = await buildBackendOverlay({ outputDir });
  const pythonCacheDir = path.join(fs.realpathSync.native(os.tmpdir()), "koma-uv-python-cache");
  const environmentFingerprint = `${process.platform}-${process.arch}-py${RELOCATABLE_PYTHON_VERSION}-${ENGINE_ABI_VERSION}`;
  const requirementsSha256 = computeRequirementsSha256(MINI_BACKEND_DIR);

  const manifestProfiles = {};

  for (const profile of validatedProfiles) {
    const contentHash = computeEngineInputHash(profile);
    const baseName = `koma-engine-${ENGINE_ABI_VERSION}-${profile}-${engineVersion}-${process.platform}-${process.arch}`;
    const ledgerPath = path.join(outputDir, `${baseName}.engine-ledger.json`);

    if (fs.existsSync(ledgerPath)) {
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
      const allPresent = isEngineLedgerCacheHit(ledger, {
        contentHash,
        environmentFingerprint,
        profile,
        engineVersion,
        requirementsSha256,
        outputDir,
      });

      if (allPresent) {
        console.log(`[release:engine] CACHE HIT profile=${profile} (${ledger.parts.length} part(s))`);
        manifestProfiles[profile] = {
          profile,
          engineAbi: ENGINE_ABI_VERSION,
          engineVersion,
          platform: process.platform,
          arch: process.arch,
          pythonEntry: resolvePythonEntryRelative(),
          requirementsSha256,
          parts: ledger.parts,
        };
        continue;
      }
    }

    const workDir = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), `koma-engine-work-${profile}-`)),
    );
    const stageEngineDir = path.join(workDir, "engine");
    try {
      const pythonBin = installStandalonePython(stageEngineDir, pythonCacheDir);
      runChecked(
        "uv",
        [
          "pip",
          "install",
          "--system",
          "--break-system-packages",
          "--python",
          pythonBin,
          "filelock",
          "packaging",
          "pydantic",
        ],
      );
      runChecked(
        pythonBin,
        [path.join(MINI_BACKEND_DIR, "scripts", "ensure-mini-deps.py")],
        {
          env: {
            ...process.env,
            MINI_BACKEND_ACCELERATION_PROFILE: profile,
            KOMA_STANDALONE_PYTHON: "1",
          },
        },
      );

      const pruned = pruneEngineBloat(stageEngineDir);
      console.log(
        `[release:engine] pruned ${pruned.removedFiles} bloat file(s) (${(pruned.removedBytes / (1024 * 1024)).toFixed(1)} MB) for ${profile}`,
      );

      const engineManifest = {
        schemaVersion: 3,
        engineAbi: ENGINE_ABI_VERSION,
        engineVersion,
        profile,
        platform: process.platform,
        arch: process.arch,
        pythonEntry: resolvePythonEntryRelative(),
      };
      fs.writeFileSync(
        path.join(stageEngineDir, "engine-manifest.json"),
        `${JSON.stringify(engineManifest, null, 2)}\n`,
        "utf8",
      );

      const parts = await packShardedTarZst({
        sourceDir: stageEngineDir,
        outputDir,
        baseName,
        budgetBytes: ENGINE_PART_BUDGET_BYTES,
        level: 14,
        deduplicateHardlinks: true,
      });

      if (!skipSmoke) {
        await smokeRelocatedEngine({
          profile,
          parts,
          overlayArchivePath: overlayBuild.archivePath,
          pythonEntry: resolvePythonEntryRelative(),
        });
      }

      const tag = `runtime-engine-${ENGINE_ABI_VERSION}-${engineVersion}`;
      const manifestParts = parts.map((part) => ({
        file: part.file,
        url: `https://github.com/klaus-2/koma-studio/releases/download/${tag}/${part.file}`,
        sha256: part.sha256,
        sha512: part.sha512,
        size: part.sizeBytes,
      }));

      fs.writeFileSync(
        ledgerPath,
        `${JSON.stringify(
          {
            schemaVersion: 3,
            profile,
            contentHash,
            environmentFingerprint,
            engineVersion,
            requirementsSha256,
            parts: manifestParts,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      manifestProfiles[profile] = {
        profile,
        engineAbi: ENGINE_ABI_VERSION,
        engineVersion,
        platform: process.platform,
        arch: process.arch,
        pythonEntry: resolvePythonEntryRelative(),
        requirementsSha256,
        parts: manifestParts,
      };
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  const runtimeManifest = {
    schemaVersion: 3,
    engineAbi: ENGINE_ABI_VERSION,
    engineVersion,
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    defaultProfile: "cpu",
    overlay: {
      overlayHash: overlayBuild.metadata.overlayHash,
      appVersion: overlayBuild.metadata.appVersion,
      file: overlayBuild.metadata.file,
      url: `https://github.com/klaus-2/koma-studio/releases/download/v${overlayBuild.metadata.appVersion}/${overlayBuild.metadata.file}`,
      sha256: overlayBuild.metadata.sha256,
      sha512: overlayBuild.metadata.sha512,
      size: overlayBuild.metadata.size,
      entry: "app.py",
      requiredFiles: overlayBuild.metadata.requiredFiles,
      requirementsSha256: overlayBuild.metadata.requirementsSha256,
    },
    profiles: manifestProfiles,
  };

  const manifestName = `koma-runtime-${process.platform}-${process.arch}.json`;
  const manifestPath = path.join(outputDir, manifestName);
  fs.writeFileSync(manifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`, "utf8");
  return { manifestPath, runtimeManifest, overlayBuild };
};

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const args = process.argv.slice(2);
  let engineVersion = "";
  let profiles = (process.env.KOMA_ENGINE_PROFILES || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  let outputDir = path.join(REPO_ROOT, "release-artifacts", "engine");
  let skipSmoke = false;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--engine-version" && args[i + 1]) {
      engineVersion = args[++i];
    } else if (args[i] === "--profiles" && args[i + 1]) {
      profiles = args[++i].split(",").map((item) => item.trim()).filter(Boolean);
    } else if (args[i] === "--out" && args[i + 1]) {
      outputDir = path.resolve(args[++i]);
    } else if (args[i] === "--skip-smoke") {
      skipSmoke = true;
    }
  }

  const resolvedProfiles = profiles.length > 0 ? profiles : (PROFILES_BY_PLATFORM[process.platform] ?? ["cpu"]);
  const built = await buildEngineProfiles({
    profiles: resolvedProfiles,
    engineVersion,
    outputDir,
    skipSmoke,
  });
  console.log(`[release:engine] wrote manifest ${built.manifestPath}`);
}
