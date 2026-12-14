import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { signMinisignWithVersion } from "./minisign.mjs";
import {
  REPO_SLUG,
  validateLatestJsonMatrix,
  validateRuntimeManifest,
  verifyRemoteRelease,
  verifyRuntimeEngineRelease,
} from "./verify-release.mjs";

const VERSION = "9.9.9";
const TAG = `v${VERSION}`;
const PREV_VERSION = "9.8.0";
const ENGINE_VERSION = "1.0.0";
const ENGINE_TAG = `runtime-engine-v1-${ENGINE_VERSION}`;
const RUNTIME_MANIFEST = "koma-runtime-win32-x64.json";
const UI_ARCHIVE = `koma-ui-${VERSION}.tar.zst`;
const SAMPLE_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SAMPLE_SHA512 = Buffer.alloc(64, 0xab).toString("base64");
const SAMPLE_REQ_SHA256 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const createEphemeralMinisignKeypair = (dir, name = "ephemeral-minisign.key") => {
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
  const keyPath = path.join(dir, name);
  fs.writeFileSync(keyPath, Buffer.from(skDoc, "utf8").toString("base64"), "utf8");

  const pkPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, pub32]);
  const pubkeyDoc = `untrusted comment: minisign public key\n${pkPayload.toString("base64")}\n`;
  const pubkeyBase64 = Buffer.from(pubkeyDoc, "utf8").toString("base64");
  return { keyPath, pubkeyBase64 };
};

const createEphemeralRuntimeKeypair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyBase64 = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  return { privateKey, publicKeyBase64 };
};

const signEd25519Manifest = (body, privateKey) =>
  `ed25519-${crypto.sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64")}`;

const createSyntheticRepo = (root, version, tauriPubkey) => {
  fs.mkdirSync(path.join(root, "apps/tauri/src-tauri"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "apps/tauri/package.json"),
    JSON.stringify({ name: "koma-studio-tauri", version }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "apps/tauri/src-tauri/tauri.conf.json"),
    JSON.stringify({ version, plugins: { updater: { pubkey: tauriPubkey } } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "apps/tauri/src-tauri/Cargo.toml"),
    `[package]\nname = "koma-studio-v2"\nversion = "${version}"\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "CHANGELOG.md"),
    `# Changelog\n\n## [${version}] - 2026-01-01\n\n- Synthetic release\n`,
    "utf8",
  );
};

const signAssetWithMinisign = (dir, fileName, content, keyPath, version) => {
  const filePath = path.join(dir, fileName);
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  fs.writeFileSync(filePath, bytes);
  const sigText = signMinisignWithVersion({ filePath, keyPath, version });
  return {
    entries: [
      [fileName, bytes],
      [`${fileName}.sig`, Buffer.from(`${sigText}\n`, "utf8")],
    ],
    signature: sigText,
  };
};

const buildOverlayDescriptor = ({ appVersion = VERSION, overlayHash = "abc123456789" } = {}) => {
  const file = `koma-backend-overlay-${overlayHash}.tar.zst`;
  return {
    overlayHash,
    appVersion,
    engineAbi: "v1",
    file,
    url: `https://github.com/${REPO_SLUG}/releases/download/v${appVersion}/${file}`,
    sha256: SAMPLE_SHA256,
    sha512: SAMPLE_SHA512,
    size: 4096,
    entry: "app.py",
    requiredFiles: ["models/manifests/model-assets.json"],
    requirementsSha256: SAMPLE_REQ_SHA256,
  };
};

const buildRuntimeManifestObj = ({
  platform,
  arch,
  profiles = null,
  engineVersion = ENGINE_VERSION,
  appVersion = VERSION,
  overlay = null,
} = {}) => {
  const defaultProfilesByPlatform = {
    win32: ["cpu", "windows-directml", "intel-openvino", "nvidia-cuda", "nvidia-cuda-legacy"],
    linux: ["cpu", "intel-openvino", "nvidia-cuda"],
    darwin: ["cpu", "apple-mps"],
  };
  const pythonEntry = platform === "win32" ? "python.exe" : "bin/python3.12";
  const selectedProfiles = profiles ?? defaultProfilesByPlatform[platform] ?? ["cpu"];
  const profileMap = {};
  for (const profile of selectedProfiles) {
    const partFile = `koma-engine-v1-${profile}-${engineVersion}-${platform}-${arch}.part-1-of-1.tar.zst`;
    profileMap[profile] = {
      profile,
      engineAbi: "v1",
      engineVersion,
      platform,
      arch,
      pythonEntry,
      requirementsSha256: SAMPLE_REQ_SHA256,
      parts: [
        {
          file: partFile,
          url: `https://github.com/${REPO_SLUG}/releases/download/runtime-engine-v1-${engineVersion}/${partFile}`,
          sha256: SAMPLE_SHA256,
          sha512: SAMPLE_SHA512,
          size: 1024,
        },
      ],
    };
  }
  return {
    schemaVersion: 3,
    engineAbi: "v1",
    engineVersion,
    generatedAt: "2026-12-14T00:00:00.000Z",
    platform,
    arch,
    defaultProfile: "cpu",
    overlay: overlay ?? buildOverlayDescriptor({ appVersion }),
    profiles: profileMap,
  };
};

const withNoNetworkFetch = async (fn) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`unexpected network fetch during offline verification: ${String(url)}`);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
};

const runQuiet = async (fn) => {
  const origLog = console.log;
  const origErr = console.error;
  const logs = [];
  const errors = [];
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const result = await fn();
    return { result, logs, errors };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
};

