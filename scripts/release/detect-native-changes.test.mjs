import assert from "node:assert/strict";
import test from "node:test";

import { detectNativeChanges, isVersionOnlyChange } from "./detect-native-changes.mjs";

const conf = (version, extra = {}) =>
  JSON.stringify({ productName: "KOMA Studio", version, identifier: "x", ...extra }, null, 2);

const cargoToml = (version, dep = "2") =>
  `[package]\nname = "koma-studio-v2"\nversion = "${version}"\n\n[dependencies]\ntauri = "${dep}"\nserde = { version = "1" }\n`;

const cargoLock = (appVersion, tauriVersion = "2.11.5") =>
  `[[package]]\nname = "koma-studio-v2"\nversion = "${appVersion}"\n\n[[package]]\nname = "tauri"\nversion = "${tauriVersion}"\n`;

const files = (map) => (ref, path) => map[ref]?.[path] ?? null;

test("version-only bumps of tauri.conf.json, Cargo.toml and Cargo.lock skip the native build", () => {
  const result = detectNativeChanges({
    baseRef: "v1.4.4",
    changedFiles: [
      "apps/tauri/src-tauri/tauri.conf.json",
      "apps/tauri/src-tauri/Cargo.toml",
      "apps/tauri/src-tauri/Cargo.lock",
      "apps/tauri/package.json",
      "packages/interface/src/App.tsx",
    ],
    readAt: files({
      "v1.4.4": {
        "apps/tauri/src-tauri/tauri.conf.json": conf("1.4.4"),
        "apps/tauri/src-tauri/Cargo.toml": cargoToml("1.4.4"),
        "apps/tauri/src-tauri/Cargo.lock": cargoLock("1.4.4"),
      },
      HEAD: {
        "apps/tauri/src-tauri/tauri.conf.json": conf("1.4.5"),
        "apps/tauri/src-tauri/Cargo.toml": cargoToml("1.4.5"),
        "apps/tauri/src-tauri/Cargo.lock": cargoLock("1.4.5"),
      },
    }),
  });
  assert.deepEqual(result, { buildNative: false, reasons: [] });
});

test("non-version edits to the manifests still trigger the native build", () => {
  const result = detectNativeChanges({
    baseRef: "v1.4.4",
    changedFiles: ["apps/tauri/src-tauri/tauri.conf.json", "apps/tauri/src-tauri/Cargo.lock"],
    readAt: files({
      "v1.4.4": {
        "apps/tauri/src-tauri/tauri.conf.json": conf("1.4.4"),
        "apps/tauri/src-tauri/Cargo.lock": cargoLock("1.4.4"),
      },
      HEAD: {
        "apps/tauri/src-tauri/tauri.conf.json": conf("1.4.5", { mainBinaryName: "koma" }),
        "apps/tauri/src-tauri/Cargo.lock": cargoLock("1.4.5", "2.12.0"),
      },
    }),
  });
  assert.equal(result.buildNative, true);
  assert.deepEqual(result.reasons, [
    "apps/tauri/src-tauri/tauri.conf.json",
    "apps/tauri/src-tauri/Cargo.lock",
  ]);
});

test("any other file under src-tauri triggers the native build", () => {
  const result = detectNativeChanges({
    baseRef: "v1.4.4",
    changedFiles: ["apps/tauri/src-tauri/src/lib.rs", "apps/tauri/src-tauri/native-abi.json"],
    readAt: files({}),
  });
  assert.equal(result.buildNative, true);
  assert.deepEqual(result.reasons, [
    "apps/tauri/src-tauri/src/lib.rs",
    "apps/tauri/src-tauri/native-abi.json",
  ]);
});

test("a manifest missing at either ref counts as a native change", () => {
  assert.equal(isVersionOnlyChange("apps/tauri/src-tauri/Cargo.toml", null, cargoToml("1.4.5")), false);
  assert.equal(isVersionOnlyChange("apps/tauri/src-tauri/tauri.conf.json", "{bad", conf("1.4.5")), false);
});

test("dependency version lines in Cargo.toml are not mistaken for the package version", () => {
  assert.equal(
    isVersionOnlyChange("apps/tauri/src-tauri/Cargo.toml", cargoToml("1.4.4", "2"), cargoToml("1.4.5", "3")),
    false,
  );
});
