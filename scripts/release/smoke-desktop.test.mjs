import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  LINUX_XVFB_UI_HANG_NOTE,
  OFFLINE_ARTIFACTS_URL,
  OVERLAY_ARCHIVE_NAME,
  OVERLAY_META_NAME,
  buildSmokeEnv,
  buildWindowsProbeScript,
  collectSmokeFailureDiagnostics,
  commandUsesExpectedInterpreter,
  defaultCheckOwnedBackendReady,
  defaultCheckWindowResponsive,
  discoverDesktopArtifacts,
  extractOptionalFailureEvidence,
  inspectBinaryHeaderArchitecture,
  inspectExtractedAppImage,
  inspectInstalledCpuRuntimeCache,
  isCleanGracefulExit,
  listDescendantProcesses,
  parseSmokeArgs,
  redactSmokeDiagnostics,
  REPO_ROOT,
  resolveDisposableAppPaths,
  resolveWindowsKnownFolders,
  runOfflineSmokeCycles,
  runOnlineThenOfflineCacheSmoke,
  stopDesktopProcessTree,
  verifyBinaryArchitecture,
  verifyBundleSignature,
  verifyBundledOverlayPair,
  verifyDistributedPackage,
  verifyNativeDependencies,
  withMountedMacDmg,
  writeSmokeEvidenceReport,
} from "./smoke-desktop.mjs";

const makeSyntheticPeHeader = (machine) => {
  const buf = Buffer.alloc(256, 0);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(0x80, 0x3c);
  buf[0x80] = 0x50;
  buf[0x81] = 0x45;
  buf[0x82] = 0x00;
  buf[0x83] = 0x00;
  buf.writeUInt16LE(machine, 0x84);
  return buf;
};

const makeSyntheticElfHeader = (machine) => {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2;
  buf[5] = 1;
  buf.writeUInt16LE(machine, 18);
  return buf;
};

const makeSyntheticMachOHeader = (cpuType) => {
  const buf = Buffer.alloc(128, 0);
  buf.writeUInt32BE(0xcffaedfe, 0);
  buf.writeUInt32LE(cpuType, 4);
  return buf;
};

const makeSyntheticMachOFatHeader = (cpuTypes) => {
  const buf = Buffer.alloc(128, 0);
  buf.writeUInt32BE(0xcafebabe, 0);
  buf.writeUInt32BE(cpuTypes.length, 4);
  cpuTypes.forEach((cpuType, idx) => {
    buf.writeUInt32BE(cpuType, 8 + idx * 20);
  });
  return buf;
};

const writeValidOverlayPair = (dir, payload = "synthetic-overlay-zst") => {
  fs.mkdirSync(dir, { recursive: true });
  const bytes = Buffer.from(payload, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  fs.writeFileSync(path.join(dir, OVERLAY_ARCHIVE_NAME), bytes);
  fs.writeFileSync(
    path.join(dir, OVERLAY_META_NAME),
    JSON.stringify({ overlayHash: "abc123def456", sha256, size: bytes.length }),
    "utf8",
  );
};

class MockDesktopChild extends EventEmitter {
  #exitOnKill;
  #exitCodeOnKill;
  #exitSignalOnKill;

  constructor({ pid = 4242, exitOnKill = true, exitCodeOnKill = 0, exitSignalOnKill = null } = {}) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killedWith = [];
    this.#exitOnKill = exitOnKill;
    this.#exitCodeOnKill = exitCodeOnKill;
    this.#exitSignalOnKill = exitSignalOnKill;
  }

  finish(code = 0, signal = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  kill(signal = "SIGTERM") {
    this.killedWith.push(signal);
    if (this.#exitOnKill) {
      queueMicrotask(() => this.finish(this.#exitCodeOnKill, this.#exitSignalOnKill ?? signal));
    }
    return true;
  }
}

const noDescendants = () => [];

const spawnWindowsProbe = ({ status, verdict, rows = "PROC|123|1|koma-studio-v2.exe" }) =>
  () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(`${rows}\nPROBE|${verdict}\n`));
      child.emit("close", status);
    });
    return child;
  };

const createVirtualClock = (start = 1_000_000) => {
  let now = start;
  return {
    nowImpl: () => now,
    sleepImpl: async (ms) => {
      now += ms;
    },
    advance: (ms) => {
      now += ms;
    },
  };
};