const buildFullNativeFixture = ({
  tmpDir,
  version = VERSION,
  includeMsi = false,
  includeRuntimeManifests = true,
  mutateLatest = null,
  mutateBuffers = null,
  mutateReleaseManifest = null,
  mutateRuntimeManifests = null,
} = {}) => {
  const repoRoot = path.join(tmpDir, "repo");
  const signDir = path.join(tmpDir, "signed");
  fs.mkdirSync(signDir, { recursive: true });

  const minisign = createEphemeralMinisignKeypair(tmpDir);
  const runtimeKey = createEphemeralRuntimeKeypair();
  createSyntheticRepo(repoRoot, version, minisign.pubkeyBase64);

  const tag = `v${version}`;
  const nsisName = `KOMA.Studio_${version}_x64-setup-tauri.exe`;
  const msiName = `KOMA.Studio_${version}_x64_en-US-tauri.msi`;
  const appImageName = `KOMA.Studio_${version}_amd64-tauri.AppImage`;
  const debName = `KOMA.Studio_${version}_amd64-tauri.deb`;
  const dmgName = `KOMA.Studio_${version}_aarch64-tauri.dmg`;
  const macTarName = `KOMA-Studio_${version}_aarch64.app.tar.gz`;
  const uiName = `koma-ui-${version}.tar.zst`;

  const nsisSigned = signAssetWithMinisign(signDir, nsisName, "fake-nsis-payload", minisign.keyPath, version);
  const appImageSigned = signAssetWithMinisign(
    signDir,
    appImageName,
    "fake-appimage-payload",
    minisign.keyPath,
    version,
  );
  const macTarSigned = signAssetWithMinisign(
    signDir,
    macTarName,
    "fake-macos-app-tar-gz-payload",
    minisign.keyPath,
    version,
  );
  const uiSigned = signAssetWithMinisign(signDir, uiName, "fake-ui-bundle-payload", minisign.keyPath, version);

  const platforms = {
    "windows-x86_64": {
      signature: nsisSigned.signature,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${nsisName}`,
    },
    "windows-x86_64-nsis": {
      signature: nsisSigned.signature,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${nsisName}`,
    },
    "linux-x86_64": {
      signature: appImageSigned.signature,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${appImageName}`,
    },
    "darwin-aarch64": {
      signature: macTarSigned.signature,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${macTarName}`,
    },
  };

  const buffers = new Map([
    ...nsisSigned.entries,
    ...appImageSigned.entries,
    [debName, Buffer.from("fake-deb-payload", "utf8")],
    [dmgName, Buffer.from("fake-dmg-payload", "utf8")],
    ...macTarSigned.entries,
    ...uiSigned.entries,
  ]);

  if (includeMsi) {
    const msiSigned = signAssetWithMinisign(signDir, msiName, "fake-msi-payload", minisign.keyPath, version);
    for (const [k, v] of msiSigned.entries) buffers.set(k, v);
    platforms["windows-x86_64-msi"] = {
      signature: msiSigned.signature,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${msiName}`,
    };
  }

  const latestObj = {
    version,
    notes: "Synthetic full native release",
    pub_date: "2026-12-14T00:00:00.000Z",
    platforms,
  };
  if (mutateLatest) {
    mutateLatest(latestObj, { signDir, minisign, tag, nsisName, appImageName, debName, dmgName, macTarName });
  }
  const latestSigned = signAssetWithMinisign(
    signDir,
    "latest.json",
    JSON.stringify(latestObj, null, 2),
    minisign.keyPath,
    latestObj.version || version,
  );
  for (const [k, v] of latestSigned.entries) buffers.set(k, v);

  const overlay = buildOverlayDescriptor({ appVersion: version });
  const releaseManifestObj = {
    schemaVersion: 1,
    version,
    channel: /-beta\.\d+$/.test(version) ? "beta" : "stable",
    pubDate: "2026-12-14T00:00:00.000Z",
    nativeAbiVersion: 1,
    minNativeVersion: version,
    uiBundle: {
      file: uiName,
      url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${uiName}`,
      sha256: SAMPLE_SHA256,
      size: 24,
      signature: uiSigned.signature,
      nativeAbiVersion: 1,
      minNativeVersion: version,
    },
    backendOverlay: {
      overlayHash: overlay.overlayHash,
      appVersion: version,
      engineAbi: "v1",
      file: overlay.file,
      url: overlay.url,
      sha256: overlay.sha256,
      sha512: overlay.sha512,
      size: overlay.size,
    },
    nativeDeltas: {},
  };
  if (mutateReleaseManifest) {
    mutateReleaseManifest(releaseManifestObj);
  }
  const releaseManifestSigned = signAssetWithMinisign(
    signDir,
    "koma-release-manifest.json",
    JSON.stringify(releaseManifestObj, null, 2),
    minisign.keyPath,
    version,
  );
  for (const [k, v] of releaseManifestSigned.entries) buffers.set(k, v);

  if (includeRuntimeManifests) {
    const runtimeTargets = [
      { fileName: "koma-runtime-win32-x64.json", platform: "win32", arch: "x64" },
      { fileName: "koma-runtime-linux-x64.json", platform: "linux", arch: "x64" },
      { fileName: "koma-runtime-darwin-arm64.json", platform: "darwin", arch: "arm64" },
    ];
    const runtimeDocs = new Map(
      runtimeTargets.map(({ fileName, platform, arch }) => [
        fileName,
        buildRuntimeManifestObj({ platform, arch, appVersion: version, overlay }),
      ]),
    );
    if (mutateRuntimeManifests) {
      mutateRuntimeManifests(runtimeDocs);
    }
    for (const [fileName, doc] of runtimeDocs.entries()) {
      const body = JSON.stringify(doc, null, 2);
      buffers.set(fileName, Buffer.from(body, "utf8"));
      buffers.set(`${fileName}.sig`, Buffer.from(signEd25519Manifest(body, runtimeKey.privateKey), "utf8"));
    }
  }

  if (mutateBuffers) {
    mutateBuffers(buffers, {
      signDir,
      minisign,
      runtimeKey,
      nsisName,
      appImageName,
      debName,
      dmgName,
      macTarName,
      uiName,
    });
  }

  return {
    repoRoot,
    signDir,
    minisign,
    runtimeKey,
    buffers,
    names: { nsisName, msiName, appImageName, debName, dmgName, macTarName, uiName },
  };
};

