import test from "node:test";
import assert from "node:assert/strict";

import {
  buildOtaReleaseNotes,
  findLatestNativeInstallerRelease,
} from "./ota-release-notes.mjs";

test("findLatestNativeInstallerRelease skips OTA-only, draft, prerelease, and runtime tags", () => {
  const releases = [
    {
      tag_name: "v1.4.6",
      draft: false,
      prerelease: false,
      assets: [{ name: "koma-ui-1.4.6.tar.zst", browser_download_url: "https://example.com/ui.tar.zst" }],
    },
    {
      tag_name: "v1.4.7-beta.1",
      draft: false,
      prerelease: true,
      assets: [{ name: "KOMA-Studio_1.4.7-beta.1_x64-setup-tauri.exe", browser_download_url: "https://example.com/beta.exe" }],
    },
    {
      tag_name: "runtime-engine-v1-1.0.0",
      draft: false,
      prerelease: false,
      assets: [{ name: "KOMA-Studio_1.0.0_x64-setup-tauri.exe", browser_download_url: "https://example.com/rt.exe" }],
    },
    {
      tag_name: "v1.4.4",
      draft: false,
      prerelease: false,
      assets: [
        { name: "KOMA-Studio_1.4.4_x64-setup-tauri.exe", browser_download_url: "https://github.com/klaus-2/koma-studio/releases/download/v1.4.4/KOMA-Studio_1.4.4_x64-setup-tauri.exe" },
        { name: "KOMA-Studio_1.4.4_aarch64.dmg", browser_download_url: "https://github.com/klaus-2/koma-studio/releases/download/v1.4.4/KOMA-Studio_1.4.4_aarch64.dmg" },
        { name: "KOMA-Studio_1.4.4_amd64.AppImage", browser_download_url: "https://github.com/klaus-2/koma-studio/releases/download/v1.4.4/KOMA-Studio_1.4.4_amd64.AppImage" },
      ],
    },
  ];

  const resolved = findLatestNativeInstallerRelease(releases);
  assert.equal(resolved?.tag_name, "v1.4.4");
  assert.deepEqual(
    resolved?.links.map((l) => l.key),
    ["windowsExe", "macosDmg", "linuxAppImage"],
  );
});

test("buildOtaReleaseNotes prepends First-Time Installers section above changelog", () => {
  const result = buildOtaReleaseNotes({
    version: "1.4.7",
    changelogNotes: "### Fixed\n- Bug fix",
    installerRelease: {
      tag_name: "v1.4.4",
      links: [
        {
          key: "windowsExe",
          label: "Windows Installer (.exe)",
          name: "KOMA-Studio_1.4.4_x64-setup-tauri.exe",
          url: "https://github.com/klaus-2/koma-studio/releases/download/v1.4.4/KOMA-Studio_1.4.4_x64-setup-tauri.exe",
        },
      ],
    },
  });

  assert.match(result, /First-Time Installers \(Direct Download — `v1\.4\.4`\)/);
  assert.match(result, /KOMA-Studio_1\.4\.4_x64-setup-tauri\.exe/);
  assert.match(result, /automatically updates to `v1\.4\.7`/);
  assert.match(result, /### Fixed\n- Bug fix$/);
});

test("buildOtaReleaseNotes returns changelog unchanged when no installer release exists", () => {
  const result = buildOtaReleaseNotes({
    version: "1.4.7",
    changelogNotes: "### Fixed\n- Bug fix",
    installerRelease: null,
  });

  assert.equal(result, "### Fixed\n- Bug fix");
});