test("discoverDesktopArtifacts auto-discovers Windows, Linux, and macOS bundle outputs without repo overlay leak on Linux/macOS", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-discover-"));
  try {
    const releaseDir = path.join(tmpDir, "apps", "tauri", "src-tauri", "target", "release");
    const bundleDir = path.join(releaseDir, "bundle");
    fs.mkdirSync(path.join(bundleDir, "nsis"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "appimage"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "deb"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "dmg"), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, "macos", "KOMA Studio.app", "Contents", "MacOS"), { recursive: true });

    fs.writeFileSync(path.join(releaseDir, "koma-studio-v2.exe"), makeSyntheticPeHeader(0x8664));
    fs.writeFileSync(path.join(bundleDir, "nsis", "KOMA.Studio_1.7.1_x64-setup-tauri.exe"), makeSyntheticPeHeader(0x8664));
    fs.writeFileSync(path.join(bundleDir, "appimage", "KOMA.Studio_1.7.1_amd64-tauri.AppImage"), makeSyntheticElfHeader(0x003e));
    fs.writeFileSync(path.join(bundleDir, "deb", "KOMA.Studio_1.7.1_amd64-tauri.deb"), Buffer.alloc(128, 1));
    fs.writeFileSync(path.join(bundleDir, "dmg", "KOMA.Studio_1.7.1_aarch64-tauri.dmg"), Buffer.alloc(128, 2));
    fs.writeFileSync(
      path.join(bundleDir, "macos", "KOMA Studio.app", "Contents", "MacOS", "koma-studio-v2"),
      makeSyntheticMachOHeader(0x0100000c),
    );

    const win = discoverDesktopArtifacts({ repoRoot: tmpDir, platform: "win32" });
    assert.equal(win.expectedArch, "x64");
    assert.ok(win.binary?.endsWith("koma-studio-v2.exe"));
    assert.ok(win.nsisInstaller?.endsWith("-setup-tauri.exe"));

    const repoResourcesDir = path.join(tmpDir, "apps", "tauri", "src-tauri", "resources");
    const lin = discoverDesktopArtifacts({ repoRoot: tmpDir, platform: "linux" });
    assert.equal(lin.expectedArch, "x64");
    assert.ok(lin.appImage?.endsWith(".AppImage"));
    assert.ok(lin.debPackage?.endsWith(".deb"));
    assert.equal(
      lin.resourceRoots.includes(repoResourcesDir),
      false,
      "Linux distributed resourceRoots must never fall back to repo src-tauri/resources",
    );

    const mac = discoverDesktopArtifacts({ repoRoot: tmpDir, platform: "darwin" });
    assert.equal(mac.expectedArch, "arm64");
    assert.ok(mac.dmg?.endsWith(".dmg"));
    assert.ok(mac.appBundle?.endsWith(".app"));
    assert.ok(mac.appBinary?.endsWith("koma-studio-v2"));
    assert.equal(
      mac.resourceRoots.includes(repoResourcesDir),
      false,
      "macOS distributed resourceRoots must never fall back to repo src-tauri/resources",
    );
    assert.ok(mac.resourceRoots.every((r) => r.includes("Contents")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyBinaryArchitecture parses PE, ELF, Mach-O, and Fat Mach-O headers and rejects wrong arch or corruption", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-arch-"));
  try {
    const winX64 = path.join(tmpDir, "win-x64.exe");
    const winArm = path.join(tmpDir, "win-arm64.exe");
    const linX64 = path.join(tmpDir, "lin-x64");
    const linArm = path.join(tmpDir, "lin-arm64");
    const macArm = path.join(tmpDir, "mac-arm64");
    const macX64 = path.join(tmpDir, "mac-x64");
    const macFat = path.join(tmpDir, "mac-fat");
    const corrupt = path.join(tmpDir, "corrupt.bin");

    fs.writeFileSync(winX64, makeSyntheticPeHeader(0x8664));
    fs.writeFileSync(winArm, makeSyntheticPeHeader(0xaa64));
    fs.writeFileSync(linX64, makeSyntheticElfHeader(0x003e));
    fs.writeFileSync(linArm, makeSyntheticElfHeader(0x00b7));
    fs.writeFileSync(macArm, makeSyntheticMachOHeader(0x0100000c));
    fs.writeFileSync(macX64, makeSyntheticMachOHeader(0x01000007));
    fs.writeFileSync(macFat, makeSyntheticMachOFatHeader([0x01000007, 0x0100000c]));
    fs.writeFileSync(corrupt, Buffer.from("not-an-executable-at-all-padded-to-more-than-sixty-four-bytes-1234567890"));

    assert.equal(verifyBinaryArchitecture({ binaryPath: winX64, expectedArch: "x64", expectedFormat: "pe" }).ok, true);
    assert.equal(verifyBinaryArchitecture({ binaryPath: winArm, expectedArch: "x64", expectedFormat: "pe" }).ok, false);
    assert.equal(verifyBinaryArchitecture({ binaryPath: linX64, expectedArch: "x64", expectedFormat: "elf" }).ok, true);
    assert.equal(verifyBinaryArchitecture({ binaryPath: linArm, expectedArch: "x64", expectedFormat: "elf" }).ok, false);
    assert.equal(verifyBinaryArchitecture({ binaryPath: macArm, expectedArch: "arm64", expectedFormat: "macho" }).ok, true);
    assert.equal(verifyBinaryArchitecture({ binaryPath: macX64, expectedArch: "arm64", expectedFormat: "macho" }).ok, false);
    assert.equal(verifyBinaryArchitecture({ binaryPath: macFat, expectedArch: "arm64", expectedFormat: "macho" }).ok, true);
    assert.equal(verifyBinaryArchitecture({ binaryPath: corrupt, expectedArch: "x64", expectedFormat: "pe" }).ok, false);
    assert.equal(inspectBinaryHeaderArchitecture(Buffer.from([1, 2])).ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("inspectExtractedAppImage extracts payload and validates real ELF arch, embedded overlay, ldd deps, and temp cleanup", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-appimage-"));
  try {
    const fakeAppImage = path.join(tmpDir, "KOMA.Studio_1.7.1_amd64-tauri.AppImage");
    // Outer launcher is x64 ELF, but extracted payload can differ — must inspect extracted payload!
    fs.writeFileSync(fakeAppImage, makeSyntheticElfHeader(0x003e));

    const makeExtractor = ({ payloadMachine = 0x003e, includeOverlay = true, lddOut = "\tlibc.so.6 => /lib/libc.so.6\n" } = {}) => {
      let capturedExtractDir = null;
      const spawnSyncImpl = (cmd, args, opts) => {
        if (cmd === fakeAppImage && args[0] === "--appimage-extract") {
          capturedExtractDir = opts.cwd;
          const squash = path.join(opts.cwd, "squashfs-root");
          fs.mkdirSync(path.join(squash, "usr", "bin"), { recursive: true });
          fs.mkdirSync(path.join(squash, "usr", "lib"), { recursive: true });
          fs.writeFileSync(path.join(squash, "usr", "bin", "koma-studio-v2"), makeSyntheticElfHeader(payloadMachine));
          if (includeOverlay) {
            writeValidOverlayPair(path.join(squash, "usr", "lib", "koma-studio-v2", "resources"));
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd === "ldd") {
          assert.ok(args[0].includes("squashfs-root"), "ldd must inspect extracted app binary, not outer launcher");
          return { status: 0, stdout: lddOut, stderr: "" };
        }
        return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
      };
      return { spawnSyncImpl, getExtractDir: () => capturedExtractDir };
    };

    // 1. Valid extracted AppImage passes and cleans up temp extract directory
    const good = makeExtractor();
    const okRes = inspectExtractedAppImage({ appImagePath: fakeAppImage, spawnSyncImpl: good.spawnSyncImpl });
    assert.equal(okRes.ok, true, okRes.failures.join(" | "));
    assert.equal(fs.existsSync(good.getExtractDir()), false, "extract temp dir must be cleaned up");

    // 2. Missing embedded overlay inside squashfs-root fails (never falls back to repo!)
    const noOverlay = makeExtractor({ includeOverlay: false });
    const noOverlayRes = inspectExtractedAppImage({ appImagePath: fakeAppImage, spawnSyncImpl: noOverlay.spawnSyncImpl });
    assert.equal(noOverlayRes.ok, false);
    assert.ok(noOverlayRes.failures.some((m) => /bundled overlay pair.*not found/i.test(m)));
    assert.equal(fs.existsSync(noOverlay.getExtractDir()), false);

    // 3. Wrong-arch payload binary (arm64 inside x64 launcher) fails
    const badArch = makeExtractor({ payloadMachine: 0x00b7 });
    const badArchRes = inspectExtractedAppImage({ appImagePath: fakeAppImage, spawnSyncImpl: badArch.spawnSyncImpl });
    assert.equal(badArchRes.ok, false);
    assert.ok(badArchRes.failures.some((m) => /architecture mismatch.*arm64.*expected x64/i.test(m)));

    // 4. Missing .so dependency in ldd fails
    const badDeps = makeExtractor({ lddOut: "\tlibwebkit2gtk-4.1.so.0 => not found\n" });
    const badDepsRes = inspectExtractedAppImage({ appImagePath: fakeAppImage, spawnSyncImpl: badDeps.spawnSyncImpl });
    assert.equal(badDepsRes.ok, false);
    assert.ok(badDepsRes.failures.some((m) => /missing Linux shared libraries.*libwebkit2gtk/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verifyBundledOverlayPair, verifyNativeDependencies, verifyBundleSignature, and verifyDistributedPackage validate macOS/Linux contracts", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-pkg-"));
  try {
    const appDir = path.join(tmpDir, "KOMA Studio.app");
    const macBin = path.join(appDir, "Contents", "MacOS", "koma-studio-v2");
    const macRes = path.join(appDir, "Contents", "Resources", "resources");
    const macSig = path.join(appDir, "Contents", "_CodeSignature");
    fs.mkdirSync(path.dirname(macBin), { recursive: true });
    fs.mkdirSync(macSig, { recursive: true });
    fs.writeFileSync(macBin, makeSyntheticMachOHeader(0x0100000c));
    fs.writeFileSync(path.join(macSig, "CodeResources"), "<plist/>");
    writeValidOverlayPair(macRes);

    const macSpawnSync = (cmd) => {
      if (cmd === "otool") {
        return {
          status: 0,
          stdout: `${macBin}:\n\t/System/Library/Frameworks/WebKit.framework/Versions/A/WebKit\n\t/usr/lib/libSystem.B.dylib\n`,
          stderr: "",
        };
      }
      if (cmd === "codesign") {
        return { status: 0, stdout: "", stderr: "valid on disk\nsatisfies its Designated Requirement\n" };
      }
      return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    };

    const macOk = verifyDistributedPackage({
      platform: "darwin",
      binaryPath: macBin,
      appBundlePath: appDir,
      resourceRoots: [macRes],
      expectedArch: "arm64",
      spawnSyncImpl: macSpawnSync,
    });
    assert.equal(macOk.ok, true, macOk.failures.join(" | "));

    const macBadDeps = verifyNativeDependencies({
      binaryPath: macBin,
      platform: "darwin",
      spawnSyncImpl: () => ({
        status: 0,
        stdout: `${macBin}:\n\t/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib\n`,
        stderr: "",
      }),
    });
    assert.equal(macBadDeps.ok, false);
    assert.ok(macBadDeps.failures.some((m) => /non-system\/unbundled dylib/i.test(m)));

    const macBadSig = verifyBundleSignature({
      platform: "darwin",
      appBundlePath: appDir,
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "a sealed resource is missing or invalid" }),
    });
    assert.equal(macBadSig.ok, false);
    assert.ok(macBadSig.failures.some((m) => /codesign --verify --deep --strict failed/i.test(m)));

    fs.writeFileSync(path.join(macRes, OVERLAY_ARCHIVE_NAME), Buffer.from("tampered-overlay", "utf8"));
    const badOverlay = verifyBundledOverlayPair({ candidateDirs: [macRes] });
    assert.equal(badOverlay.ok, false);
    assert.ok(badOverlay.failures.some((m) => /sha256 mismatch/i.test(m)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildSmokeEnv isolates disposable profiles and redactSmokeDiagnostics scrubs secrets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-env-"));
  try {
    const offlineMac = buildSmokeEnv({ mode: "offline", profileDir: tmpDir, platform: "darwin", baseEnv: {} });
    assert.equal(offlineMac.env.MINI_BACKEND_ARTIFACTS_URL, OFFLINE_ARTIFACTS_URL);
    assert.equal(offlineMac.env.VITE_MINI_BACKEND_ARTIFACTS_URL, OFFLINE_ARTIFACTS_URL);
    assert.equal(offlineMac.env.HOME, path.join(tmpDir, "home"));

    const onlineWin = buildSmokeEnv({
      mode: "online",
      profileDir: tmpDir,
      platform: "win32",
      baseEnv: { MINI_BACKEND_ARTIFACTS_URL: OFFLINE_ARTIFACTS_URL },
    });
    assert.equal(onlineWin.env.MINI_BACKEND_ACCELERATION_PROFILE, "cpu");
    assert.equal(onlineWin.env.MINI_BACKEND_ARTIFACTS_URL, undefined);
    assert.equal(onlineWin.env.APPDATA, path.join(tmpDir, "roaming"));
    assert.equal(onlineWin.env.WEBVIEW2_USER_DATA_FOLDER, path.join(tmpDir, "webview2"));

    const scrubbed = redactSmokeDiagnostics(
      "x-koma-local-session=secret1234567890 Bearer abcdef.123 ghp_1234567890abcdef1234",
    );
    assert.equal(scrubbed.includes("secret1234567890"), false);
    assert.equal(scrubbed.includes("abcdef.123"), false);
    assert.equal(scrubbed.includes("ghp_1234567890abcdef1234"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("defaultCheckWindowResponsive queries full process tree (AppImage descendants), rejects invisible/frozen windows, and fails on probe errors", async () => {
  // 1. macOS osascript failure must return responsive: false + probeError: true
  const macProbeFail = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "darwin",
    listDescendantProcessesImpl: noDescendants,
    spawnSyncImpl: (cmd) =>
      cmd === "ps"
        ? { status: 0, stdout: "S+\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "osascript: System Events got an error: not authorized" },
  });
  assert.equal(macProbeFail.responsive, false);
  assert.equal(macProbeFail.probeError, true);
  assert.match(macProbeFail.reason, /osascript.*failed/i);

  // 2. macOS hidden/minimized window (VISIBLE:0) -> hasWindow: false; FROZEN -> responsive: false
  const macHidden = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "darwin",
    listDescendantProcessesImpl: noDescendants,
    spawnSyncImpl: (cmd) =>
      cmd === "ps"
        ? { status: 0, stdout: "S+\n", stderr: "" }
        : { status: 0, stdout: "VISIBLE:0\n", stderr: "" },
  });
  assert.equal(macHidden.responsive, true);
  assert.equal(macHidden.hasWindow, false);

  const macFrozen = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "darwin",
    listDescendantProcessesImpl: noDescendants,
    spawnSyncImpl: (cmd) =>
      cmd === "ps"
        ? { status: 0, stdout: "S+\n", stderr: "" }
        : { status: 0, stdout: "FROZEN\n", stderr: "" },
  });
  assert.equal(macFrozen.responsive, false);
  assert.match(macFrozen.reason, /Not Responding|frozen/i);

  // 3. Linux AppImage (APPIMAGE_EXTRACT_AND_RUN=1): root launcher PID 500 has NO window,
  //    descendant GUI PID 501 HAS a visible mapped window -> MUST PASS with hasWindow=true
  //    and explicitly document that UI hang detection is not verifiable under Xvfb.
  const appImageVisible = await defaultCheckWindowResponsive({
    pid: 500,
    platform: "linux",
    listDescendantProcessesImpl: () => [
      { pid: 501, ppid: 500, pgid: 500, command: "/tmp/.mount_KOMA/usr/bin/koma-studio-v2" },
    ],
    spawnSyncImpl: (cmd, args) => {
      if (cmd === "ps") return { status: 0, stdout: "Sl\n", stderr: "" };
      if (cmd === "xdotool" && args[0] === "search") {
        assert.ok(args.includes("--onlyvisible"), "xdotool search must filter to visible windows only");
        const queriedPid = args[args.indexOf("--pid") + 1];
        if (queriedPid === "500") return { status: 1, stdout: "", stderr: "" };
        if (queriedPid === "501") return { status: 0, stdout: "987654\n", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected ${cmd} ${args.join(" ")}` };
    },
  });
  assert.equal(appImageVisible.responsive, true);
  assert.equal(appImageVisible.hasWindow, true);
  assert.equal(appImageVisible.uiHangDetectionSupported, false);
  assert.equal(appImageVisible.uiHangDetectionNote, LINUX_XVFB_UI_HANG_NOTE);

  // 4. Linux descendant window owner in zombie/stopped state -> MUST FAIL (responsive: false)
  const linUnhealthyOwner = await defaultCheckWindowResponsive({
    pid: 500,
    platform: "linux",
    listDescendantProcessesImpl: () => [
      { pid: 501, ppid: 500, pgid: 500, command: "/tmp/.mount_KOMA/usr/bin/koma-studio-v2" },
    ],
    spawnSyncImpl: (cmd, args) => {
      if (cmd === "ps") {
        const queriedPid = args[args.indexOf("-p") + 1];
        return { status: 0, stdout: queriedPid === "501" ? "Z\n" : "Sl\n", stderr: "" };
      }
      if (cmd === "xdotool" && args[0] === "search") {
        const queriedPid = args[args.indexOf("--pid") + 1];
        return queriedPid === "501"
          ? { status: 0, stdout: "987654\n", stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(linUnhealthyOwner.responsive, false);
  assert.equal(linUnhealthyOwner.hasWindow, false);
  assert.match(linUnhealthyOwner.reason, /owner PID 501 unhealthy/i);

  // 5. Linux xdotool display error -> responsive: false + probeError: true
  const linDisplayErr = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "linux",
    listDescendantProcessesImpl: noDescendants,
    spawnSyncImpl: (cmd) =>
      cmd === "ps"
        ? { status: 0, stdout: "Sl\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "Error: Can't open display: (null)" },
  });
  assert.equal(linDisplayErr.responsive, false);
  assert.equal(linDisplayErr.probeError, true);

  // 6. Linux invisible/unmapped windows only (--onlyvisible returns empty) -> hasWindow: false
  const linInvisible = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "linux",
    listDescendantProcessesImpl: noDescendants,
    spawnSyncImpl: (cmd) =>
      cmd === "ps"
        ? { status: 0, stdout: "Sl\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "" },
  });
  assert.equal(linInvisible.responsive, true);
  assert.equal(linInvisible.hasWindow, false);

  // 7. Windows HUNG, FROZEN, invisible (ALIVE:0), and visible responsive (ALIVE:1).
  // One pwsh invocation covers the process tree and the window verdict.
  const winHung = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "win32",
    spawnImpl: spawnWindowsProbe({ status: 2, verdict: "HUNG:123" }),
  });
  assert.equal(winHung.responsive, false);
  const winFrozen = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "win32",
    spawnImpl: spawnWindowsProbe({ status: 2, verdict: "FROZEN:123" }),
  });
  assert.equal(winFrozen.responsive, false);

  const winHidden = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "win32",
    spawnImpl: spawnWindowsProbe({ status: 0, verdict: "ALIVE:0" }),
  });
  assert.equal(winHidden.responsive, true);
  assert.equal(winHidden.hasWindow, false);

  const winAlive = await defaultCheckWindowResponsive({
    pid: 123,
    platform: "win32",
    spawnImpl: spawnWindowsProbe({
      status: 0,
      verdict: "ALIVE:1",
      rows: "PROC|123|1|koma-studio-v2.exe\nPROC|456|123|msedgewebview2.exe",
    }),
  });
  assert.equal(winAlive.responsive, true);
  assert.equal(winAlive.hasWindow, true);
  assert.deepEqual(
    winAlive.descendants.map((proc) => proc.pid),
    [456],
  );
});

test("runOfflineSmokeCycles executes 4 cycles >=60s, enforces responsive window observations, records optional failure evidence, and reopens cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-offline-cycles-"));
  try {
    const clock = createVirtualClock();
    const spawnedEnvs = [];
    const stoppedPids = [];
    let spawnCount = 0;

    const result = await runOfflineSmokeCycles({
      binaryPath: path.join(tmpDir, "koma-studio-v2"),
      platform: "darwin",
      runs: 4,
      durationMs: 60_000,
      pollIntervalMs: 10_000,
      profileDir: path.join(tmpDir, "profile"),
      baseEnv: {},
      nowImpl: clock.nowImpl,
      sleepImpl: clock.sleepImpl,
      spawnImpl: (_bin, _args, opts) => {
        spawnCount += 1;
        spawnedEnvs.push(opts.env);
        const child = new MockDesktopChild({ pid: 5000 + spawnCount });
        if (spawnCount === 1) {
          queueMicrotask(() => {
            child.stderr.emit(
              "data",
              Buffer.from("WARN mini-backend-runtime: startup runtime unavailable (https://runtime.invalid/); continuing without local backend.\n"),
            );
          });
        }
        return child;
      },
      checkWindowResponsive: async ({ pid }) => ({
        responsive: true,
        hasWindow: true,
        probeError: false,
        detail: `pid=${pid} responsive`,
      }),
      stopProcessTreeImpl: async (child) => {
        stoppedPids.push(child.pid);
        child.finish(0, "SIGTERM");
        return { clean: true, forced: false, survivingDescendants: [], code: 0, signal: "SIGTERM" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.runs.length, 4);
    assert.equal(result.reopenedCleanly, true);
    assert.equal(result.uiHangDetection.supported, true);
    assert.deepEqual(stoppedPids, [5001, 5002, 5003, 5004]);
    assert.ok(spawnedEnvs.every((e) => e.MINI_BACKEND_ARTIFACTS_URL === OFFLINE_ARTIFACTS_URL));
    assert.equal(result.runs[0].optionalFailureEvidence.observed, true);
    assert.match(result.runs[0].optionalFailureEvidence.excerpt, /startup runtime unavailable/i);
    assert.equal(result.runs[1].optionalFailureEvidence.observed, false);
    assert.ok(result.runs.every((r) => r.elapsedMs >= 60_000 && r.windowObserved && r.responsiveWindowObservations >= 6));

    // Linux offline cycles explicitly record Xvfb UI-hang limitation in result metadata
    const linClock = createVirtualClock();
    const linRes = await runOfflineSmokeCycles({
      binaryPath: path.join(tmpDir, "koma-studio-v2"),
      platform: "linux",
      runs: 1,
      durationMs: 10_000,
      pollIntervalMs: 5_000,
      profileDir: path.join(tmpDir, "profile-lin"),
      baseEnv: {},
      nowImpl: linClock.nowImpl,
      sleepImpl: linClock.sleepImpl,
      spawnImpl: () => new MockDesktopChild({ pid: 5500 }),
      checkWindowResponsive: async () => ({
        responsive: true,
        hasWindow: true,
        probeError: false,
        uiHangDetectionSupported: false,
        uiHangDetectionNote: LINUX_XVFB_UI_HANG_NOTE,
      }),
      stopProcessTreeImpl: async (child) => {
        child.finish(0, "SIGTERM");
        return { clean: true, forced: false, survivingDescendants: [], code: 0, signal: "SIGTERM" };
      },
    });
    assert.equal(linRes.ok, true);
    assert.equal(linRes.uiHangDetection.supported, false);
    assert.equal(linRes.uiHangDetection.note, LINUX_XVFB_UI_HANG_NOTE);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runOfflineSmokeCycles fails on no window, probe error, hung app, premature SIGABRT, panic log, or forced SIGKILL", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-failures-"));
  try {
    // 1. No window ever observed (process alive, hasWindow always false) -> MUST FAIL
    const clockNoWin = createVirtualClock();
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "linux",
          runs: 1,
          durationMs: 20_000,
          pollIntervalMs: 5_000,
          nowImpl: clockNoWin.nowImpl,
          sleepImpl: clockNoWin.sleepImpl,
          spawnImpl: () => new MockDesktopChild({ pid: 6000 }),
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: false, probeError: false }),
          stopProcessTreeImpl: async (child) => {
            child.finish(0, "SIGTERM");
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /responsive window not sufficiently observed \(0\/2/i,
    );

    // 2. Window probe error -> MUST FAIL immediately
    const clockProbeErr = createVirtualClock();
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "darwin",
          runs: 1,
          durationMs: 20_000,
          pollIntervalMs: 5_000,
          nowImpl: clockProbeErr.nowImpl,
          sleepImpl: clockProbeErr.sleepImpl,
          spawnImpl: () => new MockDesktopChild({ pid: 6010 }),
          checkWindowResponsive: async () => ({
            responsive: false,
            hasWindow: false,
            probeError: true,
            reason: "osascript failed",
          }),
          stopProcessTreeImpl: async (child) => {
            child.finish(0, "SIGTERM");
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /window\/process unresponsive or probe failed.*osascript failed/i,
    );

    // 3. Forced SIGKILL shutdown -> MUST FAIL (never treated as clean exit!)
    const clockKill = createVirtualClock();
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "darwin",
          runs: 1,
          durationMs: 10_000,
          pollIntervalMs: 5_000,
          nowImpl: clockKill.nowImpl,
          sleepImpl: clockKill.sleepImpl,
          spawnImpl: () => new MockDesktopChild({ pid: 6011 }),
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          stopProcessTreeImpl: async (child) => {
            child.finish(null, "SIGKILL");
            return { clean: false, forced: true, survivingDescendants: [], code: null, signal: "SIGKILL" };
          },
        }),
      /did not exit cleanly \(forced=true/i,
    );

    // 4. Premature SIGABRT abort + cleanup
    const clockAbort = createVirtualClock();
    const cleanedAbort = [];
    let abortChild = null;
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "darwin",
          runs: 4,
          durationMs: 60_000,
          pollIntervalMs: 10_000,
          nowImpl: clockAbort.nowImpl,
          sleepImpl: async (ms) => {
            clockAbort.advance(ms);
            abortChild?.finish(null, "SIGABRT");
          },
          spawnImpl: () => {
            abortChild = new MockDesktopChild({ pid: 6001 });
            return abortChild;
          },
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          stopProcessTreeImpl: async (child) => {
            cleanedAbort.push(child.pid);
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /exited prematurely.*signal=SIGABRT/i,
    );
    assert.deepEqual(cleanedAbort, [6001]);

    // 5. panic-*.log written during run
    const clockPanic = createVirtualClock();
    const profilePanic = path.join(tmpDir, "profile-panic");
    const pathsPanic = resolveDisposableAppPaths({ profileDir: profilePanic, platform: "darwin" });
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "darwin",
          runs: 1,
          durationMs: 20_000,
          pollIntervalMs: 5_000,
          profileDir: profilePanic,
          nowImpl: clockPanic.nowImpl,
          sleepImpl: async (ms) => {
            clockPanic.advance(ms);
            fs.writeFileSync(path.join(pathsPanic.logDir, "panic-1700000000.log"), "panic in a function that cannot unwind\n");
          },
          spawnImpl: () => new MockDesktopChild({ pid: 6002 }),
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          stopProcessTreeImpl: async (child) => {
            child.finish(0, "SIGTERM");
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /panic log detected.*cannot unwind/i,
    );
    // 6. Unclean exits during graceful shutdown (SIGABRT, external SIGKILL, non-zero exit code) -> MUST FAIL
    for (const [label, exitCode, exitSignal, pattern] of [
      ["SIGABRT", null, "SIGABRT", /did not exit cleanly.*SIGABRT/i],
      ["external SIGKILL", null, "SIGKILL", /did not exit cleanly.*SIGKILL/i],
      ["error exit code 1", 1, null, /did not exit cleanly.*code=1/i],
    ]) {
      const clockUnclean = createVirtualClock();
      await assert.rejects(
        () =>
          runOfflineSmokeCycles({
            binaryPath: path.join(tmpDir, "koma-studio-v2"),
            platform: "darwin",
            runs: 1,
            durationMs: 10_000,
            pollIntervalMs: 5_000,
            nowImpl: clockUnclean.nowImpl,
            sleepImpl: clockUnclean.sleepImpl,
            listDescendantProcessesImpl: () => [],
            spawnImpl: () => new MockDesktopChild({ pid: 6020, exitOnKill: false }),
            checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
            stopProcessTreeImpl: (child, opts) =>
              stopDesktopProcessTree(child, {
                ...opts,
                gracefulShutdownMs: 100,
                killTimeoutMs: 100,
                listDescendantProcessesImpl: () => [],
                isPidAliveImpl: () => false,
                killSignalImpl: (_targetPid, sig) => {
                  if (sig === "SIGTERM") {
                    queueMicrotask(() => child.finish(exitCode, exitSignal));
                  }
                },
              }),
          }),
        pattern,
        `runOfflineSmokeCycles must fail on ${label} during shutdown`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stopDesktopProcessTree enforces strict clean graceful exits, kills main process even on enumeration failure, and rejects surviving sidecars", async () => {
  // 0. isCleanGracefulExit contract (POSIX & Windows)
  assert.equal(isCleanGracefulExit({ code: 0, signal: null, platform: "darwin", harnessSignaled: true }), true);
  assert.equal(isCleanGracefulExit({ code: null, signal: "SIGTERM", platform: "darwin", harnessSignaled: true }), true);
  assert.equal(isCleanGracefulExit({ code: null, signal: "SIGABRT", platform: "darwin", harnessSignaled: true }), false);
  assert.equal(isCleanGracefulExit({ code: null, signal: "SIGKILL", platform: "darwin", harnessSignaled: true }), false);
  assert.equal(isCleanGracefulExit({ code: 1, signal: null, platform: "darwin", harnessSignaled: true }), false);
  assert.equal(isCleanGracefulExit({ code: null, signal: "SIGTERM", platform: "darwin", harnessSignaled: false }), false);
  assert.equal(isCleanGracefulExit({ code: 0, signal: null, platform: "win32", harnessSignaled: true }), true);
  assert.equal(
    isCleanGracefulExit({ code: null, signal: "SIGTERM", platform: "win32", harnessSignaled: true }),
    false,
    "Windows SIGTERM (TerminateProcess via child.kill) must NEVER be classified as clean",
  );

  // 0b. Windows shutdown paths: graceful taskkill (WM_CLOSE) -> clean; child.kill() / taskkill failure fallback -> forced & unclean
  const winGracefulChild = new MockDesktopChild({ pid: 7050, exitOnKill: false });
  const winGracefulRes = await stopDesktopProcessTree(winGracefulChild, {
    platform: "win32",
    gracefulShutdownMs: 50,
    killTimeoutMs: 50,
    listDescendantProcessesImpl: () => [],
    isPidAliveImpl: () => false,
    spawnSyncImpl: (cmd, args) => {
      if (cmd === "taskkill" && !args.includes("/F")) {
        queueMicrotask(() => winGracefulChild.finish(0, null));
        return { status: 0, stdout: "SUCCESS: Sent termination signal", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    },
  });
  assert.equal(winGracefulRes.clean, true);
  assert.equal(winGracefulRes.forced, false);

  const winChildKillChild = new MockDesktopChild({ pid: 7051, exitOnKill: false });
  const winChildKillRes = await stopDesktopProcessTree(winChildKillChild, {
    platform: "win32",
    gracefulShutdownMs: 50,
    killTimeoutMs: 50,
    listDescendantProcessesImpl: () => [],
    isPidAliveImpl: () => false,
    spawnSyncImpl: (cmd, args) => {
      if (cmd === "taskkill" && !args.includes("/F")) {
        // Simulates Node child.kill("SIGTERM") -> TerminateProcess exit with signal="SIGTERM"
        queueMicrotask(() => winChildKillChild.finish(null, "SIGTERM"));
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
  });
  assert.equal(winChildKillRes.clean, false, "Windows TerminateProcess/signal exit must NOT be clean");
  assert.equal(winChildKillRes.forced, true);
  assert.match(winChildKillRes.uncleanReason, /TerminateProcess/i);

  const winFallbackCalls = [];
  const winFallbackChild = new MockDesktopChild({ pid: 7052, exitOnKill: true, exitCodeOnKill: null, exitSignalOnKill: "SIGKILL" });
  const winFallbackRes = await stopDesktopProcessTree(winFallbackChild, {
    platform: "win32",
    gracefulShutdownMs: 50,
    killTimeoutMs: 50,
    listDescendantProcessesImpl: () => [],
    isPidAliveImpl: () => false,
    spawnSyncImpl: (cmd, args) => {
      winFallbackCalls.push([cmd, ...args]);
      // Both graceful taskkill and forced taskkill fail -> falls back to child.kill("SIGKILL")
      return { status: 128, stdout: "", stderr: "ERROR: The process could not be terminated." };
    },
  });
  assert.equal(winFallbackRes.clean, false, "Windows taskkill failure fallback must NOT be clean");
  assert.equal(winFallbackRes.forced, true);
  assert.match(winFallbackRes.uncleanReason, /Windows graceful taskkill \(WM_CLOSE\) failed/i);
  assert.deepEqual(winFallbackChild.killedWith, ["SIGKILL"]);
  assert.ok(winFallbackCalls.some((c) => c[0] === "taskkill" && !c.includes("/F")));
  assert.ok(winFallbackCalls.some((c) => c[0] === "taskkill" && c.includes("/F")));

  // Also verify runOfflineSmokeCycles fails on Windows when graceful taskkill falls back to forced termination
  const tmpWinDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-win-shutdown-"));
  try {
    const winClock = createVirtualClock();
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpWinDir, "koma-studio-v2.exe"),
          platform: "win32",
          runs: 1,
          durationMs: 10_000,
          pollIntervalMs: 5_000,
          nowImpl: winClock.nowImpl,
          sleepImpl: winClock.sleepImpl,
          listDescendantProcessesImpl: () => [],
          spawnImpl: () =>
            new MockDesktopChild({ pid: 7053, exitOnKill: true, exitCodeOnKill: null, exitSignalOnKill: "SIGKILL" }),
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          stopProcessTreeImpl: (child, opts) =>
            stopDesktopProcessTree(child, {
              ...opts,
              gracefulShutdownMs: 50,
              killTimeoutMs: 50,
              listDescendantProcessesImpl: () => [],
              isPidAliveImpl: () => false,
              spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "taskkill failed" }),
            }),
        }),
      /did not exit cleanly \(forced=true.*Windows graceful taskkill/i,
    );
  } finally {
    fs.rmSync(tmpWinDir, { recursive: true, force: true });
  }

  // 1. Expected graceful exits (code 0 and harness-sent SIGTERM) -> clean=true
  for (const [code, signal] of [
    [0, null],
    [null, "SIGTERM"],
  ]) {
    const goodChild = new MockDesktopChild({ pid: 7000, exitOnKill: false });
    const goodRes = await stopDesktopProcessTree(goodChild, {
      platform: "darwin",
      gracefulShutdownMs: 50,
      killTimeoutMs: 50,
      listDescendantProcessesImpl: () => [],
      isPidAliveImpl: () => false,
      killSignalImpl: (_targetPid, sig) => {
        if (sig === "SIGTERM") queueMicrotask(() => goodChild.finish(code, signal));
      },
    });
    assert.equal(goodRes.clean, true);
    assert.equal(goodRes.forced, false);
  }

  // 2. Abnormal exits during graceful phase (SIGABRT, external SIGKILL, non-zero code) -> clean=false!
  for (const [code, signal] of [
    [null, "SIGABRT"],
    [null, "SIGKILL"],
    [134, null],
  ]) {
    const badChild = new MockDesktopChild({ pid: 7005, exitOnKill: false });
    const badRes = await stopDesktopProcessTree(badChild, {
      platform: "linux",
      gracefulShutdownMs: 50,
      killTimeoutMs: 50,
      listDescendantProcessesImpl: () => [],
      isPidAliveImpl: () => false,
      killSignalImpl: (_targetPid, sig) => {
        if (sig === "SIGTERM") queueMicrotask(() => badChild.finish(code, signal));
      },
    });
    assert.equal(badRes.clean, false, `graceful exit code=${code} signal=${signal} must NOT be clean`);
    assert.equal(badRes.forced, false);
    assert.match(badRes.uncleanReason, /unexpected exit during graceful shutdown/i);
  }

  // 3. Escalates to SIGKILL when SIGTERM is ignored -> clean MUST be false, forced MUST be true
  const signals = [];
  const stubborn = new MockDesktopChild({ pid: 7001, exitOnKill: false });
  const res = await stopDesktopProcessTree(stubborn, {
    platform: "darwin",
    gracefulShutdownMs: 15,
    killTimeoutMs: 100,
    listDescendantProcessesImpl: () => [],
    isPidAliveImpl: () => false,
    killSignalImpl: (targetPid, sig) => {
      signals.push([targetPid, sig]);
      if (sig === "SIGKILL") {
        queueMicrotask(() => stubborn.finish(null, "SIGKILL"));
      }
    },
  });
  assert.equal(res.clean, false, "SIGKILL must NEVER be classified as clean=true");
  assert.equal(res.forced, true);
  assert.deepEqual(signals, [
    [-7001, "SIGTERM"],
    [-7001, "SIGKILL"],
  ]);

  // 4. Descendant enumeration failure MUST NOT skip terminating main process or tracked PIDs, AND must still fail!
  const enumFailSignals = [];
  const enumFailChild = new MockDesktopChild({ pid: 7200, exitOnKill: false });
  await assert.rejects(
    () =>
      stopDesktopProcessTree(enumFailChild, {
        platform: "linux",
        gracefulShutdownMs: 50,
        killTimeoutMs: 50,
        extraTrackedPids: [7201],
        listDescendantProcessesImpl: () => {
          throw new Error("ps failed: EAGAIN");
        },
        isPidAliveImpl: () => false,
        killSignalImpl: (targetPid, sig) => {
          enumFailSignals.push([targetPid, sig]);
          if (targetPid === -7200 && sig === "SIGTERM") {
            queueMicrotask(() => enumFailChild.finish(0, "SIGTERM"));
          }
        },
      }),
    /Process tree enumeration failed during shutdown \(main process 7200 terminated\): ps failed: EAGAIN/i,
  );
  assert.deepEqual(enumFailSignals, [
    [-7200, "SIGTERM"],
    [7201, "SIGTERM"],
  ]);
  assert.equal(enumFailChild.exitCode, 0, "main process must still be terminated when enumeration fails");

  // 5. Main process exits cleanly on SIGTERM, but a sidecar descendant (7999) survives both SIGTERM and SIGKILL -> THROWS!
  const mainWithLeakedSidecar = new MockDesktopChild({ pid: 7100, exitOnKill: false });
  await assert.rejects(
    () =>
      stopDesktopProcessTree(mainWithLeakedSidecar, {
        platform: "linux",
        gracefulShutdownMs: 20,
        killTimeoutMs: 20,
        listDescendantProcessesImpl: () => [{ pid: 7999, ppid: 7100, pgid: 7100, command: "python3.12 app.py" }],
        isPidAliveImpl: ({ pid }) => pid === 7999,
        killSignalImpl: (targetPid, sig) => {
          if ((targetPid === -7100 || targetPid === 7100) && sig === "SIGTERM") {
            queueMicrotask(() => mainWithLeakedSidecar.finish(0, "SIGTERM"));
          }
        },
      }),
    /surviving descendants=\[7999\]/i,
  );

  // 6. listDescendantProcesses parses real POSIX ps output including reparented pgid members and grandchildren
  const psOutput = [
    "  100     1   100 /usr/bin/koma-studio-v2",
    "  101   100   100 /opt/engine/bin/python3.12 /opt/overlay/app.py",
    "  102   101   100 /opt/engine/bin/python3.12 worker",
    "  200     1   200 /usr/bin/unrelated-app",
  ].join("\n");
  const found = await listDescendantProcesses({
    rootPid: 100,
    platform: "linux",
    spawnSyncImpl: () => ({ status: 0, stdout: psOutput, stderr: "" }),
  });
  assert.deepEqual(
    found.map((p) => p.pid).toSorted((a, b) => a - b),
    [101, 102],
  );

  // 7. Windows phase 1 sends WM_CLOSE to the GUI root only. /T /F stays in the forced phase.
  const winTreeCalls = [];
  const winTreeChild = new MockDesktopChild({ pid: 7060, exitOnKill: false });
  const winTreeRes = await stopDesktopProcessTree(winTreeChild, {
    platform: "win32",
    gracefulShutdownMs: 50,
    killTimeoutMs: 50,
    listDescendantProcessesImpl: async () => [],
    isPidAliveImpl: () => false,
    spawnSyncImpl: (cmd, args) => {
      winTreeCalls.push([cmd, ...args]);
      if (cmd === "taskkill" && !args.includes("/F")) {
        queueMicrotask(() => winTreeChild.finish(0, null));
        return { status: 0, stdout: "SUCCESS", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unexpected forced kill" };
    },
  });
  assert.equal(winTreeRes.clean, true);
  assert.equal(winTreeRes.forced, false);
  assert.deepEqual(
    winTreeCalls.filter((call) => call[0] === "taskkill"),
    [["taskkill", "/PID", "7060"]],
  );

  const winForcedCalls = [];
  const winForcedChild = new MockDesktopChild({ pid: 7070, exitOnKill: false });
  const winForcedRes = await stopDesktopProcessTree(winForcedChild, {
    platform: "win32",
    gracefulShutdownMs: 20,
    killTimeoutMs: 20,
    listDescendantProcessesImpl: async () => [],
    isPidAliveImpl: () => false,
    spawnSyncImpl: (cmd, args) => {
      winForcedCalls.push([cmd, ...args]);
      if (args.includes("/F")) {
        queueMicrotask(() => winForcedChild.finish(1, null));
      }
      return { status: args.includes("/F") ? 0 : 1, stdout: "", stderr: "graceful refused" };
    },
  });
  assert.equal(winForcedRes.clean, false);
  assert.equal(winForcedRes.forced, true);
  assert.deepEqual(winForcedCalls[0], ["taskkill", "/PID", "7070"]);
  assert.ok(winForcedCalls.some((call) => call.includes("/T") && call.includes("/F")));
  assert.equal(
    winForcedCalls.filter((call) => !call.includes("/F")).some((call) => call.includes("/T")),
    false,
  );
});

test("runOnlineThenOfflineCacheSmoke verifies backend process-tree ownership and rejects surviving Phase 1 or alien backends", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-online-cache-"));
  try {
    const profileDir = path.join(tmpDir, "profile");
    const appPaths = resolveDisposableAppPaths({ profileDir, platform: "linux" });

    const expectedCachedPythonBin = path.resolve(
      appPaths.appDataDir,
      "mini-backend-runtimes",
      "engines",
      "v1-1.0.0",
      "cpu",
      "bin",
      "python3.12",
    );

    assert.equal(
      commandUsesExpectedInterpreter(`${expectedCachedPythonBin} /opt/overlay/app.py`, expectedCachedPythonBin, "linux"),
      true,
    );
    assert.equal(
      commandUsesExpectedInterpreter("/usr/bin/python3.12 /opt/overlay/app.py", expectedCachedPythonBin, "linux"),
      false,
    );
    assert.equal(
      commandUsesExpectedInterpreter("/opt/other/mini-backend --serve", expectedCachedPythonBin, "linux"),
      false,
    );

    const writeInstalledCpuCache = () => {
      const runtimesRoot = path.join(appPaths.appDataDir, "mini-backend-runtimes");
      const engineDir = path.join(runtimesRoot, "engines", "v1-1.0.0", "cpu", "bin");
      const overlayDir = path.join(runtimesRoot, "overlays", "abc123");
      fs.mkdirSync(engineDir, { recursive: true });
      fs.mkdirSync(overlayDir, { recursive: true });
      fs.writeFileSync(path.join(engineDir, "python3.12"), "fake-python", "utf8");
      fs.writeFileSync(
        path.join(runtimesRoot, "layered-state.json"),
        JSON.stringify({
          schemaVersion: 3,
          activeProfile: "cpu",
          engineAbi: "v1",
          engineVersion: "1.0.0",
          pythonEntry: "bin/python3.12",
          activeOverlayHash: "abc123",
          updatedAt: 1700000000,
        }),
        "utf8",
      );
    };

    // 1. Happy path using the REAL defaultCheckOwnedBackendReady with simulated ps + lsof + fetch!
    const clock = createVirtualClock();
    const liveTable = new Map(); // pid -> { ppid, pgid, command, port }
    let launchNum = 0;
    let pollStep = 0;
    const launchEnvs = [];

    const mockSpawnSync = (cmd, args) => {
      if (cmd === "ps") {
        const lines = [...liveTable.entries()].map(
          ([pid, info]) => `${pid} ${info.ppid} ${info.pgid} ${info.command}`,
        );
        return { status: 0, stdout: lines.join("\n"), stderr: "" };
      }
      if (cmd === "lsof") {
        const pIdx = args.indexOf("-p");
        const asked = new Set(args[pIdx + 1].split(",").map((s) => Number.parseInt(s, 10)));
        const lines = [];
        for (const [pid, info] of liveTable.entries()) {
          if (asked.has(pid) && info.port) {
            lines.push(`p${pid}`, `n127.0.0.1:${info.port}`);
          }
        }
        return { status: lines.length > 0 ? 0 : 1, stdout: lines.join("\n"), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
    };

    const result = await runOnlineThenOfflineCacheSmoke({
      binaryPath: path.join(tmpDir, "koma-studio-v2"),
      platform: "linux",
      profileDir,
      onlineTimeoutMs: 60_000,
      offlineDurationMs: 15_000,
      pollIntervalMs: 5_000,
      baseEnv: {},
      nowImpl: clock.nowImpl,
      spawnSyncImpl: mockSpawnSync,
      isPidAliveImpl: ({ pid }) => liveTable.has(pid),
      sleepImpl: async (ms) => {
        clock.advance(ms);
        pollStep += 1;
        if (launchNum === 1 && pollStep === 2) {
          writeInstalledCpuCache();
          liveTable.set(9101, {
            ppid: 8101,
            pgid: 8101,
            command: `${appPaths.appDataDir}/mini-backend-runtimes/engines/v1-1.0.0/cpu/bin/python3.12 app.py`,
            port: 8001,
          });
        }
        if (launchNum === 2 && !liveTable.has(9102)) {
          liveTable.set(9102, {
            ppid: 8102,
            pgid: 8102,
            command: `${appPaths.appDataDir}/mini-backend-runtimes/engines/v1-1.0.0/cpu/bin/python3.12 app.py`,
            port: 8001,
          });
        }
      },
      spawnImpl: (_bin, _args, opts) => {
        launchNum += 1;
        launchEnvs.push(opts.env);
        const appPid = 8100 + launchNum;
        liveTable.set(appPid, { ppid: 1, pgid: appPid, command: "koma-studio-v2", port: null });
        return new MockDesktopChild({ pid: appPid });
      },
      checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
      checkOwnedBackendReady: (args) =>
        defaultCheckOwnedBackendReady({
          ...args,
          spawnSyncImpl: mockSpawnSync,
          fetchImpl: async () => ({ ok: true, status: 200 }),
        }),
      stopProcessTreeImpl: async (child, opts) => {
        liveTable.delete(child.pid);
        for (const p of opts.extraTrackedPids ?? []) liveTable.delete(p);
        child.finish(0, "SIGTERM");
        return { clean: true, forced: false, survivingDescendants: [], code: 0, signal: "SIGTERM" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.online.ready.backendPid, 9101);
    assert.equal(result.offlineCached.ready.backendPid, 9102);
    assert.ok(
      result.offlineCached.backendLivenessChecks >= 3,
      `offline phase must keep verifying backend liveness until end of cycle (got ${result.offlineCached.backendLivenessChecks})`,
    );
    assert.notEqual(result.online.ready.backendPid, result.offlineCached.ready.backendPid);
    assert.equal(launchEnvs[0].MINI_BACKEND_ACCELERATION_PROFILE, "cpu");
    assert.equal(launchEnvs[1].MINI_BACKEND_ARTIFACTS_URL, OFFLINE_ARTIFACTS_URL);

    // 2. Surviving Phase 1 backend on port 8001 MUST FAIL (cannot falsely pass Phase 2!)
    const clockLeak = createVirtualClock();
    const leakTable = new Map();
    let leakLaunch = 0;
    const leakSpawnSync = (cmd, args) => {
      if (cmd === "ps") {
        return {
          status: 0,
          stdout: [...leakTable.entries()].map(([p, i]) => `${p} ${i.ppid} ${i.pgid} ${i.command}`).join("\n"),
          stderr: "",
        };
      }
      if (cmd === "lsof") {
        const pIdx = args.indexOf("-p");
        const asked = new Set(args[pIdx + 1].split(",").map((s) => Number.parseInt(s, 10)));
        const lines = [];
        for (const [pid, info] of leakTable.entries()) {
          if (asked.has(pid) && info.port) lines.push(`p${pid}`, `n127.0.0.1:${info.port}`);
        }
        return { status: lines.length > 0 ? 0 : 1, stdout: lines.join("\n"), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };

    await assert.rejects(
      () =>
        runOnlineThenOfflineCacheSmoke({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "linux",
          profileDir,
          onlineTimeoutMs: 20_000,
          offlineDurationMs: 10_000,
          pollIntervalMs: 5_000,
          baseEnv: {},
          nowImpl: clockLeak.nowImpl,
          sleepImpl: clockLeak.sleepImpl,
          spawnSyncImpl: leakSpawnSync,
          isPidAliveImpl: ({ pid }) => leakTable.has(pid),
          spawnImpl: () => {
            leakLaunch += 1;
            const appPid = 9500 + leakLaunch;
            leakTable.set(appPid, { ppid: 1, pgid: appPid, command: "koma-studio-v2", port: null });
            if (leakLaunch === 1) {
              leakTable.set(9601, {
                ppid: appPid,
                pgid: appPid,
                command: `${expectedCachedPythonBin} app.py`,
                port: 8001,
              });
            }
            return new MockDesktopChild({ pid: appPid });
          },
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          checkOwnedBackendReady: (args) =>
            defaultCheckOwnedBackendReady({
              ...args,
              spawnSyncImpl: leakSpawnSync,
              fetchImpl: async () => ({ ok: true, status: 200 }),
            }),
          stopProcessTreeImpl: async (child) => {
            // Buggy shutdown deletes app PID but leaves Phase 1 backend 9601 alive on port 8001!
            leakTable.delete(child.pid);
            child.finish(0, "SIGTERM");
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /Phase 1 process\(es\) survived shutdown before offline reopen: \[9601\]/i,
    );

    // 3. Wrong interpreter outside expected cached CPU runtime (even inside app tree & returning HTTP 200) -> MUST FAIL!
    const wrongInterpCheck = await defaultCheckOwnedBackendReady({
      appPid: 8888,
      expectedPythonBin: expectedCachedPythonBin,
      forbiddenPids: [],
      platform: "linux",
      spawnSyncImpl: (cmd) => {
        if (cmd === "ps") {
          return {
            status: 0,
            stdout: "8888 1 8888 koma-studio-v2\n8889 8888 8888 /usr/bin/python3.12 /tmp/app.py\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "p8889\nn127.0.0.1:8001\n", stderr: "" };
      },
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(wrongInterpCheck.ready, false);
    assert.equal(wrongInterpCheck.owned, false);
    assert.match(wrongInterpCheck.detail, /did not use expected cached CPU interpreter/i);

    // 4. Alien backend PID 7777 on port 8001 (outside Phase 2 app tree 8888) MUST NOT pass readiness
    const alienCheck = await defaultCheckOwnedBackendReady({
      appPid: 8888,
      expectedPythonBin: expectedCachedPythonBin,
      forbiddenPids: [9601],
      platform: "linux",
      spawnSyncImpl: (cmd) => {
        if (cmd === "ps") {
          return {
            status: 0,
            stdout: `8888 1 8888 koma-studio-v2\n7777 1 7777 ${expectedCachedPythonBin} app.py\n`,
            stderr: "",
          };
        }
        return { status: 0, stdout: "p7777\nn127.0.0.1:8001\n", stderr: "" };
      },
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(alienCheck.ready, false);
    assert.equal(alienCheck.owned, false);

    // 5. Offline backend dies AFTER initial HTTP 200 -> MUST FAIL (continuous monitoring until cycle end)!
    const clockDieAfter200 = createVirtualClock();
    const dieTable = new Map();
    let dieLaunch = 0;
    let offlineSleepCount = 0;
    const dieSpawnSync = (cmd, args) => {
      if (cmd === "ps") {
        return {
          status: 0,
          stdout: [...dieTable.entries()].map(([p, i]) => `${p} ${i.ppid} ${i.pgid} ${i.command}`).join("\n"),
          stderr: "",
        };
      }
      if (cmd === "lsof") {
        const pIdx = args.indexOf("-p");
        const asked = new Set(args[pIdx + 1].split(",").map((s) => Number.parseInt(s, 10)));
        const lines = [];
        for (const [pid, info] of dieTable.entries()) {
          if (asked.has(pid) && info.port) lines.push(`p${pid}`, `n127.0.0.1:${info.port}`);
        }
        return { status: lines.length > 0 ? 0 : 1, stdout: lines.join("\n"), stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };

    await assert.rejects(
      () =>
        runOnlineThenOfflineCacheSmoke({
          binaryPath: path.join(tmpDir, "koma-studio-v2"),
          platform: "linux",
          profileDir,
          onlineTimeoutMs: 20_000,
          offlineDurationMs: 15_000,
          pollIntervalMs: 5_000,
          baseEnv: {},
          nowImpl: clockDieAfter200.nowImpl,
          spawnSyncImpl: dieSpawnSync,
          isPidAliveImpl: ({ pid }) => dieTable.has(pid),
          sleepImpl: async (ms) => {
            clockDieAfter200.advance(ms);
            if (dieLaunch === 2) {
              offlineSleepCount += 1;
              if (offlineSleepCount === 1) {
                // Backend passed first HTTP 200 on poll 1, then crashes before poll 2!
                dieTable.delete(9802);
              }
            }
          },
          spawnImpl: () => {
            dieLaunch += 1;
            const appPid = 9700 + dieLaunch;
            dieTable.set(appPid, { ppid: 1, pgid: appPid, command: "koma-studio-v2", port: null });
            dieTable.set(9800 + dieLaunch, {
              ppid: appPid,
              pgid: appPid,
              command: `${expectedCachedPythonBin} app.py`,
              port: 8001,
            });
            return new MockDesktopChild({ pid: appPid });
          },
          checkWindowResponsive: async () => ({ responsive: true, hasWindow: true }),
          checkOwnedBackendReady: (args) =>
            defaultCheckOwnedBackendReady({
              ...args,
              spawnSyncImpl: dieSpawnSync,
              fetchImpl: async () => ({ ok: true, status: 200 }),
            }),
          stopProcessTreeImpl: async (child, opts) => {
            dieTable.delete(child.pid);
            for (const p of opts.extraTrackedPids ?? []) dieTable.delete(p);
            child.finish(0, "SIGTERM");
            return { clean: true, forced: false, survivingDescendants: [] };
          },
        }),
      /owned cached CPU backend \(PID 9802\) died or lost readiness after initial HTTP 200/i,
    );

    // 6. Symlink inside CPU cache pointing outside engine root (e.g. -> external /usr/bin/python3.12) MUST BE REJECTED
    //    and its resolved external target MUST NOT be added to allowed interpreter candidates.
    const symlinkProfileDir = path.join(tmpDir, "profile-symlink");
    const symlinkPaths = resolveDisposableAppPaths({ profileDir: symlinkProfileDir, platform: "linux" });
    const symlinkRuntimesRoot = path.join(symlinkPaths.appDataDir, "mini-backend-runtimes");
    const symlinkEngineRoot = path.join(symlinkRuntimesRoot, "engines", "v1-1.0.0", "cpu");
    const symlinkBinDir = path.join(symlinkEngineRoot, "bin");
    const symlinkOverlayDir = path.join(symlinkRuntimesRoot, "overlays", "abc123");
    const externalBinDir = path.join(tmpDir, "fake-usr-bin");
    const externalPython = path.join(externalBinDir, "python3.12");
    fs.mkdirSync(symlinkBinDir, { recursive: true });
    fs.mkdirSync(symlinkOverlayDir, { recursive: true });
    fs.mkdirSync(externalBinDir, { recursive: true });
    fs.writeFileSync(externalPython, "system-python", "utf8");
    const escapingLink = path.join(symlinkBinDir, "python3.12");
    fs.symlinkSync(externalPython, escapingLink, "file");
    fs.writeFileSync(
      path.join(symlinkRuntimesRoot, "layered-state.json"),
      JSON.stringify({
        schemaVersion: 3,
        activeProfile: "cpu",
        engineAbi: "v1",
        engineVersion: "1.0.0",
        pythonEntry: "bin/python3.12",
        activeOverlayHash: "abc123",
        updatedAt: 1700000000,
      }),
      "utf8",
    );

    const escapedCacheInspect = inspectInstalledCpuRuntimeCache(symlinkPaths.appDataDir);
    assert.equal(escapedCacheInspect.ready, false, "cache with symlink escaping engine dir must be rejected");
    assert.match(escapedCacheInspect.reason, /symlink escapes engine directory/i);

    assert.equal(
      commandUsesExpectedInterpreter(`${escapingLink} app.py`, escapingLink, "linux", {
        expectedEngineDir: symlinkEngineRoot,
      }),
      false,
      "escaping symlink path itself must not be accepted as an allowed interpreter",
    );
    assert.equal(
      commandUsesExpectedInterpreter(`${externalPython} app.py`, escapingLink, "linux", {
        expectedEngineDir: symlinkEngineRoot,
      }),
      false,
      "resolved external target of escaping symlink must never enter allowed candidates",
    );
    const escapedReady = await defaultCheckOwnedBackendReady({
      appPid: 8890,
      expectedPythonBin: escapingLink,
      expectedEngineDir: symlinkEngineRoot,
      platform: "linux",
      spawnSyncImpl: (cmd) =>
        cmd === "ps"
          ? { status: 0, stdout: `8890 1 8890 koma-studio-v2\n8891 8890 8890 ${externalPython} app.py\n`, stderr: "" }
          : { status: 0, stdout: "p8891\nn127.0.0.1:8001\n", stderr: "" },
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    assert.equal(escapedReady.ready, false);
    assert.equal(escapedReady.owned, false);

    // Real interpreter file inside engine root (and internal symlink inside same root) remains accepted
    fs.rmSync(escapingLink, { force: true });
    fs.writeFileSync(escapingLink, "relocated-cpu-python", "utf8");
    const internalLink = path.join(symlinkBinDir, "python3");
    fs.symlinkSync(escapingLink, internalLink, "file");
    const validCacheInspect = inspectInstalledCpuRuntimeCache(symlinkPaths.appDataDir);
    assert.equal(validCacheInspect.ready, true, validCacheInspect.reason);
    assert.equal(
      commandUsesExpectedInterpreter(`${escapingLink} app.py`, escapingLink, "linux", {
        expectedEngineDir: symlinkEngineRoot,
      }),
      true,
    );
    assert.equal(
      commandUsesExpectedInterpreter(`${internalLink} app.py`, internalLink, "linux", {
        expectedEngineDir: symlinkEngineRoot,
      }),
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("a dead Windows process reports the drained exit code and stderr instead of masking them", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-dead-"));
  try {
    const clock = createVirtualClock();
    const deadChild = new MockDesktopChild({ pid: 8080, exitOnKill: false });
    await assert.rejects(
      () =>
        runOfflineSmokeCycles({
          binaryPath: path.join(tmpDir, "koma-studio-v2.exe"),
          platform: "win32",
          runs: 1,
          durationMs: 20_000,
          pollIntervalMs: 5_000,
          profileDir: path.join(tmpDir, "profile"),
          nowImpl: clock.nowImpl,
          sleepImpl: clock.sleepImpl,
          spawnImpl: () => deadChild,
          checkWindowResponsive: async () => {
            setImmediate(() => {
              deadChild.stderr.emit("data", Buffer.from("webview2 runtime missing\n"));
              deadChild.finish(101, null);
            });
            return { responsive: false, hasWindow: false, reason: "DEAD" };
          },
          stopProcessTreeImpl: async () => ({ clean: true, forced: false, survivingDescendants: [], code: 101, signal: null }),
          listDescendantProcessesImpl: async () => [],
        }),
      /DEAD[\s\S]*exitCode=101[\s\S]*stderr=webview2 runtime missing/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("a missing window includes process, stderr, and X11 diagnostics in the error and evidence report", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-nowindow-"));
  const previousDisplay = process.env.DISPLAY;
  process.env.DISPLAY = ":99";
  try {
    const clock = createVirtualClock();
    const evidenceFile = path.join(tmpDir, "evidence.json");
    let caught = null;
    try {
      await runOfflineSmokeCycles({
        binaryPath: path.join(tmpDir, "koma-studio-v2"),
        platform: "linux",
        runs: 1,
        durationMs: 20_000,
        pollIntervalMs: 5_000,
        profileDir: path.join(tmpDir, "profile"),
        nowImpl: clock.nowImpl,
        sleepImpl: clock.sleepImpl,
        spawnImpl: () => {
          const child = new MockDesktopChild({ pid: 9090, exitOnKill: false });
          queueMicrotask(() => child.stderr.emit("data", Buffer.from("gtk warning: no visual\n")));
          return child;
        },
        checkWindowResponsive: async () => ({ responsive: true, hasWindow: false, probeError: false }),
        stopProcessTreeImpl: async (child) => {
          child.finish(0, "SIGTERM");
          return { clean: true, forced: false, survivingDescendants: [], code: 0, signal: "SIGTERM" };
        },
        listDescendantProcessesImpl: async () => [{ pid: 9091, ppid: 9090, pgid: 9090, command: "koma-studio-v2" }],
        spawnSyncImpl: (cmd) =>
          cmd === "xwininfo"
            ? { status: 0, stdout: "0x1 root\n  0x2 child", stderr: "" }
            : { status: 0, stdout: "424242", stderr: "" },
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught);
    assert.match(caught.message, /0\/2/);
    assert.match(caught.message, /stderr=gtk warning: no visual/);
    assert.match(caught.message, /9091:koma-studio-v2/);
    assert.match(caught.message, /xwininfo=0x1 root/);
    assert.equal(caught.diagnostics.exitCode, null);
    writeSmokeEvidenceReport({
      report: { ok: false, platform: "linux", diagnostics: caught.diagnostics, error: caught.message },
      evidenceFile,
    });
    const saved = JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
    assert.equal(saved.diagnostics.processTree[0].pid, 9091);
    assert.match(saved.diagnostics.display.xdotool, /424242/);
  } finally {
    if (previousDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = previousDisplay;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("windows known folders are opt-in and never override APPDATA or LOCALAPPDATA", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-known-"));
  const roaming = path.join(tmpDir, "real-roaming");
  const local = path.join(tmpDir, "real-local");
  try {
    const resolved = resolveWindowsKnownFolders({
      baseEnv: { APPDATA: path.join(tmpDir, "fallback-roaming"), LOCALAPPDATA: path.join(tmpDir, "fallback-local") },
      spawnSyncImpl: () => ({ status: 0, stdout: `${roaming}\n${local}\n`, stderr: "" }),
    });
    assert.deepEqual(resolved, { roaming, local });

    const inheritedRoaming = path.join(tmpDir, "inherited-roaming");
    const inheritedLocal = path.join(tmpDir, "inherited-local");
    const inheritedProfile = "C:\\Users\\runner";
    const enabled = buildSmokeEnv({
      mode: "offline",
      profileDir: path.join(tmpDir, "profile"),
      platform: "win32",
      baseEnv: { APPDATA: inheritedRoaming, LOCALAPPDATA: inheritedLocal, USERPROFILE: inheritedProfile },
      windowsKnownFolders: resolved,
    });
    assert.equal(enabled.paths.appDataDir, path.join(roaming, "com.komastudio.desktop"));
    assert.equal(enabled.paths.logDir, path.join(local, "com.komastudio.desktop", "logs"));
    assert.equal(enabled.env.WEBVIEW2_USER_DATA_FOLDER, path.join(tmpDir, "profile", "webview2"));
    assert.equal(enabled.env.APPDATA, inheritedRoaming);
    assert.equal(enabled.env.LOCALAPPDATA, inheritedLocal);
    assert.equal(enabled.env.USERPROFILE, inheritedProfile);

    const isolated = buildSmokeEnv({
      mode: "offline",
      profileDir: path.join(tmpDir, "isolated"),
      platform: "win32",
      baseEnv: {},
    });
    assert.equal(isolated.env.APPDATA, path.join(tmpDir, "isolated", "roaming"));
    assert.equal(isolated.env.LOCALAPPDATA, path.join(tmpDir, "isolated", "local"));
    assert.equal(parseSmokeArgs(["--use-windows-known-folders"]).useWindowsKnownFolders, true);
    assert.equal(parseSmokeArgs([]).useWindowsKnownFolders, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("withMountedMacDmg detaches cleanly, writeSmokeEvidenceReport persists redacted evidence, and parseSmokeArgs validates flags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-dmg-"));
  try {
    const fakeDmg = path.join(tmpDir, "KOMA.dmg");
    fs.writeFileSync(fakeDmg, Buffer.alloc(128, 3));
    const hdiutilCalls = [];

    const mockHdiutil = (cmd, args) => {
      hdiutilCalls.push([cmd, args[0]]);
      if (args[0] === "attach") {
        const mountIdx = args.indexOf("-mountpoint");
        const mountDir = args[mountIdx + 1];
        fs.mkdirSync(path.join(mountDir, "KOMA Studio.app"), { recursive: true });
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const seenApp = await withMountedMacDmg(fakeDmg, async ({ appBundle }) => appBundle, {
      spawnSyncImpl: mockHdiutil,
    });
    assert.ok(seenApp.endsWith("KOMA Studio.app"));
    assert.deepEqual(hdiutilCalls, [
      ["hdiutil", "attach"],
      ["hdiutil", "detach"],
    ]);

    assert.equal(extractOptionalFailureEvidence({ stderr: "runtime.invalid unreachable" }).observed, true);
    assert.equal(extractOptionalFailureEvidence({ stdout: "all quiet" }).observed, false);

    // Evidence report written with secrets scrubbed
    const evidenceFile = path.join(tmpDir, "evidence", "mac-offline.json");
    const written = writeSmokeEvidenceReport({
      report: {
        ok: true,
        platform: "darwin",
        mode: "offline",
        target: "dmg",
        offline: {
          runs: [
            {
              run: 1,
              optionalFailureEvidence: {
                observed: true,
                excerpt: "runtime.invalid failed x-koma-local-session=topsecret999",
              },
            },
          ],
        },
      },
      evidenceFile,
    });
    assert.equal(written, evidenceFile);
    const saved = fs.readFileSync(evidenceFile, "utf8");
    assert.equal(saved.includes("topsecret999"), false);
    assert.match(saved, /runtime\.invalid failed/);

    const parsed = parseSmokeArgs([
      "--mode",
      "offline",
      "--target",
      "dmg",
      "--runs",
      "4",
      "--duration-sec",
      "60",
      "--evidence-dir",
      path.join(tmpDir, "ev"),
      "--evidence-file",
      evidenceFile,
      "--json",
    ]);
    assert.equal(parsed.mode, "offline");
    assert.equal(parsed.target, "dmg");
    assert.equal(parsed.runs, 4);
    assert.equal(parsed.durationSec, 60);
    assert.equal(parsed.evidenceFile, evidenceFile);
    assert.equal(parsed.json, true);
    assert.throws(() => parseSmokeArgs(["--mode", "invalid"]), /Invalid --mode/);
    assert.throws(() => parseSmokeArgs(["--runs", "0"]), /positive integer/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const withEnv = async (overrides, fn) => {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test("linux failure diagnostics record thread wait channel, redacted session bus prefix, zero-byte logs, and window map state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koma-smoke-linux-diag-"));
  const secret = "ghp_abcdefghijkl1234";
  const logDir = path.join(tmpDir, "logs");
  const openboxLog = path.join(tmpDir, "openbox.log");
  fs.mkdirSync(logDir);
  fs.writeFileSync(path.join(logDir, "empty.log"), "");
  fs.writeFileSync(path.join(logDir, "boot.log"), `${secret}\n`);
  fs.writeFileSync(openboxLog, `openbox ready\nBearer ${secret}\n`);
  const treePids = Array.from({ length: 40 }, (_, index) => 5000 + index);
  const calls = [];
  try {
    const diagnostics = await withEnv(
      {
        DISPLAY: ":99",
        GDK_BACKEND: "x11",
        NO_AT_BRIDGE: "1",
        GTK_USE_PORTAL: "0",
        XDG_CURRENT_DESKTOP: "KOMA",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/home/secretuser/bus",
        KOMA_SMOKE_OPENBOX_LOG: openboxLog,
      },
      () =>
        collectSmokeFailureDiagnostics({
          child: new MockDesktopChild({ pid: 4242, exitOnKill: false }),
          platform: "linux",
          paths: { logDir, appDataDir: path.join(tmpDir, "appdata") },
          isPidAliveImpl: ({ pid }) => pid === 4242,
          listDescendantProcessesImpl: async () =>
            treePids.map((pid) => ({
              pid,
              ppid: 4242,
              command: `webkit ${secret}`,
            })),
          spawnSyncImpl: (cmd, args) => {
            calls.push([cmd, args]);
            if (cmd === "ps") {
              return {
                status: 0,
                stdout: `4242 4242 Sl futex_wait_queue koma ${secret}\n`,
                stderr: "",
              };
            }
            if (cmd === "xdotool") {
              return { status: 0, stdout: "11\n22\n33\n44\n55\n66\n77\n", stderr: "" };
            }
            if (cmd === "xwininfo" && args[0] === "-id") {
              return {
                status: 0,
                stdout: `Map State: IsViewable\n${secret}\n`,
                stderr: "",
              };
            }
            if (cmd === "xwininfo") {
              return { status: 0, stdout: `0x1 root ${secret}\n`, stderr: "" };
            }
            return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
          },
        }),
    );

    const psCall = calls.find(([cmd, args]) => cmd === "ps" && args[0] === "-L");
    assert.ok(psCall);
    assert.deepEqual(psCall[1].slice(0, 3), ["-L", "-o", "pid,tid,stat,wchan:32,comm"]);
    const queriedPids = psCall[1][4].split(",");
    assert.equal(queriedPids.length, 32);
    assert.equal(queriedPids[0], "4242");
    assert.equal(queriedPids.includes("5031"), false);
    assert.match(diagnostics.threadStates, /futex_wait_queue/);
    assert.equal(diagnostics.threadStates.includes(secret), false);
    assert.equal(diagnostics.sessionEnv.DISPLAY, ":99");
    assert.equal(diagnostics.sessionEnv.GDK_BACKEND, "x11");
    assert.equal(diagnostics.sessionEnv.NO_AT_BRIDGE, "1");
    assert.equal(diagnostics.sessionEnv.GTK_USE_PORTAL, "0");
    assert.equal(diagnostics.sessionEnv.XDG_CURRENT_DESKTOP, "KOMA");
    assert.equal(diagnostics.sessionEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=...");
    const emptyEntry = diagnostics.logDirEntries.find((entry) => entry.name === "empty.log");
    assert.deepEqual(emptyEntry, { name: "empty.log", bytes: 0 });
    const bootEntry = diagnostics.logDirEntries.find((entry) => entry.name === "boot.log");
    assert.equal(bootEntry.bytes, Buffer.byteLength(`${secret}\n`));
    assert.equal(diagnostics.display.windowDetails.length, 5);
    assert.deepEqual(
      diagnostics.display.windowDetails.map((entry) => entry.id),
      ["11", "22", "33", "44", "55"],
    );
    assert.match(diagnostics.display.windowDetails[0].text, /Map State: IsViewable/);
    assert.match(diagnostics.display.xwininfo, /\[redacted\]/);
    assert.match(diagnostics.display.openboxLogTail, /openbox ready/);
    assert.match(diagnostics.display.openboxLogTail, /\[redacted\]/);
    assert.match(diagnostics.processTree[0].command, /\[redacted\]/);
    const serialized = JSON.stringify(diagnostics);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes("/home/secretuser"), false);

    const abstractEnv = await withEnv(
      { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-secret", DISPLAY: undefined },
      () =>
        collectSmokeFailureDiagnostics({
          child: new MockDesktopChild({ pid: 4242, exitOnKill: false }),
          platform: "linux",
          paths: { logDir, appDataDir: path.join(tmpDir, "appdata") },
          isPidAliveImpl: () => false,
          listDescendantProcessesImpl: async () => [],
          spawnSyncImpl: () => ({ status: 0, stdout: "", stderr: "" }),
        }),
    );
    assert.equal(abstractEnv.sessionEnv.DBUS_SESSION_BUS_ADDRESS, "unix:abstract=...");
    assert.equal(abstractEnv.threadStates, null);
    assert.equal(abstractEnv.display, null);

    const deadCalls = [];
    const deadChild = new MockDesktopChild({ pid: 4242, exitOnKill: false });
    deadChild.exitCode = 1;
    const deadDiag = await collectSmokeFailureDiagnostics({
      child: deadChild,
      platform: "linux",
      paths: { logDir, appDataDir: path.join(tmpDir, "appdata") },
      isPidAliveImpl: () => true,
      listDescendantProcessesImpl: async () => [],
      spawnSyncImpl: (cmd, args) => {
        deadCalls.push([cmd, args]);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(deadDiag.threadStates, null);
    assert.equal(deadCalls.some(([cmd, args]) => cmd === "ps" && args[0] === "-L"), false);

    const winDiag = await collectSmokeFailureDiagnostics({
      child: deadChild,
      platform: "win32",
      paths: { logDir, appDataDir: path.join(tmpDir, "appdata") },
      listDescendantProcessesImpl: async () => [],
      spawnSyncImpl: () => {
        throw new Error("windows failure diagnostics must not probe the Linux display");
      },
    });
    assert.equal("threadStates" in winDiag, false);
    assert.equal("sessionEnv" in winDiag, false);
    assert.equal("logDirEntries" in winDiag, false);
    assert.equal(winDiag.display, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("linux xvfb wrapper isolates the session bus and both release jobs keep smoke rigor", () => {
  const wrapperPath = path.join(REPO_ROOT, "scripts/release/run-linux-xvfb-smoke.sh");
  const workflowPath = path.join(REPO_ROOT, ".github/workflows/release-desktop.yml");
  const wrapperBytes = fs.readFileSync(wrapperPath);
  assert.equal(wrapperBytes.indexOf(0x0d), -1);
  const wrapper = wrapperBytes.toString("utf8");
  assert.match(wrapper, /^#!\/bin\/bash\nset -euo pipefail\n/);
  assert.match(wrapper, /dbus-run-session --config-file=/);
  assert.equal(wrapper.includes("<standard_session_servicedirs"), false);
  assert.equal(wrapper.includes("<includedir"), false);
  assert.match(wrapper, /NO_AT_BRIDGE=1/);
  assert.match(wrapper, /GTK_USE_PORTAL=0/);
  assert.match(wrapper, /1440x900x24/);
  assert.match(wrapper, /_NET_SUPPORTING_WM_CHECK/);
  assert.match(wrapper, /GDK_BACKEND=x11/);
  assert.match(wrapper, /WEBKIT_DISABLE_DMABUF_RENDERER=1/);
  assert.match(wrapper, /WEBKIT_DISABLE_COMPOSITING_MODE=1/);
  assert.match(wrapper, /LIBGL_ALWAYS_SOFTWARE=1/);
  assert.match(wrapper, /KOMA_SMOKE_OPENBOX_LOG=/);
  assert.match(wrapper, /<type>session<\/type>/);
  assert.match(wrapper, /<keep_umask\/>/);
  assert.match(wrapper, /<listen>unix:tmpdir=\/tmp<\/listen>/);
  assert.match(wrapper, /<auth>EXTERNAL<\/auth>/);
  assert.match(wrapper, /^\s*<allow send_destination="\*" eavesdrop="true"\/>\s*$/m);
  assert.match(wrapper, /^\s*<allow eavesdrop="true"\/>\s*$/m);
  assert.match(wrapper, /^\s*<allow own="\*"\/>\s*$/m);
  assert.match(wrapper, /dbus-send/);
  assert.match(wrapper, /timeout 5 dbus-send/);
  assert.match(wrapper, /org\.freedesktop\.DBus\.GetId/);
  assert.match(wrapper, /org\.freedesktop\.DBus\.Error\.ServiceUnknown/);
  assert.match(wrapper, /exec "\$@"/);

  const workflow = fs.readFileSync(workflowPath, "utf8");
  assert.equal(workflow.includes("\r"), false);
  assert.equal((workflow.match(/xvfb xdotool openbox x11-utils dbus/g) ?? []).length, 2);
  assert.match(
    workflow,
    /bash scripts\/release\/run-linux-xvfb-smoke\.sh node scripts\/release\/smoke-desktop\.mjs --mode offline --target appimage --runs 2 --duration-sec 20 --evidence-file smoke-evidence\/linux-appimage-offline\.json/,
  );
  assert.match(
    workflow,
    /bash scripts\/release\/run-linux-xvfb-smoke\.sh node scripts\/release\/smoke-desktop\.mjs --mode online-cache --target appimage --duration-sec 20 --online-timeout-sec 480 --evidence-file smoke-evidence\/linux-appimage-online-cache\.json/,
  );
  assert.equal(workflow.includes("run_linux_smoke"), false);
  const smokeDebStart = workflow.indexOf("  smoke-deb:\n");
  assert.ok(smokeDebStart > 0);
  const smokeDeb = workflow.slice(smokeDebStart);
  const aptInstalls = smokeDeb.split("\n").filter((line) => line.includes("apt-get install"));
  assert.ok(aptInstalls.length >= 1);
  for (const line of aptInstalls) {
    assert.equal(/\S+-dev\b/.test(line), false, line);
  }
  assert.match(smokeDeb, /bash scripts\/release\/run-linux-xvfb-smoke\.sh/);
  assert.match(
    smokeDeb,
    /--mode offline --target deb --deb "\$DEB_FILE" --runs 2 --duration-sec 20 --evidence-file smoke-evidence\/linux-deb-offline\.json/,
  );
  assert.match(workflow, /libwebkit2gtk-4\.1-dev/);
});

test("buildWindowsProbeScript avoids per-poll Roslyn Add-Type and WMI overhead while preserving single-pass hang detection", async () => {
  const script = buildWindowsProbeScript(4321);
  assert.equal(script.includes("Add-Type"), false, "Windows probe must not invoke Roslyn Add-Type on every poll");
  assert.equal(script.includes("Get-CimInstance"), false, "Windows probe must not query WMI Win32_Process on every poll");
  assert.match(script, /DefinePInvokeMethod/);
  assert.match(script, /PreserveSig/);
  assert.match(script, /IsWindowVisible/);
  assert.match(script, /IsIconic/);
  assert.equal(
    (script.match(/\.Responding\b/g) ?? []).length,
    1,
    "Windows probe must check .Responding once per process in the tree, not twice on the root process",
  );
  assert.match(script, /Not Responding/);
  assert.match(script, /PROBE\|DEAD/);
  assert.match(script, /PROBE\|HUNG:/);
  assert.match(script, /PROBE\|FROZEN:/);
  assert.match(script, /PROBE\|ALIVE:/);

  let capturedCmd = null;
  let capturedArgs = null;
  const probe = await defaultCheckWindowResponsive({
    pid: 4321,
    platform: "win32",
    spawnImpl: (cmd, args) => {
      capturedCmd = cmd;
      capturedArgs = args;
      return spawnWindowsProbe({
        status: 0,
        verdict: "ALIVE:1",
        rows: "PROC|4321|1|koma-studio-v2\nPROC|5678|4321|msedgewebview2",
      })();
    },
  });
  assert.equal(capturedCmd, "pwsh");
  assert.deepEqual(capturedArgs.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.equal(probe.responsive, true);
  assert.equal(probe.hasWindow, true);
  assert.deepEqual(
    probe.descendants.map((proc) => proc.pid),
    [5678],
  );
});