test("verifyRemoteRelease PASS path reports signed runtime manifests without ReferenceError", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-release-test-"));
  const repoRoot = path.join(tmpDir, "repo");
  const signDir = path.join(tmpDir, "signed");
  fs.mkdirSync(signDir, { recursive: true });

  const { privateKey: runtimePrivateKey, publicKeyBase64: runtimePubkey } = createEphemeralRuntimeKeypair();
  const manifestBody = JSON.stringify(
    buildRuntimeManifestObj({ platform: "win32", arch: "x64", profiles: ["cpu"], appVersion: VERSION }),
  );
  const runtimeSig = signEd25519Manifest(manifestBody, runtimePrivateKey);

  try {
    const { keyPath, pubkeyBase64 } = createEphemeralMinisignKeypair(tmpDir);
    createSyntheticRepo(repoRoot, VERSION, pubkeyBase64);

    const buffers = new Map([
      ...signAssetWithMinisign(
        signDir,
        "koma-release-manifest.json",
        JSON.stringify({ version: VERSION }),
        keyPath,
        VERSION,
      ).entries,
      ...signAssetWithMinisign(
        signDir,
        "latest.json",
        JSON.stringify({ version: VERSION, platforms: {} }),
        keyPath,
        VERSION,
      ).entries,
      ...signAssetWithMinisign(signDir, UI_ARCHIVE, "synthetic-ui-bundle-payload", keyPath, VERSION).entries,
      [RUNTIME_MANIFEST, Buffer.from(manifestBody, "utf8")],
      [`${RUNTIME_MANIFEST}.sig`, Buffer.from(runtimeSig, "utf8")],
    ]);

    const releaseAssets = [...buffers.keys()].map((name) => ({ name }));
    const ghCalls = [];

    const { result, logs } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot,
          runtimePubkey,
          runGhJsonImpl: (args) => {
            ghCalls.push(args);
            return {
              draft: false,
              prerelease: false,
              tag_name: TAG,
              assets: releaseAssets,
            };
          },
          readAssetBuffer: async ({ asset }) => buffers.get(asset.name) ?? null,
        }),
      ),
    );

    assert.deepEqual(result, { ok: true, failures: [] });
    assert.equal(ghCalls.length, 1);
    assert.deepEqual(logs, [
      `PASS: ${TAG} verified (${releaseAssets.length} assets, 1 signed runtime manifests)`,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("full native release fixture passes with NSIS, AppImage, deb, DMG, .app.tar.gz, optional MSI, and 3 runtime manifests", async () => {
  for (const includeMsi of [false, true]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-full-native-"));
    try {
      const fixture = buildFullNativeFixture({ tmpDir, includeMsi });
      const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

      const { result } = await withNoNetworkFetch(() =>
        runQuiet(() =>
          verifyRemoteRelease({
            version: VERSION,
            repoRoot: fixture.repoRoot,
            runtimePubkey: fixture.runtimeKey.publicKeyBase64,
            runGhJsonImpl: () => ({
              draft: false,
              prerelease: false,
              tag_name: TAG,
              assets: releaseAssets,
            }),
            readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
          }),
        ),
      );
      assert.deepEqual(result, { ok: true, failures: [] });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("full native release fails clearly when any required installer (NSIS, AppImage, deb, DMG, .app.tar.gz) is absent", async () => {
  const cases = [
    {
      label: "Windows NSIS",
      omit: (buffers, latest, names) => {
        buffers.delete(names.nsisName);
        buffers.delete(`${names.nsisName}.sig`);
        delete latest.platforms["windows-x86_64"];
        delete latest.platforms["windows-x86_64-nsis"];
      },
      pattern: /missing Windows NSIS installer/i,
    },
    {
      label: "Linux AppImage",
      omit: (buffers, latest, names) => {
        buffers.delete(names.appImageName);
        buffers.delete(`${names.appImageName}.sig`);
        delete latest.platforms["linux-x86_64"];
      },
      pattern: /missing Linux AppImage installer/i,
    },
    {
      label: "Linux deb",
      omit: (buffers, _latest, names) => {
        buffers.delete(names.debName);
      },
      pattern: /missing Linux deb installer/i,
    },
    {
      label: "macOS DMG",
      omit: (buffers, _latest, names) => {
        buffers.delete(names.dmgName);
      },
      pattern: /missing macOS DMG installer/i,
    },
    {
      label: "macOS .app.tar.gz",
      omit: (buffers, latest, names) => {
        buffers.delete(names.macTarName);
        buffers.delete(`${names.macTarName}.sig`);
        delete latest.platforms["darwin-aarch64"];
      },
      pattern: /missing macOS updater archive/i,
    },
  ];

  for (const tc of cases) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-missing-installer-"));
    try {
      let pendingOmit = null;
      const fixture = buildFullNativeFixture({
        tmpDir,
        mutateLatest: (latestObj, ctx) => {
          pendingOmit = (buffers) => tc.omit(buffers, latestObj, ctx);
          tc.omit(new Map(), latestObj, ctx);
        },
        mutateBuffers: (buffers) => {
          if (pendingOmit) pendingOmit(buffers);
        },
      });
      const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

      const { result } = await withNoNetworkFetch(() =>
        runQuiet(() =>
          verifyRemoteRelease({
            version: VERSION,
            repoRoot: fixture.repoRoot,
            runtimePubkey: fixture.runtimeKey.publicKeyBase64,
            runGhJsonImpl: () => ({
              draft: false,
              prerelease: false,
              tag_name: TAG,
              assets: releaseAssets,
            }),
            readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
          }),
        ),
      );
      assert.equal(result.ok, false, `expected failure when ${tc.label} is omitted`);
      assert.ok(
        result.failures.some((msg) => tc.pattern.test(msg)),
        `expected diagnostic matching ${tc.pattern}, got: ${result.failures.join(" | ")}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("full native release rejects wrong updater payload wiring (DMG or deb in latest.json) and missing runtime manifest", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-updater-wiring-"));
  try {
    const fixture = buildFullNativeFixture({
      tmpDir,
      mutateLatest: (latestObj, { tag, dmgName, debName }) => {
        latestObj.platforms["darwin-aarch64"].url = `https://github.com/${REPO_SLUG}/releases/download/${tag}/${dmgName}`;
        latestObj.platforms["linux-x86_64"].url = `https://github.com/${REPO_SLUG}/releases/download/${tag}/${debName}`;
      },
      mutateRuntimeManifests: (docs) => {
        docs.delete("koma-runtime-darwin-arm64.json");
      },
    });
    const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

    const { result } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((m) => /darwin-aarch64.*does not match macOS updater bundle/i.test(m)));
    assert.ok(result.failures.some((m) => /linux-x86_64.*does not match Linux AppImage/i.test(m)));
    assert.ok(result.failures.some((m) => /missing required runtime manifest "koma-runtime-darwin-arm64\.json"/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detects swapped or mismatched architectures across installers, latest.json, and runtime manifests", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-arch-mismatch-"));
  try {
    const fixture = buildFullNativeFixture({
      tmpDir,
      mutateLatest: (latestObj, { signDir, minisign, tag }) => {
        const wrongWin = `KOMA.Studio_${VERSION}_arm64-setup-tauri.exe`;
        const wrongMac = `KOMA-Studio_${VERSION}_x86_64.app.tar.gz`;
        const wrongWinSigned = signAssetWithMinisign(signDir, wrongWin, "win-arm64", minisign.keyPath, VERSION);
        const wrongMacSigned = signAssetWithMinisign(signDir, wrongMac, "mac-x64", minisign.keyPath, VERSION);
        latestObj.platforms["windows-x86_64"] = {
          signature: wrongWinSigned.signature,
          url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${wrongWin}`,
        };
        latestObj.platforms["windows-x86_64-nsis"] = { ...latestObj.platforms["windows-x86_64"] };
        latestObj.platforms["darwin-aarch64"] = {
          signature: wrongMacSigned.signature,
          url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${wrongMac}`,
        };
        latestObj.platforms["darwin-x86_64"] = {
          signature: wrongMacSigned.signature,
          url: `https://github.com/${REPO_SLUG}/releases/download/${tag}/${wrongMac}`,
        };
      },
      mutateBuffers: (buffers, { signDir, minisign, dmgName, debName }) => {
        buffers.delete(dmgName);
        buffers.set(`KOMA.Studio_${VERSION}_x64-tauri.dmg`, Buffer.from("wrong-arch-dmg", "utf8"));
        buffers.delete(debName);
        buffers.set(`KOMA.Studio_${VERSION}_arm64-tauri.deb`, Buffer.from("wrong-arch-deb", "utf8"));
        const wrongWin = `KOMA.Studio_${VERSION}_arm64-setup-tauri.exe`;
        const wrongMac = `KOMA-Studio_${VERSION}_x86_64.app.tar.gz`;
        for (const [k, v] of signAssetWithMinisign(signDir, wrongWin, "win-arm64", minisign.keyPath, VERSION).entries) {
          buffers.set(k, v);
        }
        for (const [k, v] of signAssetWithMinisign(signDir, wrongMac, "mac-x64", minisign.keyPath, VERSION).entries) {
          buffers.set(k, v);
        }
      },
      mutateRuntimeManifests: (docs) => {
        const winDoc = docs.get("koma-runtime-win32-x64.json");
        winDoc.arch = "arm64";
        const macDoc = docs.get("koma-runtime-darwin-arm64.json");
        macDoc.profiles.cpu.parts[0].file = `koma-engine-v1-cpu-${ENGINE_VERSION}-darwin-x64.part-1-of-1.tar.zst`;
        macDoc.profiles.cpu.parts[0].url = `https://github.com/${REPO_SLUG}/releases/download/${ENGINE_TAG}/${macDoc.profiles.cpu.parts[0].file}`;
        docs.set(
          "koma-runtime-linux-x86_64.json",
          buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: ["cpu"] }),
        );
      },
    });
    const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

    const { result } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((m) => /windows-x86_64.*architecture mismatch/i.test(m)));
    assert.ok(result.failures.some((m) => /darwin-aarch64.*architecture mismatch/i.test(m)));
    assert.ok(result.failures.some((m) => /unsupported or mismatched updater target "darwin-x86_64"/i.test(m)));
    assert.ok(result.failures.some((m) => /macOS installer.*x64-tauri\.dmg.*architecture mismatch/i.test(m)));
    assert.ok(result.failures.some((m) => /Linux installer.*arm64-tauri\.deb.*architecture mismatch/i.test(m)));
    assert.ok(result.failures.some((m) => /koma-runtime-win32-x64\.json arch="arm64" does not match filename arch "x64"/i.test(m)));
    assert.ok(result.failures.some((m) => /koma-runtime-darwin-arm64\.json.*arch="x64" != "arm64"/i.test(m)));
    assert.ok(result.failures.some((m) => /unsupported or mismatched runtime manifest target "koma-runtime-linux-x86_64\.json"/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detects missing, wrong-key, swapped, and tampered signatures locally with zero network requests", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-sigs-"));
  try {
    // Case A: missing latest.json.sig, unsigned runtime manifest, malformed Ed25519 sig
    const fixtureA = buildFullNativeFixture({
      tmpDir: path.join(tmpDir, "a"),
      mutateBuffers: (buffers) => {
        buffers.delete("latest.json.sig");
        buffers.delete("koma-runtime-linux-x64.json.sig");
        buffers.set("koma-runtime-darwin-arm64.json.sig", Buffer.from("ed25519-not-valid", "utf8"));
      },
    });
    const resA = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixtureA.repoRoot,
          runtimePubkey: fixtureA.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: [...fixtureA.buffers.keys()].map((name) => ({ name })),
          }),
          readAssetBuffer: async ({ asset }) => fixtureA.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(resA.result.ok, false);
    assert.ok(resA.result.failures.some((m) => /missing latest\.json or latest\.json\.sig/i.test(m)));
    assert.ok(resA.result.failures.some((m) => /unsigned runtime manifest: koma-runtime-linux-x64\.json/i.test(m)));
    assert.ok(resA.result.failures.some((m) => /Ed25519 signature invalid on koma-runtime-darwin-arm64\.json/i.test(m)));

    // Case B: missing signature in latest.json platform, wrong-key signature, companion .sig missing, payload tampered
    const otherMinisignDir = path.join(tmpDir, "other-key");
    fs.mkdirSync(otherMinisignDir, { recursive: true });
    const otherKey = createEphemeralMinisignKeypair(otherMinisignDir, "other.key");

    const fixtureB = buildFullNativeFixture({
      tmpDir: path.join(tmpDir, "b"),
      mutateLatest: (latestObj, { signDir, macTarName }) => {
        latestObj.platforms["linux-x86_64"].signature = "";
        const wrongKeySig = signAssetWithMinisign(signDir, macTarName, "fake-macos-app-tar-gz-payload", otherKey.keyPath, VERSION).signature;
        latestObj.platforms["darwin-aarch64"].signature = wrongKeySig;
      },
      mutateBuffers: (buffers, { nsisName, appImageName }) => {
        buffers.set(nsisName, Buffer.from("tampered-nsis-bytes", "utf8"));
        buffers.delete(`${appImageName}.sig`);
      },
    });
    const resB = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixtureB.repoRoot,
          runtimePubkey: fixtureB.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: [...fixtureB.buffers.keys()].map((name) => ({ name })),
          }),
          readAssetBuffer: async ({ asset }) => fixtureB.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(resB.result.ok, false);
    assert.ok(resB.result.failures.some((m) => /linux-x86_64.*missing signature/i.test(m)));
    assert.ok(resB.result.failures.some((m) => /linux-x86_64.*missing companion signature asset/i.test(m)));
    assert.ok(resB.result.failures.some((m) => /darwin-aarch64.*Minisign keyId mismatch/i.test(m)));
    assert.ok(resB.result.failures.some((m) => /Minisign payload verification failed on .*setup-tauri\.exe/i.test(m)));

    // Case C: valid signature from another installer substituted onto darwin-aarch64 + overlay drift + probe failure
    const fixtureC = buildFullNativeFixture({
      tmpDir: path.join(tmpDir, "c"),
      mutateLatest: (latestObj) => {
        latestObj.platforms["darwin-aarch64"].signature = latestObj.platforms["windows-x86_64"].signature;
      },
      mutateRuntimeManifests: (docs) => {
        docs.get("koma-runtime-win32-x64.json").overlay.overlayHash = "deadbeef0000";
      },
    });
    const resC = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixtureC.repoRoot,
          runtimePubkey: fixtureC.runtimeKey.publicKeyBase64,
          probeRemoteParts: true,
          fetchImpl: async () => {
            throw new Error("simulated probe timeout");
          },
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: [...fixtureC.buffers.keys()].map((name) => ({ name })),
          }),
          readAssetBuffer: async ({ asset }) => fixtureC.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(resC.result.ok, false);
    assert.ok(resC.result.failures.some((m) => /darwin-aarch64.*signed file=.*does not match/i.test(m)));
    assert.ok(resC.result.failures.some((m) => /overlay\.overlayHash="deadbeef0000" != release manifest/i.test(m)));
    assert.ok(resC.result.failures.some((m) => /part probe failed \(simulated probe timeout\)/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detects incompatible pythonEntry, Python version, requirementsSha256 drift, and overlay mismatch", () => {
  const winPosixEntry = buildRuntimeManifestObj({ platform: "win32", arch: "x64", profiles: ["cpu"] });
  winPosixEntry.profiles.cpu.pythonEntry = "bin/python3.12";
  const res1 = validateRuntimeManifest({ fileName: "koma-runtime-win32-x64.json", manifest: winPosixEntry });
  assert.equal(res1.ok, false);
  assert.ok(res1.failures.some((m) => /incompatible Windows pythonEntry/i.test(m)));

  const linuxWinEntry = buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: ["cpu"] });
  linuxWinEntry.profiles.cpu.pythonEntry = "python.exe";
  const res2 = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: linuxWinEntry });
  assert.equal(res2.ok, false);
  assert.ok(res2.failures.some((m) => /incompatible POSIX pythonEntry/i.test(m)));

  const macOldPy = buildRuntimeManifestObj({ platform: "darwin", arch: "arm64", profiles: ["cpu"] });
  macOldPy.profiles.cpu.pythonEntry = "bin/python3.11";
  const res3 = validateRuntimeManifest({ fileName: "koma-runtime-darwin-arm64.json", manifest: macOldPy });
  assert.equal(res3.ok, false);
  assert.ok(res3.failures.some((m) => /expected bin\/python3\.12/i.test(m)));

  const traversalPy = buildRuntimeManifestObj({ platform: "win32", arch: "x64", profiles: ["cpu"] });
  traversalPy.profiles.cpu.pythonEntry = "../python.exe";
  const res4 = validateRuntimeManifest({ fileName: "koma-runtime-win32-x64.json", manifest: traversalPy });
  assert.equal(res4.ok, false);
  assert.ok(res4.failures.some((m) => /unsafe or missing pythonEntry/i.test(m)));

  const reqDrift = buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: ["cpu"] });
  reqDrift.profiles.cpu.requirementsSha256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const res5 = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: reqDrift });
  assert.equal(res5.ok, false);
  assert.ok(res5.failures.some((m) => /requirementsSha256 does not match overlay\.requirementsSha256/i.test(m)));

  const overlayAbiDrift = buildRuntimeManifestObj({ platform: "darwin", arch: "arm64", profiles: ["cpu"] });
  overlayAbiDrift.overlay.engineAbi = "v2";
  const res6 = validateRuntimeManifest({ fileName: "koma-runtime-darwin-arm64.json", manifest: overlayAbiDrift });
  assert.equal(res6.ok, false);
  assert.ok(res6.failures.some((m) => /overlay\.engineAbi="v2" != engineAbi="v1"/i.test(m)));

  const unpublishedProfile = buildRuntimeManifestObj({
    platform: "linux",
    arch: "x64",
    profiles: ["cpu", "amd-rocm"],
  });
  const res7 = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: unpublishedProfile });
  assert.equal(res7.ok, false);
  assert.ok(res7.failures.some((m) => /profile "amd-rocm" is not allowed for linux-x64/i.test(m)));

  // Full path layout checks (Finding 3): arbitrary directory prefixes must fail
  const wrongPosixDir = buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: ["cpu"] });
  wrongPosixDir.profiles.cpu.pythonEntry = "wrong/python3.12";
  const res8 = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: wrongPosixDir });
  assert.equal(res8.ok, false);
  assert.ok(res8.failures.some((m) => /incompatible POSIX pythonEntry "wrong\/python3\.12"/i.test(m)));

  const wrongMacDir = buildRuntimeManifestObj({ platform: "darwin", arch: "arm64", profiles: ["cpu"] });
  wrongMacDir.profiles.cpu.pythonEntry = "wrong/python3.12";
  const res9 = validateRuntimeManifest({ fileName: "koma-runtime-darwin-arm64.json", manifest: wrongMacDir });
  assert.equal(res9.ok, false);
  assert.ok(res9.failures.some((m) => /incompatible POSIX pythonEntry "wrong\/python3\.12"/i.test(m)));

  const barePosixEntry = buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: ["cpu"] });
  barePosixEntry.profiles.cpu.pythonEntry = "python3.12";
  const res10 = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: barePosixEntry });
  assert.equal(res10.ok, false);
  assert.ok(res10.failures.some((m) => /incompatible POSIX pythonEntry "python3\.12"/i.test(m)));

  const wrongWinDir = buildRuntimeManifestObj({ platform: "win32", arch: "x64", profiles: ["cpu"] });
  wrongWinDir.profiles.cpu.pythonEntry = "wrong/python.exe";
  const res11 = validateRuntimeManifest({ fileName: "koma-runtime-win32-x64.json", manifest: wrongWinDir });
  assert.equal(res11.ok, false);
  assert.ok(res11.failures.some((m) => /incompatible Windows pythonEntry "wrong\/python\.exe"/i.test(m)));

  const nestedWinValid = buildRuntimeManifestObj({ platform: "win32", arch: "x64", profiles: ["cpu"] });
  nestedWinValid.profiles.cpu.pythonEntry = "python/python.exe";
  const res12 = validateRuntimeManifest({ fileName: "koma-runtime-win32-x64.json", manifest: nestedWinValid });
  assert.deepEqual(res12, { ok: true, failures: [] });
});

