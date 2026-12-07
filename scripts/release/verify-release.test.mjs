import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { signMinisignWithVersion } from "./minisign.mjs";
import { verifyRemoteRelease } from "./verify-release.mjs";

const VERSION = "9.9.9";
const TAG = `v${VERSION}`;
const RUNTIME_MANIFEST = "koma-runtime-windows-x64.json";
const UI_ARCHIVE = `koma-ui-${VERSION}.tar.zst`;

const createEphemeralMinisignKeypair = (dir) => {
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
  const keyPath = path.join(dir, "ephemeral-minisign.key");
  fs.writeFileSync(keyPath, Buffer.from(skDoc, "utf8").toString("base64"), "utf8");

  const pkPayload = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, pub32]);
  const pubkeyDoc = `untrusted comment: minisign public key\n${pkPayload.toString("base64")}\n`;
  const pubkeyBase64 = Buffer.from(pubkeyDoc, "utf8").toString("base64");
  return { keyPath, pubkeyBase64 };
};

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
  return [
    [fileName, bytes],
    [`${fileName}.sig`, Buffer.from(`${sigText}\n`, "utf8")],
  ];
};

test("verifyRemoteRelease PASS path reports signed runtime manifests without ReferenceError", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-release-test-"));
  const repoRoot = path.join(tmpDir, "repo");
  const signDir = path.join(tmpDir, "signed");
  fs.mkdirSync(signDir, { recursive: true });

  const { publicKey: runtimePublicKey, privateKey: runtimePrivateKey } = crypto.generateKeyPairSync("ed25519");
  const runtimePubkey = Buffer.from(runtimePublicKey.export({ format: "jwk" }).x, "base64url").toString("base64");
  const manifestBody = JSON.stringify({ profiles: {} });
  const runtimeSig = `ed25519-${crypto.sign(null, Buffer.from(manifestBody, "utf8"), runtimePrivateKey).toString("base64")}`;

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
      ),
      ...signAssetWithMinisign(
        signDir,
        "latest.json",
        JSON.stringify({ version: VERSION, platforms: {} }),
        keyPath,
        VERSION,
      ),
      ...signAssetWithMinisign(
        signDir,
        UI_ARCHIVE,
        "synthetic-ui-bundle-payload",
        keyPath,
        VERSION,
      ),
      [RUNTIME_MANIFEST, Buffer.from(manifestBody, "utf8")],
      [`${RUNTIME_MANIFEST}.sig`, Buffer.from(runtimeSig, "utf8")],
    ]);

    const releaseAssets = [...buffers.keys()].map((name) => ({ name }));
    const ghCalls = [];
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => {
      lines.push(args.join(" "));
    };

    try {
      const result = await verifyRemoteRelease({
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
      });
      assert.deepEqual(result, { ok: true, failures: [] });
    } finally {
      console.log = originalLog;
    }

    assert.equal(ghCalls.length, 1);
    assert.deepEqual(lines, [
      `PASS: ${TAG} verified (${releaseAssets.length} assets, 1 signed runtime manifests)`,
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
