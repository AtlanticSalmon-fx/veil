// ESLint: run with `npm run lint` (scripts/lint.cjs, which also says why it
// is not plain `eslint`). CI runs it too; see docs/development.md "Lint".
//
// Only rules that point at likely mistakes. Layout is not checked (no
// Prettier): the code has one style already, kept by hand.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import vue from "eslint-plugin-vue";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "dist/",
      "node_modules/",
      ".wrangler/",
      ".selfhost/",
      "coverage/",
      "app/android/",
      "app/ios/",
      "app/node_modules/",
      "relay/node_modules/",
      "notify/dist/",
      "tests/interop/openmls/",
      "formal/",
      "web/public/",
      "**/*.min.js",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...vue.configs["flat/essential"],
  {
    files: ["**/*.vue"],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.browser, ...globals.node, ...globals.serviceworker },
    },
    rules: {
      // "catch {}" for "this may fail and that is fine" is used on purpose.
      "no-empty": ["error", { allowEmptyCatch: true }],
      // `a && b()`, `x ? f() : g()` and `(a(), b())` as statements are the house style.
      "@typescript-eslint/no-unused-expressions": "off",
      // A leading _ marks a value left out on purpose (`const { a: _a, ...rest } = x`).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      // Sanitizers strip control characters on purpose.
      "no-control-regex": "off",
      "no-irregular-whitespace": ["error", { skipRegExps: true }],
      // `n++` on the last of a run of numbered system lines keeps them uniform.
      "no-useless-assignment": "off",
      // Errors shown to people are rethrown in their words; the cause is logged where it matters.
      "preserve-caught-error": "off",
      // Not an error, but left to warn so new ones are seen: TypeScript checks
      // the rest, and some decoded input is any until it is checked.
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
  {
    files: ["**/*.vue"],
    rules: {
      // TypeScript (vue-tsc) already checks names, including the build-time globals.
      "no-undef": "off",
      "vue/multi-word-component-names": "off",
      // A prop with the same name as an import: warn until those are renamed.
      "vue/no-dupe-keys": "warn",
    },
  },
  {
    // Tests and scripts poke at internals; any is fine there.
    files: ["tests/**", "scripts/**"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: { sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
