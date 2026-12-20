import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

export const OFFLINE_ARTIFACTS_URL = "https://runtime.invalid/";
export const LINUX_XVFB_UI_HANG_NOTE =
  "Linux Xvfb: UI hang/freeze detection is not verifiable under Xvfb; liveness relies on visible mapped X11 window presence, process-tree state, and continuous owned backend health.";
export const APP_IDENTIFIER = "com.komastudio.desktop";
export const OVERLAY_ARCHIVE_NAME = "koma-backend-overlay.tar.zst";
export const OVERLAY_META_NAME = "koma-backend-overlay.json";
export const LAYERED_STATE_FILE_NAME = "layered-state.json";

const VALID_MODES = new Set(["inspect", "offline", "online-cache", "full"]);
const VALID_TARGETS = new Set(["auto", "binary", "appimage", "deb", "dmg", "app"]);
const EXPECTED_ARCH_BY_PLATFORM = Object.freeze({
  win32: "x64",
  linux: "x64",
  darwin: "arm64",
});
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 8_000;
const DEFAULT_KILL_TIMEOUT_MS = 8_000;
const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;
const DEFAULT_ONLINE_TIMEOUT_MS = 480_000;
const DEFAULT_HEALTH_REQUEST_TIMEOUT_MS = 3_000;
const WINDOWS_PROBE_SETTLE_MS = 250;
const WINDOWS_PROBE_TIMEOUT_MS = 20_000;
const WINDOWS_PROCESS_TREE_TIMEOUT_MS = 15_000;
const CHILD_EXIT_DRAIN_MS = 500;
const MAX_DIAGNOSTIC_CHARS = 4_000;
const MAX_PROBE_OUTPUT_CHARS = 1_000_000;
const MAX_LINUX_THREAD_STATE_PIDS = 32;
const MAX_LINUX_WINDOW_DETAILS = 5;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const OPTIONAL_OFFLINE_EVIDENCE_PATTERNS = [
  /startup runtime unavailable/i,
  /continuing without local backend/i,
  /runtime\.invalid/i,
  /no runtime installed/i,
  /manifest.*(?:fetch|unreachable|dns|connect|failed)/i,
];

const MACOS_FORBIDDEN_DYLIB_PREFIXES = ["/opt/homebrew/", "/usr/local/", "/Users/", "/Volumes/"];

export const redactSmokeDiagnostics = (text) => {
  let out = String(text ?? "");
  out = out.replace(/("x-koma-local-session"\s*:\s*")([^"]*)(")/gi, "$1[redacted]$3");
  out = out.replace(/(x-koma-local-session\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi, "$1[redacted]");
  out = out.replace(/(KOMA_LOCAL_API_SESSION_SECRET\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi, "$1[redacted]");
  out = out.replace(/(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi, "$1[redacted]");
  out = out.replace(/(gh[pousr]_[A-Za-z0-9_]{12,}|hf_[A-Za-z0-9]{12,})/g, "[redacted]");
  return out;
};

const appendDiagnosticTail = (current, chunk) => {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_DIAGNOSTIC_CHARS) return combined;
  return combined.slice(combined.length - MAX_DIAGNOSTIC_CHARS);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const findMatchingFile = (dir, predicate) => {
  if (!dir || !fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const sorted = entries.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (entry.isFile() && predicate(entry.name)) {
      return path.join(dir, entry.name);
    }
  }
  return null;
};

const findMatchingDir = (dir, predicate) => {
  if (!dir || !fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const sorted = entries.toSorted((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (entry.isDirectory() && predicate(entry.name)) {
      return path.join(dir, entry.name);
    }
  }
  return null;
};

const runCheckedTool = (
  cmd,
  args,
  { spawnSyncImpl = spawnSync, timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS, cwd = undefined, env = undefined } = {},
) => {
  const res = spawnSyncImpl(cmd, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    shell: false,
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
  });
  if (res.error) {
    return {
      ok: false,
      status: res.status ?? null,
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      error: res.error instanceof Error ? res.error.message : String(res.error),
      errorCode: res.error?.code ?? null,
    };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
    error: null,
    errorCode: null,
  };
};

const appendProbeOutput = (current, chunk) => {
  if (current.length >= MAX_PROBE_OUTPUT_CHARS) return current;
  const next = `${current}${chunk}`;
  return next.length <= MAX_PROBE_OUTPUT_CHARS ? next : next.slice(0, MAX_PROBE_OUTPUT_CHARS);
};

const runSpawnedTool = (
  cmd,
  args,
  { spawnImpl = spawn, timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS, cwd = undefined, env = undefined } = {},
) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...(cwd ? { cwd } : {}),
        ...(env ? { env } : {}),
      });
    } catch (error) {
      resolve({
        ok: false,
        status: null,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
        errorCode: error?.code ?? null,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The probe process may already have exited.
      }
      finish({
        ok: false,
        status: null,
        stdout,
        stderr,
        error: `timed out after ${timeoutMs}ms`,
        errorCode: "ETIMEDOUT",
      });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout = appendProbeOutput(stdout, chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk) => {
      stderr = appendProbeOutput(stderr, chunk.toString("utf8"));
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        status: null,
        stdout,
        stderr,
        error: error instanceof Error ? error.message : String(error),
        errorCode: error?.code ?? null,
      });
    });
    child.on("close", (status) => {
      finish({
        ok: status === 0,
        status,
        stdout,
        stderr,
        error: null,
        errorCode: null,
      });
    });
  });

export const resolveMacAppExecutable = (appBundlePath) => {
  const macosDir = path.join(appBundlePath, "Contents", "MacOS");
  if (!fs.existsSync(macosDir)) return null;
  const preferred = findMatchingFile(macosDir, (name) => /^koma-studio-v2$/i.test(name));
  if (preferred) return preferred;
  return findMatchingFile(macosDir, (name) => !name.startsWith("."));
};

export const discoverDesktopArtifacts = ({
  repoRoot = REPO_ROOT,
  bundleDir = path.join(repoRoot, "apps", "tauri", "src-tauri", "target", "release", "bundle"),
  releaseDir = path.join(repoRoot, "apps", "tauri", "src-tauri", "target", "release"),
  platform = process.platform,
} = {}) => {
  const resourcesSrcDir = path.join(repoRoot, "apps", "tauri", "src-tauri", "resources");

  if (platform === "win32") {
    const binary =
      findMatchingFile(releaseDir, (name) => /^koma-studio-v2\.exe$/i.test(name)) ??
      findMatchingFile(releaseDir, (name) => /^koma.*studio.*\.exe$/i.test(name));
    const nsisInstaller = findMatchingFile(
      path.join(bundleDir, "nsis"),
      (name) => /-setup(?:-tauri)?\.exe$/i.test(name),
    );
    const msiInstaller = findMatchingFile(
      path.join(bundleDir, "msi"),
      (name) => /\.msi$/i.test(name),
    );
    return {
      platform,
      expectedArch: EXPECTED_ARCH_BY_PLATFORM.win32,
      releaseDir,
      bundleDir,
      binary,
      nsisInstaller,
      msiInstaller,
      resourceRoots: [
        ...(binary ? [path.join(path.dirname(binary), "resources"), path.dirname(binary)] : []),
        resourcesSrcDir,
      ],
    };
  }

  if (platform === "linux") {
    const appImage = findMatchingFile(
      path.join(bundleDir, "appimage"),
      (name) => /\.AppImage$/i.test(name),
    );
    const debPackage = findMatchingFile(
      path.join(bundleDir, "deb"),
      (name) => /\.deb$/i.test(name),
    );
    const releaseBinary = findMatchingFile(releaseDir, (name) => name === "koma-studio-v2");
    const installedDebBinary = fs.existsSync("/usr/bin/koma-studio-v2") ? "/usr/bin/koma-studio-v2" : null;
    const installedResourceRoots = [
      "/usr/lib/KOMA Studio/resources",
      "/usr/lib/KOMA Studio",
      "/usr/lib/koma-studio-v2/resources",
      "/usr/lib/koma-studio-v2",
      "/usr/share/koma-studio-v2/resources",
    ];
    return {
      platform,
      expectedArch: EXPECTED_ARCH_BY_PLATFORM.linux,
      releaseDir,
      bundleDir,
      appImage,
      debPackage,
      releaseBinary,
      installedDebBinary,
      installedResourceRoots,
      resourceRoots: installedResourceRoots,
    };
  }

  if (platform === "darwin") {
    const dmg = findMatchingFile(path.join(bundleDir, "dmg"), (name) => /\.dmg$/i.test(name));
    const appBundle = findMatchingDir(path.join(bundleDir, "macos"), (name) => name.endsWith(".app"));
    const appBinary = appBundle ? resolveMacAppExecutable(appBundle) : null;
    return {
      platform,
      expectedArch: EXPECTED_ARCH_BY_PLATFORM.darwin,
      releaseDir,
      bundleDir,
      dmg,
      appBundle,
      appBinary,
      resourceRoots: appBundle
        ? [path.join(appBundle, "Contents", "Resources", "resources"), path.join(appBundle, "Contents", "Resources")]
        : [],
    };
  }

  throw new Error(`Unsupported smoke platform "${platform}"`);
};

export const inspectBinaryHeaderArchitecture = (headerBytes) => {
  const buf = Buffer.isBuffer(headerBytes) ? headerBytes : Buffer.from(headerBytes);
  if (buf.length < 4) {
    return { ok: false, format: "unknown", arches: [], reason: "file too small for executable header" };
  }

  // PE (Windows)
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    if (buf.length < 0x40) {
      return { ok: false, format: "pe", arches: [], reason: "truncated DOS header" };
    }
    const peOffset = buf.readUInt32LE(0x3c);
    if (peOffset + 6 > buf.length) {
      return { ok: false, format: "pe", arches: [], reason: `PE header offset ${peOffset} exceeds buffer` };
    }
    if (
      buf[peOffset] !== 0x50 ||
      buf[peOffset + 1] !== 0x45 ||
      buf[peOffset + 2] !== 0x00 ||
      buf[peOffset + 3] !== 0x00
    ) {
      return { ok: false, format: "pe", arches: [], reason: "invalid PE signature" };
    }
    const machine = buf.readUInt16LE(peOffset + 4);
    const archMap = { 0x8664: "x64", 0xaa64: "arm64", 0x014c: "ia32" };
    return { ok: true, format: "pe", arches: [archMap[machine] ?? `unknown(0x${machine.toString(16)})`] };
  }

  // ELF (Linux)
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    if (buf.length < 20) {
      return { ok: false, format: "elf", arches: [], reason: "truncated ELF header" };
    }
    const endian = buf[5];
    const machine = endian === 2 ? buf.readUInt16BE(18) : buf.readUInt16LE(18);
    const archMap = { 0x003e: "x64", 0x00b7: "arm64", 0x0003: "ia32" };
    return { ok: true, format: "elf", arches: [archMap[machine] ?? `unknown(0x${machine.toString(16)})`] };
  }

  // Mach-O 64-bit
  const magicBE = buf.readUInt32BE(0);
  if (magicBE === 0xcffaedfe || magicBE === 0xfeedfacf) {
    if (buf.length < 8) {
      return { ok: false, format: "macho", arches: [], reason: "truncated Mach-O header" };
    }
    const cpuType = magicBE === 0xcffaedfe ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
    const archMap = { 0x0100000c: "arm64", 0x01000007: "x64" };
    return { ok: true, format: "macho", arches: [archMap[cpuType] ?? `unknown(0x${cpuType.toString(16)})`] };
  }

  // Mach-O Universal (Fat)
  if (magicBE === 0xcafebabe && buf.length >= 8) {
    const nfat = buf.readUInt32BE(4);
    if (nfat === 0 || nfat > 16 || 8 + nfat * 20 > buf.length) {
      return { ok: false, format: "macho-fat", arches: [], reason: `invalid Mach-O fat slice count (${nfat})` };
    }
    const arches = [];
    for (let i = 0; i < nfat; i += 1) {
      const cpuType = buf.readUInt32BE(8 + i * 20);
      if (cpuType === 0x0100000c) arches.push("arm64");
      else if (cpuType === 0x01000007) arches.push("x64");
      else arches.push(`unknown(0x${cpuType.toString(16)})`);
    }
    return { ok: true, format: "macho-fat", arches };
  }

  return { ok: false, format: "unknown", arches: [], reason: "unrecognized executable magic bytes" };
};

export const verifyBinaryArchitecture = ({ binaryPath, expectedArch, expectedFormat = null }) => {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return { ok: false, failures: [`binary not found: ${binaryPath}`] };
  }
  let stat;
  try {
    stat = fs.statSync(binaryPath);
  } catch (error) {
    return { ok: false, failures: [`cannot stat binary ${binaryPath}: ${error.message}`] };
  }
  if (!stat.isFile() || stat.size < 64) {
    return { ok: false, failures: [`binary is not a valid non-empty file: ${binaryPath} (${stat.size} bytes)`] };
  }
  const readLen = Math.min(stat.size, 4096);
  const fd = fs.openSync(binaryPath, "r");
  const header = Buffer.alloc(readLen);
  try {
    fs.readSync(fd, header, 0, readLen, 0);
  } finally {
    fs.closeSync(fd);
  }

  const parsed = inspectBinaryHeaderArchitecture(header);
  if (!parsed.ok) {
    return { ok: false, failures: [`invalid executable header in ${binaryPath}: ${parsed.reason}`], parsed };
  }
  const failures = [];
  if (expectedFormat) {
    const formatMatches =
      parsed.format === expectedFormat ||
      (expectedFormat === "macho" && parsed.format === "macho-fat");
    if (!formatMatches) {
      failures.push(`binary ${binaryPath} format=${parsed.format} expected ${expectedFormat}`);
    }
  }
  if (expectedArch && !parsed.arches.includes(expectedArch)) {
    failures.push(
      `binary ${binaryPath} architecture mismatch: found [${parsed.arches.join(", ")}], expected ${expectedArch}`,
    );
  }
  return { ok: failures.length === 0, failures, parsed };
};