test("detects missing CPU profile in v3 and legacy v2 runtime manifests", () => {
  const noCpuWin = buildRuntimeManifestObj({
    platform: "win32",
    arch: "x64",
    profiles: ["nvidia-cuda"],
  });
  const resWin = validateRuntimeManifest({ fileName: "koma-runtime-win32-x64.json", manifest: noCpuWin });
  assert.equal(resWin.ok, false);
  assert.ok(resWin.failures.some((m) => /missing required "cpu" profile/i.test(m)));

  const noCpuMac = buildRuntimeManifestObj({
    platform: "darwin",
    arch: "arm64",
    profiles: ["apple-mps"],
  });
  const resMac = validateRuntimeManifest({ fileName: "koma-runtime-darwin-arm64.json", manifest: noCpuMac });
  assert.equal(resMac.ok, false);
  assert.ok(resMac.failures.some((m) => /missing required "cpu" profile/i.test(m)));

  const emptyLinux = buildRuntimeManifestObj({ platform: "linux", arch: "x64", profiles: [] });
  const resEmpty = validateRuntimeManifest({ fileName: "koma-runtime-linux-x64.json", manifest: emptyLinux });
  assert.equal(resEmpty.ok, false);
  assert.ok(resEmpty.failures.some((m) => /missing or empty profiles map/i.test(m)));

  const legacyNoCpu = {
    schemaVersion: 2,
    version: "1.2.0",
    platform: "win32",
    arch: "x64",
    defaultProfile: "nvidia-cuda",
    profiles: {
      "nvidia-cuda": {
        profile: "nvidia-cuda",
        version: "1.2.0",
        platform: "win32",
        arch: "x64",
        entry: "mini-backend.exe",
        parts: [
          {
            file: "mini-backend-runtime-nvidia-cuda-1.2.0-win32-x64.part-1-of-1.zip",
            url: `https://github.com/${REPO_SLUG}/releases/download/runtime-v1.2.0/mini-backend-runtime-nvidia-cuda-1.2.0-win32-x64.part-1-of-1.zip`,
            sha512: SAMPLE_SHA512,
            size: 1024,
          },
        ],
      },
    },
  };
  const resLegacy = validateRuntimeManifest({
    fileName: "mini-backend-latest-win32-x64.json",
    manifest: legacyNoCpu,
  });
  assert.equal(resLegacy.ok, false);
  assert.ok(resLegacy.failures.some((m) => /missing required "cpu" profile/i.test(m)));
});

