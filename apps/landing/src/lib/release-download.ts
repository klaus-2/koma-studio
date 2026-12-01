import { SITE_REPO_NAME, SITE_REPO_OWNER } from "@/lib/project";

export const RELEASES_LIST_API = `https://api.github.com/repos/${SITE_REPO_OWNER}/${SITE_REPO_NAME}/releases?per_page=20`;
export const INSTALLER_URL_PREFIX = `https://github.com/${SITE_REPO_OWNER}/${SITE_REPO_NAME}/releases/download/`;

export interface ReleaseAsset {
  readonly name?: string;
  readonly browser_download_url?: string;
  readonly size?: number;
}

export interface GithubReleaseSummary {
  readonly tag_name?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly assets?: ReadonlyArray<ReleaseAsset>;
}

export interface ResolvedWindowsInstaller {
  readonly version: string;
  readonly latestAppVersion: string;
  readonly url: string;
  readonly size: number;
}

const STABLE_APP_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;

export function isStableAppRelease(release: GithubReleaseSummary | null | undefined): boolean {
  if (!release || release.draft === true || release.prerelease === true) {
    return false;
  }
  return typeof release.tag_name === "string" && STABLE_APP_TAG_PATTERN.test(release.tag_name);
}

export function isWindowsTauriInstallerAsset(asset: ReleaseAsset | null | undefined): asset is {
  name: string;
  browser_download_url: string;
  size: number;
} {
  return Boolean(
    asset &&
      typeof asset.name === "string" &&
      (asset.name.endsWith("-setup-tauri.exe") || asset.name.endsWith("_x64-setup.exe")) &&
      typeof asset.browser_download_url === "string" &&
      asset.browser_download_url.startsWith(INSTALLER_URL_PREFIX) &&
      typeof asset.size === "number",
  );
}

export function resolveLatestWindowsInstaller(
  releases: ReadonlyArray<GithubReleaseSummary>,
): ResolvedWindowsInstaller | null {
  let latestStableVersion: string | null = null;

  for (const release of releases) {
    if (!isStableAppRelease(release) || typeof release.tag_name !== "string") {
      continue;
    }
    if (latestStableVersion === null) {
      latestStableVersion = release.tag_name;
    }
    if (!Array.isArray(release.assets)) {
      continue;
    }
    const asset = release.assets.find(isWindowsTauriInstallerAsset);
    if (asset) {
      return {
        version: release.tag_name,
        latestAppVersion: latestStableVersion,
        url: asset.browser_download_url,
        size: asset.size,
      };
    }
  }

  return null;
}

export function formatInstallerMeta(installer: ResolvedWindowsInstaller): string {
  const sizeMb = (installer.size / (1024 * 1024)).toFixed(1);
  if (installer.latestAppVersion !== installer.version) {
    return `Tauri · ${installer.version} (OTA → ${installer.latestAppVersion}) · ${sizeMb} MB`;
  }
  return `Tauri · ${installer.version} · ${sizeMb} MB`;
}
