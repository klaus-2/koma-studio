import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildBackendOverlay } from "./build-backend-overlay.mjs";
import { createVerifiedZstdDelta } from "./build-delta.mjs";
import {
  LOCAL_API_SESSION_HEADER,
  PROFILES_BY_PLATFORM,
  buildRelocatedHealthEnv,
  computeEngineInputHash,
  evaluateReadyResponse,
  formatRelocatedSessionSmokeLog,
  isEngineLedgerCacheHit,
  parseListeningEventLine,
  parsePackageValidationOutput,
  pruneEngineBloat,
  redactSessionSecrets,
  runRelocatedPackageValidation,
  runRelocatedSessionSmoke,
  stopChildProcess,
  validateDeviceInfoPayload,
  validateEngineProfiles,
  validateHealthResponse,
} from "./build-engine-base.mjs";
import { computeContentTreeHash } from "./hash-tree.mjs";
import { signMinisignWithVersion, verifyTauriMinisignFile } from "./minisign.mjs";
import { extractTarZst, packShardedTarZst, writeTarZst } from "./tar-zst.mjs";

test("computeContentTreeHash ignores mtime and cache directories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-hash-"));
  try {
    const srcFile = path.join(root, "app.py");
    fs.writeFileSync(srcFile, "print('hi')\n");
    fs.mkdirSync(path.join(root, "__pycache__"));
    fs.writeFileSync(path.join(root, "__pycache__", "app.cpython-312.pyc"), "pyc");
    fs.mkdirSync(path.join(root, ".pytest_cache"));
    fs.writeFileSync(path.join(root, ".pytest_cache", "v"), "cache");
    fs.mkdirSync(path.join(root, "tests"));
    fs.writeFileSync(path.join(root, "tests", "test_app.py"), "assert True\n");

    const hashA = computeContentTreeHash([root], { baseDir: root, excludeTests: true });
    fs.writeFileSync(srcFile, "print('hi')\n");
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(srcFile, future, future);

    const hashB = computeContentTreeHash([root], { baseDir: root, excludeTests: true });
    assert.equal(hashA, hashB);

    fs.writeFileSync(srcFile, "print('changed')\n");
    const hashC = computeContentTreeHash([root], { baseDir: root, excludeTests: true });
    assert.notEqual(hashA, hashC);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("packShardedTarZst deduplicates identical files via hardlinks and roundtrips with PAX paths", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-tarzst-"));
  const srcDir = path.join(root, "src");
  const outDir = path.join(root, "out");
  const extractDir = path.join(root, "extract");
  try {
    const deepSubdir = path.join(srcDir, "a".repeat(60), "b".repeat(60));
    fs.mkdirSync(deepSubdir, { recursive: true });
    const repeatedBytes = Buffer.alloc(64 * 1024, 0x4b);
    fs.writeFileSync(path.join(srcDir, "first.dll"), repeatedBytes);
    fs.writeFileSync(path.join(deepSubdir, "duplicate-long-name-payload.dll"), repeatedBytes);

    const parts = await packShardedTarZst({
      sourceDir: srcDir,
      outputDir: outDir,
      baseName: "test-engine",
      budgetBytes: 1024 * 1024,
      deduplicateHardlinks: true,
    });
    assert.equal(parts.length, 1);

    const entries = extractTarZst(parts[0].path, extractDir);
    assert.ok(entries.some((e) => e.type === "hardlink"));
    const restored = fs.readFileSync(
      path.join(extractDir, "a".repeat(60), "b".repeat(60), "duplicate-long-name-payload.dll"),
    );
    assert.deepEqual(restored, repeatedBytes);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createVerifiedZstdDelta compresses small patches and skips oversized ones", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-delta-"));
  try {
    const base = path.join(root, "v1.exe");
    const target = path.join(root, "v2.exe");
    const patch = path.join(root, "v1-to-v2.zst");

    const basePayload = Buffer.alloc(256 * 1024, 0x41);
    const targetPayload = Buffer.from(basePayload);
    targetPayload.write("KOMA_PATCHED_V2", 128 * 1024);
    fs.writeFileSync(base, basePayload);
    fs.writeFileSync(target, targetPayload);

    const res = createVerifiedZstdDelta({ basePath: base, targetPath: target, outputPath: patch });
    assert.equal(res.created, true);
    assert.ok(res.patchSize < targetPayload.length * 0.1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneEngineBloat strips static libs, pip/setuptools, and test folders", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-prune-"));
  try {
    const sp = path.join(root, "Lib", "site-packages");
    fs.mkdirSync(path.join(sp, "nvidia", "nvjitlink", "lib", "x64"), { recursive: true });
    fs.writeFileSync(path.join(sp, "nvidia", "nvjitlink", "lib", "x64", "nvJitLink_static.lib"), "lib");
    fs.mkdirSync(path.join(sp, "torch", "test"), { recursive: true });
    fs.writeFileSync(path.join(sp, "torch", "test", "x.py"), "x");
    fs.mkdirSync(path.join(sp, "pip"), { recursive: true });
    fs.writeFileSync(path.join(sp, "pip", "__init__.py"), "x");
    fs.mkdirSync(path.join(sp, "fastapi"), { recursive: true });
    fs.writeFileSync(path.join(sp, "fastapi", "__init__.py"), "keep");

    const { removedFiles } = pruneEngineBloat(root, { platform: "win32" });
    assert.equal(removedFiles, 3);
    assert.equal(fs.existsSync(path.join(sp, "fastapi", "__init__.py")), true);
    assert.equal(fs.existsSync(path.join(sp, "nvidia", "nvjitlink", "lib")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneEngineBloat preserves Linux nvidia shared objects while pruning headers and static archives", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-prune-linux-"));
  try {
    const sp = path.join(root, "lib", "python3.12", "site-packages");
    fs.mkdirSync(path.join(sp, "nvidia", "cu13", "lib"), { recursive: true });
    fs.mkdirSync(path.join(sp, "nvidia", "cu13", "include"), { recursive: true });
    fs.mkdirSync(path.join(sp, "nvidia", "cudnn", "lib"), { recursive: true });
    fs.writeFileSync(path.join(sp, "nvidia", "cu13", "lib", "libcudart.so.13"), "so");
    fs.writeFileSync(path.join(sp, "nvidia", "cu13", "lib", "libcudart_static.a"), "a");
    fs.writeFileSync(path.join(sp, "nvidia", "cu13", "include", "cuda_runtime.h"), "h");
    fs.writeFileSync(path.join(sp, "nvidia", "cudnn", "lib", "libcudnn.so.9"), "so");

    const { removedFiles } = pruneEngineBloat(root, { platform: "linux" });
    assert.equal(removedFiles, 2);
    assert.equal(fs.existsSync(path.join(sp, "nvidia", "cu13", "lib", "libcudart.so.13")), true);
    assert.equal(fs.existsSync(path.join(sp, "nvidia", "cudnn", "lib", "libcudnn.so.9")), true);
    assert.equal(fs.existsSync(path.join(sp, "nvidia", "cu13", "lib", "libcudart_static.a")), false);
    assert.equal(fs.existsSync(path.join(sp, "nvidia", "cu13", "include")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildBackendOverlay packs mini-backend under 5 MB without tests or weights", async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-overlay-out-"));
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-overlay-extract-"));
  try {
    const built = await buildBackendOverlay({ outputDir: outDir });
    assert.ok(built.metadata.size > 1024 && built.metadata.size < 5 * 1024 * 1024);
    assert.equal(built.metadata.engineAbi, "v1");
    assert.equal(built.metadata.entry, "app.py");

    const entries = extractTarZst(built.archivePath, extractDir);
    const paths = new Set(entries.map((e) => e.path));
    assert.ok(paths.has("app.py"));
    assert.ok(paths.has("overlay-manifest.json"));
    assert.ok(paths.has("models/manifests/model-assets.json"));
    assert.equal([...paths].some((p) => p.startsWith("tests/")), false);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

test("signMinisignWithVersion embeds trusted version and passes Tauri verification", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-minisign-test-"));
  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const seed32 = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
    const pub32 = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const keyId = crypto.randomBytes(8);

    const skPayload = Buffer.concat([
      Buffer.from([0x45, 0x64, 0x00, 0x00, 0x42, 0x32]),
      keyId,
      seed32,
      pub32,
      Buffer.alloc(32),
    ]);
    const skDoc = `untrusted comment: minisign secret key\n${skPayload.toString("base64")}\n`;
    const keyPath = path.join(dir, "test.key");
    fs.writeFileSync(keyPath, Buffer.from(skDoc, "utf8").toString("base64"), "utf8");

    const pkPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, pub32]);
    const pubkeyText = `untrusted comment: minisign public key\n${pkPayload.toString("base64")}\n`;

    const payloadPath = path.join(dir, "koma-ui-1.2.3.tar.zst");
    fs.writeFileSync(payloadPath, "synthetic-ui-bundle-payload", "utf8");

    const sigText = signMinisignWithVersion({
      filePath: payloadPath,
      keyPath,
      version: "1.2.3",
    });

    const verified = verifyTauriMinisignFile({
      filePath: payloadPath,
      sigText,
      pubkeyText,
    });
    assert.equal(verified.valid, true);
    assert.equal(verified.signedVersion, "1.2.3");
    assert.equal(verified.trustedComment?.includes("version:1.2.3"), true);

    fs.writeFileSync(payloadPath, "tampered-payload", "utf8");
    const tampered = verifyTauriMinisignFile({
      filePath: payloadPath,
      sigText,
      pubkeyText,
    });
    assert.equal(tampered.valid, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("build-delta CLI writes --meta-out metadata and removes stale meta when skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-delta-cli-test-"));
  const deltaScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "build-delta.mjs");
  try {
    const base = path.join(dir, "old.bin");
    const target = path.join(dir, "new.bin");
    const outPatch = path.join(dir, "patch.zst");
    const metaOut = path.join(dir, "native-delta-windows-x86_64.json");

    const baseBuf = Buffer.alloc(128 * 1024, 0x41);
    const targetBuf = Buffer.from(baseBuf);
    targetBuf.write("PATCHED_SECTION", 64 * 1024);
    fs.writeFileSync(base, baseBuf);
    fs.writeFileSync(target, targetBuf);

    const createdRes = spawnSync(
      process.execPath,
      [
        deltaScript,
        "--base",
        base,
        "--target",
        target,
        "--out",
        outPatch,
        "--meta-out",
        metaOut,
        "--target-key",
        "windows-x86_64",
        "--from-version",
        "1.3.1",
      ],
      { encoding: "utf8" },
    );
    assert.equal(createdRes.status, 0, createdRes.stderr);
    assert.equal(fs.existsSync(metaOut), true);
    const meta = JSON.parse(fs.readFileSync(metaOut, "utf8"));
    assert.equal(meta.targetKey, "windows-x86_64");
    assert.equal(meta.fromVersion, "1.3.1");
    assert.equal(meta.file, "patch.zst");
    assert.ok(meta.size > 0);
    assert.equal(typeof meta.patchSha256, "string");
    assert.equal(typeof meta.targetSha256, "string");

    fs.writeFileSync(target, crypto.randomBytes(128 * 1024));
    const skippedRes = spawnSync(
      process.execPath,
      [
        deltaScript,
        "--base",
        base,
        "--target",
        target,
        "--out",
        outPatch,
        "--meta-out",
        metaOut,
        "--target-key",
        "windows-x86_64",
        "--from-version",
        "1.3.1",
      ],
      { encoding: "utf8" },
    );
    assert.equal(skippedRes.status, 0, skippedRes.stderr);
    assert.equal(fs.existsSync(metaOut), false);
    assert.equal(fs.existsSync(outPatch), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTarZst handles multi-megabyte multi-file streams without EOF race", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-large-zst-test-"));
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-large-zst-out-"));
  try {
    const entries = [{ type: "dir", tarPath: "assets" }];
    for (let i = 0; i < 60; i += 1) {
      entries.push({
        type: "file",
        tarPath: `assets/chunk-${String(i).padStart(3, "0")}.bin`,
        data: crypto.randomBytes(72 * 1024),
        mode: 0o644,
      });
    }
    const outPath = path.join(dir, "bundle.tar.zst");
    await writeTarZst(entries, outPath, { level: 9 });
    const extracted = extractTarZst(outPath, extractDir);
    assert.equal(extracted.filter((e) => e.type === "file").length, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

const parseWorkflowMatrixProfiles = (workflowText) => {
  const byPlatform = new Map();
  const blockRe =
    /-\s+id:\s+([^\r\n]+)\r?\n\s+os:\s+([^\r\n]+)\r?\n\s+profiles:\s+"([^"]+)"\r?\n\s+manifest:\s+koma-runtime-(win32|linux|darwin)-[^\r\n]+/g;
  for (const match of workflowText.matchAll(blockRe)) {
    const [, , , profilesRaw, platform] = match;
    const list = byPlatform.get(platform) ?? [];
    for (const item of profilesRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
      list.push(item);
    }
    byPlatform.set(platform, list);
  }
  return byPlatform;
};

test("PROFILES_BY_PLATFORM matches runtime-artifacts.yml CI matrix without drift or duplicates", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workflowPath = path.join(repoRoot, ".github", "workflows", "runtime-artifacts.yml");
  const workflowText = fs.readFileSync(workflowPath, "utf8");
  const ciByPlatform = parseWorkflowMatrixProfiles(workflowText);

  assert.deepEqual(
    [...ciByPlatform.keys()].sort(),
    Object.keys(PROFILES_BY_PLATFORM).sort(),
  );

  for (const [platform, builderProfiles] of Object.entries(PROFILES_BY_PLATFORM)) {
    const ciProfiles = ciByPlatform.get(platform) ?? [];
    assert.equal(
      new Set(ciProfiles).size,
      ciProfiles.length,
      `duplicate profile in CI matrix for ${platform}: ${ciProfiles.join(", ")}`,
    );
    assert.deepEqual(
      [...ciProfiles].sort(),
      [...builderProfiles].sort(),
      `CI matrix and builder defaults diverged for ${platform}`,
    );
  }
});

test("validateEngineProfiles rejects invalid, duplicate, and unpublished platform profiles", () => {
  for (const [platform, allowed] of Object.entries(PROFILES_BY_PLATFORM)) {
    assert.deepEqual(validateEngineProfiles(allowed, platform), allowed);
  }

  assert.throws(() => validateEngineProfiles([], "win32"), /At least one engine profile/);
  assert.throws(() => validateEngineProfiles(["bogus"], "win32"), /Invalid or unpublished/);
  assert.throws(() => validateEngineProfiles(["cpu", "cpu"], "linux"), /Duplicate engine profile/);
  assert.throws(() => validateEngineProfiles(["amd-rocm"], "linux"), /Invalid or unpublished/);
  assert.throws(
    () => validateEngineProfiles(["nvidia-cuda-legacy"], "linux"),
    /Invalid or unpublished/,
  );
  assert.throws(
    () => validateEngineProfiles(["windows-directml"], "darwin"),
    /Invalid or unpublished/,
  );
});

test("buildRelocatedHealthEnv defaults to PORT=0, ephemeral secret, and disables physical GPU probe", () => {
  const defaultEnv = buildRelocatedHealthEnv({
    overlayDir: "/tmp/overlay",
    profile: "cpu",
    baseEnv: {
      PATH: "/usr/bin",
      KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API: "1",
      KOMA_RUNTIME_FALLBACK_REASON: "stale_reason",
      MINI_BACKEND_FORCE_DEVICE: "gpu",
    },
  });
  const secondEnv = buildRelocatedHealthEnv({
    overlayDir: "/tmp/overlay",
    profile: "cpu",
    baseEnv: { PATH: "/usr/bin" },
  });
  assert.equal(defaultEnv.PORT, "0");
  assert.equal(defaultEnv.KOMA_ALLOW_UNAUTHENTICATED_LOCAL_API, "0");
  assert.equal(defaultEnv.KOMA_RUNTIME_FALLBACK_REASON, undefined);
  assert.equal(defaultEnv.MINI_BACKEND_FORCE_DEVICE, undefined);
  assert.ok(defaultEnv.KOMA_LOCAL_API_SESSION_SECRET.length >= 32);
  assert.notEqual(defaultEnv.KOMA_LOCAL_API_SESSION_SECRET, secondEnv.KOMA_LOCAL_API_SESSION_SECRET);

  const env = buildRelocatedHealthEnv({
    overlayDir: "/tmp/overlay",
    port: 18888,
    profile: "nvidia-cuda-legacy",
    baseEnv: { PATH: "/usr/bin" },
  });
  assert.equal(env.MINI_BACKEND_ACCELERATION_PROFILE, "nvidia-cuda-legacy");
  assert.equal(env.MINI_BACKEND_WARMUP_DETECTOR, "0");
  assert.equal(env.MINI_BACKEND_GPU_PROBE, "0");
  assert.equal(env.PYTHONPATH, "/tmp/overlay");
  assert.equal(env.PYTHONNOUSERSITE, "1");
  assert.equal(env.PORT, "18888");

  const withProbe = buildRelocatedHealthEnv({
    overlayDir: "/tmp/overlay",
    port: 18889,
    profile: "windows-directml",
    baseEnv: {},
    disableGpuProbe: false,
  });
  assert.equal(withProbe.MINI_BACKEND_GPU_PROBE, "1");
});

test("computeEngineInputHash and isEngineLedgerCacheHit invalidate cache when inputs change", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-engine-cache-"));
  const miniDir = path.join(root, "mini-backend");
  const outDir = path.join(root, "out");
  try {
    fs.mkdirSync(path.join(miniDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(miniDir, "mini_backend_tools"), { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(miniDir, "scripts", "ensure-mini-deps.py"), "print('v1')\n");
    fs.writeFileSync(path.join(miniDir, "mini_backend_tools", "dependencies.py"), "V = 1\n");
    fs.writeFileSync(path.join(miniDir, "requirements.txt"), "fastapi==0.115.0\n");

    const hashA = computeEngineInputHash("cpu", miniDir, { platform: "win32", arch: "x64" });
    const hashOtherProfile = computeEngineInputHash("nvidia-cuda", miniDir, {
      platform: "win32",
      arch: "x64",
    });
    const hashOtherPlatform = computeEngineInputHash("cpu", miniDir, {
      platform: "linux",
      arch: "x64",
    });
    assert.notEqual(hashA, hashOtherProfile);
    assert.notEqual(hashA, hashOtherPlatform);

    fs.writeFileSync(path.join(miniDir, "requirements.txt"), "fastapi==0.116.0\n");
    const hashReqChanged = computeEngineInputHash("cpu", miniDir, {
      platform: "win32",
      arch: "x64",
    });
    assert.notEqual(hashA, hashReqChanged);

    fs.writeFileSync(path.join(miniDir, "mini_backend_tools", "dependencies.py"), "V = 2\n");
    const hashToolChanged = computeEngineInputHash("cpu", miniDir, {
      platform: "win32",
      arch: "x64",
    });
    assert.notEqual(hashReqChanged, hashToolChanged);

    const partFile = "koma-engine-v1-cpu-1.0.0-win32-x64.part001.tar.zst";
    fs.writeFileSync(path.join(outDir, partFile), "payload-bytes");
    const partSize = fs.statSync(path.join(outDir, partFile)).size;

    const ledger = {
      schemaVersion: 3,
      profile: "cpu",
      contentHash: hashToolChanged,
      environmentFingerprint: "win32-x64-py3.12-v1",
      engineVersion: "1.0.0",
      requirementsSha256: "req-hash-1",
      parts: [{ file: partFile, size: partSize }],
    };
    const ctx = {
      contentHash: hashToolChanged,
      environmentFingerprint: "win32-x64-py3.12-v1",
      profile: "cpu",
      engineVersion: "1.0.0",
      requirementsSha256: "req-hash-1",
      outputDir: outDir,
    };
    assert.equal(isEngineLedgerCacheHit(ledger, ctx), true);
    assert.equal(isEngineLedgerCacheHit(ledger, { ...ctx, contentHash: "changed" }), false);
    assert.equal(isEngineLedgerCacheHit(ledger, { ...ctx, requirementsSha256: "req-hash-2" }), false);
    assert.equal(isEngineLedgerCacheHit(ledger, { ...ctx, profile: "nvidia-cuda" }), false);
    assert.equal(isEngineLedgerCacheHit(ledger, { ...ctx, engineVersion: "1.0.1" }), false);

    fs.writeFileSync(path.join(outDir, partFile), "payload-bytes-modified");
    assert.equal(isEngineLedgerCacheHit(ledger, ctx), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parsePackageValidationOutput extracts package-only markers without hardware seal", () => {
  const parsed = parsePackageValidationOutput(
    [
      "VALIDATION_LAYER=package",
      "VALIDATION_PROFILE=cpu",
      "PACKAGE_VALIDATED=true",
      "HARDWARE_VALIDATED=false",
      "HARDWARE_VALIDATION_STATUS=not_run",
    ].join("\n"),
  );
  assert.equal(parsed.VALIDATION_LAYER, "package");
  assert.equal(parsed.PACKAGE_VALIDATED, "true");
  assert.equal(parsed.HARDWARE_VALIDATED, "false");
  assert.equal(parsed.HARDWARE_VALIDATION_STATUS, "not_run");
});

test("runRelocatedPackageValidation executes real Python validator and enforces package-only contract", (t) => {
  const pythonCmd = process.platform === "win32" ? "python" : "python3";
  const probe = spawnSync(pythonCmd, ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("python executable unavailable in PATH");
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "koma-pkg-val-"));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const toolsSrc = path.join(repoRoot, "packages", "mini-backend", "mini_backend_tools");
  const venvDir = path.join(root, "venv");
  try {
    const venvRes = spawnSync(pythonCmd, ["-m", "venv", "--without-pip", venvDir], {
      encoding: "utf8",
    });
    if (venvRes.status !== 0) {
      t.skip(`python -m venv unavailable: ${venvRes.stderr}`);
      return;
    }
    const venvPython =
      process.platform === "win32"
        ? path.join(venvDir, "Scripts", "python.exe")
        : path.join(venvDir, "bin", "python");

    // Copy minimal stub dependencies needed for importing mini_backend_tools.dependencies
    const setupOverlay = (name, { ortDists, providers, torchCuda = null, numpyVersion = "2.1.0" }) => {
      const overlay = path.join(root, name);
      fs.cpSync(toolsSrc, path.join(overlay, "mini_backend_tools"), { recursive: true });
      // Minimal shims for filelock/packaging/pydantic so isolated venv can import dependencies.py
      fs.writeFileSync(
        path.join(overlay, "filelock.py"),
        "class Timeout(Exception): pass\nclass FileLock:\n  def __init__(self, *a, **k): pass\n",
      );
      fs.mkdirSync(path.join(overlay, "packaging"), { recursive: true });
      fs.writeFileSync(path.join(overlay, "packaging", "__init__.py"), "");
      fs.writeFileSync(
        path.join(overlay, "packaging", "utils.py"),
        "import re\ndef canonicalize_name(n): return re.sub(r'[-_.]+', '-', n).lower()\n",
      );
      fs.writeFileSync(
        path.join(overlay, "packaging", "requirements.py"),
        "class InvalidRequirement(Exception): pass\nclass Requirement:\n  def __init__(self, s): self.name = s\n",
      );
      fs.writeFileSync(
        path.join(overlay, "pydantic.py"),
        "class ValidationError(Exception): pass\nclass BaseModel: pass\nclass HttpUrl(str): pass\ndef ConfigDict(**k): return k\ndef Field(**k): return None\ndef field_validator(*a, **k): return lambda f: f\n",
      );

      for (const [dist, ver] of [...ortDists, ["numpy", numpyVersion]]) {
        const distDir = path.join(overlay, `${dist.replaceAll("-", "_")}-${ver}.dist-info`);
        fs.mkdirSync(distDir, { recursive: true });
        fs.writeFileSync(
          path.join(distDir, "METADATA"),
          `Metadata-Version: 2.1\nName: ${dist}\nVersion: ${ver}\n`,
        );
      }
      fs.mkdirSync(path.join(overlay, "onnxruntime", "capi"), { recursive: true });
      fs.writeFileSync(
        path.join(overlay, "onnxruntime", "__init__.py"),
        `__version__ = ${JSON.stringify(ortDists[0][1])}\n` +
          "class InferenceSession: pass\n" +
          `def get_available_providers(): return ${JSON.stringify(providers)}\n`,
      );
      fs.mkdirSync(path.join(overlay, "numpy"), { recursive: true });
      fs.writeFileSync(
        path.join(overlay, "numpy", "__init__.py"),
        `__version__ = ${JSON.stringify(numpyVersion)}\n`,
      );
      fs.mkdirSync(path.join(overlay, "fastapi"), { recursive: true });
      fs.writeFileSync(path.join(overlay, "fastapi", "__init__.py"), "__version__ = '0.115.0'\n");
      fs.mkdirSync(path.join(overlay, "torch", "lib"), { recursive: true });
      fs.writeFileSync(
        path.join(overlay, "torch", "__init__.py"),
        `class version:\n  cuda = ${torchCuda === null ? "None" : JSON.stringify(torchCuda)}\n` +
          "class cuda:\n  @staticmethod\n  def get_arch_list(): return []\n",
      );
      return overlay;
    };

    const validCpuOverlay = setupOverlay("cpu-ok", {
      ortDists: [["onnxruntime", "1.24.0"]],
      providers: ["CPUExecutionProvider"],
    });
    const res = runRelocatedPackageValidation({
      pythonBin: venvPython,
      overlayDir: validCpuOverlay,
      profile: "cpu",
    });
    assert.equal(res.parsed.VALIDATION_LAYER, "package");
    assert.equal(res.parsed.PACKAGE_VALIDATED, "true");
    assert.equal(res.parsed.HARDWARE_VALIDATED, "false");
    assert.equal(res.parsed.HARDWARE_VALIDATION_STATUS, "not_run");

    const competingOverlay = setupOverlay("competing-ort", {
      ortDists: [
        ["onnxruntime", "1.24.0"],
        ["onnxruntime-gpu", "1.32.0"],
      ],
      providers: ["CPUExecutionProvider", "CUDAExecutionProvider"],
    });
    assert.throws(
      () =>
        runRelocatedPackageValidation({
          pythonBin: venvPython,
          overlayDir: competingOverlay,
          profile: "cpu",
        }),
      /competing_ort_distributions/,
    );

    if (process.platform === "win32") {
      const legacyModernOverlay = setupOverlay("legacy-modern", {
        ortDists: [["onnxruntime-gpu", "1.32.0"]],
        providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
        torchCuda: "13.0",
        numpyVersion: "2.1.0",
      });
      for (const rel of [
        "onnxruntime/capi/onnxruntime_providers_cuda.dll",
        "nvidia/cuda_runtime/bin/cudart64_110.dll",
        "nvidia/cublas/bin/cublas64_11.dll",
        "nvidia/cublas/bin/cublasLt64_11.dll",
        "nvidia/cudnn/bin/cudnn64_8.dll",
      ]) {
        const target = path.join(legacyModernOverlay, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "dll");
      }
      assert.throws(
        () =>
          runRelocatedPackageValidation({
            pythonBin: venvPython,
            overlayDir: legacyModernOverlay,
            profile: "nvidia-cuda-legacy",
            platform: "win32",
          }),
        /legacy_modern_stack_mismatch/,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("published matrix reconciles with CI workflow, dev catalog, and mini-backend README", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workflowSrc = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "runtime-artifacts.yml"),
    "utf8",
  );
  const ensureDepsSrc = fs.readFileSync(
    path.join(repoRoot, "packages", "mini-backend", "scripts", "ensure-mini-deps.py"),
    "utf8",
  );
  const readmeSrc = fs.readFileSync(
    path.join(repoRoot, "packages", "mini-backend", "README.md"),
    "utf8",
  );

  // Reconcile PROFILES_BY_PLATFORM with .github/workflows/runtime-artifacts.yml manifests.
  const manifestToPlatform = {
    "koma-runtime-win32-x64.json": "win32",
    "koma-runtime-linux-x64.json": "linux",
    "koma-runtime-darwin-arm64.json": "darwin",
  };
  const ciByPlatform = { win32: new Set(), linux: new Set(), darwin: new Set() };
  for (const match of workflowSrc.matchAll(/profiles:\s*"([^"]+)"\s*\r?\n\s*manifest:\s*([^\s]+)/g)) {
    const platformKey = manifestToPlatform[match[2].trim()];
    assert.ok(platformKey, `Unexpected manifest in runtime-artifacts.yml: ${match[2]}`);
    for (const profile of match[1].split(",").map((s) => s.trim()).filter(Boolean)) {
      ciByPlatform[platformKey].add(profile);
    }
  }
  for (const [platformKey, expectedProfiles] of Object.entries(PROFILES_BY_PLATFORM)) {
    assert.deepEqual(
      [...ciByPlatform[platformKey]].sort(),
      [...expectedProfiles].sort(),
      `CI workflow matrix diverged from PROFILES_BY_PLATFORM for ${platformKey}`,
    );
  }

  // Every published non-CPU profile must exist in ensure-mini-deps.py for its OS.
  const pySystemByPlatform = { win32: "Windows", linux: "Linux", darwin: "Darwin" };
  for (const [platformKey, profiles] of Object.entries(PROFILES_BY_PLATFORM)) {
    const pySystem = pySystemByPlatform[platformKey];
    for (const profile of profiles) {
      if (profile === "cpu") continue;
      assert.match(
        ensureDepsSrc,
        new RegExp(`\\("${profile}",\\s*"${pySystem}"\\)`),
        `Published profile ${profile} (${pySystem}) missing from ensure-mini-deps.py`,
      );
    }
  }

  // Guard: amd-rocm Linux remains unpublished (items 14-15 blocked pending physical qualification).
  assert.equal(PROFILES_BY_PLATFORM.linux.includes("amd-rocm"), false);
  assert.equal(PROFILES_BY_PLATFORM.linux.includes("nvidia-cuda-legacy"), false);
  assert.equal(PROFILES_BY_PLATFORM.win32.includes("windows-directml"), true);

  // README must reconcile per-profile published platforms with PROFILES_BY_PLATFORM
  // and must reject any drift (e.g. publishing Legacy Linux or dropping Windows DirectML).
  const parseReadmeDistributedPlatforms = (markdown) => {
    const byProfile = new Map();
    for (const line of markdown.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      if (cells.length !== 4) continue;
      const m = cells[0].match(/^`([a-z0-9-]+)`/);
      if (!m) continue;
      const distCell = cells[2];
      const platforms = new Set();
      if (!/\bnot published\b/i.test(distCell)) {
        const primary = distCell.replace(/\([^)]*\)/g, "");
        if (/\bwindows\b/i.test(primary)) platforms.add("win32");
        if (/\blinux\b/i.test(primary)) platforms.add("linux");
        if (/\bmacos\b/i.test(primary)) platforms.add("darwin");
      }
      byProfile.set(m[1], { distCell, platforms });
    }
    return byProfile;
  };

  assert.match(readmeSrc, /Dev config/);
  assert.match(readmeSrc, /Distributed engine/);
  assert.match(readmeSrc, /Verified execution/);

  const assertReadmeMatchesPublished = (markdown) => {
    const parsed = parseReadmeDistributedPlatforms(markdown);
    const expectedByProfile = new Map();
    for (const [platformKey, profiles] of Object.entries(PROFILES_BY_PLATFORM)) {
      for (const profile of profiles) {
        if (!expectedByProfile.has(profile)) expectedByProfile.set(profile, new Set());
        expectedByProfile.get(profile).add(platformKey);
      }
    }
    for (const profile of ["nvidia-tensorrt", "amd-rocm"]) {
      if (!expectedByProfile.has(profile)) expectedByProfile.set(profile, new Set());
    }
    for (const [profile, expectedPlatforms] of expectedByProfile.entries()) {
      const entry = parsed.get(profile);
      assert.ok(entry, `Profile ${profile} missing from README table`);
      assert.deepEqual(
        [...entry.platforms].sort(),
        [...expectedPlatforms].sort(),
        `README Distributed engine mismatch for ${profile}: ${entry.distCell}`,
      );
      if (expectedPlatforms.size === 0) {
        assert.match(entry.distCell, /Not published/);
      }
    }
    assert.match(parsed.get("amd-rocm").distCell, /NO-GO/);
  };

  assertReadmeMatchesPublished(readmeSrc);
  assert.throws(
    () =>
      assertReadmeMatchesPublished(
        readmeSrc.replace("Windows x64 only (no Linux legacy shard)", "Windows x64, Linux x64"),
      ),
    /nvidia-cuda-legacy/,
  );
  assert.throws(
    () =>
      assertReadmeMatchesPublished(
        readmeSrc.replace(
          "| `windows-directml`   | Windows                            | Windows x64",
          "| `windows-directml`   | Windows                            | Not published",
        ),
      ),
    /windows-directml/,
  );
});

test("listening event parser and health/ready/device validators enforce session contracts", () => {
  assert.equal(parseListeningEventLine('{"event":"listening","port":54321}'), 54321);
  assert.equal(parseListeningEventLine('  {"event": "listening", "port": 8001}  '), 8001);
  assert.equal(parseListeningEventLine('{"event":"listening","port":0}'), null);
  assert.equal(parseListeningEventLine('{"event":"listening","port":70000}'), null);
  assert.equal(parseListeningEventLine('{"event":"listening","port":"8001"}'), null);
  assert.equal(parseListeningEventLine('{"event":"starting","port":8001}'), null);
  assert.equal(parseListeningEventLine("INFO: Uvicorn running on http://127.0.0.1:8001"), null);

  assert.deepEqual(validateHealthResponse({ status: 200, body: { healthy: true } }), { healthy: true });
  assert.throws(() => validateHealthResponse({ status: 401, body: {} }), /rejected session credentials/);
  assert.throws(() => validateHealthResponse({ status: 403, body: {} }), /rejected session credentials/);
  assert.throws(() => validateHealthResponse({ status: 200, body: { ok: true } }), /wrong process/);

  assert.deepEqual(
    evaluateReadyResponse({
      status: 503,
      body: { ready: false, warmup: { status: "warming", profile: "cpu" } },
    }),
    { state: "retry", reason: "warming" },
  );
  assert.equal(
    evaluateReadyResponse({
      status: 200,
      body: { ready: true, warmup: { status: "skipped", profile: "cpu" } },
      allowSkipped: true,
    }).state,
    "ready",
  );
  assert.equal(
    evaluateReadyResponse({
      status: 200,
      body: { ready: true, warmup: { status: "ready", profile: "cpu" } },
      allowSkipped: false,
    }).state,
    "ready",
  );
  assert.throws(
    () =>
      evaluateReadyResponse({
        status: 200,
        body: { ready: true, warmup: { status: "skipped", profile: "cpu" } },
        allowSkipped: false,
      }),
    /skipped/,
  );
  assert.throws(
    () =>
      evaluateReadyResponse({
        status: 200,
        body: { ready: true, warmup: { status: "idle", profile: "cpu" } },
      }),
    /idle/,
  );
  assert.throws(
    () =>
      evaluateReadyResponse({
        status: 200,
        body: { ready: true, warmup: { status: "failed", error: "ort init crashed" } },
      }),
    /ort init crashed/,
  );
  assert.throws(
    () => evaluateReadyResponse({ status: 503, body: "<html>service unavailable</html>" }),
    /unexpected HTTP 503/,
  );
  assert.throws(() => evaluateReadyResponse({ status: 403, body: {} }), /rejected session credentials/);

  const cpuPayload = {
    name: "CPU (forced)",
    has_gpu: false,
    provider: "CPUExecutionProvider",
    available_providers: ["CPUExecutionProvider"],
    profile: "cpu",
    fallback_reason: null,
  };
  assert.equal(validateDeviceInfoPayload(cpuPayload, "cpu").profile, "cpu");
  assert.throws(
    () => validateDeviceInfoPayload({ ...cpuPayload, available_providers: ["CUDAExecutionProvider"] }, "cpu"),
    /not listed in available_providers/,
  );
  assert.throws(
    () => validateDeviceInfoPayload({ ...cpuPayload, fallback_reason: "onnx_cuda_provider_unavailable" }, "cpu"),
    /unexpected fallback_reason/,
  );

  // Non-CPU engine on a headless runner: coherent CPU fallback reason is accepted; fatal DLL fallback is rejected.
  assert.equal(
    validateDeviceInfoPayload(
      {
        name: "NVIDIA CUDA",
        has_gpu: false,
        provider: "CPUExecutionProvider",
        available_providers: ["CPUExecutionProvider"],
        profile: "nvidia-cuda",
        active_profile: "cpu",
        fallback_reason: "onnx_cuda_provider_unavailable",
      },
      "nvidia-cuda",
    ).fallback_reason,
    "onnx_cuda_provider_unavailable",
  );
  // Coherent active GPU profiles and partial GPU (Apple MPS Torch + CPU ONNX / DirectML -> WebGPU).
  assert.equal(
    validateDeviceInfoPayload(
      {
        name: "NVIDIA RTX 4070",
        has_gpu: true,
        provider: "CUDAExecutionProvider",
        available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
        profile: "nvidia-cuda",
        fallback_reason: null,
      },
      "nvidia-cuda",
    ).provider,
    "CUDAExecutionProvider",
  );
  assert.equal(
    validateDeviceInfoPayload(
      {
        name: "Apple Silicon GPU",
        has_gpu: true,
        provider: "CPUExecutionProvider",
        available_providers: ["CPUExecutionProvider"],
        profile: "apple-mps",
        fallback_reason: "coreml_only_for_onnx",
      },
      "apple-mps",
    ).fallback_reason,
    "coreml_only_for_onnx",
  );
  assert.equal(
    validateDeviceInfoPayload(
      {
        name: "Windows GPU (WebGPU)",
        has_gpu: true,
        provider: "WebGpuExecutionProvider",
        available_providers: ["WebGpuExecutionProvider", "CPUExecutionProvider"],
        profile: "windows-directml",
        fallback_reason: "onnx_directml_fallback_to_webgpu",
      },
      "windows-directml",
    ).provider,
    "WebGpuExecutionProvider",
  );
  assert.equal(
    validateDeviceInfoPayload(
      {
        name: "NVIDIA RTX 4070",
        has_gpu: true,
        provider: "CUDAExecutionProvider",
        available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
        profile: "nvidia-tensorrt",
        active_profile: "nvidia-cuda",
        fallback_reason: "onnx_tensorrt_provider_unavailable",
      },
      "nvidia-tensorrt",
    ).active_profile,
    "nvidia-cuda",
  );

  // Contradictory GPU/CPU mixtures and provider-vs-fallback_reason contradictions must be rejected.
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA RTX 4070",
          has_gpu: true,
          provider: "CUDAExecutionProvider",
          available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
          profile: "nvidia-cuda",
          fallback_reason: "onnx_cuda_provider_unavailable",
        },
        "nvidia-cuda",
      ),
    /contradictory fallback_reason="onnx_cuda_provider_unavailable" while primary GPU provider "CUDAExecutionProvider" is active/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "Windows GPU (DirectML)",
          has_gpu: true,
          provider: "DmlExecutionProvider",
          available_providers: ["DmlExecutionProvider", "CPUExecutionProvider"],
          profile: "windows-directml",
          fallback_reason: "onnx_directml_provider_unavailable",
        },
        "windows-directml",
      ),
    /contradictory fallback_reason="onnx_directml_provider_unavailable"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "Windows GPU (WebGPU)",
          has_gpu: true,
          provider: "WebGpuExecutionProvider",
          available_providers: ["WebGpuExecutionProvider", "CPUExecutionProvider"],
          profile: "windows-directml",
          fallback_reason: "onnx_cuda_provider_unavailable",
        },
        "windows-directml",
      ),
    /incoherent fallback_reason/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA CUDA",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: "openvino_gpu_unavailable",
        },
        "nvidia-cuda",
      ),
    /incoherent CPU fallback_reason="openvino_gpu_unavailable"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA CUDA",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CUDAExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: "onnx_cuda_provider_unavailable",
        },
        "nvidia-cuda",
      ),
    /not listed in available_providers/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA RTX 4070",
          has_gpu: true,
          provider: "CUDAExecutionProvider",
          available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: null,
        },
        "nvidia-cuda",
      ),
    /contradictory has_gpu=true with active_profile="cpu"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA CUDA",
          has_gpu: false,
          provider: "CUDAExecutionProvider",
          available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: "onnx_cuda_provider_unavailable",
        },
        "nvidia-cuda",
      ),
    /contradictory provider="CUDAExecutionProvider"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA RTX 4070",
          has_gpu: true,
          provider: "CUDAExecutionProvider",
          available_providers: ["CUDAExecutionProvider", "CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "windows-directml",
          fallback_reason: null,
        },
        "nvidia-cuda",
      ),
    /contradictory active_profile="windows-directml"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "Windows GPU (DirectML)",
          has_gpu: true,
          provider: "DmlExecutionProvider",
          available_providers: ["DmlExecutionProvider", "CPUExecutionProvider"],
          profile: "nvidia-cuda",
          fallback_reason: null,
        },
        "nvidia-cuda",
      ),
    /incompatible GPU provider "DmlExecutionProvider"/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA CUDA",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: null,
        },
        "nvidia-cuda",
      ),
    /without a coherent fallback_reason/,
  );
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "CPU",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: "dll_verify_failed_to_cpu",
        },
        "nvidia-cuda",
      ),
    /fatal runtime\/packaging fallback/,
  );
  assert.throws(
    () => validateDeviceInfoPayload({ ...cpuPayload, profile: "cpu" }, "nvidia-cuda"),
    /profile mismatch/,
  );

  // Arbitrary hex blobs (such as a reflected 64-char ephemeral secret) are rejected in fallback_reason.
  const hexSecret = crypto.randomBytes(32).toString("hex");
  assert.throws(
    () =>
      validateDeviceInfoPayload(
        {
          name: "NVIDIA CUDA",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CPUExecutionProvider"],
          profile: "nvidia-cuda",
          active_profile: "cpu",
          fallback_reason: hexSecret,
        },
        "nvidia-cuda",
      ),
    /unknown or disallowed fallback_reason/,
  );

  // Redaction strips literal secret, session header, and env assignments — including in success logs.
  const secret = "ephemeral-secret-token-9876543210";
  const redacted = redactSessionSecrets(
    `err=${secret} hdr x-koma-local-session: ${secret} json {"x-koma-local-session":"other-val"} env KOMA_LOCAL_API_SESSION_SECRET=${secret}`,
    secret,
  );
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes("other-val"), false);
  assert.match(redacted, /\[redacted\]/);

  const smokeLog = formatRelocatedSessionSmokeLog(
    {
      profile: "nvidia-cuda",
      validationLayer: "package",
      hardwareValidated: false,
      port: 54321,
      ready: { warmup: { status: "skipped" } },
      device: { provider: "CPUExecutionProvider", fallback_reason: hexSecret },
    },
    hexSecret,
  );
  assert.equal(smokeLog.includes(hexSecret), false, "success smoke log must redact reflected session secret");
  assert.match(smokeLog, /fallback_reason=\[redacted\]/);
});

const isPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const writeFakeSessionServerScript = (dir, name, modeConfig) => {
  const pidFile = path.join(dir, `${name}.pid`);
  const readyCallsFile = path.join(dir, `${name}.ready-calls`);
  const scriptPath = path.join(dir, `${name}.mjs`);
  const source = `
import fs from "node:fs";
import http from "node:http";

const cfg = ${JSON.stringify(modeConfig)};
const pidFile = ${JSON.stringify(pidFile)};
const readyCallsFile = ${JSON.stringify(readyCallsFile)};
fs.writeFileSync(pidFile, String(process.pid), "utf8");

if (cfg.mode === "premature-exit") {
  process.stderr.write("fatal: missing native dependency\\n");
  process.exit(cfg.exitCode ?? 42);
}

if (cfg.mode === "hang-no-listening") {
  process.stdout.write("booting unrelated process...\\n");
  setInterval(() => {}, 1000);
} else {
  const secret = process.env.KOMA_LOCAL_API_SESSION_SECRET || "";
  const portEnv = Number(process.env.PORT ?? "-1");
  let readyCalls = 0;

  const server = http.createServer((req, res) => {
    const provided = String(req.headers[${JSON.stringify(LOCAL_API_SESSION_HEADER)}] || "");
    const sendJson = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.url === "/health") {
      if (cfg.healthStatus && cfg.healthStatus !== 200) {
        return sendJson(cfg.healthStatus, { error: "unauthorized" });
      }
      if (cfg.requireAuthOnHealth && provided !== secret) {
        return sendJson(403, { error: "session_required" });
      }
      return sendJson(200, cfg.healthBody ?? { healthy: true });
    }

    if (req.url === "/ready") {
      readyCalls += 1;
      fs.writeFileSync(readyCallsFile, String(readyCalls), "utf8");
      if (cfg.dropReadySocket) {
        req.socket.destroy();
        return;
      }
      if (cfg.leakSecretOnReady) {
        process.stdout.write(\`stdout leak x-koma-local-session: \${secret}\\n\`);
        process.stderr.write(\`stderr leak KOMA_LOCAL_API_SESSION_SECRET=\${secret}\\n\`);
        return sendJson(200, {
          ready: true,
          warmup: {
            status: "failed",
            profile: cfg.profile ?? "cpu",
            error: \`body leak \${secret} header x-koma-local-session: \${secret}\`,
          },
        });
      }
      if (cfg.requireAuthOnReady && provided !== secret) {
        return sendJson(403, { error: "session_required" });
      }
      if (readyCalls <= (cfg.warmingCount ?? 0)) {
        return sendJson(503, {
          ready: false,
          warmup: { status: "warming", profile: cfg.profile ?? "cpu", elapsed_s: null, error: null },
        });
      }
      return sendJson(200, {
        ready: true,
        warmup: cfg.finalWarmup ?? { status: "skipped", profile: cfg.profile ?? "cpu", elapsed_s: 0.01, error: null },
      });
    }

    if (req.url === "/device/info") {
      if (!cfg.allowUnauthDevice && (!secret || provided !== secret)) {
        return sendJson(403, { error: "session_required", code: "LOCAL_API_SESSION_REQUIRED" });
      }
      return sendJson(
        200,
        cfg.deviceBody ?? {
          name: "CPU (forced)",
          has_gpu: false,
          provider: "CPUExecutionProvider",
          available_providers: ["CPUExecutionProvider"],
          vram_gb: null,
          profile: cfg.profile ?? "cpu",
          fallback_reason: null,
        },
      );
    }

    return sendJson(404, { error: "not_found" });
  });

  server.listen(portEnv, "127.0.0.1", () => {
    const bound = server.address().port;
    const payload = JSON.stringify({ event: "listening", port: bound }) + "\\n";
    if (cfg.fragmentStdout) {
      process.stdout.write("INFO: starting fake backend\\n");
      const chunks = [payload.slice(0, 7), payload.slice(7, 19), payload.slice(19)];
      let idx = 0;
      const emitNext = () => {
        if (idx >= chunks.length) return;
        process.stdout.write(chunks[idx++]);
        if (idx < chunks.length) setTimeout(emitNext, 15);
      };
      setTimeout(emitNext, 10);
    } else {
      process.stdout.write(payload);
    }
  });
}
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return { scriptPath, pidFile, readyCallsFile };
};

test("runRelocatedSessionSmoke handles PORT=0, fragmented listening stdout, transient 503 warmup, auth, and cleanup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-ok-"));
  try {
    const { scriptPath, pidFile } = writeFakeSessionServerScript(dir, "ok-server", {
      fragmentStdout: true,
      requireAuthOnHealth: true,
      requireAuthOnReady: true,
      warmingCount: 2,
      profile: "cpu",
    });
    const sessionSecret = crypto.randomBytes(24).toString("hex");
    const env = buildRelocatedHealthEnv({
      overlayDir: dir,
      port: 0,
      profile: "cpu",
      disableGpuProbe: true,
      warmupDetector: false,
      sessionSecret,
    });
    const result = await runRelocatedSessionSmoke({
      command: process.execPath,
      args: [scriptPath],
      cwd: dir,
      env,
      profile: "cpu",
      sessionSecret,
      listeningTimeoutMs: 5_000,
      healthTimeoutMs: 5_000,
      readyTimeoutMs: 5_000,
      pollIntervalMs: 25,
    });
    assert.equal(result.validationLayer, "package");
    assert.equal(result.packageValidated, true);
    assert.equal(result.hardwareValidated, false);
    assert.ok(result.port > 0 && result.port <= 65535);
    assert.equal(result.health.healthy, true);
    assert.equal(result.ready.warmup.status, "skipped");
    assert.equal(result.device.profile, "cpu");
    assert.equal(result.device.fallback_reason, null);

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.equal(isPidAlive(childPid), false, "smoke runner must terminate child process in cleanup");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runRelocatedSessionSmoke rejects auth failures, idle/failed warmup, wrong process, premature exit, and timeout with cleanup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-fail-"));
  try {
    const makeEnv = (secret, overrides = {}) =>
      buildRelocatedHealthEnv({
        overlayDir: dir,
        port: 0,
        profile: "cpu",
        disableGpuProbe: true,
        sessionSecret: secret,
        ...overrides,
      });

    // Rejects fixed port or hardware probe enabled in package smoke.
    const guardSecret = crypto.randomBytes(24).toString("hex");
    await assert.rejects(
      runRelocatedSessionSmoke({
        command: process.execPath,
        args: ["-e", ""],
        cwd: dir,
        env: makeEnv(guardSecret, { port: 18888 }),
        profile: "cpu",
        sessionSecret: guardSecret,
      }),
      /PORT=0/,
    );
    await assert.rejects(
      runRelocatedSessionSmoke({
        command: process.execPath,
        args: ["-e", ""],
        cwd: dir,
        env: makeEnv(guardSecret, { disableGpuProbe: false }),
        profile: "cpu",
        sessionSecret: guardSecret,
      }),
      /HARDWARE_VALIDATED=false/,
    );

    const cases = [
      { name: "health-401", cfg: { healthStatus: 401 }, pattern: /\/health rejected session credentials \(HTTP 401\)/ },
      { name: "ready-idle", cfg: { finalWarmup: { status: "idle", profile: "cpu" } }, pattern: /warmup\.status="idle"/ },
      {
        name: "ready-failed",
        cfg: { finalWarmup: { status: "failed", profile: "cpu", error: "detector init failed" } },
        pattern: /detector init failed/,
      },
      {
        name: "ready-timeout",
        cfg: { warmingCount: 999 },
        pattern: /\/ready timed out.*last_state=warming/,
        readyTimeoutMs: 200,
      },
      { name: "device-unauth", cfg: { allowUnauthDevice: true }, pattern: /did not reject unauthenticated request/ },
      {
        name: "device-bad-profile",
        cfg: {
          deviceBody: {
            name: "NVIDIA CUDA",
            has_gpu: false,
            provider: "CPUExecutionProvider",
            available_providers: ["CPUExecutionProvider"],
            profile: "nvidia-cuda",
            active_profile: "cpu",
            fallback_reason: "onnx_cuda_provider_unavailable",
          },
        },
        pattern: /profile mismatch/,
      },
      { name: "premature", cfg: { mode: "premature-exit", exitCode: 17 }, pattern: /exited prematurely.*code=17.*missing native dependency/ },
      { name: "timeout-hang", cfg: { mode: "hang-no-listening" }, pattern: /Timed out.*JSON listening event/, listeningTimeoutMs: 250 },
    ];

    for (const tc of cases) {
      const { scriptPath, pidFile } = writeFakeSessionServerScript(dir, tc.name, tc.cfg);
      const secret = crypto.randomBytes(24).toString("hex");
      await assert.rejects(
        runRelocatedSessionSmoke({
          command: process.execPath,
          args: [scriptPath],
          cwd: dir,
          env: makeEnv(secret),
          profile: "cpu",
          sessionSecret: secret,
          listeningTimeoutMs: tc.listeningTimeoutMs ?? 4_000,
          healthTimeoutMs: 2_000,
          readyTimeoutMs: tc.readyTimeoutMs ?? 2_000,
          pollIntervalMs: 25,
        }),
        tc.pattern,
        `expected failure pattern for case ${tc.name}`,
      );
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        assert.equal(isPidAlive(pid), false, `child process leaked after failed case ${tc.name}`);
      }
    }

    // Wrong binary (ENOENT) fails immediately with spawn error.
    const enoentSecret = crypto.randomBytes(24).toString("hex");
    await assert.rejects(
      runRelocatedSessionSmoke({
        command: path.join(dir, "definitely-missing-python-binary"),
        args: [],
        cwd: dir,
        env: makeEnv(enoentSecret),
        profile: "cpu",
        sessionSecret: enoentSecret,
        listeningTimeoutMs: 2_000,
      }),
      /Failed to spawn relocated engine process/,
    );

    // /ready transport error fails immediately without retry (exactly 1 /ready attempt).
    const transportCase = writeFakeSessionServerScript(dir, "ready-transport-drop", {
      dropReadySocket: true,
    });
    const transportSecret = crypto.randomBytes(24).toString("hex");
    await assert.rejects(
      runRelocatedSessionSmoke({
        command: process.execPath,
        args: [transportCase.scriptPath],
        cwd: dir,
        env: makeEnv(transportSecret),
        profile: "cpu",
        sessionSecret: transportSecret,
        listeningTimeoutMs: 4_000,
        healthTimeoutMs: 2_000,
        readyTimeoutMs: 4_000,
        pollIntervalMs: 25,
      }),
      /\/ready transport error \(no retry outside HTTP 503 warming\)/,
    );
    assert.equal(
      Number(fs.readFileSync(transportCase.readyCallsFile, "utf8").trim()),
      1,
      "/ready transport error must fail on first attempt without retrying",
    );
    assert.equal(isPidAlive(Number(fs.readFileSync(transportCase.pidFile, "utf8").trim())), false);

    // Secret leaked in stdout, stderr, and HTTP error body is redacted from final diagnostic error.
    const leakCase = writeFakeSessionServerScript(dir, "secret-leak", { leakSecretOnReady: true });
    const leakSecret = `koma-super-secret-${crypto.randomBytes(16).toString("hex")}`;
    let leakError = null;
    try {
      await runRelocatedSessionSmoke({
        command: process.execPath,
        args: [leakCase.scriptPath],
        cwd: dir,
        env: makeEnv(leakSecret),
        profile: "cpu",
        sessionSecret: leakSecret,
        listeningTimeoutMs: 4_000,
        healthTimeoutMs: 2_000,
        readyTimeoutMs: 2_000,
      });
    } catch (error) {
      leakError = error;
    }
    assert.ok(leakError instanceof Error, "expected failing smoke for secret-leak case");
    assert.equal(leakError.message.includes(leakSecret), false, "ephemeral secret leaked in error diagnostics");
    assert.match(leakError.message, /\[redacted\]/);
    assert.equal(isPidAlive(Number(fs.readFileSync(leakCase.pidFile, "utf8").trim())), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stopChildProcess and runRelocatedSessionSmoke surface SIGKILL-resistant cleanup failures and kill exceptions", async () => {
  const makeStubChild = ({ killImpl }) => {
    const stub = new EventEmitter();
    stub.pid = 999_999;
    stub.exitCode = null;
    stub.signalCode = null;
    stub.stdout = new PassThrough();
    stub.stderr = new PassThrough();
    stub.kill = killImpl;
    return stub;
  };

  // Direct unit check: child ignores SIGKILL -> explicit timeout error.
  const signals = [];
  const stubbornChild = makeStubChild({
    killImpl: (sig) => {
      signals.push(sig ?? "default");
      return true;
    },
  });
  await assert.rejects(
    stopChildProcess(stubbornChild, { graceMs: 25, killTimeoutMs: 40 }),
    /Failed to terminate child process \(pid=999999\).*SIGKILL/,
  );
  assert.ok(signals.includes("SIGKILL"));

  // Direct unit check: kill() throws non-ESRCH error -> propagated, never swallowed.
  const epermChild = makeStubChild({
    killImpl: () => {
      const err = new Error("operation not permitted");
      err.code = "EPERM";
      throw err;
    },
  });
  await assert.rejects(
    stopChildProcess(epermChild, { graceMs: 25, killTimeoutMs: 40 }),
    /Failed to terminate child process.*operation not permitted/,
  );

  // Full runRelocatedSessionSmoke with a real loopback HTTP server + SIGKILL-resistant stub child:
  // even after /health, /ready, and /device/info pass, failed cleanup MUST fail the smoke.
  const secret = crypto.randomBytes(24).toString("hex");
  const server = http.createServer((req, res) => {
    const provided = String(req.headers[LOCAL_API_SESSION_HEADER] || "");
    const sendJson = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/health") return sendJson(200, { healthy: true });
    if (req.url === "/ready") {
      return sendJson(200, { ready: true, warmup: { status: "skipped", profile: "cpu", elapsed_s: 0, error: null } });
    }
    if (req.url === "/device/info") {
      if (provided !== secret) return sendJson(403, { code: "LOCAL_API_SESSION_REQUIRED" });
      return sendJson(200, {
        name: "CPU (forced)",
        has_gpu: false,
        provider: "CPUExecutionProvider",
        available_providers: ["CPUExecutionProvider"],
        profile: "cpu",
        fallback_reason: null,
      });
    }
    return sendJson(404, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const resistantChild = makeStubChild({ killImpl: () => true });
    const env = buildRelocatedHealthEnv({
      overlayDir: os.tmpdir(),
      port: 0,
      profile: "cpu",
      disableGpuProbe: true,
      sessionSecret: secret,
    });
    await assert.rejects(
      runRelocatedSessionSmoke({
        command: "stub-python",
        args: [],
        cwd: os.tmpdir(),
        env,
        profile: "cpu",
        sessionSecret: secret,
        cleanupGraceMs: 25,
        cleanupKillTimeoutMs: 40,
        spawnProcess: () => {
          queueMicrotask(() => {
            resistantChild.stdout.write(`${JSON.stringify({ event: "listening", port })}\n`);
          });
          return resistantChild;
        },
      }),
      /Failed to terminate child process \(pid=999999\).*SIGKILL/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("runRelocatedSessionSmoke validates real mini-backend app.py end-to-end with PORT=0 and ephemeral session", async (t) => {
  const pythonCmd = process.platform === "win32" ? "python" : "python3";
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const miniBackendDir = path.join(repoRoot, "packages", "mini-backend");
  const importCheck = "import fastapi, uvicorn, psutil, onnxruntime, PIL";

  const isolatedProbe = spawnSync(pythonCmd, ["-s", "-B", "-c", importCheck], {
    encoding: "utf8",
    env: { ...process.env, PYTHONNOUSERSITE: "1" },
  });
  let pythonPathValue = miniBackendDir;
  if (isolatedProbe.status !== 0) {
    const userSiteProbe = spawnSync(
      pythonCmd,
      ["-c", `${importCheck}; import site; print(site.getusersitepackages())`],
      { encoding: "utf8" },
    );
    if (userSiteProbe.status !== 0) {
      t.skip(`mini-backend runtime deps unavailable in ${pythonCmd}`);
      return;
    }
    const userSite = userSiteProbe.stdout.trim().split(/\r?\n/).at(-1)?.trim();
    if (userSite) {
      pythonPathValue = `${miniBackendDir}${path.delimiter}${userSite}`;
    }
  }

  const sessionSecret = crypto.randomBytes(32).toString("hex");
  const env = buildRelocatedHealthEnv({
    overlayDir: pythonPathValue,
    port: 0,
    profile: "cpu",
    disableGpuProbe: true,
    warmupDetector: false,
    sessionSecret,
  });

  const result = await runRelocatedSessionSmoke({
    command: pythonCmd,
    args: ["-s", "-B", path.join(miniBackendDir, "app.py")],
    cwd: miniBackendDir,
    env,
    profile: "cpu",
    sessionSecret,
    allowWarmupSkipped: true,
    listeningTimeoutMs: 30_000,
    healthTimeoutMs: 10_000,
    readyTimeoutMs: 15_000,
    pollIntervalMs: 100,
  });

  assert.equal(result.validationLayer, "package");
  assert.equal(result.packageValidated, true);
  assert.equal(result.hardwareValidated, false);
  assert.ok(Number.isInteger(result.pid) && result.pid > 0);
  assert.ok(result.port > 0 && result.port <= 65535);
  assert.equal(result.health.healthy, true);
  assert.equal(result.ready.ready, true);
  assert.equal(result.ready.warmup.status, "skipped");
  assert.equal(result.device.profile, "cpu");
  assert.equal(result.device.has_gpu, false);
  assert.equal(result.device.provider, "CPUExecutionProvider");
  assert.equal(result.device.fallback_reason, null);
  assert.equal(
    isPidAlive(result.pid),
    false,
    `real mini-backend app.py process (pid=${result.pid}) must be terminated after smoke cleanup`,
  );
});
