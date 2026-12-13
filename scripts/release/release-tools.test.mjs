import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildBackendOverlay } from "./build-backend-overlay.mjs";
import { createVerifiedZstdDelta } from "./build-delta.mjs";
import {
  PROFILES_BY_PLATFORM,
  buildRelocatedHealthEnv,
  computeEngineInputHash,
  isEngineLedgerCacheHit,
  parsePackageValidationOutput,
  pruneEngineBloat,
  runRelocatedPackageValidation,
  validateEngineProfiles,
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

test("buildRelocatedHealthEnv passes profile and disables physical GPU probe for packaging smoke", () => {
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