export const verifyBundledOverlayPair = ({ candidateDirs }) => {
  const checked = [];
  const dirs = (candidateDirs ?? []).filter(Boolean);
  for (const dir of dirs) {
    const archivePath = path.join(dir, OVERLAY_ARCHIVE_NAME);
    const metaPath = path.join(dir, OVERLAY_META_NAME);
    checked.push(dir);
    if (!fs.existsSync(archivePath) && !fs.existsSync(metaPath)) {
      continue;
    }
    const failures = [];
    if (!fs.existsSync(archivePath)) {
      failures.push(`incomplete overlay pair in ${dir}: missing ${OVERLAY_ARCHIVE_NAME}`);
    }
    if (!fs.existsSync(metaPath)) {
      failures.push(`incomplete overlay pair in ${dir}: missing ${OVERLAY_META_NAME}`);
    }
    if (failures.length > 0) {
      return { ok: false, failures, resolvedDir: dir };
    }
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch (error) {
      return {
        ok: false,
        failures: [`malformed ${OVERLAY_META_NAME} in ${dir}: ${error instanceof Error ? error.message : String(error)}`],
        resolvedDir: dir,
      };
    }
    if (!isPlainObject(meta)) {
      return { ok: false, failures: [`${OVERLAY_META_NAME} in ${dir} must be a JSON object`], resolvedDir: dir };
    }
    const archiveBytes = fs.readFileSync(archivePath);
    if (archiveBytes.length === 0) {
      failures.push(`${OVERLAY_ARCHIVE_NAME} in ${dir} is empty`);
    }
    if (typeof meta.overlayHash !== "string" || !meta.overlayHash.trim()) {
      failures.push(`${OVERLAY_META_NAME} in ${dir} missing overlayHash`);
    }
    if (typeof meta.sha256 !== "string" || !SHA256_HEX_RE.test(meta.sha256)) {
      failures.push(`${OVERLAY_META_NAME} in ${dir} missing valid sha256`);
    } else {
      const actualSha = createHash("sha256").update(archiveBytes).digest("hex");
      if (actualSha !== meta.sha256.toLowerCase()) {
        failures.push(
          `${OVERLAY_ARCHIVE_NAME} sha256 mismatch in ${dir}: actual=${actualSha} metadata=${meta.sha256}`,
        );
      }
    }
    if (meta.size != null && Number(meta.size) !== archiveBytes.length) {
      failures.push(
        `${OVERLAY_ARCHIVE_NAME} size mismatch in ${dir}: actual=${archiveBytes.length} metadata=${meta.size}`,
      );
    }
    return { ok: failures.length === 0, failures, resolvedDir: dir, meta };
  }

  return {
    ok: false,
    failures: [`bundled overlay pair (${OVERLAY_ARCHIVE_NAME} + ${OVERLAY_META_NAME}) not found in: ${checked.join(", ")}`],
    resolvedDir: null,
  };
};

export const verifyNativeDependencies = ({
  binaryPath,
  platform = process.platform,
  librarySearchDirs = [],
  spawnSyncImpl = spawnSync,
} = {}) => {
  if (platform === "linux") {
    const existingLibDirs = librarySearchDirs.filter((d) => d && fs.existsSync(d));
    const lddEnv =
      existingLibDirs.length > 0
        ? {
            ...process.env,
            LD_LIBRARY_PATH: [
              ...existingLibDirs,
              ...(process.env.LD_LIBRARY_PATH ? [process.env.LD_LIBRARY_PATH] : []),
            ].join(":"),
          }
        : undefined;
    const res = runCheckedTool("ldd", [binaryPath], { spawnSyncImpl, env: lddEnv });
    if (!res.ok) {
      return {
        ok: false,
        failures: [`ldd failed on ${binaryPath}: ${res.error || res.stderr.trim() || `exit ${res.status}`}`],
      };
    }
    const missing = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /=>\s*not found\b/i.test(line));
    if (missing.length > 0) {
      return {
        ok: false,
        failures: [`missing Linux shared libraries for ${binaryPath}: ${missing.join("; ")}`],
      };
    }
    return { ok: true, failures: [] };
  }

  if (platform === "darwin") {
    const res = runCheckedTool("otool", ["-L", binaryPath], { spawnSyncImpl });
    if (!res.ok) {
      return {
        ok: false,
        failures: [`otool -L failed on ${binaryPath}: ${res.error || res.stderr.trim() || `exit ${res.status}`}`],
      };
    }
    const leaks = [];
    for (const rawLine of res.stdout.split(/\r?\n/).slice(1)) {
      const lib = rawLine.trim().split(/\s+/)[0];
      if (!lib) continue;
      if (MACOS_FORBIDDEN_DYLIB_PREFIXES.some((prefix) => lib.startsWith(prefix))) {
        leaks.push(lib);
      }
    }
    if (leaks.length > 0) {
      return {
        ok: false,
        failures: [`macOS binary ${binaryPath} links non-system/unbundled dylib(s): ${leaks.join(", ")}`],
      };
    }
    return { ok: true, failures: [] };
  }

  return { ok: true, failures: [] };
};

export const verifyBundleSignature = ({
  platform = process.platform,
  appBundlePath = null,
  binaryPath = null,
  spawnSyncImpl = spawnSync,
} = {}) => {
  if (platform === "darwin") {
    if (!appBundlePath || !fs.existsSync(appBundlePath)) {
      return { ok: false, failures: [`macOS .app bundle not found for signature verification: ${appBundlePath}`] };
    }
    const codeResources = path.join(appBundlePath, "Contents", "_CodeSignature", "CodeResources");
    if (!fs.existsSync(codeResources)) {
      return {
        ok: false,
        failures: [`macOS bundle missing Contents/_CodeSignature/CodeResources: ${appBundlePath}`],
      };
    }
    const res = runCheckedTool("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appBundlePath], {
      spawnSyncImpl,
    });
    if (!res.ok) {
      return {
        ok: false,
        failures: [
          `codesign --verify --deep --strict failed on ${appBundlePath}: ${res.error || res.stderr.trim() || `exit ${res.status}`}`,
        ],
      };
    }
    return { ok: true, failures: [], note: "codesign --verify --deep --strict passed" };
  }

  if (!binaryPath || !fs.existsSync(binaryPath)) {
    return { ok: false, failures: [`distributed binary missing for integrity check: ${binaryPath}`] };
  }
  const size = fs.statSync(binaryPath).size;
  if (size < 64) {
    return { ok: false, failures: [`distributed binary appears corrupted/truncated (${size} bytes): ${binaryPath}`] };
  }
  return { ok: true, failures: [], note: "unsigned CI build; binary integrity verified" };
};

export const verifyDistributedPackage = ({
  platform = process.platform,
  binaryPath,
  appBundlePath = null,
  resourceRoots = [],
  librarySearchDirs = [],
  installerPath = null,
  expectedArch = EXPECTED_ARCH_BY_PLATFORM[platform],
  spawnSyncImpl = spawnSync,
} = {}) => {
  const failures = [];
  const expectedFormat = platform === "win32" ? "pe" : platform === "linux" ? "elf" : "macho";

  const archResult = verifyBinaryArchitecture({ binaryPath, expectedArch, expectedFormat });
  failures.push(...archResult.failures);

  if (installerPath) {
    if (!fs.existsSync(installerPath) || fs.statSync(installerPath).size < 64) {
      failures.push(`installer package missing or corrupted: ${installerPath}`);
    } else if (platform === "win32" && /\.exe$/i.test(installerPath)) {
      const instArch = verifyBinaryArchitecture({ binaryPath: installerPath, expectedArch: null, expectedFormat: "pe" });
      failures.push(...instArch.failures);
    }
  }

  const overlayResult = verifyBundledOverlayPair({ candidateDirs: resourceRoots });
  failures.push(...overlayResult.failures);

  if (archResult.ok) {
    const depResult = verifyNativeDependencies({
      binaryPath,
      platform,
      librarySearchDirs,
      spawnSyncImpl,
    });
    failures.push(...depResult.failures);
  }

  const sigResult = verifyBundleSignature({ platform, appBundlePath, binaryPath, spawnSyncImpl });
  failures.push(...sigResult.failures);

  return {
    ok: failures.length === 0,
    failures,
    arch: archResult.parsed ?? null,
    overlayDir: overlayResult.resolvedDir,
    signatureNote: sigResult.note ?? null,
  };
};

export const inspectExtractedAppImage = ({
  appImagePath,
  expectedArch = EXPECTED_ARCH_BY_PLATFORM.linux,
  spawnSyncImpl = spawnSync,
} = {}) => {
  if (!appImagePath || !fs.existsSync(appImagePath)) {
    return { ok: false, failures: [`Linux AppImage not found: ${appImagePath}`] };
  }
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-appimage-extract-"));
  try {
    const extract = runCheckedTool(appImagePath, ["--appimage-extract"], {
      spawnSyncImpl,
      cwd: extractDir,
      env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: "1" },
      timeoutMs: 60_000,
    });
    if (!extract.ok) {
      return {
        ok: false,
        failures: [
          `AppImage --appimage-extract failed for ${appImagePath}: ${extract.error || extract.stderr.trim() || `exit ${extract.status}`}`,
        ],
      };
    }
    const squashRoot = path.join(extractDir, "squashfs-root");
    if (!fs.existsSync(squashRoot)) {
      return { ok: false, failures: [`AppImage extraction did not produce squashfs-root in ${extractDir}`] };
    }
    const usrBin = path.join(squashRoot, "usr", "bin");
    const appBinary =
      findMatchingFile(usrBin, (name) => name === "koma-studio-v2") ??
      findMatchingFile(usrBin, (name) => /^koma/i.test(name));
    if (!appBinary) {
      return { ok: false, failures: [`extracted AppImage missing app binary under ${usrBin}`] };
    }
    const embeddedResourceRoots = [
      path.join(squashRoot, "usr", "lib", "KOMA Studio", "resources"),
      path.join(squashRoot, "usr", "lib", "KOMA Studio"),
      path.join(squashRoot, "usr", "lib", "koma-studio-v2", "resources"),
      path.join(squashRoot, "usr", "lib", "koma-studio-v2"),
      path.join(squashRoot, "usr", "share", "koma-studio-v2", "resources"),
      path.join(squashRoot, "resources"),
    ];
    const librarySearchDirs = [
      path.join(squashRoot, "usr", "lib"),
      path.join(squashRoot, "usr", "lib", "x86_64-linux-gnu"),
    ];
    return verifyDistributedPackage({
      platform: "linux",
      binaryPath: appBinary,
      resourceRoots: embeddedResourceRoots,
      librarySearchDirs,
      installerPath: appImagePath,
      expectedArch,
      spawnSyncImpl,
    });
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
};

export const resolveWindowsKnownFolders = ({ baseEnv = process.env, spawnSyncImpl = spawnSync } = {}) => {
  const fromEnv = {
    roaming: baseEnv.APPDATA ? path.resolve(baseEnv.APPDATA) : null,
    local: baseEnv.LOCALAPPDATA ? path.resolve(baseEnv.LOCALAPPDATA) : null,
  };
  const script =
    "$roaming = [Environment]::GetFolderPath('ApplicationData'); " +
    "$local = [Environment]::GetFolderPath('LocalApplicationData'); " +
    "Write-Output ($roaming + [char]10 + $local)";
  const res = runCheckedTool("pwsh", ["-NoProfile", "-Command", script], {
    spawnSyncImpl,
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    throw new Error(
      `Failed resolving Windows Known Folders: ${res.error || res.stderr.trim() || `exit ${res.status}`}`,
    );
  }
  const [roamingRaw, localRaw] = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const roaming = roamingRaw ? path.resolve(roamingRaw) : fromEnv.roaming;
  const local = localRaw ? path.resolve(localRaw) : fromEnv.local;
  if (!roaming || !local) {
    throw new Error("Windows Known Folder resolution returned an empty ApplicationData or LocalApplicationData path.");
  }
  return { roaming, local };
};

export const resolveDisposableAppPaths = ({
  profileDir,
  platform = process.platform,
  windowsKnownFolders = null,
}) => {
  const homeDir = path.join(profileDir, "home");
  if (platform === "win32") {
    const appData = windowsKnownFolders?.roaming ?? path.join(profileDir, "roaming");
    const localAppData = windowsKnownFolders?.local ?? path.join(profileDir, "local");
    const tempDir = path.join(profileDir, "tmp");
    const appDataDir = path.join(appData, APP_IDENTIFIER);
    const cacheDir = path.join(localAppData, APP_IDENTIFIER);
    const logDir = path.join(localAppData, APP_IDENTIFIER, "logs");
    const webview2UserDataDir = path.join(profileDir, "webview2");
    return { homeDir, appData, localAppData, tempDir, appDataDir, cacheDir, logDir, webview2UserDataDir };
  }
  if (platform === "darwin") {
    const tempDir = path.join(profileDir, "tmp");
    const appDataDir = path.join(homeDir, "Library", "Application Support", APP_IDENTIFIER);
    const cacheDir = path.join(homeDir, "Library", "Caches", APP_IDENTIFIER);
    const logDir = path.join(homeDir, "Library", "Logs", APP_IDENTIFIER);
    return { homeDir, tempDir, appDataDir, cacheDir, logDir };
  }
  const xdgData = path.join(profileDir, "xdg-data");
  const xdgConfig = path.join(profileDir, "xdg-config");
  const xdgCache = path.join(profileDir, "xdg-cache");
  const xdgState = path.join(profileDir, "xdg-state");
  const tempDir = path.join(profileDir, "tmp");
  const appDataDir = path.join(xdgData, APP_IDENTIFIER);
  const cacheDir = path.join(xdgCache, APP_IDENTIFIER);
  const logDir = path.join(xdgData, APP_IDENTIFIER, "logs");
  return { homeDir, xdgData, xdgConfig, xdgCache, xdgState, tempDir, appDataDir, cacheDir, logDir };
};

export const buildSmokeEnv = ({
  mode,
  profileDir,
  platform = process.platform,
  baseEnv = process.env,
  artifactsUrl = null,
  windowsKnownFolders = null,
  spawnSyncImpl = spawnSync,
} = {}) => {
  const resolvedWindowsKnownFolders =
    platform === "win32" && windowsKnownFolders === true
      ? resolveWindowsKnownFolders({ baseEnv, spawnSyncImpl })
      : windowsKnownFolders;
  const paths = resolveDisposableAppPaths({
    profileDir,
    platform,
    windowsKnownFolders: resolvedWindowsKnownFolders,
  });
  for (const dir of [paths.homeDir, paths.tempDir, paths.appDataDir, paths.cacheDir, paths.logDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    ...baseEnv,
    KOMA_EMBEDDED_MINI_BACKEND: "0",
    RUST_LOG: baseEnv.RUST_LOG || "info",
  };
  if (platform === "win32") {
    fs.mkdirSync(paths.tempDir, { recursive: true });
    fs.mkdirSync(paths.webview2UserDataDir, { recursive: true });
    env.TEMP = paths.tempDir;
    env.TMP = paths.tempDir;
    env.WEBVIEW2_USER_DATA_FOLDER = paths.webview2UserDataDir;
    if (!resolvedWindowsKnownFolders) {
      fs.mkdirSync(paths.appData, { recursive: true });
      fs.mkdirSync(paths.localAppData, { recursive: true });
      env.USERPROFILE = paths.homeDir;
      env.APPDATA = paths.appData;
      env.LOCALAPPDATA = paths.localAppData;
    }
  } else if (platform === "darwin") {
    env.HOME = paths.homeDir;
    env.TMPDIR = paths.tempDir;
  } else {
    fs.mkdirSync(paths.xdgData, { recursive: true });
    fs.mkdirSync(paths.xdgConfig, { recursive: true });
    fs.mkdirSync(paths.xdgCache, { recursive: true });
    fs.mkdirSync(paths.xdgState, { recursive: true });
    env.HOME = paths.homeDir;
    env.XDG_DATA_HOME = paths.xdgData;
    env.XDG_CONFIG_HOME = paths.xdgConfig;
    env.XDG_CACHE_HOME = paths.xdgCache;
    env.XDG_STATE_HOME = paths.xdgState;
    env.TMPDIR = paths.tempDir;
    env.APPIMAGE_EXTRACT_AND_RUN = "1";
  }

  if (mode === "offline") {
    const offlineUrl = artifactsUrl || OFFLINE_ARTIFACTS_URL;
    env.MINI_BACKEND_ARTIFACTS_URL = offlineUrl;
    env.VITE_MINI_BACKEND_ARTIFACTS_URL = offlineUrl;
  } else {
    env.MINI_BACKEND_ACCELERATION_PROFILE = "cpu";
    if (artifactsUrl) {
      env.MINI_BACKEND_ARTIFACTS_URL = artifactsUrl;
      env.VITE_MINI_BACKEND_ARTIFACTS_URL = artifactsUrl;
    } else {
      delete env.MINI_BACKEND_ARTIFACTS_URL;
      delete env.VITE_MINI_BACKEND_ARTIFACTS_URL;
    }
  }
  return { env, paths };
};

export const scanPanicLogs = (logDir) => {
  if (!logDir || !fs.existsSync(logDir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
    if (entry.isFile() && /^panic-.*\.log$/i.test(entry.name)) {
      const fullPath = path.join(logDir, entry.name);
      const excerpt = redactSmokeDiagnostics(fs.readFileSync(fullPath, "utf8").slice(0, 1024));
      found.push({ path: fullPath, excerpt });
    }
  }
  return found;
};

export const extractOptionalFailureEvidence = ({ stdout = "", stderr = "", logDir = null } = {}) => {
  const sources = [stdout, stderr];
  if (logDir && fs.existsSync(logDir)) {
    for (const entry of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.log$/i.test(entry.name) && !/^panic-/i.test(entry.name)) {
        try {
          sources.push(fs.readFileSync(path.join(logDir, entry.name), "utf8").slice(-8192));
        } catch {
          // Ignore transient log rotation read errors; evidence is optional.
        }
      }
    }
  }
  for (const chunk of sources) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (OPTIONAL_OFFLINE_EVIDENCE_PATTERNS.some((re) => re.test(line))) {
        return { observed: true, excerpt: redactSmokeDiagnostics(line.trim().slice(0, 240)) };
      }
    }
  }
  return { observed: false, excerpt: null };
};

