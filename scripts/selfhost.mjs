#!/usr/bin/env node
// Build the self-hosted server (docs/self-host.md): the same Worker as on
// Cloudflare, run by workerd instead of Cloudflare's network.
//
//   node scripts/selfhost.mjs build [--out .selfhost] [--data-dir /data] [--listen 0.0.0.0:8787] [--no-web] [--no-config]
//
// Writes into --out:
//   app/worker.js      src/selfhost/entry.ts bundled (with migrations/*.sql inside)
//   app/wrangler.json  wrangler.jsonc as workerd reads it: no Workers AI binding
//   app/dist/          the web app (run `vite build` first, or leave out --no-web)
//   workerd.bin        workerd's own config for app/wrangler.json
//   settings.txt       the settings the server reads (for scripts/selfhost-config.py --vars)
//   veil.bin           the config to run: workerd serve -b veil.bin --experimental
//                      (not with --no-config: the Dockerfile patches in a Python stage)
//
// veil.bin is workerd's own config for app/wrangler.json, patched by
// scripts/selfhost-config.py (needs Python 3 and `pip install pycapnp`): state in
// --data-dir, outbound requests to private addresses allowed, settings from
// VEIL_* environment variables. Paths inside it are absolute, so build it where
// it will run (the Dockerfile builds in /app).
//
//   node scripts/selfhost.mjs config <out.bin> --data-dir <dir> --listen <addr> [--out .selfhost]
// writes another veil.bin from the same build (the tests give each server its own data directory).
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const fail = (m) => {
  console.error(`selfhost: ${m}`);
  process.exit(1);
};
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i < 0 ? def : args[i + 1];
};
const cmd = args[0];
const out = resolve(opt("--out", join(root, ".selfhost")));
const dataDir = opt("--data-dir", "/data");
const listen = opt("--listen", "0.0.0.0:8787");
const workerdBin = join(dirname(require.resolve("workerd/package.json")), "bin", "workerd");
const workerdSchema = join(dirname(require.resolve("workerd/package.json")), "workerd.capnp");

/** wrangler.jsonc without comments (a `//` inside a string is kept). */
function readJsonc(path) {
  const src = readFileSync(path, "utf8");
  let s = "";
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      s += src.slice(i, j + 1);
      i = j;
    } else if (src[i] === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      s += "\n";
    } else s += src[i];
  }
  return JSON.parse(s.replace(/,(\s*[}\]])/g, "$1"));
}

/** Every setting the server reads (env.X in src/server and src/selfhost), minus the storage bindings. */
function settingNames() {
  const names = new Set();
  for (const dir of ["src/server", "src/selfhost"])
    for (const f of readdirSync(join(root, dir)))
      if (f.endsWith(".ts")) for (const m of readFileSync(join(root, dir, f), "utf8").matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) names.add(m[1]);
  for (const b of ["DB", "FILES", "ROOM", "AI"]) names.delete(b);
  return [...names].sort();
}

function python() {
  for (const py of [process.env.PYTHON, "python3", "python"].filter(Boolean)) {
    const r = spawnSync(py, ["-c", "import capnp, os; print(os.path.dirname(capnp.__file__))"], { encoding: "utf8" });
    if (r.status === 0) return { py, capnpDir: r.stdout.trim() };
  }
  fail("needs Python 3 with pycapnp: pip install pycapnp");
}

function writeConfig(target, data, addr) {
  const { py, capnpDir } = python();
  // The schema imports /capnp/c++.capnp, which pycapnp ships.
  const imports = join(out, "capnp-imports");
  mkdirSync(join(imports, "capnp"), { recursive: true });
  cpSync(join(capnpDir, "c++.capnp"), join(imports, "capnp", "c++.capnp"));
  const r = spawnSync(
    py,
    [join(root, "scripts/selfhost-config.py"), join(out, "workerd.bin"), target, "--schema", workerdSchema, "--imports", imports, "--data-dir", data, "--listen", addr, "--vars", settingNames().join(",")],
    { stdio: "inherit" },
  );
  if (r.status !== 0) fail("patching the workerd config failed");
}

/**
 * The config is compiled by the workerd in node_modules and run by the one in the
 * Docker image: they must be the same version. Dependabot moves only package.json,
 * so a version bump fails here (in CI) until the Dockerfile follows.
 */
