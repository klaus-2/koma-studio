import { defineKomaEslintConfig } from "../config/eslint/index.mjs";

const nextCompatPlugin = {
  rules: {
    // Legacy files ported from Next.js carry `/* eslint-disable @next/next/no-img-element */`.
    "no-img-element": { create: () => ({}) },
  },
};

export default [
  ...defineKomaEslintConfig({
    sourceGlobs: ["src/**/*.{ts,tsx}", "tests/**/*.{ts,tsx}"],
  }),
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: {
      "@next/next": nextCompatPlugin,
    },
  },
];
