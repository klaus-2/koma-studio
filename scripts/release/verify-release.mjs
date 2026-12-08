import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { verifyTauriMinisignFile } from "./minisign.mjs";
import { verifyEd25519Bytes } from "./sign-and-publish.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const REPO_SLUG = "klaus-2/koma-studio";
const DEFAULT_RUNTIME_PUBKEY = "HdJwZKhP6eGVAVUrWh5QdYtlEPW5kzqsbD9xRNlN98w=";

const readCargoVersion = (cargoPath) => {
  const raw = fs.readFileSync(cargoPath, "utf8");
  let inPkg = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\[package\]\s*$/.test(line)) inPkg = true;
    else if (line.startsWith("[")) inPkg = false;
    else if (inPkg) {
      const m = line.match(/^version\s*=\s*"([^"]+)"/);
      if (m) return m[1];
    }
  }
  return null;
};

const readTauriUpdaterPubkey = (repoRoot = REPO_ROOT) => {
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "apps/tauri/src-tauri/tauri.conf.json"), "utf8"),
  );
  const pubkey = tauriConf?.plugins?.updater?.pubkey;
  if (!pubkey || typeof pubkey !== "string") {
    throw new Error("apps/tauri/src-tauri/tauri.conf.json missing plugins.updater.pubkey");
  }
  return pubkey.trim();
};

