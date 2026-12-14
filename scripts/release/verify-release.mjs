import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadMinisignPublicKey, verifyTauriMinisignFile } from "./minisign.mjs";
import { verifyEd25519Bytes } from "./sign-and-publish.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const REPO_SLUG = "klaus-2/koma-studio";
const DEFAULT_RUNTIME_PUBKEY = "HdJwZKhP6eGVAVUrWh5QdYtlEPW5kzqsbD9xRNlN98w=";
const DEFAULT_PART_PROBE_TIMEOUT_MS = 15_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ENGINE_ABI_RE = /^v\d+$/;
const PYTHON_312_VERSION_RE = /^3\.12(?:\.\d+)?$/;
const ALLOWED_WINDOWS_PYTHON_ENTRIES = new Set(["python.exe", "python/python.exe"]);
const ALLOWED_POSIX_PYTHON_ENTRIES = new Set(["bin/python3.12"]);
const MINISIGN_LOAD_FAILED = Symbol("MINISIGN_LOAD_FAILED");
const RUNTIME_MANIFEST_DISCOVERY_RE = /^(koma-runtime|mini-backend-latest)-.+\.json$/;
const V3_RUNTIME_MANIFEST_DISCOVERY_RE = /^koma-runtime-.+\.json$/;
const RUNTIME_MANIFEST_PARSE_RE = /^(koma-runtime|mini-backend-latest)-([a-z0-9_]+)-([a-z0-9_]+)\.json$/;
const ENGINE_PART_NAME_RE =
  /^koma-engine-(v\d+)-([a-z0-9-]+?)-(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)-(win32|linux|darwin|windows|macos)-(x64|arm64|x86_64|aarch64|amd64)(?:\.part-\d+-of-\d+)?\.tar\.zst$/;

const LEGACY_RUNTIME_PLATFORMS = new Set(["win32", "linux", "darwin"]);
const LEGACY_RUNTIME_ARCHES = new Set(["x64", "arm64"]);

export const PUBLISHED_RUNTIME_TARGETS = Object.freeze({
  "win32-x64": Object.freeze({
    platform: "win32",
    arch: "x64",
    manifestName: "koma-runtime-win32-x64.json",
    allowedProfiles: Object.freeze([
      "cpu",
      "windows-directml",
      "intel-openvino",
      "nvidia-cuda",
      "nvidia-cuda-legacy",
    ]),
  }),
  "linux-x64": Object.freeze({
    platform: "linux",
    arch: "x64",
    manifestName: "koma-runtime-linux-x64.json",
    allowedProfiles: Object.freeze(["cpu", "intel-openvino", "nvidia-cuda"]),
  }),
  "darwin-arm64": Object.freeze({
    platform: "darwin",
    arch: "arm64",
    manifestName: "koma-runtime-darwin-arm64.json",
    allowedProfiles: Object.freeze(["cpu", "apple-mps"]),
  }),
});

export const PUBLISHED_NATIVE_UPDATER_TARGETS = Object.freeze({
  "windows-x86_64": Object.freeze({
    os: "windows",
    arch: "x64",
    kind: "nsis",
    expectedDescription: "Windows NSIS installer (*-setup-tauri.exe)",
  }),
  "windows-x86_64-nsis": Object.freeze({
    os: "windows",
    arch: "x64",
    kind: "nsis",
    expectedDescription: "Windows NSIS installer (*-setup-tauri.exe)",
  }),
  "windows-x86_64-msi": Object.freeze({
    os: "windows",
    arch: "x64",
    kind: "msi",
    expectedDescription: "Windows MSI installer (*.msi)",
  }),
  "linux-x86_64": Object.freeze({
    os: "linux",
    arch: "x64",
    kind: "appimage",
    expectedDescription: "Linux AppImage (*.AppImage)",
  }),
  "darwin-aarch64": Object.freeze({
    os: "darwin",
    arch: "arm64",
    kind: "app-tar-gz",
    expectedDescription: "macOS updater bundle (*.app.tar.gz)",
  }),
});

const REQUIRED_FULL_NATIVE_UPDATER_KEYS = Object.freeze([
  "windows-x86_64",
  "linux-x86_64",
  "darwin-aarch64",
]);

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const describeJsonType = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

const isSafeRelativePath = (raw) => {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed !== raw ||
    raw.length > 240 ||
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    raw.includes("\\") ||
    raw.includes(":") ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(raw)
  ) {
    return false;
  }
  const segments = raw.split("/");
  if (segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.endsWith(".") || seg.endsWith(" ")) {
      return false;
    }
  }
  return true;
};

const isSafeSingleFileName = (raw) => isSafeRelativePath(raw) && !raw.includes("/");

const isWindowsNsisAsset = (name) => /-setup(?:-tauri)?\.exe$/i.test(name);
const isWindowsMsiAsset = (name) => /\.msi$/i.test(name);
const isLinuxAppImageAsset = (name) => /\.AppImage$/i.test(name);
const isLinuxDebAsset = (name) => /\.deb$/i.test(name);
const isMacosDmgAsset = (name) => /\.dmg$/i.test(name);
const isMacosUpdaterTarAsset = (name) => /\.app\.tar\.gz$/i.test(name);

const isNativeInstallerAsset = (name) =>
  isWindowsNsisAsset(name) ||
  isWindowsMsiAsset(name) ||
  isLinuxAppImageAsset(name) ||
  isLinuxDebAsset(name) ||
  isMacosDmgAsset(name) ||
  isMacosUpdaterTarAsset(name) ||
  /\.(?:exe|rpm)$/i.test(name);

const matchesUpdaterKind = (kind, assetName) => {
  if (kind === "nsis") return isWindowsNsisAsset(assetName);
  if (kind === "msi") return isWindowsMsiAsset(assetName);
  if (kind === "appimage") return isLinuxAppImageAsset(assetName);
  if (kind === "app-tar-gz") return isMacosUpdaterTarAsset(assetName);
  return false;
};

const detectAssetArches = (fileName) => {
  const found = new Set();
  const re = /(?:^|[^a-z0-9])(aarch64|arm64|x86_64|amd64|x64)(?=[^a-z0-9]|$)/gi;
  for (const match of String(fileName ?? "").matchAll(re)) {
    const token = match[1].toLowerCase();
    if (token === "arm64" || token === "aarch64") {
      found.add("arm64");
    } else {
      found.add("x64");
    }
  }
  return [...found];
};