function checkDockerWorkerd() {
  const file = join(root, "Dockerfile");
  if (!existsSync(file)) return;
  const tag = readFileSync(file, "utf8").match(/^FROM\s+\S*cloudflare\/workerd:([^\s@]+)/m)?.[1];
  const have = JSON.parse(readFileSync(require.resolve("workerd/package.json"), "utf8")).version;
  if (tag !== have) fail(`the Dockerfile runs workerd ${tag ?? "(no cloudflare/workerd FROM line)"} but node_modules has ${have}: change the last FROM line of the Dockerfile to cloudflare/workerd:${have}@<its digest> (the comment above it says how to look it up)`);
}

async function build() {
  checkDockerWorkerd();
  const app = join(out, "app");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });

  const migrations = readdirSync(join(root, "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(root, "migrations", name), "utf8") }));
  const esbuild = await import("esbuild");
  const built = await esbuild.build({
    metafile: true,
    entryPoints: [join(root, "src/selfhost/entry.ts")],
    outfile: join(app, "worker.js"),
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2024",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*"],
    logLevel: "warning",
    plugins: [
      {
        name: "veil-migrations",
        setup(b) {
          b.onResolve({ filter: /^veil:migrations$/ }, () => ({ path: "migrations", namespace: "veil" }));
          b.onLoad({ filter: /.*/, namespace: "veil" }, () => ({ contents: `export default ${JSON.stringify(migrations)};`, loader: "js" }));
        },
      },
    ],
  });

  const cf = readJsonc(join(root, "wrangler.jsonc"));
  // A Durable Object class the entry does not export fails only at its first use.
  const exported = Object.values(built.metafile.outputs)[0].exports;
  const missing = cf.durable_objects.bindings.map((b) => b.class_name).filter((c) => !exported.includes(c));
  if (missing.length) fail(`src/selfhost/entry.ts does not export the Durable Object class ${missing.join(", ")} (add it next to Room)`);
  const cfg = {
    name: "veil",
    main: "worker.js",
    no_bundle: true,
    compatibility_date: cf.compatibility_date,
    ...(cf.compatibility_flags ? { compatibility_flags: cf.compatibility_flags } : {}),
    assets: { ...cf.assets, directory: "./dist" },
    durable_objects: cf.durable_objects,
    migrations: cf.migrations,
    d1_databases: cf.d1_databases.map((d) => ({ binding: d.binding, database_name: d.database_name, database_id: d.database_name })),
    r2_buckets: cf.r2_buckets.map((b) => ({ binding: b.binding, bucket_name: b.bucket_name })),
    triggers: cf.triggers,
  };
  writeFileSync(join(app, "wrangler.json"), JSON.stringify(cfg, null, 2) + "\n");

  if (!args.includes("--no-web")) {
    if (!existsSync(join(root, "dist/index.html"))) fail("dist/ is missing: run `npx vite build` first");
    cpSync(join(root, "dist"), join(app, "dist"), { recursive: true });
  } else mkdirSync(join(app, "dist"));

  const r = spawnSync(workerdBin, ["compile", join(app, "wrangler.json"), "--config-only"], { maxBuffer: 1 << 30 });
  if (r.status !== 0) fail(`workerd compile failed:\n${r.stderr}`);
  writeFileSync(join(out, "workerd.bin"), r.stdout);
  writeFileSync(join(out, "settings.txt"), settingNames().join(",") + "\n");
  if (args.includes("--no-config")) return console.log(`selfhost: built ${out} (no veil.bin: --no-config)`);
  writeConfig(join(out, "veil.bin"), dataDir, listen);
  console.log(`selfhost: built ${out}\n  run: ${workerdBin} serve -b ${join(out, "veil.bin")} --experimental`);
}

if (cmd === "build") await build();
else if (cmd === "config") {
  if (!existsSync(join(out, "workerd.bin"))) fail(`no build in ${out}: run \`node scripts/selfhost.mjs build\` first`);
  writeConfig(resolve(args[1]), opt("--data-dir"), opt("--listen", listen));
} else {
  console.error("usage: node scripts/selfhost.mjs build [--out dir] [--data-dir dir] [--listen addr] [--no-web]\n       node scripts/selfhost.mjs config <out.bin> --data-dir dir --listen addr");
  process.exit(2);
}
