// Run ESLint (eslint.config.js). Extra arguments go to ESLint (e.g. --fix,
// or files to check instead of the whole repository).
//
// typescript-eslint parses TypeScript with the TypeScript compiler API. The
// repository uses TypeScript 7 (`tsc`), which has no such API, so, as in
// scripts/typecheck-web.cjs, it is pointed at the TypeScript 6 that
// @typescript/typescript6 keeps in its own dependency. (package.json
// "overrides" lets typescript-eslint install next to TypeScript 7.)
const Module = require("node:module");
const path = require("node:path");
const ts6 = path.dirname(require.resolve("@typescript/typescript6/package.json"));
const old = path.dirname(require.resolve("@typescript/old/package.json", { paths: [ts6] }));
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "typescript" || request.startsWith("typescript/")) request = old + request.slice("typescript".length);
  return resolve.call(this, request, ...rest);
};
if (process.argv.length === 2) process.argv.push(".");
require(path.join(path.dirname(require.resolve("eslint/package.json")), "bin", "eslint.js"));