test("preserves Track A OTA with carried latest.json and legacy v2 runtime manifest contracts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-ota-carried-"));
  const repoRoot = path.join(tmpDir, "repo");
  const signDir = path.join(tmpDir, "signed");
  fs.mkdirSync(signDir, { recursive: true });

  const minisign = createEphemeralMinisignKeypair(tmpDir);
  const runtimeKey = createEphemeralRuntimeKeypair();
  createSyntheticRepo(repoRoot, VERSION, minisign.pubkeyBase64);

  try {
    const prevTag = `v${PREV_VERSION}`;
    const prevNsis = `KOMA.Studio_${PREV_VERSION}_x64-setup-tauri.exe`;
    const prevAppImage = `KOMA.Studio_${PREV_VERSION}_amd64-tauri.AppImage`;
    const prevMacTar = `KOMA-Studio_${PREV_VERSION}_aarch64.app.tar.gz`;

    const prevNsisSig = signAssetWithMinisign(signDir, prevNsis, "prev-nsis", minisign.keyPath, PREV_VERSION).signature;
    const prevAppImageSig = signAssetWithMinisign(
      signDir,
      prevAppImage,
      "prev-appimage",
      minisign.keyPath,
      PREV_VERSION,
    ).signature;
    const prevMacSig = signAssetWithMinisign(signDir, prevMacTar, "prev-mac", minisign.keyPath, PREV_VERSION).signature;

    const carriedLatestObj = {
      version: PREV_VERSION,
      notes: "Carried from previous native release",
      pub_date: "2026-12-01T00:00:00.000Z",
      platforms: {
        "windows-x86_64": {
          signature: prevNsisSig,
          url: `https://github.com/${REPO_SLUG}/releases/download/${prevTag}/${prevNsis}`,
        },
        "linux-x86_64": {
          signature: prevAppImageSig,
          url: `https://github.com/${REPO_SLUG}/releases/download/${prevTag}/${prevAppImage}`,
        },
        "darwin-aarch64": {
          signature: prevMacSig,
          url: `https://github.com/${REPO_SLUG}/releases/download/${prevTag}/${prevMacTar}`,
        },
      },
    };

    const uiSigned = signAssetWithMinisign(signDir, UI_ARCHIVE, "ota-ui-payload", minisign.keyPath, VERSION);
    const releaseManifestSigned = signAssetWithMinisign(
      signDir,
      "koma-release-manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        version: VERSION,
        channel: "stable",
        nativeAbiVersion: 1,
        minNativeVersion: PREV_VERSION,
        uiBundle: {
          file: UI_ARCHIVE,
          url: `https://github.com/${REPO_SLUG}/releases/download/${TAG}/${UI_ARCHIVE}`,
          sha256: SAMPLE_SHA256,
          size: 14,
          signature: uiSigned.signature,
          nativeAbiVersion: 1,
          minNativeVersion: PREV_VERSION,
        },
      }),
      minisign.keyPath,
      VERSION,
    );
    const carriedLatestSigned = signAssetWithMinisign(
      signDir,
      "latest.json",
      JSON.stringify(carriedLatestObj),
      minisign.keyPath,
      PREV_VERSION,
    );

    const legacyV2 = {
      schemaVersion: 2,
      version: "1.2.0",
      platform: "win32",
      arch: "x64",
      defaultProfile: "cpu",
      profiles: {
        cpu: {
          profile: "cpu",
          version: "1.2.0",
          platform: "win32",
          arch: "x64",
          entry: "mini-backend.exe",
          parts: [
            {
              file: "mini-backend-runtime-cpu-1.2.0-win32-x64.part-1-of-1.zip",
              url: `https://github.com/${REPO_SLUG}/releases/download/runtime-v1.2.0/mini-backend-runtime-cpu-1.2.0-win32-x64.part-1-of-1.zip`,
              sha512: SAMPLE_SHA512,
              size: 1024,
            },
          ],
        },
      },
    };
    const legacyBody = JSON.stringify(legacyV2);
    const buffers = new Map([
      ...releaseManifestSigned.entries,
      ...carriedLatestSigned.entries,
      ...uiSigned.entries,
      ["mini-backend-latest-win32-x64.json", Buffer.from(legacyBody, "utf8")],
      [
        "mini-backend-latest-win32-x64.json.sig",
        Buffer.from(signEd25519Manifest(legacyBody, runtimeKey.privateKey), "utf8"),
      ],
    ]);

    const { result } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot,
          runtimePubkey: runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: [...buffers.keys()].map((name) => ({ name })),
          }),
          readAssetBuffer: async ({ asset }) => buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.deepEqual(result, { ok: true, failures: [] });

    // Carried latest.json with bad arch in platforms must still fail
    carriedLatestObj.platforms["darwin-aarch64"].url = `https://github.com/${REPO_SLUG}/releases/download/${prevTag}/KOMA-Studio_${PREV_VERSION}_x86_64.app.tar.gz`;
    const badCarried = signAssetWithMinisign(
      signDir,
      "latest.json",
      JSON.stringify(carriedLatestObj),
      minisign.keyPath,
      PREV_VERSION,
    );
    for (const [k, v] of badCarried.entries) buffers.set(k, v);
    const badRes = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot,
          runtimePubkey: runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: [...buffers.keys()].map((name) => ({ name })),
          }),
          readAssetBuffer: async ({ asset }) => buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(badRes.result.ok, false);
    assert.ok(badRes.result.failures.some((m) => /darwin-aarch64.*architecture mismatch/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("allows partial native installer set on prerelease beta while enforcing beta policy and target coherence", async () => {
  const betaVersion = "9.9.9-beta.1";
  const betaTag = `v${betaVersion}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-beta-partial-"));
  const repoRoot = path.join(tmpDir, "repo");
  const signDir = path.join(tmpDir, "signed");
  fs.mkdirSync(signDir, { recursive: true });

  const minisign = createEphemeralMinisignKeypair(tmpDir);
  const runtimeKey = createEphemeralRuntimeKeypair();
  createSyntheticRepo(repoRoot, betaVersion, minisign.pubkeyBase64);

  try {
    const macTarName = `KOMA-Studio_${betaVersion}_aarch64.app.tar.gz`;
    const macDmgName = `KOMA.Studio_${betaVersion}_aarch64-tauri.dmg`;
    const uiName = `koma-ui-${betaVersion}.tar.zst`;

    const macTarSigned = signAssetWithMinisign(signDir, macTarName, "beta-mac-tar", minisign.keyPath, betaVersion);
    const uiSigned = signAssetWithMinisign(signDir, uiName, "beta-ui", minisign.keyPath, betaVersion);
    const latestSigned = signAssetWithMinisign(
      signDir,
      "latest.json",
      JSON.stringify({
        version: betaVersion,
        platforms: {
          "darwin-aarch64": {
            signature: macTarSigned.signature,
            url: `https://github.com/${REPO_SLUG}/releases/download/${betaTag}/${macTarName}`,
          },
        },
      }),
      minisign.keyPath,
      betaVersion,
    );
    const releaseManifestSigned = signAssetWithMinisign(
      signDir,
      "koma-release-manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        version: betaVersion,
        channel: "beta",
        nativeAbiVersion: 1,
        minNativeVersion: betaVersion,
      }),
      minisign.keyPath,
      betaVersion,
    );

    const buffers = new Map([
      ...macTarSigned.entries,
      [macDmgName, Buffer.from("beta-dmg", "utf8")],
      ...uiSigned.entries,
      ...latestSigned.entries,
      ...releaseManifestSigned.entries,
    ]);
    const assets = [...buffers.keys()].map((name) => ({ name }));

    const passRes = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: betaVersion,
          repoRoot,
          runtimePubkey: runtimeKey.publicKeyBase64,
          runGhJsonImpl: (args) => {
            if (args[1]?.endsWith("/releases/latest")) {
              return { tag_name: `v${PREV_VERSION}` };
            }
            return { draft: false, prerelease: true, tag_name: betaTag, assets };
          },
          readAssetBuffer: async ({ asset }) => buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.deepEqual(passRes.result, { ok: true, failures: [] });

    // Beta hijacking /releases/latest must fail
    const hijackRes = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: betaVersion,
          repoRoot,
          runtimePubkey: runtimeKey.publicKeyBase64,
          runGhJsonImpl: (args) => {
            if (args[1]?.endsWith("/releases/latest")) {
              return { tag_name: betaTag };
            }
            return { draft: false, prerelease: true, tag_name: betaTag, assets };
          },
          readAssetBuffer: async ({ asset }) => buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(hijackRes.result.ok, false);
    assert.ok(hijackRes.result.failures.some((m) => /hijacked \/releases\/latest/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyRuntimeEngineRelease validates complete 3-OS runtime matrix, signatures, and local engine shards offline", async () => {
  const runtimeKey = createEphemeralRuntimeKeypair();
  const targets = [
    { fileName: "koma-runtime-win32-x64.json", platform: "win32", arch: "x64" },
    { fileName: "koma-runtime-linux-x64.json", platform: "linux", arch: "x64" },
    { fileName: "koma-runtime-darwin-arm64.json", platform: "darwin", arch: "arm64" },
  ];

  const buffers = new Map();
  for (const { fileName, platform, arch } of targets) {
    const doc = buildRuntimeManifestObj({ platform, arch, engineVersion: ENGINE_VERSION });
    const body = JSON.stringify(doc, null, 2);
    buffers.set(fileName, Buffer.from(body, "utf8"));
    buffers.set(`${fileName}.sig`, Buffer.from(signEd25519Manifest(body, runtimeKey.privateKey), "utf8"));
    for (const record of Object.values(doc.profiles)) {
      for (const part of record.parts) {
        buffers.set(part.file, Buffer.from("shard", "utf8"));
      }
    }
  }

  const runEngineVerify = (assetMap) =>
    withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRuntimeEngineRelease({
          engineVersion: ENGINE_VERSION,
          runtimePubkey: runtimeKey.publicKeyBase64,
          runGhJsonImpl: (args) => {
            if (args[1]?.endsWith("/releases/latest")) {
              return { tag_name: TAG };
            }
            return {
              draft: false,
              prerelease: true,
              tag_name: ENGINE_TAG,
              assets: [...assetMap.keys()].map((name) => ({ name })),
            };
          },
          readAssetBuffer: async ({ asset }) => assetMap.get(asset.name) ?? null,
        }),
      ),
    );

  const pass = await runEngineVerify(buffers);
  assert.deepEqual(pass.result, { ok: true, failures: [] });

  // Missing darwin manifest fails
  const missingMac = new Map(buffers);
  missingMac.delete("koma-runtime-darwin-arm64.json");
  missingMac.delete("koma-runtime-darwin-arm64.json.sig");
  const failMac = await runEngineVerify(missingMac);
  assert.equal(failMac.result.ok, false);
  assert.ok(failMac.result.failures.some((m) => /missing required runtime manifest "koma-runtime-darwin-arm64\.json"/i.test(m)));

  // Missing referenced engine shard fails
  const missingShard = new Map(buffers);
  missingShard.delete(`koma-engine-v1-cpu-${ENGINE_VERSION}-linux-x64.part-1-of-1.tar.zst`);
  const failShard = await runEngineVerify(missingShard);
  assert.equal(failShard.result.ok, false);
  assert.ok(failShard.result.failures.some((m) => /missing engine shard asset/i.test(m)));
});