const checkFileNameArch = (fileName, expectedArch, contextLabel) => {
  const arches = detectAssetArches(fileName);
  if (arches.length > 1) {
    return `${contextLabel} "${fileName}" contains conflicting architectures (${arches.join(", ")})`;
  }
  if (arches.length === 1 && arches[0] !== expectedArch) {
    return `${contextLabel} "${fileName}" architecture mismatch: expected ${expectedArch}, found ${arches[0]}`;
  }
  return null;
};

const parseHttpsUrl = (raw) => {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
};

const extractUrlAssetName = (parsedUrl) => {
  const segments = parsedUrl.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(segments[segments.length - 1]);
  } catch {
    return null;
  }
  return isSafeSingleFileName(decoded) ? decoded : null;
};

const parseGitHubReleaseDownloadUrl = (parsedUrl) => {
  if (parsedUrl.hostname.toLowerCase() !== "github.com") return null;
  const segments = parsedUrl.pathname.split("/").filter(Boolean);
  if (segments.length !== 6 || segments[2] !== "releases" || segments[3] !== "download") {
    return null;
  }
  let assetName;
  try {
    assetName = decodeURIComponent(segments[5]);
  } catch {
    return null;
  }
  return {
    repoSlug: `${segments[0]}/${segments[1]}`,
    tag: segments[4],
    assetName,
  };
};

