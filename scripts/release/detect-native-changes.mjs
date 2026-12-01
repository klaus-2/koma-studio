import { spawnSync } from "node:child_process";

const NATIVE_ROOT = "apps/tauri/src-tauri/";
const CARGO_PACKAGE_NAME = "koma-studio-v2";

const VERSION_MANIFESTS = new Set([
  `${NATIVE_ROOT}tauri.conf.json`,
  `${NATIVE_ROOT}Cargo.toml`,
  `${NATIVE_ROOT}Cargo.lock`,
]);

const stripTauriConfVersion = (text) => {
  const parsed = JSON.parse(text);
  delete parsed.version;
  return JSON.stringify(parsed);
};

const stripCargoTomlVersion = (text) => {
  let inPackage = false;
  let stripped = false;
  return text
    .split(/\r?\n/)
    .filter((line) => {
      if (/^\[package\]\s*$/.test(line)) {
        inPackage = true;
        return true;
      }
      if (line.startsWith("[")) {
        inPackage = false;
        return true;
      }
      if (inPackage && !stripped && /^version\s*=/.test(line)) {
        stripped = true;
        return false;
      }
      return true;
    })
    .join("\n");
};

const stripCargoLockVersion = (text) => {
  let inPackage = false;
  return text
    .split(/\r?\n/)
    .filter((line) => {
      if (line.trim() === `name = "${CARGO_PACKAGE_NAME}"`) {
        inPackage = true;
        return true;
      }
      if (inPackage && /^version\s*=/.test(line)) {
        inPackage = false;
        return false;
      }
      if (line.trim() === "") inPackage = false;
      return true;
    })
    .join("\n");
};

const STRIPPERS = {
  [`${NATIVE_ROOT}tauri.conf.json`]: stripTauriConfVersion,
  [`${NATIVE_ROOT}Cargo.toml`]: stripCargoTomlVersion,
  [`${NATIVE_ROOT}Cargo.lock`]: stripCargoLockVersion,
};

export const isVersionOnlyChange = (filePath, before, after) => {
  const strip = STRIPPERS[filePath];
  if (!strip || before === null || after === null) return false;
  try {
    return strip(before) === strip(after);
  } catch {
    return false;
  }
};

export const detectNativeChanges = ({ changedFiles, readAt, baseRef, headRef = "HEAD" }) => {
  const nativeFiles = changedFiles.filter((file) => file.startsWith(NATIVE_ROOT));
  const reasons = nativeFiles.filter(
    (file) =>
      !VERSION_MANIFESTS.has(file) ||
      !isVersionOnlyChange(file, readAt(baseRef, file), readAt(headRef, file)),
  );
  return { buildNative: reasons.length > 0, reasons };
};

export const gitReadAt = (ref, filePath) => {
  const res = spawnSync("git", ["show", `${ref}:${filePath}`], { encoding: "utf8" });
  return res.status === 0 ? res.stdout : null;
};
