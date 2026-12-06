// ESLint for the Electron app (v1) — shared config (@koma/config/eslint).

import { defineKomaEslintConfig, DEFAULT_LEGACY_DIRS } from "@koma/config/eslint";

export default [
  ...defineKomaEslintConfig({
    appIgnores: [
      "mini-backend/**",
      ".venv-mini/**",
      ".venv-mini-cpu/**",
      "resources/**",
      "release-desktop/**",
      ".build-cache/**",
    ],
    sourceGlobs: [
      "lib/**/*.ts",
      "tests/**/*.{ts,tsx}",
      "electron/**/*.ts",
    ],
    // Main process is a legacy Node surface: same downgrade as tauri
    // (hooks n/a, no-useless-assignment→warn, preserve-caught-error→off).
    // scripts/*.mjs is not covered here — it isn't in sourceGlobs and the
    // factory's scripts block already provides the necessary downgrade.
    legacyDirs: [
      ...DEFAULT_LEGACY_DIRS,
      "electron/**/*.ts",
    ],
    legacyFiles: [
      // Main process legacy (2.4k+ lines per file)
      "electron/preload.ts",
    ],
  }),
  // Main-process IPC parses binary payloads — \x00 inside regex is intentional.
  {
    files: ["electron/**/*.ts"],
    rules: {
      "no-control-regex": "off",
    },
  },
];