export const isPidAlive = ({
  pid,
  killSignalImpl = (targetPid, sig) => process.kill(targetPid, sig),
} = {}) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killSignalImpl(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") return true;
    return false;
  }
};

const parseWindowsProcessRows = (stdout) => {
  const rows = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("PROC|")) continue;
    const parts = trimmed.split("|");
    const pid = Number.parseInt(parts[1], 10);
    const ppid = Number.parseInt(parts[2], 10);
    const command = parts.slice(3).join("|").trim();
    if (Number.isInteger(pid) && Number.isInteger(ppid)) {
      rows.push({ pid, ppid, pgid: null, command });
    }
  }
  return rows;
};

const collectDescendants = (rows, rootPid) => {
  const byParent = new Map();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const visited = new Set([rootPid]);
  const descendants = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of byParent.get(cur) ?? []) {
      if (!visited.has(child.pid)) {
        visited.add(child.pid);
        descendants.push(child);
        queue.push(child.pid);
      }
    }
  }
  return descendants;
};

// Avoid per-poll Roslyn Add-Type compilation and WMI Win32_Process marshaling:
// use Reflection.Emit P/Invoke (PreserveSig + int for Win32 BOOL) and PowerShell 7's
// native Get-Process .Parent graph, checking .Responding once per live tree process.
export const buildWindowsProbeScript = (rootPid) =>
  `$root = Get-Process -Id ${rootPid} -ErrorAction SilentlyContinue; ` +
  "if (-not $root -or $root.HasExited) { Write-Output 'PROBE|DEAD'; exit 1 }; " +
  "$ab = [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly(" +
  "[System.Reflection.AssemblyName]::new('KomaWinProbeDyn'), " +
  "[System.Reflection.Emit.AssemblyBuilderAccess]::Run); " +
  "$mb = $ab.DefineDynamicModule('M'); " +
  "$tb = $mb.DefineType('U32', 'Public,Abstract,Sealed'); " +
  "$ma = [System.Reflection.MethodAttributes]'Public,Static,PinvokeImpl'; " +
  "$cc = [System.Runtime.InteropServices.CallingConvention]::Winapi; " +
  "$cs = [System.Runtime.InteropServices.CharSet]::Unicode; " +
  "foreach ($fn in @('IsWindowVisible', 'IsIconic')) { " +
  "  $m = $tb.DefinePInvokeMethod($fn, 'user32.dll', $ma, 'Standard', [int], @([IntPtr]), $cc, $cs); " +
  "  $m.SetImplementationFlags($m.GetMethodImplementationFlags() -bor [System.Reflection.MethodImplAttributes]::PreserveSig) " +
  "}; " +
  "$u32 = $tb.CreateType(); " +
  "$all = @(Get-Process -ErrorAction SilentlyContinue); " +
  "$byParent = @{}; $byId = @{}; $parentOf = @{}; " +
  "foreach ($p in $all) { " +
  "  $id = [int]$p.Id; $byId[$id] = $p; " +
  "  $ppid = 0; try { if ($p.Parent) { $ppid = [int]$p.Parent.Id } } catch {}; " +
  "  $parentOf[$id] = $ppid; " +
  "  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = [System.Collections.Generic.List[int]]::new() }; " +
  "  [void]$byParent[$ppid].Add($id) " +
  "}; " +
  `$wanted = [System.Collections.Generic.HashSet[int]]::new(); [void]$wanted.Add(${rootPid}); ` +
  `$ordered = [System.Collections.Generic.List[int]]::new(); [void]$ordered.Add(${rootPid}); ` +
  `$queue = [System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue(${rootPid}); ` +
  "while ($queue.Count -gt 0) { " +
  "  $cur = $queue.Dequeue(); " +
  "  if ($byParent.ContainsKey($cur)) { " +
  "    foreach ($cid in $byParent[$cur]) { " +
  "      if ($wanted.Add($cid)) { [void]$ordered.Add($cid); $queue.Enqueue($cid) } " +
  "    } " +
  "  } " +
  "}; " +
  "$vis = 0; " +
  "foreach ($id in $ordered) { " +
  "  $p = $byId[$id]; " +
  "  if (-not $p) { " +
  `    if ($id -eq ${rootPid}) { Write-Output 'PROBE|DEAD'; exit 1 }; ` +
  "    continue " +
  "  }; " +
  "  $name = ($p.ProcessName -replace '[\\r\\n|]+', ' '); " +
  "  '{0}|{1}|{2}|{3}' -f 'PROC', $id, $parentOf[$id], $name; " +
  "  if ($p.HasExited) { " +
  `    if ($id -eq ${rootPid}) { Write-Output 'PROBE|DEAD'; exit 1 }; ` +
  "    continue " +
  "  }; " +
  "  if (-not $p.Responding) { Write-Output ('PROBE|HUNG:' + $p.Id); exit 2 }; " +
  "  if ($p.MainWindowTitle -match 'Not Responding') { Write-Output ('PROBE|FROZEN:' + $p.Id); exit 2 }; " +
  "  $h = $p.MainWindowHandle; " +
  "  if ($h -ne [IntPtr]::Zero -and ($u32::IsWindowVisible($h) -ne 0) -and ($u32::IsIconic($h) -eq 0)) { $vis++ } " +
  "}; " +
  "Write-Output ('PROBE|ALIVE:' + $vis)";

const listWindowsProcessTree = async ({ rootPid, spawnImpl }) => {
  const script =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CommandLine | ForEach-Object { " +
    "'{0}|{1}|{2}|{3}' -f 'PROC', $_.ProcessId, $_.ParentProcessId, ($_.CommandLine -replace '[\\r\\n|]+', ' ') }";
  const res = await runSpawnedTool("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
    spawnImpl,
    timeoutMs: WINDOWS_PROCESS_TREE_TIMEOUT_MS,
  });
  if (!res.ok) {
    throw new Error(
      `Failed listing Windows process tree for PID ${rootPid}: ${res.error || res.stderr.trim() || `exit ${res.status}`}`,
    );
  }
  return collectDescendants(parseWindowsProcessRows(res.stdout), rootPid);
};

export const listDescendantProcesses = async ({
  rootPid,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  spawnImpl = spawn,
} = {}) => {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  if (platform === "win32") {
    return listWindowsProcessTree({ rootPid, spawnImpl });
  }

  const res = runCheckedTool("ps", ["-eo", "pid=,ppid=,pgid=,args="], {
    spawnSyncImpl,
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    throw new Error(
      `Failed listing POSIX process tree for PID ${rootPid}: ${res.error || res.stderr.trim() || `exit ${res.status}`}`,
    );
  }
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/);
    if (!match) continue;
    rows.push({
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      pgid: Number.parseInt(match[3], 10),
      command: match[4].trim(),
    });
  }
  const byParent = new Map();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const visited = new Set([rootPid]);
  const descendants = [];
  const queue = [rootPid];
  for (const row of rows) {
    if (row.pgid === rootPid && !visited.has(row.pid)) {
      visited.add(row.pid);
      descendants.push(row);
      queue.push(row.pid);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of byParent.get(cur) ?? []) {
      if (!visited.has(child.pid)) {
        visited.add(child.pid);
        descendants.push(child);
        queue.push(child.pid);
      }
    }
  }
  return descendants;
};

const interpretWindowsProbe = (res) => {
  const probeLine =
    res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .findLast((line) => line.startsWith("PROBE|")) ?? "";
  const verdict = probeLine.slice("PROBE|".length);
  const rows = parseWindowsProcessRows(res.stdout);
  if (res.ok && verdict.startsWith("ALIVE:")) {
    const visibleCount = Number.parseInt(verdict.slice("ALIVE:".length), 10) || 0;
    return {
      responsive: true,
      hasWindow: visibleCount > 0,
      probeError: false,
      detail: verdict,
      rows,
    };
  }
  return {
    responsive: false,
    hasWindow: false,
    probeError:
      Boolean(res.error) ||
      (!verdict.startsWith("DEAD") && !verdict.startsWith("HUNG") && !verdict.startsWith("FROZEN")),
    reason: verdict || res.error || res.stderr.trim() || `process probe exit ${res.status}`,
    rows,
  };
};

