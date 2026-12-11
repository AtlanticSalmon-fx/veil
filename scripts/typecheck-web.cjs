// Type-check the browser app (web/, .vue templates included) with vue-tsc.
//
// vue-tsc runs on the TypeScript 6 compiler API; the rest of the repository
// uses TypeScript 7 (`tsc`), which has no such API. @typescript/typescript6
// keeps TypeScript 6 in its own dependency, so both can be installed: point
// vue-tsc at that one. Extra arguments go to vue-tsc (e.g. --watch).
const path = require("node:path");
const ts6 = path.dirname(require.resolve("@typescript/typescript6/package.json"));
const tsc = require.resolve("@typescript/old/lib/tsc", { paths: [ts6] });
process.argv.splice(2, 0, "-p", path.join(__dirname, "..", "tsconfig.web.json"));
require("vue-tsc").run(tsc);
