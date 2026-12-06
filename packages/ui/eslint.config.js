import { defineKomaEslintConfig } from "../config/eslint/index.mjs";

export default defineKomaEslintConfig({
  sourceGlobs: ["src/**/*.{ts,tsx}"],
  legacyDirs: [],
  strictDirs: ["src/**/*.{ts,tsx}"],
});
