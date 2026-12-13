import { createHash } from "node:crypto";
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

export const buildRelocatedHealthEnv = ({
  overlayDir,
  port,
  profile,
  baseEnv = process.env,
  disableGpuProbe = true,
}) => ({
  ...baseEnv,
  PORT: String(port),
  PYTHONNOUSERSITE: "1",
  PYTHONPATH: overlayDir,
  MINI_BACKEND_ACCELERATION_PROFILE: profile,
  MINI_BACKEND_WARMUP_DETECTOR: "0",
  MINI_BACKEND_GPU_PROBE: disableGpuProbe ? "0" : "1",
  KOMA_LOCAL_API_SESSION_SECRET: "smoke-test-secret",
});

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

    const port = 18800 + Math.floor(Math.random() * 90);
    const child = spawn(pythonBin, ["-s", "-B", path.join(overlayDir, "app.py")], {
      cwd: overlayDir,
      env: buildRelocatedHealthEnv({
        overlayDir,
        port,
        profile: validatedProfile,
        disableGpuProbe: true,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    try {
      const deadline = Date.now() + 90_000;
      let ok = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Relocated engine exited prematurely (${child.exitCode}): ${stderr}`);
        }
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(2_000),
          });
          if (res.ok) {
            ok = true;
            break;
          }
        } catch {
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!ok) {
        throw new Error(`Relocated engine /health timeout on port ${port}: ${stderr}`);
      }

      const validation = runRelocatedPackageValidation({
        pythonBin,
        overlayDir,
        profile: validatedProfile,
      });
      console.log(
        `[release:engine] ${validatedProfile} package validation (package only; hardware probe disabled): ${validation.stdout}`,
      );
    } finally {
      if (child.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill("SIGKILL");
        });
      }
    }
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