export const defaultCheckWindowResponsive = async ({
  pid,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  spawnImpl = spawn,
  listDescendantProcessesImpl = listDescendantProcesses,
} = {}) => {
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { responsive: false, hasWindow: false, probeError: true, reason: `invalid pid ${pid}` };
  }

  if (platform === "win32") {
    const res = await runSpawnedTool(
      "pwsh",
      ["-NoProfile", "-NonInteractive", "-Command", buildWindowsProbeScript(pid)],
      {
        spawnImpl,
        timeoutMs: WINDOWS_PROBE_TIMEOUT_MS,
      },
    );
    const probe = interpretWindowsProbe(res);
    return {
      responsive: probe.responsive,
      hasWindow: probe.hasWindow,
      probeError: probe.probeError,
      ...(probe.detail ? { detail: probe.detail } : {}),
      ...(probe.reason ? { reason: probe.reason } : {}),
      descendants: collectDescendants(probe.rows, pid),
    };
  }

  let descendants = [];
  try {
    descendants = await listDescendantProcessesImpl({ rootPid: pid, platform, spawnSyncImpl, spawnImpl });
  } catch (error) {
    return {
      responsive: false,
      hasWindow: false,
      probeError: true,
      reason: `process tree enumeration failed during window probe: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const candidatePids = [pid, ...descendants.map((d) => d.pid).filter((p) => Number.isInteger(p) && p > 0 && p !== pid)];

  const psRes = runCheckedTool("ps", ["-o", "stat=", "-p", String(pid)], {
    spawnSyncImpl,
    timeoutMs: 5_000,
  });
  const stat = psRes.stdout.trim();
  if (!psRes.ok || !stat) {
    return {
      responsive: false,
      hasWindow: false,
      probeError: Boolean(psRes.error),
      reason: `process ${pid} not running (${psRes.error || psRes.stderr.trim() || "ps empty"})`,
    };
  }
  if (stat.startsWith("Z") || stat.startsWith("T")) {
    return { responsive: false, hasWindow: false, probeError: false, reason: `process ${pid} unhealthy state=${stat}` };
  }

  if (platform === "darwin") {
    const pidListExpr = `{${candidatePids.join(", ")}}`;
    const osaScript = [
      'tell application "System Events"',
      `  set targetPids to ${pidListExpr}`,
      "  set visibleCount to 0",
      "  repeat with targetPid in targetPids",
      "    set matchingProcs to (every process whose unix id is (targetPid as integer))",
      "    repeat with procRef in matchingProcs",
      "      if visible of procRef is true then",
      "        repeat with winRef in (windows of procRef)",
      "          set isMin to false",
      "          try",
      '            set isMin to (value of attribute "AXMinimized" of winRef) as boolean',
      "          end try",
      "          set winTitle to \"\"",
      "          try",
      "            set winTitle to (name of winRef) as text",
      "          end try",
      '          if winTitle contains "Not Responding" then return "FROZEN"',
      "          if isMin is false then set visibleCount to visibleCount + 1",
      "        end repeat",
      "      end if",
      "    end repeat",
      "  end repeat",
      '  return "VISIBLE:" & (visibleCount as text)',
      "end tell",
    ].join("\n");
    const osa = runCheckedTool("osascript", ["-e", osaScript], { spawnSyncImpl, timeoutMs: 5_000 });
    if (!osa.ok) {
      return {
        responsive: false,
        hasWindow: false,
        probeError: true,
        reason: `macOS window probe (osascript) failed: ${osa.error || osa.stderr.trim() || `exit ${osa.status}`}`,
      };
    }
    const trimmed = osa.stdout.trim();
    if (trimmed === "FROZEN") {
      return {
        responsive: false,
        hasWindow: false,
        probeError: false,
        reason: "macOS window reported Not Responding (frozen)",
      };
    }
    if (!trimmed.startsWith("VISIBLE:")) {
      return {
        responsive: false,
        hasWindow: false,
        probeError: true,
        reason: `macOS window probe returned unexpected output: "${trimmed}"`,
      };
    }
    const count = Number.parseInt(trimmed.slice("VISIBLE:".length), 10);
    if (!Number.isFinite(count)) {
      return {
        responsive: false,
        hasWindow: false,
        probeError: true,
        reason: `macOS window probe returned non-numeric window count: "${trimmed}"`,
      };
    }
    return {
      responsive: true,
      hasWindow: count > 0,
      probeError: false,
      detail: `stat=${stat}, visible-windows=${count}`,
    };
  }

  // Linux X11: search visible mapped windows across ALL PIDs in app tree
  // (supports APPIMAGE_EXTRACT_AND_RUN child GUI). UI hang/freeze detection is not
  // verifiable under Xvfb and is explicitly recorded in the probe result & report.
  const visibleWindows = [];
  for (const targetPid of candidatePids) {
    const xdo = runCheckedTool("xdotool", ["search", "--onlyvisible", "--pid", String(targetPid)], {
      spawnSyncImpl,
      timeoutMs: 5_000,
    });
    if (xdo.error || (xdo.status !== 0 && xdo.status !== 1) || /can't open display|error/i.test(xdo.stderr)) {
      return {
        responsive: false,
        hasWindow: false,
        probeError: true,
        uiHangDetectionSupported: false,
        uiHangDetectionNote: LINUX_XVFB_UI_HANG_NOTE,
        reason: `Linux window probe (xdotool) failed: ${xdo.error || xdo.stderr.trim() || `exit ${xdo.status}`}`,
      };
    }
    const ids = xdo.ok ? xdo.stdout.trim().split(/\s+/).filter(Boolean) : [];
    for (const winId of ids) {
      visibleWindows.push({ winId, ownerPid: targetPid });
    }
  }

  let visibleCount = 0;
  for (const { ownerPid } of visibleWindows) {
    if (ownerPid !== pid) {
      const ownerPs = runCheckedTool("ps", ["-o", "stat=", "-p", String(ownerPid)], {
        spawnSyncImpl,
        timeoutMs: 5_000,
      });
      const ownerStat = ownerPs.stdout.trim();
      if (!ownerPs.ok || !ownerStat || ownerStat.startsWith("Z") || ownerStat.startsWith("T")) {
        return {
          responsive: false,
          hasWindow: false,
          probeError: false,
          uiHangDetectionSupported: false,
          uiHangDetectionNote: LINUX_XVFB_UI_HANG_NOTE,
          reason: `window owner PID ${ownerPid} unhealthy (state=${ownerStat || "dead"})`,
        };
      }
    }
    visibleCount += 1;
  }

  return {
    responsive: true,
    hasWindow: visibleCount > 0,
    probeError: false,
    uiHangDetectionSupported: false,
    uiHangDetectionNote: LINUX_XVFB_UI_HANG_NOTE,
    detail: `stat=${stat}, visible-x11-windows=${visibleCount}, treePids=${candidatePids.length} (${LINUX_XVFB_UI_HANG_NOTE})`,
  };
};

const waitForChildExit = (child, timeoutMs) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ exited: true, code: child.exitCode, signal: child.signalCode });
      return;
    }
    let settled = false;
    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exited: true, code, signal });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("exit", onExit);
      resolve({ exited: false, code: child.exitCode, signal: child.signalCode });
    }, timeoutMs);
    child.once("exit", onExit);
  });

export const isCleanGracefulExit = ({
  code,
  signal,
  platform = process.platform,
  harnessSignaled = true,
  expectedSignal = "SIGTERM",
} = {}) => {
  if (signal != null) {
    // On Windows, Node child.kill() invokes TerminateProcess (hard forced kill), never a graceful signal.
    if (platform === "win32") return false;
    return harnessSignaled && signal === expectedSignal;
  }
  return code === 0;
};

const collectSurvivingDescendants = async ({
  rootPid,
  trackedPids,
  platform,
  listDescendantProcessesImpl,
  isPidAliveImpl,
  spawnSyncImpl,
  spawnImpl,
  killSignalImpl,
  enumerationErrors = [],
}) => {
  const survivors = new Set();
  try {
    for (const proc of await listDescendantProcessesImpl({ rootPid, platform, spawnSyncImpl, spawnImpl })) {
      if (proc.pid !== rootPid) survivors.add(proc.pid);
    }
  } catch (error) {
    enumerationErrors.push(error instanceof Error ? error.message : String(error));
  }
  for (const pid of trackedPids) {
    if (pid !== rootPid && isPidAliveImpl({ pid, killSignalImpl })) {
      survivors.add(pid);
    }
  }
  return [...survivors];
};

const waitForTreeExit = async ({
  child,
  rootPid,
  trackedPids,
  timeoutMs,
  platform,
  listDescendantProcessesImpl,
  isPidAliveImpl,
  spawnSyncImpl,
  spawnImpl,
  killSignalImpl,
  enumerationErrors = [],
  sleepImpl = sleep,
  nowImpl = () => Date.now(),
}) => {
  const deadline = nowImpl() + timeoutMs;
  const childWait = await waitForChildExit(child, timeoutMs);
  const collect = () =>
    collectSurvivingDescendants({
      rootPid,
      trackedPids,
      platform,
      listDescendantProcessesImpl,
      isPidAliveImpl,
      spawnSyncImpl,
      spawnImpl,
      killSignalImpl,
      enumerationErrors,
    });
  if (!childWait.exited) {
    return {
      exited: false,
      code: childWait.code,
      signal: childWait.signal,
      survivingDescendants: await collect(),
    };
  }
  let survivors = await collect();
  while (survivors.length > 0 && nowImpl() < deadline) {
    await sleepImpl(Math.min(100, Math.max(10, deadline - nowImpl())));
    survivors = await collect();
  }
  return {
    exited: survivors.length === 0,
    code: childWait.code,
    signal: childWait.signal,
    survivingDescendants: survivors,
  };
};

export const stopDesktopProcessTree = async (
  child,
  {
    platform = process.platform,
    gracefulShutdownMs = DEFAULT_GRACEFUL_SHUTDOWN_MS,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    extraTrackedPids = [],
    spawnSyncImpl = spawnSync,
    spawnImpl = spawn,
    killSignalImpl = (targetPid, sig) => process.kill(targetPid, sig),
    listDescendantProcessesImpl = listDescendantProcesses,
    isPidAliveImpl = isPidAlive,
    sleepImpl = sleep,
    nowImpl = () => Date.now(),
  } = {},
) => {
  if (!child || !child.pid) {
    return {
      clean: true,
      forced: false,
      survivingDescendants: [],
      code: child?.exitCode ?? null,
      signal: child?.signalCode ?? null,
    };
  }

  const pid = child.pid;
  const enumerationErrors = [];
  const trackedPids = new Set(extraTrackedPids.filter((p) => Number.isInteger(p) && p > 0 && p !== pid));
  // Never let descendant enumeration errors block shutting down the main process & tracked PIDs!
  try {
    for (const desc of await listDescendantProcessesImpl({ rootPid: pid, platform, spawnSyncImpl, spawnImpl })) {
      if (desc.pid !== pid) trackedPids.add(desc.pid);
    }
  } catch (error) {
    enumerationErrors.push(error instanceof Error ? error.message : String(error));
  }

  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) {
    const survivors = await collectSurvivingDescendants({
      rootPid: pid,
      trackedPids,
      platform,
      listDescendantProcessesImpl,
      isPidAliveImpl,
      spawnSyncImpl,
      spawnImpl,
      killSignalImpl,
      enumerationErrors,
    });
    if (survivors.length === 0) {
      if (enumerationErrors.length > 0) {
        const uniqueEnumErrors = [...new Set(enumerationErrors)];
        throw new Error(
          `Process tree enumeration failed during shutdown for PID ${pid}: ${uniqueEnumErrors.join("; ")}`,
        );
      }
      const exitClean = isCleanGracefulExit({
        code: child.exitCode,
        signal: child.signalCode,
        platform,
        harnessSignaled: false,
      });
      return {
        clean: exitClean,
        forced: false,
        survivingDescendants: [],
        code: child.exitCode,
        signal: child.signalCode,
        ...(exitClean
          ? {}
          : {
              uncleanReason: `process exited unexpectedly before shutdown (code=${child.exitCode}, signal=${child.signalCode})`,
            }),
      };
    }
  }

  const errors = [];
  let winGracefulTaskkillFailed = false;
  let winGracefulFailureDetail = null;

  // Phase 1: Graceful termination of process group / tree
  if (platform === "win32") {
    // `taskkill /T` without `/F` fails with exit 128 on headless children (msedgewebview2.exe,
    // python.exe) and then refuses WM_CLOSE for the GUI root. Send WM_CLOSE to the root only;
    // waitForTreeExit still requires every descendant to exit, and `/T /F` stays in the forced phase.
    const soft = runCheckedTool("taskkill", ["/PID", String(pid)], {
      spawnSyncImpl,
      timeoutMs: 10_000,
    });
    if (!soft.ok && child.exitCode === null && child.signalCode === null) {
      winGracefulTaskkillFailed = true;
      winGracefulFailureDetail = soft.error || soft.stderr.trim() || `exit ${soft.status}`;
      errors.push(`Windows graceful taskkill (WM_CLOSE) failed: ${winGracefulFailureDetail}`);
    }
  } else {
    try {
      killSignalImpl(-pid, "SIGTERM");
    } catch (groupErr) {
      try {
        killSignalImpl(pid, "SIGTERM");
      } catch (pidErr) {
        if (pidErr?.code !== "ESRCH" && groupErr?.code !== "ESRCH") {
          errors.push(`SIGTERM failed: ${pidErr instanceof Error ? pidErr.message : String(pidErr)}`);
        }
      }
    }
    for (const descPid of trackedPids) {
      try {
        killSignalImpl(descPid, "SIGTERM");
      } catch (err) {
        if (err?.code !== "ESRCH") {
          errors.push(`SIGTERM descendant ${descPid} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  let graceful = {
    exited: false,
    code: child.exitCode,
    signal: child.signalCode,
    survivingDescendants: [],
  };
  if (!winGracefulTaskkillFailed) {
    graceful = await waitForTreeExit({
      child,
      rootPid: pid,
      trackedPids,
      timeoutMs: gracefulShutdownMs,
      platform,
      listDescendantProcessesImpl,
      isPidAliveImpl,
      spawnSyncImpl,
      spawnImpl,
      killSignalImpl,
      enumerationErrors,
      sleepImpl,
      nowImpl,
    });
    if (graceful.exited && graceful.survivingDescendants.length === 0) {
      if (enumerationErrors.length > 0) {
        const uniqueEnumErrors = [...new Set(enumerationErrors)];
        throw new Error(
          `Process tree enumeration failed during shutdown (main process ${pid} terminated): ${uniqueEnumErrors.join("; ")}`,
        );
      }
      const exitClean = isCleanGracefulExit({
        code: graceful.code,
        signal: graceful.signal,
        platform,
        harnessSignaled: true,
        expectedSignal: platform === "win32" ? null : "SIGTERM",
      });
      const winForcedSignal = platform === "win32" && graceful.signal != null;
      return {
        clean: exitClean,
        forced: winForcedSignal,
        survivingDescendants: [],
        code: graceful.code,
        signal: graceful.signal,
        ...(exitClean
          ? {}
          : {
              uncleanReason: winForcedSignal
                ? `Windows process terminated via forced signal=${graceful.signal} (TerminateProcess is not a clean WM_CLOSE exit)`
                : `unexpected exit during graceful shutdown (code=${graceful.code}, signal=${graceful.signal})`,
            }),
      };
    }
  }

  // Phase 2: Forced escalation — never classified as clean!
  const targetsToKill = new Set([...trackedPids, ...graceful.survivingDescendants]);
  if (platform === "win32") {
    const hard = runCheckedTool("taskkill", ["/PID", String(pid), "/T", "/F"], {
      spawnSyncImpl,
      timeoutMs: 10_000,
    });
    if (!hard.ok && child.exitCode === null) {
      errors.push(`taskkill /F failed: ${hard.error || hard.stderr.trim() || `exit ${hard.status}`}`);
      try {
        child.kill("SIGKILL");
      } catch (error) {
        errors.push(`SIGKILL fallback failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const descPid of targetsToKill) {
      runCheckedTool("taskkill", ["/PID", String(descPid), "/T", "/F"], {
        spawnSyncImpl,
        timeoutMs: 10_000,
      });
    }
  } else {
    try {
      killSignalImpl(-pid, "SIGKILL");
    } catch (groupErr) {
      try {
        killSignalImpl(pid, "SIGKILL");
      } catch (pidErr) {
        if (pidErr?.code !== "ESRCH" && groupErr?.code !== "ESRCH") {
          errors.push(`SIGKILL failed: ${pidErr instanceof Error ? pidErr.message : String(pidErr)}`);
        }
      }
    }
    for (const descPid of targetsToKill) {
      try {
        killSignalImpl(descPid, "SIGKILL");
      } catch (err) {
        if (err?.code !== "ESRCH") {
          errors.push(`SIGKILL descendant ${descPid} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  const forced = await waitForTreeExit({
    child,
    rootPid: pid,
    trackedPids: targetsToKill,
    timeoutMs: killTimeoutMs,
    platform,
    listDescendantProcessesImpl,
    isPidAliveImpl,
    spawnSyncImpl,
    spawnImpl,
    killSignalImpl,
    enumerationErrors,
    sleepImpl,
    nowImpl,
  });
  if (!forced.exited || forced.survivingDescendants.length > 0) {
    const detail =
      forced.survivingDescendants.length > 0
        ? `surviving descendants=[${forced.survivingDescendants.join(", ")}]`
        : `main process ${pid} still alive`;
    const allErrors = [...new Set([...errors, ...enumerationErrors])];
    throw new Error(
      `Desktop process tree rooted at ${pid} survived graceful (${gracefulShutdownMs}ms) and forced (${killTimeoutMs}ms) shutdown (${detail})` +
        (allErrors.length > 0 ? `: ${allErrors.join("; ")}` : ""),
    );
  }
  if (enumerationErrors.length > 0) {
    const uniqueEnumErrors = [...new Set(enumerationErrors)];
    throw new Error(
      `Process tree enumeration failed during forced shutdown (main process ${pid} terminated): ${uniqueEnumErrors.join("; ")}`,
    );
  }
  return {
    clean: false,
    forced: true,
    survivingDescendants: [],
    code: forced.code,
    signal: forced.signal,
    uncleanReason: winGracefulTaskkillFailed
      ? `Windows graceful taskkill (WM_CLOSE) failed (${winGracefulFailureDetail}); required forced termination (code=${forced.code}, signal=${forced.signal})`
      : `required forced shutdown (code=${forced.code}, signal=${forced.signal})`,
  };
};

const cleanWindowsKnownFolderState = ({ paths, platform, useWindowsKnownFolders }) => {
  if (platform !== "win32" || !useWindowsKnownFolders || !paths) return;
  for (const dir of [paths.appDataDir, paths.cacheDir]) {
    if (dir && path.basename(dir) === APP_IDENTIFIER) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
};

const tailTextFile = (filePath, maxChars) => {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return text.length <= maxChars ? text : text.slice(text.length - maxChars);
  } catch {
    return null;
  }
};

const collectRecentLogTails = (dir) => {
  if (!dir || !fs.existsSync(dir)) return [];
  const tails = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.log$/i.test(entry.name) || /^panic-/i.test(entry.name)) continue;
    const excerpt = tailTextFile(path.join(dir, entry.name), 1024);
    if (excerpt) tails.push({ path: path.join(dir, entry.name), excerpt: redactSmokeDiagnostics(excerpt) });
  }
  return tails;
};

const toolOutputText = (result) => result.stdout || result.stderr || result.error || "";

const dbusSessionTransportPrefix = (address) => {
  if (!address) return "<unset>";
  if (address.startsWith("unix:abstract=")) return "unix:abstract=...";
  if (address.startsWith("unix:path=")) return "unix:path=...";
  if (address.startsWith("unix:")) return "unix:...";
  return "<set>";
};

const captureLinuxSessionEnv = () => {
  const pick = (name) => {
    const value = process.env[name];
    if (!value) return "<unset>";
    return redactSmokeDiagnostics(value).slice(0, 256);
  };
  return {
    DISPLAY: pick("DISPLAY"),
    GDK_BACKEND: pick("GDK_BACKEND"),
    NO_AT_BRIDGE: pick("NO_AT_BRIDGE"),
    GTK_USE_PORTAL: pick("GTK_USE_PORTAL"),
    XDG_CURRENT_DESKTOP: pick("XDG_CURRENT_DESKTOP"),
    DBUS_SESSION_BUS_ADDRESS: redactSmokeDiagnostics(dbusSessionTransportPrefix(process.env.DBUS_SESSION_BUS_ADDRESS)),
  };
};

const limitDiagnosticPids = (pids) => {
  const limited = [];
  const seen = new Set();
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    limited.push(pid);
    if (limited.length >= MAX_LINUX_THREAD_STATE_PIDS) break;
  }
  return limited;
};

const captureLinuxThreadStates = ({ pids, spawnSyncImpl }) => {
  const limited = limitDiagnosticPids(pids);
  if (limited.length === 0) return null;
  const ps = runCheckedTool(
    "ps",
    ["-L", "-o", "pid,tid,stat,wchan:32,comm", "-p", limited.join(",")],
    { spawnSyncImpl, timeoutMs: 5_000 },
  );
  const raw = [ps.stdout, ps.stderr, ps.error].filter((part) => part).join("\n");
  return redactSmokeDiagnostics(raw.slice(0, MAX_DIAGNOSTIC_CHARS));
};

const collectLogDirEntries = (dir) => {
  if (!dir || !fs.existsSync(dir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    let bytes = 0;
    try {
      bytes = fs.statSync(path.join(dir, entry.name)).size;
    } catch {
      continue;
    }
    rows.push({ name: redactSmokeDiagnostics(entry.name), bytes });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
};

const parseXdotoolWindowIds = (stdout) => {
  const ids = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const id = line.trim();
    if (!/^[0-9]+$/.test(id)) continue;
    ids.push(id);
    if (ids.length >= MAX_LINUX_WINDOW_DETAILS) break;
  }
  return ids;
};

const captureDisplayTree = ({ platform, spawnSyncImpl }) => {
  if (platform !== "linux" || !process.env.DISPLAY) return null;
  const xwininfo = runCheckedTool("xwininfo", ["-root", "-tree"], { spawnSyncImpl, timeoutMs: 5_000 });
  const xdotool = runCheckedTool("xdotool", ["search", "--name", "."], { spawnSyncImpl, timeoutMs: 5_000 });
  const windowDetails = (xdotool.ok ? parseXdotoolWindowIds(xdotool.stdout) : []).map((id) => {
    const detail = runCheckedTool("xwininfo", ["-id", id], { spawnSyncImpl, timeoutMs: 5_000 });
    return {
      id,
      text: redactSmokeDiagnostics(toolOutputText(detail).slice(-2048)),
    };
  });
  const openboxLogPath = process.env.KOMA_SMOKE_OPENBOX_LOG;
  const openboxTail = openboxLogPath ? tailTextFile(openboxLogPath, 2048) : null;
  return {
    xwininfo: redactSmokeDiagnostics(toolOutputText(xwininfo).slice(-2048)),
    xdotool: redactSmokeDiagnostics(toolOutputText(xdotool).slice(-2048)),
    windowDetails,
    openboxLogTail: openboxTail === null ? null : redactSmokeDiagnostics(openboxTail),
  };
};

const isOpenRealPipe = (stream) =>
  Boolean(stream) &&
  (typeof stream.pipe === "function" || typeof stream.read === "function") &&
  stream.closed !== true &&
  stream.destroyed !== true &&
  stream.readableEnded !== true;

const drainChildDiagnosticPipes = (child, timeoutMs) =>
  new Promise((resolve) => {
    const exited = child.exitCode !== null || child.signalCode !== null;
    const openPipes = exited ? [child.stdout, child.stderr].filter(isOpenRealPipe) : [];
    if (openPipes.length === 0) {
      resolve();
      return;
    }
    let pending = openPipes.length;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const stream of openPipes) stream.removeListener("close", onClose);
      resolve();
    };
    const onClose = () => {
      pending -= 1;
      if (pending <= 0) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const stream of openPipes) stream.once("close", onClose);
  });

export const collectSmokeFailureDiagnostics = async ({
  child,
  diag = {},
  getDiagnostics = null,
  paths = null,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  spawnImpl = spawn,
  listDescendantProcessesImpl = listDescendantProcesses,
  isPidAliveImpl = isPidAlive,
} = {}) => {
  const exitDrain = child ? await waitForChildExit(child, CHILD_EXIT_DRAIN_MS) : null;
  if (child) await drainChildDiagnosticPipes(child, CHILD_EXIT_DRAIN_MS);
  const drainedDiag = typeof getDiagnostics === "function" ? getDiagnostics() : diag;
  let processTree = [];
  let processTreeError = null;
  if (child?.pid) {
    try {
      processTree = await listDescendantProcessesImpl({
        rootPid: child.pid,
        platform,
        spawnSyncImpl,
        spawnImpl,
      });
    } catch (error) {
      processTreeError = error instanceof Error ? error.message : String(error);
    }
  }
  const logDirs = [...new Set([paths?.logDir, paths?.appDataDir ? path.join(paths.appDataDir, "logs") : null].filter(Boolean))];
  const diagnostics = {
    exitCode: exitDrain?.code ?? child?.exitCode ?? null,
    signalCode: exitDrain?.signal ?? child?.signalCode ?? null,
    spawnError: drainedDiag.spawnError
      ? redactSmokeDiagnostics(drainedDiag.spawnError instanceof Error ? drainedDiag.spawnError.message : String(drainedDiag.spawnError))
      : null,
    stdout: redactSmokeDiagnostics(drainedDiag.stdout ?? ""),
    stderr: redactSmokeDiagnostics(drainedDiag.stderr ?? ""),
    panicLogs: logDirs.flatMap((dir) => scanPanicLogs(dir)),
    logTails: logDirs.flatMap((dir) => collectRecentLogTails(dir)),
    processTree: processTree.map((proc) => ({
      pid: proc.pid,
      ppid: proc.ppid,
      command: redactSmokeDiagnostics(proc.command ?? ""),
    })),
    processTreeError: processTreeError ? redactSmokeDiagnostics(processTreeError) : null,
    display: captureDisplayTree({ platform, spawnSyncImpl }),
  };
  if (platform === "linux") {
    const childStillAlive =
      Number.isInteger(child?.pid) &&
      child.exitCode == null &&
      child.signalCode == null &&
      exitDrain?.code == null &&
      exitDrain?.signal == null &&
      isPidAliveImpl({ pid: child.pid });
    diagnostics.threadStates = childStillAlive
      ? captureLinuxThreadStates({
          pids: [child.pid, ...processTree.map((proc) => proc.pid)],
          spawnSyncImpl,
        })
      : null;
    diagnostics.sessionEnv = captureLinuxSessionEnv();
    diagnostics.logDirEntries = logDirs.flatMap((dir) => collectLogDirEntries(dir));
  }
  return diagnostics;
};

const formatSmokeDiagnostics = (diagnostics) => {
  if (!diagnostics) return "";
  const parts = [
    `exitCode=${diagnostics.exitCode ?? "null"}`,
    `signal=${diagnostics.signalCode ?? "none"}`,
  ];
  if (diagnostics.spawnError) parts.push(`spawnError=${diagnostics.spawnError}`);
  if (diagnostics.stderr) parts.push(`stderr=${diagnostics.stderr.trim()}`);
  if (diagnostics.stdout) parts.push(`stdout=${diagnostics.stdout.trim()}`);
  if (diagnostics.panicLogs?.length) {
    parts.push(`panic=${diagnostics.panicLogs[0].path}: ${diagnostics.panicLogs[0].excerpt}`);
  }
  if (diagnostics.processTreeError) parts.push(`processTreeError=${diagnostics.processTreeError}`);
  if (diagnostics.processTree?.length) {
    parts.push(
      `pids=${diagnostics.processTree.map((proc) => `${proc.pid}:${proc.command}`).join(" | ")}`,
    );
  }
  if (diagnostics.display?.xwininfo) parts.push(`xwininfo=${diagnostics.display.xwininfo.trim()}`);
  if (diagnostics.display?.xdotool) parts.push(`xdotool=${diagnostics.display.xdotool.trim()}`);
  if (diagnostics.threadStates) parts.push(`threadStates=${diagnostics.threadStates.trim()}`);
  if (diagnostics.sessionEnv) {
    const env = diagnostics.sessionEnv;
    parts.push(
      `sessionEnv=DISPLAY=${env.DISPLAY} GDK_BACKEND=${env.GDK_BACKEND} NO_AT_BRIDGE=${env.NO_AT_BRIDGE} GTK_USE_PORTAL=${env.GTK_USE_PORTAL} XDG_CURRENT_DESKTOP=${env.XDG_CURRENT_DESKTOP} DBUS_SESSION_BUS_ADDRESS=${env.DBUS_SESSION_BUS_ADDRESS}`,
    );
  }
  if (diagnostics.logDirEntries?.length) {
    parts.push(
      `logDirEntries=${diagnostics.logDirEntries.map((entry) => `${entry.name}:${entry.bytes}`).join(",")}`,
    );
  }
  if (diagnostics.display?.windowDetails?.length) {
    parts.push(`windowDetails=${diagnostics.display.windowDetails.map((entry) => entry.id).join(",")}`);
  }
  if (diagnostics.display?.openboxLogTail) parts.push(`openboxLogTail=${diagnostics.display.openboxLogTail.trim()}`);
  return redactSmokeDiagnostics(parts.join(" "));
};

const launchDesktopProcess = ({
  binaryPath,
  args = [],
  env,
  cwd,
  platform = process.platform,
  spawnImpl = spawn,
}) => {
  const child = spawnImpl(binaryPath, args, {
    cwd,
    env,
    detached: platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  let stdout = "";
  let stderr = "";
  let spawnError = null;
  child.stdout?.on("data", (chunk) => {
    stdout = appendDiagnosticTail(stdout, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk) => {
    stderr = appendDiagnosticTail(stderr, chunk.toString("utf8"));
  });
  child.on("error", (err) => {
    spawnError = err;
  });
  return {
    child,
    getDiagnostics: () => ({
      stdout: redactSmokeDiagnostics(stdout),
      stderr: redactSmokeDiagnostics(stderr),
      spawnError,
    }),
  };
};

export const runOfflineSmokeCycles = async ({
  binaryPath,
  args = [],
  platform = process.platform,
  runs = platform === "darwin" ? 4 : 2,
  durationMs = platform === "darwin" ? 60_000 : 20_000,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  minWindowObservations = null,
  gracefulShutdownMs = DEFAULT_GRACEFUL_SHUTDOWN_MS,
  killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  profileDir = null,
  useWindowsKnownFolders = false,
  artifactsUrl = OFFLINE_ARTIFACTS_URL,
  baseEnv = process.env,
  spawnImpl = spawn,
  spawnSyncImpl = spawnSync,
  listDescendantProcessesImpl = listDescendantProcesses,
  checkWindowResponsive = defaultCheckWindowResponsive,
  stopProcessTreeImpl = stopDesktopProcessTree,
  nowImpl = () => Date.now(),
  sleepImpl = sleep,
} = {}) => {
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`runs must be a positive integer (got ${runs})`);
  }
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new Error(`durationMs must be a non-negative number (got ${durationMs})`);
  }
  const requiredWindowObservations =
    typeof minWindowObservations === "number"
      ? minWindowObservations
      : Math.min(2, Math.max(1, Math.floor(durationMs / Math.max(pollIntervalMs, 1))));

  const ownedProfileDir = !profileDir;
  const activeProfileDir =
    profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-offline-"));
  const results = [];
  const resolvedWindowsKnownFolders =
    platform === "win32" && useWindowsKnownFolders
      ? resolveWindowsKnownFolders({ baseEnv, spawnSyncImpl })
      : null;
  const windowsStatePaths = resolvedWindowsKnownFolders
    ? resolveDisposableAppPaths({
        profileDir: activeProfileDir,
        platform,
        windowsKnownFolders: resolvedWindowsKnownFolders,
      })
    : null;

  try {
    cleanWindowsKnownFolderState({ paths: windowsStatePaths, platform, useWindowsKnownFolders });
    for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
      const { env, paths } = buildSmokeEnv({
        mode: "offline",
        profileDir: activeProfileDir,
        platform,
        baseEnv,
        artifactsUrl,
        windowsKnownFolders: resolvedWindowsKnownFolders,
        spawnSyncImpl,
      });
      const existingPanics = new Set(scanPanicLogs(paths.logDir).map((p) => p.path));

      const launched = launchDesktopProcess({
        binaryPath,
        args,
        env,
        cwd: path.dirname(binaryPath),
        platform,
        spawnImpl,
      });
      const { child, getDiagnostics } = launched;

      let shutdownResult = null;
      let runFailure = null;
      let failureDiagnostics = null;
      let responsivenessChecks = 0;
      let responsiveWindowObservations = 0;
      const startMs = nowImpl();
      if (platform === "win32") {
        await sleepImpl(WINDOWS_PROBE_SETTLE_MS);
      }

      const failWithDiagnostics = async (message) => {
        failureDiagnostics = await collectSmokeFailureDiagnostics({
          child,
          getDiagnostics,
          paths,
          platform,
          spawnSyncImpl,
          spawnImpl,
          listDescendantProcessesImpl,
        });
        throw new Error(`${message} | diagnostics: ${formatSmokeDiagnostics(failureDiagnostics)}`);
      };

      try {
        while (nowImpl() - startMs < durationMs) {
          const diag = getDiagnostics();
          if (diag.spawnError) {
            await failWithDiagnostics(
              `Run ${runIndex}/${runs}: failed to spawn ${binaryPath}: ${diag.spawnError.message}`,
            );
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            await failWithDiagnostics(
              `Run ${runIndex}/${runs}: app exited prematurely after ${nowImpl() - startMs}ms ` +
                `(code=${child.exitCode}, signal=${child.signalCode})`,
            );
          }

          const newPanics = scanPanicLogs(paths.logDir).filter((p) => !existingPanics.has(p.path));
          if (newPanics.length > 0) {
            await failWithDiagnostics(
              `Run ${runIndex}/${runs}: panic log detected (${newPanics[0].path}): ${newPanics[0].excerpt}`,
            );
          }

          const probe = await checkWindowResponsive({
            pid: child.pid,
            platform,
            spawnSyncImpl,
            spawnImpl,
            listDescendantProcessesImpl,
          });
          responsivenessChecks += 1;
          if (!probe || probe.responsive !== true) {
            await failWithDiagnostics(
              `Run ${runIndex}/${runs}: window/process unresponsive or probe failed after ${nowImpl() - startMs}ms: ${probe?.reason ?? "unresponsive"}`,
            );
          }
          if (probe.hasWindow === true) {
            responsiveWindowObservations += 1;
          }

          const remaining = durationMs - (nowImpl() - startMs);
          if (remaining > 0) {
            await sleepImpl(Math.min(pollIntervalMs, remaining));
          }
        }

        if (child.exitCode !== null || child.signalCode !== null) {
          await failWithDiagnostics(
            `Run ${runIndex}/${runs}: app exited before shutdown (code=${child.exitCode}, signal=${child.signalCode})`,
          );
        }
        const finalPanics = scanPanicLogs(paths.logDir).filter((p) => !existingPanics.has(p.path));
        if (finalPanics.length > 0) {
          await failWithDiagnostics(
            `Run ${runIndex}/${runs}: panic log detected (${finalPanics[0].path}): ${finalPanics[0].excerpt}`,
          );
        }
        if (responsiveWindowObservations < requiredWindowObservations) {
          await failWithDiagnostics(
            `Run ${runIndex}/${runs}: responsive window not sufficiently observed ` +
              `(${responsiveWindowObservations}/${requiredWindowObservations} observations over ${durationMs}ms)`,
          );
        }
      } catch (error) {
        runFailure = error;
      } finally {
        try {
          shutdownResult = await stopProcessTreeImpl(child, {
            platform,
            gracefulShutdownMs,
            killTimeoutMs,
            spawnSyncImpl,
            listDescendantProcessesImpl,
          });
          if (!runFailure && (!shutdownResult?.clean || shutdownResult?.forced)) {
            const detail = shutdownResult?.uncleanReason
              ? `; ${shutdownResult.uncleanReason}`
              : "";
            runFailure = new Error(
              `Run ${runIndex}/${runs}: app did not exit cleanly (forced=${Boolean(shutdownResult?.forced)}, code=${shutdownResult?.code ?? "null"}, signal=${shutdownResult?.signal ?? "none"}${detail})`,
            );
          }
        } catch (cleanupError) {
          if (runFailure) {
            runFailure = new Error(
              `${runFailure.message} | cleanup error: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
            );
          } else {
            runFailure = cleanupError;
          }
        }
      }

      if (runFailure) {
        runFailure.diagnostics = failureDiagnostics;
        throw runFailure;
      }

      const diag = getDiagnostics();
      const optionalFailureEvidence = extractOptionalFailureEvidence({
        stdout: diag.stdout,
        stderr: diag.stderr,
        logDir: paths.logDir,
      });

      results.push({
        run: runIndex,
        elapsedMs: nowImpl() - startMs,
        responsivenessChecks,
        responsiveWindowObservations,
        windowObserved: responsiveWindowObservations >= requiredWindowObservations,
        optionalFailureEvidence,
        shutdown: shutdownResult,
      });
    }

    return {
      ok: true,
      runs: results,
      reopenedCleanly: runs >= 2 && results.length === runs,
      profileDir: activeProfileDir,
      uiHangDetection:
        platform === "linux"
          ? { supported: false, note: LINUX_XVFB_UI_HANG_NOTE }
          : { supported: true, note: "native OS window responsiveness check" },
    };
  } finally {
    cleanWindowsKnownFolderState({ paths: windowsStatePaths, platform, useWindowsKnownFolders });
    if (ownedProfileDir) {
      fs.rmSync(activeProfileDir, { recursive: true, force: true });
    }
  }
};

const isPathWithinRoot = (targetPath, rootDir) => {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
};

export const inspectInstalledCpuRuntimeCache = (appDataDir) => {
  const runtimesRoot = path.join(appDataDir, "mini-backend-runtimes");
  const ledgerPath = path.join(runtimesRoot, LAYERED_STATE_FILE_NAME);
  if (!fs.existsSync(ledgerPath)) {
    return { ready: false, reason: `missing ${LAYERED_STATE_FILE_NAME} under ${runtimesRoot}` };
  }
  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
  } catch (error) {
    return {
      ready: false,
      reason: `unreadable ${LAYERED_STATE_FILE_NAME}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isPlainObject(ledger) || ledger.schemaVersion !== 3) {
    return { ready: false, reason: `invalid layered-state schemaVersion=${ledger?.schemaVersion}` };
  }
  if (ledger.activeProfile !== "cpu") {
    return { ready: false, reason: `expected activeProfile="cpu", got "${ledger.activeProfile}"` };
  }
  if (
    typeof ledger.engineAbi !== "string" ||
    !ledger.engineAbi.trim() ||
    typeof ledger.engineVersion !== "string" ||
    !ledger.engineVersion.trim() ||
    typeof ledger.pythonEntry !== "string" ||
    !ledger.pythonEntry.trim() ||
    typeof ledger.activeOverlayHash !== "string" ||
    !ledger.activeOverlayHash.trim()
  ) {
    return { ready: false, reason: "layered-state.json missing required engine/overlay metadata" };
  }
  const engineDir = path.join(
    runtimesRoot,
    "engines",
    `${ledger.engineAbi}-${ledger.engineVersion}`,
    "cpu",
  );
  const resolvedEngineDir = path.resolve(engineDir);
  const pythonBin = path.resolve(engineDir, ledger.pythonEntry);
  if (!isPathWithinRoot(pythonBin, resolvedEngineDir)) {
    return {
      ready: false,
      reason: `layered-state pythonEntry escapes installed CPU engine directory: "${ledger.pythonEntry}"`,
    };
  }
  if (!fs.existsSync(pythonBin)) {
    return { ready: false, reason: `installed CPU python binary not found at ${pythonBin}` };
  }
  let canonicalEngineDir;
  let canonicalPythonBin;
  try {
    canonicalEngineDir = fs.realpathSync(resolvedEngineDir);
    canonicalPythonBin = fs.realpathSync(pythonBin);
  } catch (error) {
    return {
      ready: false,
      reason: `failed resolving canonical path for installed CPU python binary: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isPathWithinRoot(canonicalPythonBin, canonicalEngineDir)) {
    return {
      ready: false,
      reason: `installed CPU python binary symlink escapes engine directory (${pythonBin} -> ${canonicalPythonBin}, expected under ${canonicalEngineDir})`,
    };
  }
  const overlayDir = path.join(runtimesRoot, "overlays", ledger.activeOverlayHash);
  if (!fs.existsSync(overlayDir)) {
    return { ready: false, reason: `installed overlay directory not found at ${overlayDir}` };
  }
  return {
    ready: true,
    ledger,
    engineDir: resolvedEngineDir,
    canonicalEngineDir,
    pythonBin,
    canonicalPythonBin,
    overlayDir,
  };
};

const normalizeExecPath = (rawPath, platform = process.platform) => {
  const normalized = String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
};

const inferExpectedEngineRoot = (expectedPythonBin) => {
  const normalized = String(expectedPythonBin ?? "").replaceAll("\\", "/");
  const match = normalized.match(/^(.*\/mini-backend-runtimes\/engines\/[^/]+\/cpu)\//i);
  if (match) return path.resolve(match[1]);
  return path.dirname(path.resolve(expectedPythonBin));
};

const buildExpectedPythonCandidates = (
  expectedPythonBin,
  platform = process.platform,
  expectedEngineDir = null,
) => {
  if (typeof expectedPythonBin !== "string" || !expectedPythonBin.trim()) return [];
  const resolvedBin = path.resolve(expectedPythonBin);
  const effectiveRoot = expectedEngineDir
    ? path.resolve(expectedEngineDir)
    : inferExpectedEngineRoot(resolvedBin);

  if (!isPathWithinRoot(resolvedBin, effectiveRoot)) {
    return [];
  }

  let lstatEntry = null;
  try {
    lstatEntry = fs.lstatSync(resolvedBin);
  } catch (error) {
    if (error?.code !== "ENOENT") return [];
  }

  if (lstatEntry) {
    if (!fs.existsSync(effectiveRoot)) return [];
    let canonicalRoot;
    let canonicalBin;
    try {
      canonicalRoot = fs.realpathSync(effectiveRoot);
      canonicalBin = fs.realpathSync(resolvedBin);
    } catch {
      return [];
    }
    // Reject symlinks (including dangling or directory symlinks) whose canonical target escapes
    // the expected engine/cache root; never add external targets or escaping symlinks to candidates.
    if (!isPathWithinRoot(canonicalBin, canonicalRoot)) {
      return [];
    }
    const candidates = new Set([
      normalizeExecPath(expectedPythonBin, platform),
      normalizeExecPath(resolvedBin, platform),
      normalizeExecPath(canonicalBin, platform),
    ]);
    return [...candidates].filter(Boolean);
  }

  // Synthetic/non-existent test path fallback (still lexically contained inside effectiveRoot).
  return [...new Set([normalizeExecPath(expectedPythonBin, platform), normalizeExecPath(resolvedBin, platform)])].filter(
    Boolean,
  );
};

export const commandUsesExpectedInterpreter = (
  command,
  expectedPythonBin,
  platform = process.platform,
  { expectedEngineDir = null } = {},
) => {
  const candidates = buildExpectedPythonCandidates(expectedPythonBin, platform, expectedEngineDir);
  if (candidates.length === 0) return false;
  const rawCmd = String(command ?? "").trim();
  if (!rawCmd) return false;
  const normCmd = normalizeExecPath(rawCmd, platform);
  for (const candidate of candidates) {
    for (const prefix of [candidate, `"${candidate}"`, `'${candidate}'`]) {
      if (
        normCmd === prefix ||
        normCmd.startsWith(`${prefix} `) ||
        normCmd.startsWith(`${prefix}\t`)
      ) {
        return true;
      }
    }
  }
  return false;
};

const looksLikeAnyBackendProcess = (command) => {
  const lower = String(command ?? "").toLowerCase();
  if (!lower) return false;
  return (lower.includes("python") && lower.includes("app.py")) || lower.includes("mini-backend");
};

export const findOwnedListeningPort = ({
  candidatePids,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) => {
  const allowed = new Set((candidatePids ?? []).filter((p) => Number.isInteger(p) && p > 0));
  if (allowed.size === 0) return null;

  if (platform === "win32") {
    const pidList = [...allowed].join(",");
    const script =
      `Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ` +
      `Where-Object { $_.OwningProcess -in @(${pidList}) } | ` +
      `ForEach-Object { '{0}:{1}' -f $_.OwningProcess, $_.LocalPort }`;
    const res = runCheckedTool("pwsh", ["-NoProfile", "-Command", script], {
      spawnSyncImpl,
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      throw new Error(
        `Failed querying listening sockets for PID(s) [${pidList}]: ${res.error || res.stderr.trim() || `exit ${res.status}`}`,
      );
    }
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+):(\d+)$/);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      const port = Number.parseInt(m[2], 10);
      if (allowed.has(pid) && port > 0 && port <= 65535) {
        return { pid, port };
      }
    }
    return null;
  }

  const pidCsv = [...allowed].join(",");
  const lsof = runCheckedTool("lsof", ["-nP", "-a", "-p", pidCsv, "-iTCP", "-sTCP:LISTEN", "-Fn"], {
    spawnSyncImpl,
    timeoutMs: 10_000,
  });
  if (lsof.ok || (lsof.status === 1 && !lsof.error && !lsof.stderr.trim())) {
    let currentPid = null;
    for (const line of lsof.stdout.split(/\r?\n/)) {
      if (line.startsWith("p")) {
        currentPid = Number.parseInt(line.slice(1), 10);
      } else if (line.startsWith("n") && currentPid && allowed.has(currentPid)) {
        const m = line.match(/:(\d+)$/);
        if (m) {
          const port = Number.parseInt(m[1], 10);
          if (port > 0 && port <= 65535) {
            return { pid: currentPid, port };
          }
        }
      }
    }
    return null;
  }

  if (platform === "linux") {
    const ss = runCheckedTool("ss", ["-ltnp"], { spawnSyncImpl, timeoutMs: 10_000 });
    if (ss.ok) {
      for (const line of ss.stdout.split(/\r?\n/)) {
        const pidMatch = line.match(/pid=(\d+)/);
        const portMatch = line.match(/(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\*):(\d+)\s/);
        if (!pidMatch || !portMatch) continue;
        const pid = Number.parseInt(pidMatch[1], 10);
        const port = Number.parseInt(portMatch[1], 10);
        if (allowed.has(pid) && port > 0 && port <= 65535) {
          return { pid, port };
        }
      }
      return null;
    }
  }

  throw new Error(
    `Failed inspecting listening sockets for PID(s) [${pidCsv}]: ${lsof.error || lsof.stderr.trim() || `exit ${lsof.status}`}`,
  );
};

export const defaultCheckOwnedBackendReady = async ({
  appPid,
  expectedPythonBin = null,
  expectedEngineDir = null,
  forbiddenPids = [],
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  spawnImpl = spawn,
  listDescendantProcessesImpl = listDescendantProcesses,
  findOwnedListeningPortImpl = findOwnedListeningPort,
  fetchImpl = fetch,
} = {}) => {
  if (typeof expectedPythonBin !== "string" || !expectedPythonBin.trim()) {
    return {
      ready: false,
      owned: false,
      backendPids: [],
      detail: "expected cached CPU python binary path not yet available",
    };
  }
  const forbidden = new Set(forbiddenPids.filter((p) => Number.isInteger(p) && p > 0));
  const descendants = await listDescendantProcessesImpl({ rootPid: appPid, platform, spawnSyncImpl, spawnImpl });
  const allowedDescendants = descendants.filter((proc) => !forbidden.has(proc.pid));
  const ownedBackendPids = allowedDescendants
    .filter((proc) =>
      commandUsesExpectedInterpreter(proc.command, expectedPythonBin, platform, { expectedEngineDir }),
    )
    .map((proc) => proc.pid);

  if (ownedBackendPids.length === 0) {
    const wrongInterpreter = allowedDescendants.filter((proc) => looksLikeAnyBackendProcess(proc.command));
    const detail =
      wrongInterpreter.length > 0
        ? `backend descendant(s) in app PID ${appPid} tree did not use expected cached CPU interpreter (${expectedPythonBin}): ${wrongInterpreter.map((p) => `pid=${p.pid} cmd="${redactSmokeDiagnostics(p.command)}"`).join(", ")}`
        : `no owned backend process using expected cached CPU interpreter (${expectedPythonBin}) found in app PID ${appPid} tree`;
    return {
      ready: false,
      owned: false,
      backendPids: [],
      mismatchedBackendPids: wrongInterpreter.map((p) => p.pid),
      detail,
    };
  }

  const listening = findOwnedListeningPortImpl({
    candidatePids: ownedBackendPids,
    platform,
    spawnSyncImpl,
  });
  if (!listening) {
    return {
      ready: false,
      owned: true,
      backendPids: ownedBackendPids,
      detail: `owned backend PID(s) [${ownedBackendPids.join(", ")}] not yet listening on a TCP port`,
    };
  }
  if (forbidden.has(listening.pid) || !ownedBackendPids.includes(listening.pid)) {
    return {
      ready: false,
      owned: false,
      backendPids: ownedBackendPids,
      detail: `listening PID ${listening.pid} on port ${listening.port} is not owned by current app PID ${appPid}`,
    };
  }

  const healthUrl = `http://127.0.0.1:${listening.port}/health`;
  try {
    const res = await fetchImpl(healthUrl, {
      signal: AbortSignal.timeout(DEFAULT_HEALTH_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        ready: false,
        owned: true,
        backendPids: ownedBackendPids,
        detail: `HTTP ${res.status} from owned PID ${listening.pid} on ${healthUrl}`,
      };
    }
    return {
      ready: true,
      owned: true,
      backendPid: listening.pid,
      backendPids: ownedBackendPids,
      port: listening.port,
      detail: `HTTP ${res.status} from owned PID ${listening.pid} on 127.0.0.1:${listening.port}`,
    };
  } catch (error) {
    return {
      ready: false,
      owned: true,
      backendPids: ownedBackendPids,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
};

export const runOnlineThenOfflineCacheSmoke = async ({
  binaryPath,
  args = [],
  platform = process.platform,
  onlineTimeoutMs = DEFAULT_ONLINE_TIMEOUT_MS,
  offlineDurationMs = 30_000,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  minWindowObservations = null,
  gracefulShutdownMs = DEFAULT_GRACEFUL_SHUTDOWN_MS,
  killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  profileDir = null,
  useWindowsKnownFolders = false,
  artifactsUrl = null,
  baseEnv = process.env,
  spawnImpl = spawn,
  spawnSyncImpl = spawnSync,
  listDescendantProcessesImpl = listDescendantProcesses,
  checkWindowResponsive = defaultCheckWindowResponsive,
  checkOwnedBackendReady = defaultCheckOwnedBackendReady,
  stopProcessTreeImpl = stopDesktopProcessTree,
  isPidAliveImpl = isPidAlive,
  killSignalImpl = (targetPid, sig) => process.kill(targetPid, sig),
  nowImpl = () => Date.now(),
  sleepImpl = sleep,
} = {}) => {
  const requiredOfflineWindows =
    typeof minWindowObservations === "number"
      ? minWindowObservations
      : Math.min(2, Math.max(1, Math.floor(offlineDurationMs / Math.max(pollIntervalMs, 1))));
  const ownedProfileDir = !profileDir;
  const activeProfileDir =
    profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-online-cache-"));
  const resolvedWindowsKnownFolders =
    platform === "win32" && useWindowsKnownFolders
      ? resolveWindowsKnownFolders({ baseEnv, spawnSyncImpl })
      : null;
  const windowsStatePaths = resolvedWindowsKnownFolders
    ? resolveDisposableAppPaths({
        profileDir: activeProfileDir,
        platform,
        windowsKnownFolders: resolvedWindowsKnownFolders,
      })
    : null;

  try {
    cleanWindowsKnownFolderState({ paths: windowsStatePaths, platform, useWindowsKnownFolders });
    // Phase 1: Online mode -> install CPU runtime and verify owned backend readiness
    const onlineBuild = buildSmokeEnv({
      mode: "online",
      profileDir: activeProfileDir,
      platform,
      baseEnv,
      artifactsUrl,
      windowsKnownFolders: resolvedWindowsKnownFolders,
      spawnSyncImpl,
    });
    const onlineLaunch = launchDesktopProcess({
      binaryPath,
      args,
      env: onlineBuild.env,
      cwd: path.dirname(binaryPath),
      platform,
      spawnImpl,
    });
    const onlineAppPid = onlineLaunch.child.pid;
    const onlineStart = nowImpl();
    const onlineTrackedBackendPids = new Set();
    let onlineWindowObservations = 0;
    let onlineCache = null;
    let onlineReady = null;
    let onlineError = null;
    let onlineDiagnostics = null;
    let onlineShutdown = null;
    if (platform === "win32") {
      await sleepImpl(WINDOWS_PROBE_SETTLE_MS);
    }
    const failOnline = async (message) => {
      onlineDiagnostics = await collectSmokeFailureDiagnostics({
        child: onlineLaunch.child,
        getDiagnostics: onlineLaunch.getDiagnostics,
        paths: onlineBuild.paths,
        platform,
        spawnSyncImpl,
        spawnImpl,
        listDescendantProcessesImpl,
      });
      throw new Error(`${message} | diagnostics: ${formatSmokeDiagnostics(onlineDiagnostics)}`);
    };

    try {
      while (nowImpl() - onlineStart < onlineTimeoutMs) {
        const diag = onlineLaunch.getDiagnostics();
        if (diag.spawnError) {
          await failOnline(`Online phase: failed to spawn ${binaryPath}: ${diag.spawnError.message}`);
        }
        if (onlineLaunch.child.exitCode !== null || onlineLaunch.child.signalCode !== null) {
          await failOnline(
            `Online phase: app exited prematurely (code=${onlineLaunch.child.exitCode}, signal=${onlineLaunch.child.signalCode})`,
          );
        }
        const panics = scanPanicLogs(onlineBuild.paths.logDir);
        if (panics.length > 0) {
          await failOnline(`Online phase: panic log detected (${panics[0].path}): ${panics[0].excerpt}`);
        }
        const responsive = await checkWindowResponsive({
          pid: onlineAppPid,
          platform,
          spawnSyncImpl,
          spawnImpl,
          listDescendantProcessesImpl,
        });
        if (!responsive || responsive.responsive !== true) {
          await failOnline(`Online phase: app unresponsive or probe failed: ${responsive?.reason ?? "unresponsive"}`);
        }
        if (responsive.hasWindow === true) {
          onlineWindowObservations += 1;
        }

        const cacheCheck = inspectInstalledCpuRuntimeCache(onlineBuild.paths.appDataDir);
        const readyCheck = await checkOwnedBackendReady({
          appPid: onlineAppPid,
          expectedPythonBin: cacheCheck.ready ? cacheCheck.pythonBin : null,
          expectedEngineDir: cacheCheck.ready ? cacheCheck.engineDir : null,
          forbiddenPids: [],
          platform,
          spawnSyncImpl,
        });
        for (const bp of readyCheck.backendPids ?? []) onlineTrackedBackendPids.add(bp);
        if (readyCheck.backendPid) onlineTrackedBackendPids.add(readyCheck.backendPid);

        if (cacheCheck.ready && readyCheck.ready && readyCheck.owned && onlineWindowObservations >= 1) {
          onlineCache = cacheCheck;
          onlineReady = readyCheck;
          break;
        }
        await sleepImpl(pollIntervalMs);
      }

      if (!onlineCache || !onlineReady) {
        const lastCache = inspectInstalledCpuRuntimeCache(onlineBuild.paths.appDataDir);
        const lastReady = await checkOwnedBackendReady({
          appPid: onlineAppPid,
          expectedPythonBin: lastCache.ready ? lastCache.pythonBin : null,
          expectedEngineDir: lastCache.ready ? lastCache.engineDir : null,
          forbiddenPids: [],
          platform,
          spawnSyncImpl,
        });
        await failOnline(
          `Online CPU runtime install timed out after ${onlineTimeoutMs}ms ` +
            `(windows=${onlineWindowObservations}; cache=${lastCache.ready ? "ready" : lastCache.reason}; backend=${lastReady.ready ? "ready" : lastReady.detail})`,
        );
      }
    } catch (error) {
      onlineError = error;
    } finally {
      try {
        onlineShutdown = await stopProcessTreeImpl(onlineLaunch.child, {
          platform,
          gracefulShutdownMs,
          killTimeoutMs,
          extraTrackedPids: [...onlineTrackedBackendPids],
          spawnSyncImpl,
          listDescendantProcessesImpl,
          killSignalImpl,
        });
        if (!onlineError && (!onlineShutdown?.clean || onlineShutdown?.forced)) {
          const detail = onlineShutdown?.uncleanReason ? `; ${onlineShutdown.uncleanReason}` : "";
          onlineError = new Error(
            `Online phase: app did not exit cleanly (forced=${Boolean(onlineShutdown?.forced)}, code=${onlineShutdown?.code ?? "null"}, signal=${onlineShutdown?.signal ?? "none"}${detail})`,
          );
        }
      } catch (cleanupError) {
        onlineError = onlineError
          ? new Error(`${onlineError.message} | cleanup error: ${cleanupError.message}`)
          : cleanupError;
      }
    }
    if (onlineError) {
      onlineError.diagnostics = onlineDiagnostics;
      throw onlineError;
    }
    const onlineElapsedMs = nowImpl() - onlineStart;

    // Strict inter-phase gate: no Phase 1 app or backend process may survive into Phase 2
    const phase1Pids = [onlineAppPid, ...onlineTrackedBackendPids].filter((p) => Number.isInteger(p) && p > 0);
    const lingeringPhase1 = phase1Pids.filter((p) => isPidAliveImpl({ pid: p, killSignalImpl }));
    if (lingeringPhase1.length > 0) {
      throw new Error(
        `Phase 1 process(es) survived shutdown before offline reopen: [${lingeringPhase1.join(", ")}]`,
      );
    }

    // Phase 2: Offline reopen on the SAME disposable profile — backend MUST belong to new app PID tree
    const offlineBuild = buildSmokeEnv({
      mode: "offline",
      profileDir: activeProfileDir,
      platform,
      baseEnv,
      artifactsUrl: OFFLINE_ARTIFACTS_URL,
      windowsKnownFolders: resolvedWindowsKnownFolders,
      spawnSyncImpl,
    });
    const offlineLaunch = launchDesktopProcess({
      binaryPath,
      args,
      env: offlineBuild.env,
      cwd: path.dirname(binaryPath),
      platform,
      spawnImpl,
    });
    const offlineAppPid = offlineLaunch.child.pid;
    const offlineStart = nowImpl();
    const offlineTrackedBackendPids = new Set();
    let offlineWindowObservations = 0;
    let offlineBackendChecks = 0;
    let offlineReady = null;
    let offlineError = null;
    let offlineDiagnostics = null;
    let offlineShutdown = null;
    if (platform === "win32") {
      await sleepImpl(WINDOWS_PROBE_SETTLE_MS);
    }
    const failOffline = async (message) => {
      offlineDiagnostics = await collectSmokeFailureDiagnostics({
        child: offlineLaunch.child,
        getDiagnostics: offlineLaunch.getDiagnostics,
        paths: offlineBuild.paths,
        platform,
        spawnSyncImpl,
        spawnImpl,
        listDescendantProcessesImpl,
      });
      throw new Error(`${message} | diagnostics: ${formatSmokeDiagnostics(offlineDiagnostics)}`);
    };

    try {
      while (nowImpl() - offlineStart < offlineDurationMs || !offlineReady) {
        if (nowImpl() - offlineStart >= Math.max(offlineDurationMs, onlineTimeoutMs)) {
          await failOffline(
            `Offline cached reopen timed out waiting for owned cached CPU backend readiness after ${nowImpl() - offlineStart}ms`,
          );
        }
        const diag = offlineLaunch.getDiagnostics();
        if (diag.spawnError) {
          await failOffline(`Offline cache phase: failed to spawn ${binaryPath}: ${diag.spawnError.message}`);
        }
        if (offlineLaunch.child.exitCode !== null || offlineLaunch.child.signalCode !== null) {
          await failOffline(
            `Offline cache phase: app exited prematurely (code=${offlineLaunch.child.exitCode}, signal=${offlineLaunch.child.signalCode})`,
          );
        }
        const panics = scanPanicLogs(offlineBuild.paths.logDir);
        if (panics.length > 0) {
          await failOffline(`Offline cache phase: panic log detected (${panics[0].path}): ${panics[0].excerpt}`);
        }
        const responsive = await checkWindowResponsive({
          pid: offlineAppPid,
          platform,
          spawnSyncImpl,
          spawnImpl,
          listDescendantProcessesImpl,
        });
        if (!responsive || responsive.responsive !== true) {
          await failOffline(`Offline cache phase: app unresponsive or probe failed: ${responsive?.reason ?? "unresponsive"}`);
        }
        if (responsive.hasWindow === true) {
          offlineWindowObservations += 1;
        }

        const cacheStillIntact = inspectInstalledCpuRuntimeCache(offlineBuild.paths.appDataDir);
        if (!cacheStillIntact.ready) {
          await failOffline(`Offline cache phase: cached CPU runtime became invalid: ${cacheStillIntact.reason}`);
        }

        const readyCheck = await checkOwnedBackendReady({
          appPid: offlineAppPid,
          expectedPythonBin: cacheStillIntact.pythonBin,
          expectedEngineDir: cacheStillIntact.engineDir,
          forbiddenPids: phase1Pids,
          platform,
          spawnSyncImpl,
        });
        for (const bp of readyCheck.backendPids ?? []) offlineTrackedBackendPids.add(bp);
        if (readyCheck.backendPid) offlineTrackedBackendPids.add(readyCheck.backendPid);

        if (!offlineReady) {
          if (readyCheck.ready && readyCheck.owned) {
            offlineReady = readyCheck;
            offlineBackendChecks += 1;
          }
        } else {
          if (!readyCheck.ready || !readyCheck.owned) {
            await failOffline(
              `Offline cache phase: owned cached CPU backend (PID ${offlineReady.backendPid}) died or lost readiness after initial HTTP 200: ${readyCheck.detail}`,
            );
          }
          if (readyCheck.backendPid !== offlineReady.backendPid) {
            await failOffline(
              `Offline cache phase: owned cached CPU backend PID changed mid-cycle (${offlineReady.backendPid} -> ${readyCheck.backendPid})`,
            );
          }
          offlineBackendChecks += 1;
        }

        if (offlineReady && nowImpl() - offlineStart >= offlineDurationMs) {
          break;
        }
        await sleepImpl(pollIntervalMs);
      }

      if (offlineLaunch.child.exitCode !== null || offlineLaunch.child.signalCode !== null) {
        await failOffline(
          `Offline cache phase: app exited before shutdown (code=${offlineLaunch.child.exitCode}, signal=${offlineLaunch.child.signalCode})`,
        );
      }
      const finalPanics = scanPanicLogs(offlineBuild.paths.logDir);
      if (finalPanics.length > 0) {
        await failOffline(`Offline cache phase: panic log detected (${finalPanics[0].path}): ${finalPanics[0].excerpt}`);
      }
      const finalCache = inspectInstalledCpuRuntimeCache(offlineBuild.paths.appDataDir);
      if (!finalCache.ready) {
        await failOffline(`Offline cache phase: cached CPU runtime became invalid before shutdown: ${finalCache.reason}`);
      }
      const finalReadyCheck = await checkOwnedBackendReady({
        appPid: offlineAppPid,
        expectedPythonBin: finalCache.pythonBin,
        expectedEngineDir: finalCache.engineDir,
        forbiddenPids: phase1Pids,
        platform,
        spawnSyncImpl,
      });
      if (!finalReadyCheck.ready || !finalReadyCheck.owned) {
        await failOffline(
          `Offline cache phase: owned cached CPU backend (PID ${offlineReady?.backendPid ?? "unknown"}) died or lost readiness before shutdown: ${finalReadyCheck.detail}`,
        );
      }
      if (offlineReady && finalReadyCheck.backendPid !== offlineReady.backendPid) {
        await failOffline(
          `Offline cache phase: owned cached CPU backend PID changed before shutdown (${offlineReady.backendPid} -> ${finalReadyCheck.backendPid})`,
        );
      }
      offlineBackendChecks += 1;

      if (offlineWindowObservations < requiredOfflineWindows) {
        await failOffline(
          `Offline cache phase: responsive window not sufficiently observed ` +
            `(${offlineWindowObservations}/${requiredOfflineWindows} observations)`,
        );
      }
    } catch (error) {
      offlineError = error;
    } finally {
      try {
        offlineShutdown = await stopProcessTreeImpl(offlineLaunch.child, {
          platform,
          gracefulShutdownMs,
          killTimeoutMs,
          extraTrackedPids: [...offlineTrackedBackendPids],
          spawnSyncImpl,
          listDescendantProcessesImpl,
          killSignalImpl,
        });
        if (!offlineError && (!offlineShutdown?.clean || offlineShutdown?.forced)) {
          const detail = offlineShutdown?.uncleanReason ? `; ${offlineShutdown.uncleanReason}` : "";
          offlineError = new Error(
            `Offline cache phase: app did not exit cleanly (forced=${Boolean(offlineShutdown?.forced)}, code=${offlineShutdown?.code ?? "null"}, signal=${offlineShutdown?.signal ?? "none"}${detail})`,
          );
        }
      } catch (cleanupError) {
        offlineError = offlineError
          ? new Error(`${offlineError.message} | cleanup error: ${cleanupError.message}`)
          : cleanupError;
      }
    }
    if (offlineError) {
      offlineError.diagnostics = offlineDiagnostics;
      throw offlineError;
    }

    return {
      ok: true,
      uiHangDetection:
        platform === "linux"
          ? { supported: false, note: LINUX_XVFB_UI_HANG_NOTE }
          : { supported: true, note: "native OS window responsiveness check" },
      online: {
        appPid: onlineAppPid,
        elapsedMs: onlineElapsedMs,
        engineVersion: onlineCache.ledger.engineVersion,
        pythonBin: onlineCache.pythonBin,
        windowObservations: onlineWindowObservations,
        ready: onlineReady,
        shutdown: onlineShutdown,
      },
      offlineCached: {
        appPid: offlineAppPid,
        elapsedMs: nowImpl() - offlineStart,
        windowObservations: offlineWindowObservations,
        backendLivenessChecks: offlineBackendChecks,
        ready: offlineReady,
        shutdown: offlineShutdown,
      },
    };
  } finally {
    cleanWindowsKnownFolderState({ paths: windowsStatePaths, platform, useWindowsKnownFolders });
    if (ownedProfileDir) {
      fs.rmSync(activeProfileDir, { recursive: true, force: true });
    }
  }
};

export const withMountedMacDmg = async (dmgPath, fn, { spawnSyncImpl = spawnSync } = {}) => {
  if (!dmgPath || !fs.existsSync(dmgPath)) {
    throw new Error(`macOS DMG not found: ${dmgPath}`);
  }
  const mountPoint = fs.mkdtempSync(path.join(os.tmpdir(), "koma-dmg-mount-"));
  let attached = false;
  try {
    const attach = runCheckedTool(
      "hdiutil",
      ["attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, dmgPath],
      { spawnSyncImpl, timeoutMs: 60_000 },
    );
    if (!attach.ok) {
      throw new Error(`hdiutil attach failed for ${dmgPath}: ${attach.error || attach.stderr.trim() || `exit ${attach.status}`}`);
    }
    attached = true;
    const appBundle = findMatchingDir(mountPoint, (name) => name.endsWith(".app"));
    if (!appBundle) {
      throw new Error(`No .app bundle found inside mounted DMG ${dmgPath}`);
    }
    return await fn({ mountPoint, appBundle });
  } finally {
    if (attached) {
      const detach = runCheckedTool("hdiutil", ["detach", mountPoint, "-force"], {
        spawnSyncImpl,
        timeoutMs: 30_000,
      });
      if (!detach.ok) {
        console.warn(`[smoke-desktop] warning: hdiutil detach failed on ${mountPoint}: ${detach.stderr.trim()}`);
      }
    }
    fs.rmSync(mountPoint, { recursive: true, force: true });
  }
};

export const writeSmokeEvidenceReport = ({ report, evidenceDir = null, evidenceFile = null } = {}) => {
  let destPath = null;
  if (evidenceFile) {
    destPath = path.resolve(evidenceFile);
  } else if (evidenceDir) {
    const fileName = `smoke-report-${report.platform ?? process.platform}-${report.target ?? "auto"}-${report.mode ?? "offline"}.json`;
    destPath = path.join(path.resolve(evidenceDir), fileName);
  }
  if (!destPath) return null;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const serialized = redactSmokeDiagnostics(`${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(destPath, serialized, "utf8");
  return destPath;
};

const parsePositiveIntFlag = (flag, raw) => {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${flag} requires a positive integer (got "${raw}")`);
  }
  return num;
};

export const parseSmokeArgs = (argv = process.argv.slice(2)) => {
  const opts = {
    mode: "offline",
    target: "auto",
    binary: null,
    app: null,
    dmg: null,
    deb: null,
    appimage: null,
    bundleDir: null,
    releaseDir: null,
    profileDir: null,
    useWindowsKnownFolders: false,
    evidenceDir: null,
    evidenceFile: null,
    artifactsUrl: null,
    runs: null,
    durationSec: null,
    onlineTimeoutSec: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (arg === "--binary" && argv[i + 1]) opts.binary = path.resolve(argv[++i]);
    else if (arg === "--app" && argv[i + 1]) opts.app = path.resolve(argv[++i]);
    else if (arg === "--dmg" && argv[i + 1]) opts.dmg = path.resolve(argv[++i]);
    else if (arg === "--deb" && argv[i + 1]) opts.deb = path.resolve(argv[++i]);
    else if (arg === "--appimage" && argv[i + 1]) opts.appimage = path.resolve(argv[++i]);
    else if (arg === "--bundle-dir" && argv[i + 1]) opts.bundleDir = path.resolve(argv[++i]);
    else if (arg === "--release-dir" && argv[i + 1]) opts.releaseDir = path.resolve(argv[++i]);
    else if (arg === "--profile-dir" && argv[i + 1]) opts.profileDir = path.resolve(argv[++i]);
    else if (arg === "--use-windows-known-folders") opts.useWindowsKnownFolders = true;
    else if (arg === "--evidence-dir" && argv[i + 1]) opts.evidenceDir = path.resolve(argv[++i]);
    else if (arg === "--evidence-file" && argv[i + 1]) opts.evidenceFile = path.resolve(argv[++i]);
    else if (arg === "--artifacts-url" && argv[i + 1]) opts.artifactsUrl = argv[++i];
    else if (arg === "--runs" && argv[i + 1]) opts.runs = parsePositiveIntFlag("--runs", argv[++i]);
    else if (arg === "--duration-sec" && argv[i + 1]) opts.durationSec = parsePositiveIntFlag("--duration-sec", argv[++i]);
    else if (arg === "--online-timeout-sec" && argv[i + 1]) {
      opts.onlineTimeoutSec = parsePositiveIntFlag("--online-timeout-sec", argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!VALID_MODES.has(opts.mode)) {
    throw new Error(`Invalid --mode "${opts.mode}" (expected one of: ${[...VALID_MODES].join(", ")})`);
  }
  if (!VALID_TARGETS.has(opts.target)) {
    throw new Error(`Invalid --target "${opts.target}" (expected one of: ${[...VALID_TARGETS].join(", ")})`);
  }
  return opts;
};

const formatHumanSummary = (report) => {
  const lines = [
    `PASS: desktop smoke (${report.platform}, mode=${report.mode}, target=${report.target}) verified ${report.binaryPath}`,
    `  package: arch=[${report.inspection?.arch?.arches?.join(",") ?? "unknown"}] overlay=${report.inspection?.overlayDir ?? "none"} sig="${report.inspection?.signatureNote ?? "n/a"}"`,
  ];
  if (report.offline?.runs) {
    for (const run of report.offline.runs) {
      const ev = run.optionalFailureEvidence;
      lines.push(
        `  offline run ${run.run}: elapsed=${run.elapsedMs}ms windows=${run.responsiveWindowObservations}/${run.responsivenessChecks} ` +
          `cleanExit=${run.shutdown?.clean} optionalFailureEvidence=${ev?.observed ? `"${ev.excerpt}"` : "not-observed"}`,
      );
    }
  }
  if (report.onlineCache) {
    lines.push(
      `  online-cache: onlinePid=${report.onlineCache.online.appPid} backendPid=${report.onlineCache.online.ready?.backendPid} ` +
        `engine=${report.onlineCache.online.engineVersion} | offlinePid=${report.onlineCache.offlineCached.appPid} ` +
        `offlineBackendPid=${report.onlineCache.offlineCached.ready?.backendPid}`,
    );
  }
  if (Array.isArray(report.limitations) && report.limitations.length > 0) {
    lines.push(`  limitations: ${report.limitations.join(" | ")}`);
  }
  return lines.join("\n");
};

const runCli = async (argv = process.argv.slice(2)) => {
  const opts = parseSmokeArgs(argv);
  const platform = process.platform;
  const discovered = discoverDesktopArtifacts({
    repoRoot: REPO_ROOT,
    bundleDir: opts.bundleDir ?? undefined,
    releaseDir: opts.releaseDir ?? undefined,
    platform,
  });

  const report = {
    ok: false,
    generatedAt: new Date().toISOString(),
    platform,
    mode: opts.mode,
    target: opts.target,
    binaryPath: null,
    inspection: null,
    offline: null,
    onlineCache: null,
    limitations: platform === "linux" ? [LINUX_XVFB_UI_HANG_NOTE] : [],
    diagnostics: null,
    error: null,
  };

  const executeForTarget = async ({
    binaryPath,
    appBundlePath = null,
    resourceRoots,
    installerPath = null,
    precomputedInspection = null,
  }) => {
    report.binaryPath = binaryPath;
    const inspection =
      precomputedInspection ??
      verifyDistributedPackage({
        platform,
        binaryPath,
        appBundlePath,
        resourceRoots,
        installerPath,
        expectedArch: discovered.expectedArch,
      });
    report.inspection = inspection;
    if (!inspection.ok) {
      throw new Error(`Distributed package verification failed:\n- ${inspection.failures.join("\n- ")}`);
    }

    const runs = opts.runs ?? (platform === "darwin" ? 4 : 2);
    const durationMs = (opts.durationSec ?? (platform === "darwin" ? 60 : 20)) * 1000;
    const onlineTimeoutMs = (opts.onlineTimeoutSec ?? 480) * 1000;

    if (opts.mode === "offline" || opts.mode === "full") {
      report.offline = await runOfflineSmokeCycles({
        binaryPath,
        platform,
        runs,
        durationMs,
        profileDir: opts.profileDir,
        useWindowsKnownFolders: opts.useWindowsKnownFolders,
        artifactsUrl: opts.artifactsUrl ?? OFFLINE_ARTIFACTS_URL,
      });
    }
    if (opts.mode === "online-cache" || opts.mode === "full") {
      report.onlineCache = await runOnlineThenOfflineCacheSmoke({
        binaryPath,
        platform,
        onlineTimeoutMs,
        offlineDurationMs: durationMs,
        profileDir: opts.profileDir,
        useWindowsKnownFolders: opts.useWindowsKnownFolders,
        artifactsUrl: opts.artifactsUrl,
      });
    }
    report.ok = true;
    return report;
  };

  try {
    if (platform === "darwin" && (opts.target === "dmg" || (opts.target === "auto" && (opts.dmg || discovered.dmg)))) {
      const dmgPath = opts.dmg ?? discovered.dmg;
      await withMountedMacDmg(dmgPath, async ({ appBundle }) => {
        const appBin = resolveMacAppExecutable(appBundle);
        if (!appBin) throw new Error(`No executable found under ${appBundle}/Contents/MacOS`);
        return executeForTarget({
          binaryPath: appBin,
          appBundlePath: appBundle,
          resourceRoots: [
            path.join(appBundle, "Contents", "Resources", "resources"),
            path.join(appBundle, "Contents", "Resources"),
          ],
          installerPath: dmgPath,
        });
      });
    } else if (platform === "darwin") {
      const appBundle = opts.app ?? discovered.appBundle;
      const appBin = opts.binary ?? (appBundle ? resolveMacAppExecutable(appBundle) : null);
      if (!appBin) throw new Error("No macOS .app bundle or binary discovered.");
      await executeForTarget({
        binaryPath: appBin,
        appBundlePath: appBundle,
        resourceRoots: discovered.resourceRoots,
      });
    } else if (platform === "linux" && (opts.target === "appimage" || (opts.target === "auto" && (opts.appimage || discovered.appImage)))) {
      const appImagePath = opts.appimage ?? discovered.appImage;
      if (!appImagePath) throw new Error("No Linux AppImage discovered.");
      const extractedInspection = inspectExtractedAppImage({
        appImagePath,
        expectedArch: discovered.expectedArch,
      });
      await executeForTarget({
        binaryPath: appImagePath,
        resourceRoots: [],
        installerPath: appImagePath,
        precomputedInspection: extractedInspection,
      });
    } else if (platform === "linux") {
      const debBin = opts.binary ?? discovered.installedDebBinary;
      if (!debBin) throw new Error("No installed Linux deb binary (/usr/bin/koma-studio-v2) found.");
      await executeForTarget({
        binaryPath: debBin,
        resourceRoots: discovered.installedResourceRoots,
        installerPath: opts.deb ?? discovered.debPackage,
      });
    } else {
      const winBin = opts.binary ?? discovered.binary;
      if (!winBin) throw new Error("No Windows release binary found in target/release.");
      await executeForTarget({
        binaryPath: winBin,
        resourceRoots: discovered.resourceRoots,
        installerPath: discovered.nsisInstaller,
      });
    }
  } catch (error) {
    report.error = redactSmokeDiagnostics(error instanceof Error ? error.message : String(error));
    report.diagnostics = error?.diagnostics ?? null;
    writeSmokeEvidenceReport({
      report,
      evidenceDir: opts.evidenceDir,
      evidenceFile: opts.evidenceFile,
    });
    throw error;
  }

  const evidencePath = writeSmokeEvidenceReport({
    report,
    evidenceDir: opts.evidenceDir,
    evidenceFile: opts.evidenceFile,
  });

  if (opts.json) {
    console.log(redactSmokeDiagnostics(JSON.stringify(report, null, 2)));
  } else {
    console.log(formatHumanSummary(report));
    if (evidencePath) {
      console.log(`  evidence: ${evidencePath}`);
    }
  }
};

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  runCli().catch((error) => {
    console.error(`FAIL: ${redactSmokeDiagnostics(error instanceof Error ? error.message : String(error))}`);
    process.exit(1);
  });
}
