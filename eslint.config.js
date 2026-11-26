import eslint from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

import house from "./tools/eslint-plugin-house/index.js";

// Rules set to "warn" are house rules the existing code doesn't meet yet. Fix the warnings in
// any file you touch, and don't add new ones; each rule becomes "error" once it's clean.
export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "*.sqlite"],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { house },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { args: "all", argsIgnorePattern: "^unused", varsIgnorePattern: "^unused" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["warn", { allow: ["warn", "error"] }],
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message:
            "Read Sycamore settings from the config object. Only src/config/ reads process.env.",
        },
      ],
      "house/no-foreach-return": "error",
      "house/no-swallowed-catch": "error",
      "house/no-return-in-loop": "warn",
      "id-length": ["warn", { min: 2, properties: "never" }],
    },
  },
  {
    files: ["src/config/**/*.ts"],
    rules: { "no-restricted-properties": "off" },
  },
  {
    // A CLI sets process.exitCode and returns, so pending output is flushed. The daemon's
    // shutdown in src/app.ts is not a CLI and may exit.
    files: ["src/cli/**/*.ts"],
    rules: {
      "no-console": "off",
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.object.name='process'][callee.property.name='exit']",
          message: "Set process.exitCode and return instead of calling process.exit().",
        },
      ],
    },
  },
  {
    // Tests set and restore environment variables around the code under test.
    files: ["tests/**/*.ts"],
    rules: { "no-restricted-properties": "off" },
  },
  {
    // Build-time helpers and the lint plugin are plain Node ESM and talk to stdout/stderr
    // like any standalone script.
    files: ["scripts/**/*.mjs", "tools/**/*.js"],
    languageOptions: { globals: globals.node },
    rules: {
      "no-console": "off",
      "no-restricted-properties": "off",
    },
  },
);