const runGhJson = (args, { allowFailure = false } = {}) => {
  const res = spawnSync("gh", args, { cwd: REPO_ROOT, encoding: "utf8" });
  if (res.status !== 0) {
    if (allowFailure) {
      return null;
    }
    throw new Error(`gh ${args.join(" ")} failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
};

const parseSemver = (raw) => {
  const [core, pre = ""] = String(raw || "").trim().replace(/^v/i, "").split("-", 2);
  const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
  return { nums: [nums[0] || 0, nums[1] || 0, nums[2] || 0], pre };
};

export const compareSemver = (a, b) => {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
};

const rejectAssetUrl = (modelId, asset) => {
  if (!asset || typeof asset !== "object" || !Object.hasOwn(asset, "url") || asset.url == null) {
    return null;
  }
  const url = String(asset.url).trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `invalid asset url in ${modelId}`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `invalid asset url in ${modelId}`;
  }
  return null;
};

export const validateModelAssetsJson = (rawText) => {
  const parsed = JSON.parse(rawText);
  const models = parsed?.models;
  if (!models || typeof models !== "object" || Object.keys(models).length === 0) {
    return { ok: false, reason: "model-assets.json models map is missing or empty" };
  }
  for (const [modelId, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, reason: `malformed model entry: ${modelId}` };
    }
    const assets = Array.isArray(entry.assets)
      ? entry.assets
      : entry.languages && typeof entry.languages === "object"
        ? [entry.detection, ...Object.values(entry.languages)].filter(Boolean)
        : null;
    if (!assets) {
      return { ok: false, reason: `model ${modelId} missing assets/languages` };
    }
    for (const asset of assets) {
      const sha = String(asset?.sha256 || "");
      const size = Number(asset?.size || 0);
      if (!/^[0-9a-f]{64}$/i.test(sha) || !Number.isFinite(size) || size <= 0) {
        return { ok: false, reason: `invalid asset metadata in ${modelId}` };
      }
      const urlError = rejectAssetUrl(modelId, asset);
      if (urlError) {
        return { ok: false, reason: urlError };
      }
    }
  }
  return { ok: true };
};

const fetchReleaseAssetBuffer = async ({
  asset,
  repoSlug,
  tag,
  draft,
  downloadDir,
  readAssetBuffer = null,
}) => {
  if (readAssetBuffer) return readAssetBuffer({ asset, repoSlug, tag, draft, downloadDir });
  if (draft && downloadDir) {
    const destPath = path.join(downloadDir, path.basename(asset.name));
    if (!fs.existsSync(destPath)) {
      const res = spawnSync(
        "gh",
        ["release", "download", tag, "--repo", repoSlug, "--pattern", asset.name, "--dir", downloadDir, "--clobber"],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      if (res.status !== 0 || !fs.existsSync(destPath)) {
        return null;
      }
    }
    return fs.readFileSync(destPath);
  }
  const response = await fetch(asset.browser_download_url);
  if (!response.ok) return null;
  return Buffer.from(await response.arrayBuffer());
};

const verifyMinisignAsset = async ({
  byName,
  assetName,
  expectedVersion,
  pubkeyText,
  parseJson = false,
  failures,
  repoSlug,
  tag,
  draft = false,
  downloadDir = null,
  readAssetBuffer = null,
}) => {
  const asset = byName.get(assetName);
  const sigAsset = byName.get(`${assetName}.sig`);
  if (!asset || !sigAsset) {
    failures.push(`missing ${assetName} or ${assetName}.sig`);
    return null;
  }

  const [bytes, sigBytes] = await Promise.all([
    fetchReleaseAssetBuffer({ asset, repoSlug, tag, draft, downloadDir, readAssetBuffer }),
    fetchReleaseAssetBuffer({ asset: sigAsset, repoSlug, tag, draft, downloadDir, readAssetBuffer }),
  ]);
  if (!bytes || !sigBytes) {
    failures.push(`failed fetching ${assetName} or .sig`);
    return null;
  }

  const sigText = sigBytes.toString("utf8");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-minisign-"));
  let parsedJson = null;
  try {
    const filePath = path.join(tempDir, path.basename(assetName));
    fs.writeFileSync(filePath, bytes);
    const verified = verifyTauriMinisignFile({ filePath, sigText, pubkeyText });
    if (!verified.valid) {
      failures.push(`Minisign verification failed on ${assetName}: ${verified.reason ?? "invalid"}`);
      return null;
    }

    if (parseJson) {
      parsedJson = JSON.parse(bytes.toString("utf8"));
    }

    const wantVersion = expectedVersion ?? (parsedJson?.version ? String(parsedJson.version) : null);
    if (!verified.signedVersion) {
      failures.push(`${assetName}.sig missing trusted version: field (requireSignedVersion=true)`);
    } else if (wantVersion && verified.signedVersion !== wantVersion) {
      failures.push(`${assetName}.sig signedVersion=${verified.signedVersion} expected ${wantVersion}`);
    }
  } catch (error) {
    failures.push(`error verifying Minisign on ${assetName}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return parsedJson;
};

const verifyRuntimeManifestsOnRelease = async ({
  byName,
  runtimeManifestNames,
  runtimePubkey,
  failures,
  repoSlug,
  tag,
  draft = false,
  downloadDir = null,
  readAssetBuffer = null,
}) => {
  for (const name of runtimeManifestNames) {
    const sigAsset = byName.get(`${name}.sig`);
    if (!sigAsset) {
      failures.push(`unsigned runtime manifest: ${name}`);
      continue;
    }
    const [manifestBuf, sigBuf] = await Promise.all([
      fetchReleaseAssetBuffer({
        asset: byName.get(name),
        repoSlug,
        tag,
        draft,
        downloadDir,
        readAssetBuffer,
      }),
      fetchReleaseAssetBuffer({
        asset: sigAsset,
        repoSlug,
        tag,
        draft,
        downloadDir,
        readAssetBuffer,
      }),
    ]);
    if (!manifestBuf || !sigBuf) {
      failures.push(`failed fetching ${name} or .sig`);
      continue;
    }
    const manifestText = manifestBuf.toString("utf8");
    const sigText = sigBuf.toString("utf8");
    if (!verifyEd25519Bytes({ body: manifestText, signatureText: sigText, publicKeyBase64: runtimePubkey })) {
      failures.push(`Ed25519 signature invalid on ${name}`);
    }
    const parsed = JSON.parse(manifestText);
    for (const [profile, record] of Object.entries(parsed.profiles ?? {})) {
      for (const part of record.parts ?? []) {
        const probe = await fetch(part.url, { headers: { Range: "bytes=0-0" } });
        if (!probe.ok && probe.status !== 206) {
          failures.push(`${profile} part unreachable (${probe.status}): ${part.url}`);
        }
      }
    }
  }
};

export const verifyRemoteRelease = async ({
  version,
  repoSlug = REPO_SLUG,
  runtimePubkey = process.env.KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY || DEFAULT_RUNTIME_PUBKEY,
  draft = false,
  repoRoot = REPO_ROOT,
  runGhJsonImpl = runGhJson,
  readAssetBuffer = null,
} = {}) => {
  const tag = `v${version}`;
  const isBeta = /-beta\.\d+$/.test(version);
  const failures = [];
  const tauriPubkey = readTauriUpdaterPubkey(repoRoot);

  const tauriPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/tauri/package.json"), "utf8"));
  const tauriConf = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps/tauri/src-tauri/tauri.conf.json"), "utf8"));
  const cargoVer = readCargoVersion(path.join(repoRoot, "apps/tauri/src-tauri/Cargo.toml"));

  if (tauriPkg.version !== version) failures.push(`apps/tauri/package.json=${tauriPkg.version} != ${version}`);
  if (tauriConf.version !== version) failures.push(`tauri.conf.json=${tauriConf.version} != ${version}`);
  if (cargoVer !== version) failures.push(`Cargo.toml=${cargoVer} != ${version}`);

  const changelog = fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");
  if (!new RegExp(`^## \\[(?:v)?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`, "m").test(changelog)) {
    failures.push(`CHANGELOG.md missing section for ${version}`);
  }

  let release;
  if (draft) {
    const view = runGhJsonImpl(["release", "view", tag, "--repo", repoSlug, "--json", "isDraft,isPrerelease,tagName,assets"]);
    release = {
      draft: Boolean(view.isDraft),
      prerelease: Boolean(view.isPrerelease),
      assets: Array.isArray(view.assets) ? view.assets : [],
    };
  } else {
    release = runGhJsonImpl(["api", `repos/${repoSlug}/releases/tags/${tag}`]);
    if (release.draft !== false) failures.push(`${tag} is still a draft`);
    if (Boolean(release.prerelease) !== isBeta) {
      failures.push(`${tag} prerelease=${release.prerelease} expected ${isBeta}`);
    }
    if (isBeta) {
      const latest = runGhJsonImpl(["api", `repos/${repoSlug}/releases/latest`], { allowFailure: true });
      if (latest?.tag_name === tag) {
        failures.push(`Beta tag ${tag} hijacked /releases/latest!`);
      }
    }
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const downloadDir = draft ? fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-draft-")) : null;
  const runtimeManifestNames = [...byName.keys()].filter((name) =>
    /^(koma-runtime|mini-backend-latest)-[a-z0-9]+-[a-z0-9]+\.json$/.test(name),
  );

  try {
    const releaseManifest = await verifyMinisignAsset({
      byName,
      assetName: "koma-release-manifest.json",
      expectedVersion: version,
      pubkeyText: tauriPubkey,
      parseJson: true,
      failures,
      repoSlug,
      tag,
      draft,
      downloadDir,
      readAssetBuffer,
    });
    if (releaseManifest && releaseManifest.version !== version) {
      failures.push(`koma-release-manifest.json version=${releaseManifest.version} expected ${version}`);
    }

    const hasNativeInstaller = [...byName.keys()].some((name) =>
      /\.(?:exe|msi|dmg|appimage|deb|rpm)$/i.test(name),
    );
    if (hasNativeInstaller && releaseManifest?.uiBundle?.minNativeVersion) {
      if (compareSemver(releaseManifest.uiBundle.minNativeVersion, version) < 0) {
        failures.push(
          `Native release ${tag} has uiBundle.minNativeVersion=${releaseManifest.uiBundle.minNativeVersion} < ${version}`,
        );
      }
    }

    await verifyMinisignAsset({
      byName,
      assetName: "latest.json",
      expectedVersion: null,
      pubkeyText: tauriPubkey,
      parseJson: true,
      failures,
      repoSlug,
      tag,
      draft,
      downloadDir,
      readAssetBuffer,
    });

    const uiArchiveName = `koma-ui-${version}.tar.zst`;
    if (byName.has(uiArchiveName)) {
      await verifyMinisignAsset({
        byName,
        assetName: uiArchiveName,
        expectedVersion: version,
        pubkeyText: tauriPubkey,
        parseJson: false,
        failures,
        repoSlug,
        tag,
        draft,
        downloadDir,
        readAssetBuffer,
      });
    }

    const hasOtaAssets = byName.has(uiArchiveName) && byName.has(`${uiArchiveName}.sig`);
    if (!hasOtaAssets && runtimeManifestNames.length === 0) {
      failures.push("release missing both UI OTA bundle and runtime manifests");
    }

    await verifyRuntimeManifestsOnRelease({
      byName,
      runtimeManifestNames,
      runtimePubkey,
      failures,
      repoSlug,
      tag,
      draft,
      downloadDir,
      readAssetBuffer,
    });
  } finally {
    if (downloadDir) {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  }

  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return { ok: false, failures };
  }
  console.log(`PASS: ${tag} verified (${assets.length} assets, ${runtimeManifestNames.length} signed runtime manifests)`);
  return { ok: true, failures: [] };
};

export const verifyRuntimeEngineRelease = async ({
  engineVersion,
  repoSlug = REPO_SLUG,
  runtimePubkey = process.env.KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY || DEFAULT_RUNTIME_PUBKEY,
} = {}) => {
  const tag = `runtime-engine-v1-${engineVersion}`;
  const failures = [];

  const release = runGhJson(["api", `repos/${repoSlug}/releases/tags/${tag}`]);
  if (release.draft !== false) failures.push(`${tag} is still a draft`);
  if (release.prerelease !== true) failures.push(`${tag} must be marked prerelease=true`);

  const latest = runGhJson(["api", `repos/${repoSlug}/releases/latest`], { allowFailure: true });
  if (latest?.tag_name === tag) {
    failures.push(`Runtime engine tag ${tag} hijacked /releases/latest!`);
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const runtimeManifestNames = [...byName.keys()].filter((name) =>
    /^koma-runtime-[a-z0-9]+-[a-z0-9]+\.json$/.test(name),
  );
  if (runtimeManifestNames.length === 0) {
    failures.push(`${tag} has no koma-runtime-<plat>-<arch>.json manifests`);
  }

  await verifyRuntimeManifestsOnRelease({
    byName,
    runtimeManifestNames,
    runtimePubkey,
    failures,
  });

  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return { ok: false, failures };
  }
  console.log(`PASS: ${tag} verified (${assets.length} assets, ${runtimeManifestNames.length} signed manifests)`);
  return { ok: true, failures: [] };
};

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const args = process.argv.slice(2);
  let version = "";
  let engineVersion = "";
  let draft = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--runtime-engine" && args[i + 1]) engineVersion = args[++i].replace(/^v/, "");
    else if (arg.startsWith("--runtime-engine=")) engineVersion = arg.slice("--runtime-engine=".length).replace(/^v/, "");
    else if (arg === "--draft") draft = true;
    else if (!arg.startsWith("-")) version = arg.replace(/^v/, "");
  }

  if (engineVersion) {
    const result = await verifyRuntimeEngineRelease({ engineVersion });
    process.exit(result.ok ? 0 : 1);
  } else if (version) {
    const result = await verifyRemoteRelease({ version, draft });
    process.exit(result.ok ? 0 : 1);
  } else {
    console.error("Usage: verify-release.mjs (<X.Y.Z[-beta.N]> [--draft] | --runtime-engine <X.Y.Z>)");
    process.exit(2);
  }
}