test("rejects validly signed falsy and non-object latest.json payloads (null, false, 0, empty string, array)", async () => {
  const falsyAndNonObjectPayloads = [
    { label: "null", raw: "null", value: null, expectedType: "null" },
    { label: "false", raw: "false", value: false, expectedType: "boolean" },
    { label: "0", raw: "0", value: 0, expectedType: "number" },
    { label: "empty string", raw: '""', value: "", expectedType: "string" },
    { label: "array", raw: "[]", value: [], expectedType: "array" },
  ];

  // Direct unit check on validateLatestJsonMatrix
  for (const tc of falsyAndNonObjectPayloads) {
    const direct = await validateLatestJsonMatrix({
      latestJson: tc.value,
      version: VERSION,
      assetNames: [],
    });
    assert.equal(direct.ok, false, `direct validateLatestJsonMatrix must reject ${tc.label}`);
    assert.ok(
      direct.failures.some((m) => new RegExp(`latest\\.json must be a JSON object \\(got ${tc.expectedType}\\)`).test(m)),
      `expected type diagnostic for ${tc.label}, got: ${direct.failures.join(" | ")}`,
    );
  }

  // End-to-end signed latest.json containing falsy/non-object JSON on a full native release
  for (const tc of falsyAndNonObjectPayloads) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-falsy-latest-"));
    try {
      const fixture = buildFullNativeFixture({
        tmpDir,
        mutateBuffers: (buffers, { signDir, minisign }) => {
          const signedFalsy = signAssetWithMinisign(signDir, "latest.json", tc.raw, minisign.keyPath, VERSION);
          for (const [k, v] of signedFalsy.entries) buffers.set(k, v);
        },
      });
      const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

      const { result } = await withNoNetworkFetch(() =>
        runQuiet(() =>
          verifyRemoteRelease({
            version: VERSION,
            repoRoot: fixture.repoRoot,
            runtimePubkey: fixture.runtimeKey.publicKeyBase64,
            runGhJsonImpl: () => ({
              draft: false,
              prerelease: false,
              tag_name: TAG,
              assets: releaseAssets,
            }),
            readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
          }),
        ),
      );
      assert.equal(result.ok, false, `verifyRemoteRelease must reject signed latest.json=${tc.label}`);
      assert.ok(
        result.failures.some((m) => new RegExp(`latest\\.json must be a JSON object \\(got ${tc.expectedType}\\)`).test(m)),
        `expected type diagnostic for signed ${tc.label}, got: ${result.failures.join(" | ")}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test("handles installer payload buffer paths explicitly: required null fails, optional unavailable logs unverifiedLocally, rejection becomes failure", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-buffer-paths-"));
  try {
    const fixture = buildFullNativeFixture({ tmpDir });
    const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));
    const installerNames = new Set([
      fixture.names.nsisName,
      fixture.names.appImageName,
      fixture.names.macTarName,
    ]);

    // Path 1: readAssetBuffer returns null when payload verification is required (default) -> explicit failure
    const nullRequired = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) =>
            installerNames.has(asset.name) ? null : (fixture.buffers.get(asset.name) ?? null),
        }),
      ),
    );
    assert.equal(nullRequired.result.ok, false);
    assert.ok(
      nullRequired.result.failures.some((m) => /missing installer payload buffer for .*setup-tauri\.exe/i.test(m)),
    );
    assert.ok(
      nullRequired.result.failures.some((m) => /missing installer payload buffer for .*\.AppImage/i.test(m)),
    );
    assert.ok(
      nullRequired.result.failures.some((m) => /missing installer payload buffer for .*\.app\.tar\.gz/i.test(m)),
    );

    // Path 2: buffer unavailable by design (requireInstallerPayloadVerification: false) -> explicit unverifiedLocally + visible summary
    const unverifiedByDesign = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          requireInstallerPayloadVerification: false,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) =>
            installerNames.has(asset.name) ? null : (fixture.buffers.get(asset.name) ?? null),
        }),
      ),
    );
    assert.equal(unverifiedByDesign.result.ok, true);
    assert.equal(unverifiedByDesign.result.failures.length, 0);
    assert.ok(Array.isArray(unverifiedByDesign.result.unverifiedLocally));
    assert.equal(unverifiedByDesign.result.unverifiedLocally.length, 4);
    assert.ok(
      unverifiedByDesign.logs.some((line) => /UNVERIFIED \(local payload skipped\):/i.test(line)),
    );
    assert.ok(
      unverifiedByDesign.logs.some((line) => /installer payload\(s\) not verified locally/i.test(line)),
    );

    // Path 3: readAssetBuffer rejects for an installer payload -> captured as failure, never escapes
    const rejectedReader = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) => {
            if (asset.name === fixture.names.macTarName) {
              throw new Error("simulated EIO reading macOS tarball");
            }
            return fixture.buffers.get(asset.name) ?? null;
          },
        }),
      ),
    );
    assert.equal(rejectedReader.result.ok, false);
    assert.ok(
      rejectedReader.result.failures.some((m) =>
        /failed reading installer payload ".*\.app\.tar\.gz" \(darwin-aarch64\): simulated EIO reading macOS tarball/i.test(m),
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyRemoteRelease rejects divergent engineVersion or engineAbi across OS runtime manifests", async () => {
  // Divergent engineVersion across win32/linux (1.0.0) vs darwin (0.9.0) — each individually self-consistent
  const tmpDirVer = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-engine-ver-drift-"));
  try {
    const fixture = buildFullNativeFixture({
      tmpDir: tmpDirVer,
      mutateRuntimeManifests: (docs) => {
        const overlay = docs.get("koma-runtime-win32-x64.json").overlay;
        docs.set(
          "koma-runtime-darwin-arm64.json",
          buildRuntimeManifestObj({
            platform: "darwin",
            arch: "arm64",
            engineVersion: "0.9.0",
            appVersion: VERSION,
            overlay,
          }),
        );
      },
    });
    const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

    const { result } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((m) =>
        /divergent engineVersion across platforms: .*1\.0\.0.*0\.9\.0/i.test(m),
      ),
      `expected divergent engineVersion failure, got: ${result.failures.join(" | ")}`,
    );
  } finally {
    fs.rmSync(tmpDirVer, { recursive: true, force: true });
  }

  // Divergent engineAbi across win32/linux (v1) vs darwin (v2) — each individually self-consistent
  const tmpDirAbi = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-engine-abi-drift-"));
  try {
    const fixture = buildFullNativeFixture({
      tmpDir: tmpDirAbi,
      mutateReleaseManifest: (rm) => {
        rm.backendOverlay = null;
      },
      mutateRuntimeManifests: (docs) => {
        const macDoc = docs.get("koma-runtime-darwin-arm64.json");
        macDoc.engineAbi = "v2";
        macDoc.overlay = { ...macDoc.overlay, engineAbi: "v2" };
        for (const record of Object.values(macDoc.profiles)) {
          record.engineAbi = "v2";
          for (const part of record.parts) {
            part.file = part.file.replace("koma-engine-v1-", "koma-engine-v2-");
            part.url = part.url.replace("koma-engine-v1-", "koma-engine-v2-");
          }
        }
      },
    });
    const releaseAssets = [...fixture.buffers.keys()].map((name) => ({ name }));

    const { result } = await withNoNetworkFetch(() =>
      runQuiet(() =>
        verifyRemoteRelease({
          version: VERSION,
          repoRoot: fixture.repoRoot,
          runtimePubkey: fixture.runtimeKey.publicKeyBase64,
          runGhJsonImpl: () => ({
            draft: false,
            prerelease: false,
            tag_name: TAG,
            assets: releaseAssets,
          }),
          readAssetBuffer: async ({ asset }) => fixture.buffers.get(asset.name) ?? null,
        }),
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((m) => /divergent engineAbi across platforms: .*v1.*v2/i.test(m)),
      `expected divergent engineAbi failure, got: ${result.failures.join(" | ")}`,
    );
  } finally {
    fs.rmSync(tmpDirAbi, { recursive: true, force: true });
  }
});
