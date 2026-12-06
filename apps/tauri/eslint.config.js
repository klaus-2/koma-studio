// ESLint for the Tauri app — shared config (@koma/config/eslint) + local params.

import {
  defineKomaEslintConfig,
  KOMA_NODE_GLOBALS,
} from "@koma/config/eslint";

export default [
  ...defineKomaEslintConfig({
    sourceGlobs: [
      "e2e/**/*.{ts,tsx}",
      "tests/**/*.{ts,tsx}",
    ],
    appIgnores: [
      "src-tauri/target/**",
      "src-tauri/gen/**",
      "mini-backend/**",
      ".venv-mini/**",
      "tests/e2e/.artifacts/**",
      "tests/e2e/test-results/**",
      "tests/e2e/playwright-report/**",
    ],
  }),
  {
    files: ["e2e/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: KOMA_NODE_GLOBALS,
    },
  },
  {
    // Harness files print their step log to the terminal by design.
    files: ["e2e/**/*.{ts,tsx,mjs}"],
    rules: {
      "no-console": "off",
    },
  },
  {
    // Playwright names the fixture callback parameter `use`; it is not a hook.
    files: ["e2e/support/fixtures.ts"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
];
