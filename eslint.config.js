// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** Globals available in the Cloudflare Workers runtime (src/). */
const workerGlobals = {
  fetch: "readonly",
  Request: "readonly",
  Response: "readonly",
  Headers: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  crypto: "readonly",
  console: "readonly",
  btoa: "readonly",
  atob: "readonly",
  TextEncoder: "readonly",
  TextDecoder: "readonly",
  AbortSignal: "readonly",
  KVNamespace: "readonly",
  ExportedHandler: "readonly",
  setTimeout: "readonly",
};

/** Globals available in a plain Node.js script. */
const nodeGlobals = {
  ...workerGlobals,
  process: "readonly",
  Buffer: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  module: "readonly",
  require: "readonly",
};

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ["node_modules/**", "dist/**", ".wrangler/**", "examples/python-requests.py"],
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: { globals: workerGlobals },
  },
  {
    files: ["scripts/**/*.mjs", "scripts/**/*.cjs", "examples/**/*.mjs"],
    languageOptions: { globals: nodeGlobals },
  },
  {
    files: ["scripts/**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
);
