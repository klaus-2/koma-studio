import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readNativeAbiConfig } from "./build-ui-bundle.mjs";
import { bumpTauriVersion } from "./bump-version.mjs";
import { extractReleaseNotes, signEd25519File, verifyEd25519Bytes } from "./sign-and-publish.mjs";
import { compareSemver, validateModelAssetsJson } from "./verify-release.mjs";

const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "koma-release-test-"));

const pkcs8FromSeed = (seed) => {
  const prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  return Buffer.concat([prefix, seed]);
};

const writeFixtureRepo = (root, version, changelog, abi = { nativeAbiVersion: 2, minNativeVersion: "1.4.0" }) => {
  const tauriDir = path.join(root, "apps", "tauri", "src-tauri");
  fs.mkdirSync(tauriDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, "apps", "tauri", "package.json"),
    `${JSON.stringify({ name: "koma-studio-tauri", version: "1.5.0" }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(tauriDir, "tauri.conf.json"),
    `${JSON.stringify({ version: "1.5.0", productName: "KOMA" }, null, 2)}\n`,
  );
  fs.writeFileSync(
    path.join(tauriDir, "Cargo.toml"),
    `[package]\nname = "koma-studio-v2"\nversion = "1.5.0"\nedition = "2024"\n\n[dependencies]\nserde = "1"\n`,
  );
  fs.writeFileSync(
    path.join(tauriDir, "Cargo.lock"),
    `[[package]]\nname = "koma-studio-v2"\nversion = "1.5.0"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n`,
  );
  fs.writeFileSync(
    path.join(tauriDir, "native-abi.json"),
    `${JSON.stringify(abi, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(root, "CHANGELOG.md"), changelog);
  return version;
};

test("signEd25519File roundtrips and rejects tamper, wrong key, and malformed inputs", () => {
  const dir = tempDir();
  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const other = crypto.generateKeyPairSync("ed25519");
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
    const bodyPath = path.join(dir, "manifest.json");
    const sigPath = path.join(dir, "manifest.json.sig");
    const body = Buffer.from('{"schemaVersion":1}\n');
    fs.writeFileSync(bodyPath, body);

    const signature = signEd25519File({
      filePath: bodyPath,
      outputSigPath: sigPath,
      privateKeyRaw: pkcs8FromSeed(seed).toString("base64"),
    });
    const publicKeyBase64 = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
    assert.equal(fs.readFileSync(sigPath, "utf8").trim(), signature);
    assert.equal(verifyEd25519Bytes({ body, signatureText: signature, publicKeyBase64 }), true);
    assert.equal(
      verifyEd25519Bytes({ body: Buffer.from("tampered"), signatureText: signature, publicKeyBase64 }),
      false,
    );

    const otherPublic = Buffer.from(other.publicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
    assert.equal(verifyEd25519Bytes({ body, signatureText: signature, publicKeyBase64: otherPublic }), false);
    assert.throws(() => verifyEd25519Bytes({ body, signatureText: "ed25519-aaaa", publicKeyBase64 }));
    assert.throws(() => verifyEd25519Bytes({ body, signatureText: signature, publicKeyBase64: "aaaa" }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractReleaseNotes reads stable and beta sections and stops at the next heading", () => {
  const dir = tempDir();
  try {
    const changelog = [
      "# Changelog",
      "",
      "## [1.6.0] - 2026-11-25",
      "",
      "- Stable note",
      "",
      "## [1.6.0-beta.2] - 2026-11-20",
      "",
      "- Beta note",
      "",
      "## [1.5.9] - 2026-11-01",
      "",
      "- Older",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "CHANGELOG.md"), changelog);
    assert.equal(extractReleaseNotes("1.6.0", dir), "- Stable note");
    assert.equal(extractReleaseNotes("1.6.0-beta.2", dir), "- Beta note");
    assert.equal(extractReleaseNotes("9.9.9", dir), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("validateModelAssetsJson accepts a manifest and rejects malformed fields, urls, and checksums", () => {
  const valid = {
    models: {
      aot: {
        assets: [{ path: "aot.onnx", sha256: SHA, size: 128, url: "https://example.com/aot.onnx" }],
      },
      easyocr: {
        detection: { path: "craft.onnx", sha256: SHA, size: 64, url: "https://example.com/craft.onnx" },
        languages: {
          en: { path: "en.zip", sha256: SHA, size: 32, url: "https://example.com/en.zip" },
        },
      },
    },
  };
  assert.deepEqual(validateModelAssetsJson(JSON.stringify(valid)), { ok: true });
  assert.throws(() => validateModelAssetsJson("{not json"));
  assert.equal(validateModelAssetsJson(JSON.stringify({ models: {} })).ok, false);
  assert.equal(
    validateModelAssetsJson(JSON.stringify({ models: { aot: { note: "missing assets" } } })).ok,
    false,
  );
  const badChecksum = structuredClone(valid);
  badChecksum.models.aot.assets[0].sha256 = "abcd";
  assert.match(validateModelAssetsJson(JSON.stringify(badChecksum)).reason, /invalid asset metadata/);
  const badUrl = structuredClone(valid);
  badUrl.models.easyocr.languages.en.url = "notaurl";
  assert.match(validateModelAssetsJson(JSON.stringify(badUrl)).reason, /invalid asset url/);
  const badScheme = structuredClone(valid);
  badScheme.models.aot.assets[0].url = "file:///etc/passwd";
  assert.match(validateModelAssetsJson(JSON.stringify(badScheme)).reason, /invalid asset url/);
});

test("compareSemver orders stable above prerelease and older releases", () => {
  const ordered = ["1.6.0", "1.6.0-beta.2", "1.6.0-beta.1", "1.5.9"];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    assert.ok(compareSemver(ordered[index], ordered[index + 1]) > 0);
  }
  assert.equal(compareSemver("v1.6.0", "1.6.0"), 0);
});

test("bumpTauriVersion updates a fixture tree and enforces changelog and abi flags", () => {
  const dir = tempDir();
  try {
    writeFixtureRepo(
      dir,
      "1.6.0",
      "# Changelog\n\n## [1.6.0] - 2026-11-25\n\n- Notes\n\n## [1.5.0] - 2026-10-01\n\n- Old\n",
    );
    assert.throws(() => bumpTauriVersion({ repoRoot: dir, version: "1.6.1", checkChangelog: true, otaOnly: true }));

    bumpTauriVersion({
      repoRoot: dir,
      version: "1.6.0",
      checkChangelog: true,
      minNativeVersion: "1.5.0",
      otaOnly: true,
    });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "apps/tauri/package.json"), "utf8"));
    const conf = JSON.parse(fs.readFileSync(path.join(dir, "apps/tauri/src-tauri/tauri.conf.json"), "utf8"));
    const cargo = fs.readFileSync(path.join(dir, "apps/tauri/src-tauri/Cargo.toml"), "utf8");
    const lock = fs.readFileSync(path.join(dir, "apps/tauri/src-tauri/Cargo.lock"), "utf8");
    assert.equal(pkg.version, "1.6.0");
    assert.equal(conf.version, "1.6.0");
    assert.match(cargo, /version = "1.6.0"/);
    assert.match(lock, /name = "koma-studio-v2"\nversion = "1.6.0"/);
    assert.deepEqual(readNativeAbiConfig(dir), { nativeAbiVersion: 2, minNativeVersion: "1.5.0" });

    bumpTauriVersion({
      repoRoot: dir,
      version: "1.6.0-beta.1",
      bumpNativeAbi: true,
      otaOnly: true,
    });
    assert.deepEqual(readNativeAbiConfig(dir), {
      nativeAbiVersion: 3,
      minNativeVersion: "1.6.0-beta.1",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readNativeAbiConfig reads a fixture and falls back when the file is absent", () => {
  const dir = tempDir();
  try {
    writeFixtureRepo(dir, "1.5.0", "# Changelog\n", {
      nativeAbiVersion: 4,
      minNativeVersion: "1.3.1",
    });
    assert.deepEqual(readNativeAbiConfig(dir), { nativeAbiVersion: 4, minNativeVersion: "1.3.1" });
    fs.rmSync(path.join(dir, "apps/tauri/src-tauri/native-abi.json"));
    assert.deepEqual(readNativeAbiConfig(dir), { nativeAbiVersion: 1, minNativeVersion: "1.3.1" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