const verifyMinisignSignatureEnvelope = ({
  sigText,
  pubkeyText,
  expectedVersion = null,
  expectedFile = null,
}) => {
  if (typeof sigText !== "string" || !sigText.trim()) {
    return { valid: false, reason: "missing or empty signature" };
  }
  let keyInfo;
  try {
    keyInfo = loadMinisignPublicKey(pubkeyText);
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const trimmed = sigText.trim();
  let decoded;
  try {
    decoded = trimmed.includes("trusted comment:")
      ? trimmed
      : Buffer.from(trimmed, "base64").toString("utf8");
  } catch {
    return { valid: false, reason: "invalid base64 Minisign signature" };
  }
  const lines = decoded.split(/\r?\n/).filter(Boolean);
  if (lines.length < 4 || !lines[2].startsWith("trusted comment: ")) {
    return { valid: false, reason: "malformed Minisign signature document" };
  }
  const line2 = Buffer.from(lines[1].trim(), "base64");
  if (line2.length !== 74 || line2.subarray(0, 2).toString("ascii") !== "ED") {
    return { valid: false, reason: "unsupported or malformed Minisign signature algorithm (expected ED)" };
  }
  const sigKeyId = line2.subarray(2, 10);
  if (!sigKeyId.equals(keyInfo.keyId)) {
    return { valid: false, reason: "Minisign keyId mismatch" };
  }
  const dataSig = line2.subarray(10, 74);
  const trustedPayload = lines[2].slice("trusted comment: ".length);
  const globalSig = Buffer.from(lines[3].trim(), "base64");
  if (globalSig.length !== 64) {
    return { valid: false, reason: "malformed Minisign global signature length" };
  }
  const globalInput = Buffer.concat([dataSig, Buffer.from(trustedPayload, "utf8")]);
  if (!crypto.verify(null, globalInput, keyInfo.publicKey, globalSig)) {
    return { valid: false, reason: "global signature invalid" };
  }

  const fields = trustedPayload.split("\t");
  const versionField = fields.find((f) => f.startsWith("version:"));
  const fileField = fields.find((f) => f.startsWith("file:"));
  const signedVersion = versionField ? versionField.slice("version:".length) : null;
  const signedFile = fileField ? fileField.slice("file:".length) : null;

  if (!signedVersion) {
    return { valid: false, reason: "missing trusted version: field (requireSignedVersion=true)" };
  }
  if (expectedVersion && signedVersion !== expectedVersion) {
    return { valid: false, reason: `signedVersion=${signedVersion} expected ${expectedVersion}` };
  }
  if (
    expectedFile &&
    signedFile &&
    signedFile !== expectedFile &&
    signedFile.replaceAll(" ", ".") !== expectedFile
  ) {
    return { valid: false, reason: `signed file="${signedFile}" does not match "${expectedFile}"` };
  }

  return { valid: true, trustedComment: trustedPayload, signedVersion, signedFile };
};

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
  fetchImpl = null,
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
  const doFetch = fetchImpl ?? fetch;
  const response = await doFetch(asset.browser_download_url, {
    signal: AbortSignal.timeout(DEFAULT_PART_PROBE_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return Buffer.from(await response.arrayBuffer());
};

const verifyMinisignBytesInTemp = ({ assetName, bytes, sigText, pubkeyText }) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-minisign-"));
  try {
    const filePath = path.join(tempDir, path.basename(assetName));
    fs.writeFileSync(filePath, bytes);
    return verifyTauriMinisignFile({ filePath, sigText, pubkeyText });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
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
  fetchImpl = null,
}) => {
  const asset = byName.get(assetName);
  const sigAsset = byName.get(`${assetName}.sig`);
  if (!asset || !sigAsset) {
    failures.push(`missing ${assetName} or ${assetName}.sig`);
    return MINISIGN_LOAD_FAILED;
  }

  let bytes;
  let sigBytes;
  try {
    [bytes, sigBytes] = await Promise.all([
      fetchReleaseAssetBuffer({ asset, repoSlug, tag, draft, downloadDir, readAssetBuffer, fetchImpl }),
      fetchReleaseAssetBuffer({ asset: sigAsset, repoSlug, tag, draft, downloadDir, readAssetBuffer, fetchImpl }),
    ]);
  } catch (error) {
    failures.push(
      `failed fetching ${assetName} or .sig: ${error instanceof Error ? error.message : String(error)}`,
    );
    return MINISIGN_LOAD_FAILED;
  }
  if (!bytes || !sigBytes) {
    failures.push(`failed fetching ${assetName} or .sig`);
    return MINISIGN_LOAD_FAILED;
  }

  const sigText = sigBytes.toString("utf8");
  let parsedJson = null;
  try {
    const verified = verifyMinisignBytesInTemp({ assetName, bytes, sigText, pubkeyText });
    if (!verified.valid) {
      failures.push(`Minisign verification failed on ${assetName}: ${verified.reason ?? "invalid"}`);
      return MINISIGN_LOAD_FAILED;
    }

    if (parseJson) {
      parsedJson = JSON.parse(bytes.toString("utf8"));
    }

    const wantVersion = expectedVersion ?? (isPlainObject(parsedJson) && parsedJson.version ? String(parsedJson.version) : null);
    if (!verified.signedVersion) {
      failures.push(`${assetName}.sig missing trusted version: field (requireSignedVersion=true)`);
    } else if (wantVersion && verified.signedVersion !== wantVersion) {
      failures.push(`${assetName}.sig signedVersion=${verified.signedVersion} expected ${wantVersion}`);
    }
  } catch (error) {
    failures.push(`error verifying Minisign on ${assetName}: ${error instanceof Error ? error.message : String(error)}`);
    return MINISIGN_LOAD_FAILED;
  }
  return parsedJson;
};

export const validateLatestJsonMatrix = async ({
  latestJson,
  latestJsonUnavailable = false,
  version,
  repoSlug = REPO_SLUG,
  assetNames = null,
  byName = null,
  pubkeyText,
  isBeta = /-beta\.\d+$/.test(String(version ?? "")),
  requireFullNativeMatrix = null,
  requireInstallerPayloadVerification = null,
  draft = false,
  downloadDir = null,
  readAssetBuffer = null,
  fetchImpl = null,
} = {}) => {
  const failures = [];
  const unverifiedLocally = [];
  const names = assetNames ?? [...(byName?.keys() ?? [])];
  const nameSet = new Set(names);

  const nsisAssets = names.filter(isWindowsNsisAsset);
  const msiAssets = names.filter(isWindowsMsiAsset);
  const appImageAssets = names.filter(isLinuxAppImageAsset);
  const debAssets = names.filter(isLinuxDebAsset);
  const dmgAssets = names.filter(isMacosDmgAsset);
  const macUpdaterAssets = names.filter(isMacosUpdaterTarAsset);
  const hasNativeInstaller = names.some(isNativeInstallerAsset);
  const enforceFull =
    typeof requireFullNativeMatrix === "boolean"
      ? requireFullNativeMatrix
      : hasNativeInstaller && !isBeta;
  const requirePayloadBytes =
    typeof requireInstallerPayloadVerification === "boolean"
      ? requireInstallerPayloadVerification
      : Boolean(readAssetBuffer);

  for (const name of [...nsisAssets, ...msiAssets]) {
    const err = checkFileNameArch(name, "x64", "Windows installer");
    if (err) failures.push(err);
  }
  for (const name of [...appImageAssets, ...debAssets]) {
    const err = checkFileNameArch(name, "x64", "Linux installer");
    if (err) failures.push(err);
  }
  for (const name of [...dmgAssets, ...macUpdaterAssets]) {
    const err = checkFileNameArch(name, "arm64", "macOS installer");
    if (err) failures.push(err);
  }

  if (enforceFull) {
    if (nsisAssets.length === 0) {
      failures.push("full native release missing Windows NSIS installer (*-setup-tauri.exe)");
    }
    if (appImageAssets.length === 0) {
      failures.push("full native release missing Linux AppImage installer (*.AppImage)");
    }
    if (debAssets.length === 0) {
      failures.push("full native release missing Linux deb installer (*.deb)");
    }
    if (dmgAssets.length === 0) {
      failures.push("full native release missing macOS DMG installer (*.dmg)");
    }
    if (macUpdaterAssets.length === 0) {
      failures.push("full native release missing macOS updater archive (*.app.tar.gz)");
    }
  }

  if (latestJsonUnavailable) {
    return {
      ok: false,
      failures,
      unverifiedLocally,
      hasNativeInstaller,
      enforceFull,
      isCarriedLatest: false,
    };
  }

  if (!isPlainObject(latestJson)) {
    failures.push(`latest.json must be a JSON object (got ${describeJsonType(latestJson)})`);
    return {
      ok: false,
      failures,
      unverifiedLocally,
      hasNativeInstaller,
      enforceFull,
      isCarriedLatest: false,
    };
  }

  const latestVersion = typeof latestJson.version === "string" ? latestJson.version.trim() : "";
  if (!latestVersion) {
    failures.push("latest.json missing non-empty version string");
  }
  if (!isPlainObject(latestJson.platforms)) {
    failures.push(`latest.json missing platforms object (got ${describeJsonType(latestJson.platforms)})`);
    return {
      ok: false,
      failures,
      unverifiedLocally,
      hasNativeInstaller,
      enforceFull,
      isCarriedLatest: false,
    };
  }

  const platformEntries = Object.entries(latestJson.platforms);
  if (hasNativeInstaller) {
    if (latestVersion && version && latestVersion !== version) {
      failures.push(`native release latest.json version=${latestVersion} expected ${version}`);
    }
    if (platformEntries.length === 0) {
      failures.push("native release latest.json platforms map is empty");
    }
  } else if (latestVersion && version && compareSemver(latestVersion, version) > 0) {
    failures.push(`OTA release latest.json version=${latestVersion} is newer than release version ${version}`);
  }

  const isCarriedLatest =
    !hasNativeInstaller && Boolean(latestVersion && version && compareSemver(latestVersion, version) < 0);

  if (enforceFull) {
    for (const requiredKey of REQUIRED_FULL_NATIVE_UPDATER_KEYS) {
      if (!Object.hasOwn(latestJson.platforms, requiredKey)) {
        failures.push(`full native release latest.json missing required updater target "${requiredKey}"`);
      }
    }
  }

  if (hasNativeInstaller) {
    if (nsisAssets.length > 0 && !Object.hasOwn(latestJson.platforms, "windows-x86_64")) {
      failures.push('release ships Windows NSIS installer but latest.json is missing "windows-x86_64"');
    }
    if (appImageAssets.length > 0 && !Object.hasOwn(latestJson.platforms, "linux-x86_64")) {
      failures.push('release ships Linux AppImage installer but latest.json is missing "linux-x86_64"');
    }
    if (macUpdaterAssets.length > 0 && !Object.hasOwn(latestJson.platforms, "darwin-aarch64")) {
      failures.push('release ships macOS .app.tar.gz bundle but latest.json is missing "darwin-aarch64"');
    }
  }

  const expectedTag = latestVersion ? `v${latestVersion}` : null;
  for (const [platformKey, entry] of platformEntries) {
    if (!Object.hasOwn(PUBLISHED_NATIVE_UPDATER_TARGETS, platformKey)) {
      failures.push(`latest.json contains unsupported or mismatched updater target "${platformKey}"`);
      continue;
    }
    const rule = PUBLISHED_NATIVE_UPDATER_TARGETS[platformKey];
    if (!isPlainObject(entry)) {
      failures.push(`latest.json platform "${platformKey}" must be an object`);
      continue;
    }

    const parsedUrl = parseHttpsUrl(entry.url);
    let assetName = null;
    if (!parsedUrl) {
      failures.push(`latest.json platform "${platformKey}" has missing or non-https url`);
    } else {
      assetName = extractUrlAssetName(parsedUrl);
      if (!assetName) {
        failures.push(`latest.json platform "${platformKey}" url has invalid asset filename`);
      } else {
        if (!matchesUpdaterKind(rule.kind, assetName)) {
          failures.push(
            `latest.json platform "${platformKey}" url "${assetName}" does not match ${rule.expectedDescription}`,
          );
        }
        const archErr = checkFileNameArch(assetName, rule.arch, `latest.json platform "${platformKey}" asset`);
        if (archErr) failures.push(archErr);
      }

      const ghInfo = parseGitHubReleaseDownloadUrl(parsedUrl);
      if (ghInfo) {
        if (ghInfo.repoSlug.toLowerCase() !== repoSlug.toLowerCase()) {
          failures.push(
            `latest.json platform "${platformKey}" url points to repo "${ghInfo.repoSlug}" expected "${repoSlug}"`,
          );
        }
        if (expectedTag && ghInfo.tag !== expectedTag) {
          failures.push(
            `latest.json platform "${platformKey}" url tag "${ghInfo.tag}" does not match latest.json version "${expectedTag}"`,
          );
        }
      }
    }

    const signature = typeof entry.signature === "string" ? entry.signature.trim() : "";
    if (!signature) {
      failures.push(`latest.json platform "${platformKey}" missing signature`);
    } else if (pubkeyText) {
      const envelope = verifyMinisignSignatureEnvelope({
        sigText: signature,
        pubkeyText,
        expectedVersion: latestVersion || null,
        expectedFile: assetName,
      });
      if (!envelope.valid) {
        failures.push(`latest.json platform "${platformKey}" invalid signature: ${envelope.reason}`);
      }
    }

    if (!isCarriedLatest && assetName) {
      if (!nameSet.has(assetName)) {
        failures.push(`latest.json platform "${platformKey}" references missing release asset "${assetName}"`);
      }
      const sigAssetName = `${assetName}.sig`;
      if (!nameSet.has(sigAssetName)) {
        failures.push(`latest.json platform "${platformKey}" missing companion signature asset "${sigAssetName}"`);
      } else if (byName && pubkeyText) {
        const sigAsset = byName.get(sigAssetName);
        let sigBuf = null;
        try {
          sigBuf = await fetchReleaseAssetBuffer({
            asset: sigAsset,
            repoSlug,
            tag: `v${version}`,
            draft,
            downloadDir,
            readAssetBuffer,
            fetchImpl,
          });
        } catch (error) {
          failures.push(
            `failed fetching ${sigAssetName}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (!sigBuf) {
          failures.push(`failed fetching companion signature asset "${sigAssetName}"`);
        } else {
          const companionSig = sigBuf.toString("utf8").trim();
          const companionEnvelope = verifyMinisignSignatureEnvelope({
            sigText: companionSig,
            pubkeyText,
            expectedVersion: latestVersion || null,
            expectedFile: assetName,
          });
          if (!companionEnvelope.valid) {
            failures.push(`companion signature "${sigAssetName}" invalid: ${companionEnvelope.reason}`);
          } else if (signature && companionSig !== signature) {
            failures.push(
              `latest.json platform "${platformKey}" signature does not match companion "${sigAssetName}"`,
            );
          }
        }

        if (byName.has(assetName) && signature) {
          if (readAssetBuffer) {
            let assetBuf = null;
            let readFailed = false;
            try {
              assetBuf = await readAssetBuffer({
                asset: byName.get(assetName),
                repoSlug,
                tag: `v${version}`,
                draft,
                downloadDir,
              });
            } catch (error) {
              readFailed = true;
              failures.push(
                `failed reading installer payload "${assetName}" (${platformKey}): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            if (!readFailed) {
              if (assetBuf != null) {
                try {
                  const verified = verifyMinisignBytesInTemp({
                    assetName,
                    bytes: assetBuf,
                    sigText: signature,
                    pubkeyText,
                  });
                  if (!verified.valid) {
                    failures.push(
                      `Minisign payload verification failed on ${assetName} (${platformKey}): ${verified.reason ?? "invalid"}`,
                    );
                  } else if (latestVersion && verified.signedVersion !== latestVersion) {
                    failures.push(
                      `${assetName} signedVersion=${verified.signedVersion} expected ${latestVersion}`,
                    );
                  }
                } catch (error) {
                  failures.push(
                    `error verifying Minisign payload on ${assetName} (${platformKey}): ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
              } else if (requirePayloadBytes) {
                failures.push(
                  `missing installer payload buffer for "${assetName}" (${platformKey}); cannot verify Minisign payload signature`,
                );
              } else {
                unverifiedLocally.push(
                  `${assetName} (${platformKey}): installer binary payload not verified locally (buffer unavailable by design; envelope signature verified)`,
                );
              }
            }
          } else if (requirePayloadBytes) {
            failures.push(
              `installer payload verification required for "${assetName}" (${platformKey}) but no local asset reader was provided`,
            );
          } else {
            unverifiedLocally.push(
              `${assetName} (${platformKey}): installer binary payload not verified locally (remote mode without binary download; envelope signature verified)`,
            );
          }
        }
      }
    }
  }

  const winDefault = latestJson.platforms["windows-x86_64"];
  const winNsis = latestJson.platforms["windows-x86_64-nsis"];
  if (isPlainObject(winDefault) && isPlainObject(winNsis)) {
    if (winDefault.url !== winNsis.url || winDefault.signature !== winNsis.signature) {
      failures.push('latest.json "windows-x86_64" and "windows-x86_64-nsis" entries do not match');
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    unverifiedLocally,
    hasNativeInstaller,
    enforceFull,
    isCarriedLatest,
  };
};

const validatePythonEntryForPlatform = (pythonEntry, platform) => {
  if (!isSafeRelativePath(pythonEntry)) {
    return `unsafe or missing pythonEntry "${pythonEntry}"`;
  }
  if (platform === "win32") {
    if (!ALLOWED_WINDOWS_PYTHON_ENTRIES.has(pythonEntry)) {
      return `incompatible Windows pythonEntry "${pythonEntry}" (expected one of: ${[...ALLOWED_WINDOWS_PYTHON_ENTRIES].join(", ")})`;
    }
    return null;
  }
  if (pythonEntry.toLowerCase().endsWith(".exe")) {
    return `incompatible POSIX pythonEntry "${pythonEntry}" for ${platform} (Windows .exe path)`;
  }
  if (!ALLOWED_POSIX_PYTHON_ENTRIES.has(pythonEntry)) {
    return `incompatible POSIX pythonEntry "${pythonEntry}" for ${platform} (expected ${[...ALLOWED_POSIX_PYTHON_ENTRIES].join(", ")})`;
  }
  return null;
};

const validateLegacyEntryForPlatform = (entry, platform) => {
  if (!isSafeRelativePath(entry)) {
    return `unsafe or missing legacy entry "${entry}"`;
  }
  const isExe = entry.toLowerCase().endsWith(".exe");
  if (platform === "win32" && !isExe) {
    return `incompatible Windows legacy entry "${entry}" (expected .exe)`;
  }
  if (platform !== "win32" && isExe) {
    return `incompatible ${platform} legacy entry "${entry}" (unexpected .exe)`;
  }
  return null;
};

export const validateRuntimeManifest = ({
  fileName,
  manifest,
  expectedEngineVersion = null,
  expectedOverlay = null,
} = {}) => {
  const failures = [];
  const parsedName = RUNTIME_MANIFEST_PARSE_RE.exec(String(fileName ?? ""));
  if (!parsedName) {
    return {
      ok: false,
      failures: [`malformed runtime manifest filename "${fileName}" (expected koma-runtime-<platform>-<arch>.json)`],
    };
  }
  const [, prefix, filePlatform, fileArch] = parsedName;
  const isV3 = prefix === "koma-runtime";
  const targetKey = `${filePlatform}-${fileArch}`;
  const targetSpec = Object.hasOwn(PUBLISHED_RUNTIME_TARGETS, targetKey)
    ? PUBLISHED_RUNTIME_TARGETS[targetKey]
    : null;

  if (isV3 && !targetSpec) {
    failures.push(
      `unsupported or mismatched runtime manifest target "${fileName}" (expected one of: ${Object.keys(PUBLISHED_RUNTIME_TARGETS).join(", ")})`,
    );
  } else if (!isV3) {
    if (!LEGACY_RUNTIME_PLATFORMS.has(filePlatform) || !LEGACY_RUNTIME_ARCHES.has(fileArch)) {
      failures.push(`unsupported legacy runtime manifest target "${fileName}"`);
    }
  }

  if (!isPlainObject(manifest)) {
    failures.push(`${fileName} must be a JSON object`);
    return { ok: false, failures };
  }

  if (isV3) {
    if (manifest.schemaVersion !== 3) {
      failures.push(`${fileName} unsupported schemaVersion=${manifest.schemaVersion} (expected 3)`);
    }
  } else if (manifest.schemaVersion != null && manifest.schemaVersion !== 2) {
    failures.push(`${fileName} unsupported legacy schemaVersion=${manifest.schemaVersion} (expected 2)`);
  }

  const manifestPlatform = typeof manifest.platform === "string" ? manifest.platform.trim() : "";
  const manifestArch = typeof manifest.arch === "string" ? manifest.arch.trim() : "";
  if (!manifestPlatform) {
    failures.push(`${fileName} missing platform field`);
  } else if (manifestPlatform !== filePlatform) {
    failures.push(`${fileName} platform="${manifestPlatform}" does not match filename platform "${filePlatform}"`);
  }
  if (!manifestArch) {
    failures.push(`${fileName} missing arch field`);
  } else if (manifestArch !== fileArch) {
    failures.push(`${fileName} arch="${manifestArch}" does not match filename arch "${fileArch}"`);
  }

  const engineAbi = typeof manifest.engineAbi === "string" ? manifest.engineAbi.trim() : "";
  const engineVersion = typeof manifest.engineVersion === "string" ? manifest.engineVersion.trim() : "";
  if (isV3) {
    if (!ENGINE_ABI_RE.test(engineAbi)) {
      failures.push(`${fileName} missing or invalid engineAbi="${manifest.engineAbi}"`);
    }
    if (!isSafeSingleFileName(engineVersion)) {
      failures.push(`${fileName} missing or invalid engineVersion="${manifest.engineVersion}"`);
    } else if (expectedEngineVersion && engineVersion !== expectedEngineVersion) {
      failures.push(`${fileName} engineVersion="${engineVersion}" expected "${expectedEngineVersion}"`);
    }

    const overlay = manifest.overlay;
    if (!isPlainObject(overlay)) {
      failures.push(`${fileName} missing overlay descriptor`);
    } else {
      if (!isSafeSingleFileName(overlay.overlayHash)) {
        failures.push(`${fileName} overlay missing or unsafe overlayHash`);
      }
      if (!isSafeSingleFileName(overlay.file)) {
        failures.push(`${fileName} overlay missing or unsafe file`);
      }
      const overlayUrl = parseHttpsUrl(overlay.url);
      if (!overlayUrl) {
        failures.push(`${fileName} overlay has missing or non-https url`);
      } else if (isSafeSingleFileName(overlay.file) && extractUrlAssetName(overlayUrl) !== overlay.file) {
        failures.push(`${fileName} overlay url basename does not match overlay.file "${overlay.file}"`);
      }
      if (typeof overlay.sha256 !== "string" || !SHA256_HEX_RE.test(overlay.sha256)) {
        failures.push(`${fileName} overlay missing valid sha256`);
      }
      if (!Number.isFinite(Number(overlay.size)) || Number(overlay.size) <= 0) {
        failures.push(`${fileName} overlay missing positive size`);
      }
      if (!isSafeRelativePath(overlay.entry) || !overlay.entry.endsWith(".py")) {
        failures.push(`${fileName} overlay has invalid Python entry "${overlay.entry}"`);
      }
      if (overlay.engineAbi != null && engineAbi && overlay.engineAbi !== engineAbi) {
        failures.push(`${fileName} overlay.engineAbi="${overlay.engineAbi}" != engineAbi="${engineAbi}"`);
      }
      if (isPlainObject(expectedOverlay)) {
        if (expectedOverlay.overlayHash && overlay.overlayHash !== expectedOverlay.overlayHash) {
          failures.push(
            `${fileName} overlay.overlayHash="${overlay.overlayHash}" != release manifest "${expectedOverlay.overlayHash}"`,
          );
        }
        if (expectedOverlay.file && overlay.file !== expectedOverlay.file) {
          failures.push(`${fileName} overlay.file="${overlay.file}" != release manifest "${expectedOverlay.file}"`);
        }
        if (expectedOverlay.sha256 && overlay.sha256 !== expectedOverlay.sha256) {
          failures.push(`${fileName} overlay.sha256 does not match release manifest backendOverlay.sha256`);
        }
        if (expectedOverlay.engineAbi && overlay.engineAbi && overlay.engineAbi !== expectedOverlay.engineAbi) {
          failures.push(
            `${fileName} overlay.engineAbi="${overlay.engineAbi}" != release manifest "${expectedOverlay.engineAbi}"`,
          );
        }
        if (expectedOverlay.appVersion && overlay.appVersion && overlay.appVersion !== expectedOverlay.appVersion) {
          failures.push(
            `${fileName} overlay.appVersion="${overlay.appVersion}" != release manifest "${expectedOverlay.appVersion}"`,
          );
        }
      }
    }
  }

  const profiles = manifest.profiles;
  if (!isPlainObject(profiles) || Object.keys(profiles).length === 0) {
    failures.push(`${fileName} missing or empty profiles map`);
    return { ok: false, failures };
  }

  if (!Object.hasOwn(profiles, "cpu") || !isPlainObject(profiles.cpu)) {
    failures.push(`${fileName} missing required "cpu" profile`);
  }

  if (isV3) {
    if (manifest.defaultProfile !== "cpu") {
      failures.push(`${fileName} defaultProfile="${manifest.defaultProfile}" expected "cpu"`);
    }
  } else if (manifest.defaultProfile != null && !Object.hasOwn(profiles, String(manifest.defaultProfile))) {
    failures.push(`${fileName} defaultProfile="${manifest.defaultProfile}" not present in profiles`);
  }

  const overlayReqSha =
    isV3 && isPlainObject(manifest.overlay) && typeof manifest.overlay.requirementsSha256 === "string"
      ? manifest.overlay.requirementsSha256.trim()
      : "";

  for (const [profileKey, record] of Object.entries(profiles)) {
    if (!isPlainObject(record)) {
      failures.push(`${fileName} profile "${profileKey}" must be an object`);
      continue;
    }
    if (record.profile !== profileKey) {
      failures.push(`${fileName} profile "${profileKey}" declares mismatched profile="${record.profile}"`);
    }
    if (isV3 && targetSpec && !targetSpec.allowedProfiles.includes(profileKey)) {
      failures.push(
        `${fileName} profile "${profileKey}" is not allowed for ${targetKey} (allowed: ${targetSpec.allowedProfiles.join(", ")})`,
      );
    }
    if (record.platform !== filePlatform) {
      failures.push(`${fileName} profile "${profileKey}" platform="${record.platform}" expected "${filePlatform}"`);
    }
    if (record.arch !== fileArch) {
      failures.push(`${fileName} profile "${profileKey}" arch="${record.arch}" expected "${fileArch}"`);
    }

    if (isV3) {
      if (engineAbi && record.engineAbi !== engineAbi) {
        failures.push(`${fileName} profile "${profileKey}" engineAbi="${record.engineAbi}" expected "${engineAbi}"`);
      }
      if (engineVersion && record.engineVersion !== engineVersion) {
        failures.push(
          `${fileName} profile "${profileKey}" engineVersion="${record.engineVersion}" expected "${engineVersion}"`,
        );
      }
      const pyErr = validatePythonEntryForPlatform(record.pythonEntry, filePlatform);
      if (pyErr) {
        failures.push(`${fileName} profile "${profileKey}": ${pyErr}`);
      }
      if (typeof record.pythonVersion === "string" && record.pythonVersion.trim()) {
        if (!PYTHON_312_VERSION_RE.test(record.pythonVersion.trim())) {
          failures.push(
            `${fileName} profile "${profileKey}" incompatible pythonVersion="${record.pythonVersion}" (expected 3.12.x)`,
          );
        }
      }
      const profileReqSha =
        typeof record.requirementsSha256 === "string" ? record.requirementsSha256.trim() : "";
      if (overlayReqSha && profileReqSha && overlayReqSha !== profileReqSha) {
        failures.push(
          `${fileName} profile "${profileKey}" requirementsSha256 does not match overlay.requirementsSha256`,
        );
      }
    } else {
      const entryErr = validateLegacyEntryForPlatform(record.entry, filePlatform);
      if (entryErr) {
        failures.push(`${fileName} profile "${profileKey}": ${entryErr}`);
      }
    }

    if (!Array.isArray(record.parts) || record.parts.length === 0) {
      failures.push(`${fileName} profile "${profileKey}" missing artifact parts`);
      continue;
    }

    for (const part of record.parts) {
      if (!isPlainObject(part)) {
        failures.push(`${fileName} profile "${profileKey}" contains malformed part entry`);
        continue;
      }
      if (!isSafeSingleFileName(part.file)) {
        failures.push(`${fileName} profile "${profileKey}" has unsafe or missing part.file`);
      }
      const partUrl = parseHttpsUrl(part.url);
      if (!partUrl) {
        failures.push(`${fileName} profile "${profileKey}" part "${part.file ?? ""}" has invalid https url`);
      } else if (isSafeSingleFileName(part.file) && extractUrlAssetName(partUrl) !== part.file) {
        failures.push(`${fileName} profile "${profileKey}" part url basename does not match "${part.file}"`);
      }
      if (!Number.isFinite(Number(part.size)) || Number(part.size) <= 0) {
        failures.push(`${fileName} profile "${profileKey}" part "${part.file ?? ""}" has invalid size`);
      }
      const hasSha256 = typeof part.sha256 === "string" && SHA256_HEX_RE.test(part.sha256);
      const hasSha512 = typeof part.sha512 === "string" && part.sha512.trim().length > 0;
      if (!hasSha256 && !hasSha512) {
        failures.push(`${fileName} profile "${profileKey}" part "${part.file ?? ""}" missing sha256/sha512 digest`);
      }
      if (typeof part.file === "string" && part.file) {
        const partMatch = ENGINE_PART_NAME_RE.exec(part.file);
        if (partMatch) {
          const [, partAbi, partProfile, partVer, partPlat, partArch] = partMatch;
          if (isV3 && engineAbi && partAbi !== engineAbi) {
            failures.push(`${fileName} profile "${profileKey}" part "${part.file}" engineAbi="${partAbi}" != "${engineAbi}"`);
          }
          if (partProfile !== profileKey) {
            failures.push(`${fileName} profile "${profileKey}" part "${part.file}" profile="${partProfile}" != "${profileKey}"`);
          }
          if (isV3 && engineVersion && partVer !== engineVersion) {
            failures.push(`${fileName} profile "${profileKey}" part "${part.file}" engineVersion="${partVer}" != "${engineVersion}"`);
          }
          if (partPlat !== filePlatform) {
            failures.push(`${fileName} profile "${profileKey}" part "${part.file}" platform="${partPlat}" != "${filePlatform}"`);
          }
          if (partArch !== fileArch) {
            failures.push(`${fileName} profile "${profileKey}" part "${part.file}" arch="${partArch}" != "${fileArch}"`);
          }
        } else {
          const archErr = checkFileNameArch(part.file, fileArch, `${fileName} profile "${profileKey}" part`);
          if (archErr) failures.push(archErr);
        }
      }
    }
  }

  return { ok: failures.length === 0, failures };
};

export const validateRuntimeManifestMatrix = ({
  runtimeManifestNames,
  requireFullRuntimeMatrix = false,
} = {}) => {
  const failures = [];
  const names = new Set(runtimeManifestNames ?? []);
  if (requireFullRuntimeMatrix) {
    for (const target of Object.values(PUBLISHED_RUNTIME_TARGETS)) {
      if (!names.has(target.manifestName)) {
        failures.push(`missing required runtime manifest "${target.manifestName}"`);
      }
    }
  }
  return { ok: failures.length === 0, failures };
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
  fetchImpl = null,
  probeRemoteParts = !readAssetBuffer,
  expectedEngineVersion = null,
  expectedOverlay = null,
  verifyLocalEngineParts = false,
}) => {
  const doFetch = fetchImpl ?? fetch;
  const v3EngineMeta = [];
  for (const name of runtimeManifestNames) {
    const sigAsset = byName.get(`${name}.sig`);
    if (!sigAsset) {
      failures.push(`unsigned runtime manifest: ${name}`);
      continue;
    }
    let manifestBuf;
    let sigBuf;
    try {
      [manifestBuf, sigBuf] = await Promise.all([
        fetchReleaseAssetBuffer({
          asset: byName.get(name),
          repoSlug,
          tag,
          draft,
          downloadDir,
          readAssetBuffer,
          fetchImpl,
        }),
        fetchReleaseAssetBuffer({
          asset: sigAsset,
          repoSlug,
          tag,
          draft,
          downloadDir,
          readAssetBuffer,
          fetchImpl,
        }),
      ]);
    } catch (error) {
      failures.push(
        `failed fetching ${name} or .sig: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (!manifestBuf || !sigBuf) {
      failures.push(`failed fetching ${name} or .sig`);
      continue;
    }
    const manifestText = manifestBuf.toString("utf8");
    const sigText = sigBuf.toString("utf8");
    try {
      if (!verifyEd25519Bytes({ body: manifestText, signatureText: sigText, publicKeyBase64: runtimePubkey })) {
        failures.push(`Ed25519 signature invalid on ${name}`);
      }
    } catch (error) {
      failures.push(
        `Ed25519 signature invalid on ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(manifestText);
    } catch (error) {
      failures.push(
        `malformed JSON in ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }

    const validation = validateRuntimeManifest({
      fileName: name,
      manifest: parsed,
      expectedEngineVersion,
      expectedOverlay,
    });
    failures.push(...validation.failures);

    if (V3_RUNTIME_MANIFEST_DISCOVERY_RE.test(name) && isPlainObject(parsed)) {
      const manifestEngineVersion =
        typeof parsed.engineVersion === "string" ? parsed.engineVersion.trim() : "";
      const manifestEngineAbi = typeof parsed.engineAbi === "string" ? parsed.engineAbi.trim() : "";
      v3EngineMeta.push({
        name,
        engineVersion: manifestEngineVersion,
        engineAbi: manifestEngineAbi,
      });
    }

    for (const [profile, record] of Object.entries(isPlainObject(parsed?.profiles) ? parsed.profiles : {})) {
      for (const part of Array.isArray(record?.parts) ? record.parts : []) {
        if (verifyLocalEngineParts && typeof part?.url === "string" && typeof part?.file === "string") {
          const parsedPartUrl = parseHttpsUrl(part.url);
          const ghInfo = parsedPartUrl ? parseGitHubReleaseDownloadUrl(parsedPartUrl) : null;
          if (ghInfo && ghInfo.tag === tag && !byName.has(part.file)) {
            failures.push(`${name} profile "${profile}" references missing engine shard asset "${part.file}"`);
          }
        }
        if (probeRemoteParts && typeof part?.url === "string" && part.url.trim()) {
          try {
            const probe = await doFetch(part.url, {
              headers: { Range: "bytes=0-0" },
              signal: AbortSignal.timeout(DEFAULT_PART_PROBE_TIMEOUT_MS),
            });
            if (!probe.ok && probe.status !== 206) {
              failures.push(`${profile} part unreachable (${probe.status}): ${part.url}`);
            }
          } catch (error) {
            failures.push(
              `${profile} part probe failed (${error instanceof Error ? error.message : String(error)}): ${part.url}`,
            );
          }
        }
      }
    }
  }

  if (v3EngineMeta.length > 1) {
    const byVersion = new Map();
    const byAbi = new Map();
    for (const item of v3EngineMeta) {
      if (item.engineVersion) {
        const list = byVersion.get(item.engineVersion) ?? [];
        list.push(item.name);
        byVersion.set(item.engineVersion, list);
      }
      if (item.engineAbi) {
        const list = byAbi.get(item.engineAbi) ?? [];
        list.push(item.name);
        byAbi.set(item.engineAbi, list);
      }
    }
    if (byVersion.size > 1) {
      const detail = [...byVersion.entries()]
        .map(([ver, names]) => `${ver} (${names.join(", ")})`)
        .join(" vs ");
      failures.push(`runtime manifests have divergent engineVersion across platforms: ${detail}`);
    }
    if (byAbi.size > 1) {
      const detail = [...byAbi.entries()]
        .map(([abi, names]) => `${abi} (${names.join(", ")})`)
        .join(" vs ");
      failures.push(`runtime manifests have divergent engineAbi across platforms: ${detail}`);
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
  fetchImpl = null,
  probeRemoteParts = !readAssetBuffer,
  requireFullNativeMatrix = null,
  requireFullRuntimeMatrix = null,
  requireInstallerPayloadVerification = null,
} = {}) => {
  const tag = `v${version}`;
  const isBeta = /-beta\.\d+$/.test(version);
  const failures = [];
  const unverifiedLocally = [];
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
  const assetNames = [...byName.keys()];
  const downloadDir = draft ? fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-draft-")) : null;
  const runtimeManifestNames = assetNames.filter((name) => RUNTIME_MANIFEST_DISCOVERY_RE.test(name));
  const v3RuntimeManifestNames = runtimeManifestNames.filter((name) => V3_RUNTIME_MANIFEST_DISCOVERY_RE.test(name));

  try {
    const releaseManifestRaw = await verifyMinisignAsset({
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
      fetchImpl,
    });
    let releaseManifest = null;
    if (releaseManifestRaw !== MINISIGN_LOAD_FAILED) {
      if (!isPlainObject(releaseManifestRaw)) {
        failures.push(
          `koma-release-manifest.json must be a JSON object (got ${describeJsonType(releaseManifestRaw)})`,
        );
      } else {
        releaseManifest = releaseManifestRaw;
        if (releaseManifest.version !== version) {
          failures.push(`koma-release-manifest.json version=${releaseManifest.version} expected ${version}`);
        }
      }
    }

    const hasNativeInstaller = assetNames.some(isNativeInstallerAsset);
    if (hasNativeInstaller && releaseManifest?.uiBundle?.minNativeVersion) {
      if (compareSemver(releaseManifest.uiBundle.minNativeVersion, version) < 0) {
        failures.push(
          `Native release ${tag} has uiBundle.minNativeVersion=${releaseManifest.uiBundle.minNativeVersion} < ${version}`,
        );
      }
    }

    const latestJsonRaw = await verifyMinisignAsset({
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
      fetchImpl,
    });
    const latestJsonUnavailable = latestJsonRaw === MINISIGN_LOAD_FAILED;

    const latestMatrix = await validateLatestJsonMatrix({
      latestJson: latestJsonUnavailable ? undefined : latestJsonRaw,
      latestJsonUnavailable,
      version,
      repoSlug,
      assetNames,
      byName,
      pubkeyText: tauriPubkey,
      isBeta,
      requireFullNativeMatrix,
      requireInstallerPayloadVerification,
      draft,
      downloadDir,
      readAssetBuffer,
      fetchImpl,
    });
    failures.push(...latestMatrix.failures);
    unverifiedLocally.push(...latestMatrix.unverifiedLocally);

    const uiArchiveName = `koma-ui-${version}.tar.zst`;
    if (isPlainObject(releaseManifest?.uiBundle)) {
      const uiFile = typeof releaseManifest.uiBundle.file === "string" ? releaseManifest.uiBundle.file.trim() : "";
      if (!uiFile || !byName.has(uiFile)) {
        failures.push(`koma-release-manifest.json uiBundle references missing release asset "${uiFile}"`);
      }
      if (typeof releaseManifest.uiBundle.signature === "string" && releaseManifest.uiBundle.signature.trim()) {
        const uiSigCheck = verifyMinisignSignatureEnvelope({
          sigText: releaseManifest.uiBundle.signature,
          pubkeyText: tauriPubkey,
          expectedVersion: version,
          expectedFile: uiFile || null,
        });
        if (!uiSigCheck.valid) {
          failures.push(`koma-release-manifest.json uiBundle.signature invalid: ${uiSigCheck.reason}`);
        }
      }
    }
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
        fetchImpl,
      });
    }

    const hasOtaAssets = byName.has(uiArchiveName) && byName.has(`${uiArchiveName}.sig`);
    if (!hasOtaAssets && runtimeManifestNames.length === 0) {
      failures.push("release missing both UI OTA bundle and runtime manifests");
    }

    const enforceFullRuntimeMatrix =
      typeof requireFullRuntimeMatrix === "boolean"
        ? requireFullRuntimeMatrix
        : latestMatrix.enforceFull && v3RuntimeManifestNames.length > 0;
    const runtimeMatrix = validateRuntimeManifestMatrix({
      runtimeManifestNames,
      requireFullRuntimeMatrix: enforceFullRuntimeMatrix,
    });
    failures.push(...runtimeMatrix.failures);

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
      fetchImpl,
      probeRemoteParts,
      expectedOverlay: releaseManifest?.backendOverlay ?? null,
    });
  } finally {
    if (downloadDir) {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  }

  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return unverifiedLocally.length > 0
      ? { ok: false, failures, unverifiedLocally }
      : { ok: false, failures };
  }
  if (unverifiedLocally.length > 0) {
    for (const note of unverifiedLocally) {
      console.log(`UNVERIFIED (local payload skipped): ${note}`);
    }
    console.log(
      `PASS: ${tag} verified (${assets.length} assets, ${runtimeManifestNames.length} signed runtime manifests, ${unverifiedLocally.length} installer payload(s) not verified locally)`,
    );
    return { ok: true, failures: [], unverifiedLocally };
  }
  console.log(`PASS: ${tag} verified (${assets.length} assets, ${runtimeManifestNames.length} signed runtime manifests)`);
  return { ok: true, failures: [] };
};

export const verifyRuntimeEngineRelease = async ({
  engineVersion,
  repoSlug = REPO_SLUG,
  runtimePubkey = process.env.KOMA_MINI_BACKEND_ARTIFACTS_PUBKEY || DEFAULT_RUNTIME_PUBKEY,
  draft = false,
  runGhJsonImpl = runGhJson,
  readAssetBuffer = null,
  fetchImpl = null,
  probeRemoteParts = !readAssetBuffer,
  requireFullRuntimeMatrix = true,
} = {}) => {
  const tag = `runtime-engine-v1-${engineVersion}`;
  const failures = [];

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
    if (release.prerelease !== true) failures.push(`${tag} must be marked prerelease=true`);

    const latest = runGhJsonImpl(["api", `repos/${repoSlug}/releases/latest`], { allowFailure: true });
    if (latest?.tag_name === tag) {
      failures.push(`Runtime engine tag ${tag} hijacked /releases/latest!`);
    }
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const downloadDir = draft ? fs.mkdtempSync(path.join(os.tmpdir(), "koma-verify-engine-draft-")) : null;
  const runtimeManifestNames = [...byName.keys()].filter((name) =>
    V3_RUNTIME_MANIFEST_DISCOVERY_RE.test(name),
  );
  if (runtimeManifestNames.length === 0) {
    failures.push(`${tag} has no koma-runtime-<plat>-<arch>.json manifests`);
  }

  const runtimeMatrix = validateRuntimeManifestMatrix({
    runtimeManifestNames,
    requireFullRuntimeMatrix,
  });
  failures.push(...runtimeMatrix.failures);

  try {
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
      fetchImpl,
      probeRemoteParts,
      expectedEngineVersion: engineVersion,
      verifyLocalEngineParts: true,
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
    const result = await verifyRuntimeEngineRelease({ engineVersion, draft });
    process.exit(result.ok ? 0 : 1);
  } else if (version) {
    const result = await verifyRemoteRelease({ version, draft });
    process.exit(result.ok ? 0 : 1);
  } else {
    console.error("Usage: verify-release.mjs (<X.Y.Z[-beta.N]> [--draft] | --runtime-engine <X.Y.Z>)");
    process.exit(2);
  }
}
