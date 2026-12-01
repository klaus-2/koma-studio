const STABLE_APP_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const INSTALLER_ASSET_PREDICATES = [
  { key: "windowsExe", label: "Windows Installer (.exe)", match: (name) => name.endsWith("-setup-tauri.exe") || name.endsWith("_x64-setup.exe") },
  { key: "windowsMsi", label: "Windows Installer (.msi)", match: (name) => name.endsWith("-tauri.msi") || name.endsWith("_x64_en-US.msi") },
  { key: "macosDmg", label: "macOS (.dmg)", match: (name) => name.endsWith(".dmg") },
  { key: "linuxAppImage", label: "Linux (.AppImage)", match: (name) => name.endsWith(".AppImage") },
  { key: "linuxDeb", label: "Linux (.deb)", match: (name) => name.endsWith(".deb") },
];

export function findLatestNativeInstallerRelease(releases) {
  if (!Array.isArray(releases)) {
    return null;
  }

  for (const release of releases) {
    if (!release || release.draft === true || release.prerelease === true) {
      continue;
    }
    if (typeof release.tag_name !== "string" || !STABLE_APP_TAG_PATTERN.test(release.tag_name)) {
      continue;
    }
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const links = [];
    for (const rule of INSTALLER_ASSET_PREDICATES) {
      const found = assets.find(
        (asset) =>
          asset &&
          typeof asset.name === "string" &&
          rule.match(asset.name) &&
          typeof asset.browser_download_url === "string" &&
          asset.browser_download_url.startsWith("https://"),
      );
      if (found) {
        links.push({
          key: rule.key,
          label: rule.label,
          name: found.name,
          url: found.browser_download_url,
        });
      }
    }
    if (links.length > 0) {
      return {
        tag_name: release.tag_name,
        links,
      };
    }
  }

  return null;
}

export function buildOtaReleaseNotes({ version, changelogNotes, installerRelease }) {
  const baseNotes = (changelogNotes || "").trim();
  if (!installerRelease || !installerRelease.tag_name || !Array.isArray(installerRelease.links) || installerRelease.links.length === 0) {
    return baseNotes || `KŌMA Studio v${version}`;
  }

  const lines = [
    `> **OTA Update Release (\`v${version}\`)** — Existing installations update automatically in-app.`,
    `>`,
    `> **First-Time Installers (Direct Download — \`${installerRelease.tag_name}\`):**`,
    ...installerRelease.links.map(
      (item) => `> - **${item.label}:** [${item.name}](${item.url})`,
    ),
    `> _After installing \`${installerRelease.tag_name}\`, the app automatically updates to \`v${version}\` on first launch._`,
  ];

  if (!baseNotes) {
    return lines.join("\n");
  }
  return `${lines.join("\n")}\n\n${baseNotes}`;
}
