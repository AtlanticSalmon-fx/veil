// Runs the official IETF MLS test vectors (github.com/mlswg/mls-implementations,
// test-vectors/) against the ts-mls build Veil actually ships (node_modules/ts-mls),
// for every cipher suite whose crypto Veil installs. Veil uses cipher suite 1
// (MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519) and does not install the optional
// libraries the other suites need (P-256/P-384/P-521, X448, ChaCha20), so cases for
// suites 2-7 are reported as skipped. Every case that runs must pass.
//
//   npm run test:mls-vectors                 download (once, checksum-checked) and run all
//   npm run test:mls-vectors -- welcome      only test files whose name contains "welcome"
//   MLS_VECTORS_DIR=/path/to/test-vectors    use a local copy instead of downloading
//
// The vectors are pinned to one commit of mls-implementations below. To move to a newer
// commit: change VECTORS_COMMIT, run with MLS_VECTORS_UPDATE=1 to print the new checksums,
// paste them into SHA256, and run again. See tests/mls-vectors/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DependencyError, defaultCryptoProvider, getCiphersuiteImpl } from "ts-mls";
import { cases, setCurrentFile, setVectorDir } from "./mls-vectors/harness.js";
import { CIPHERSUITE } from "../src/client/device.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const VECTORS_COMMIT = "66e31c515528f7e69c4ad440fcedb733f4b0bf33"; // 2026-11-24
const SHA256: Record<string, string> = {
  "crypto-basics": "17cfcf89af9f51d0f2aa7af77f6f9ec99376a039214b6d42a6f11646b83e8c29",
  deserialization: "1e394706e79f77df71454e5970f2aa736d4ab8b6c7e3219dd5609992388a953e",
  "key-schedule": "05aa9a68bd2538ace72d8c53375984cc728ef62220ebf314df675708546d97a7",
  "message-protection": "f7c1ae62ce63c3003e526d539c99f2b1444f65ee0a487d3a5667d46867526c45",
  messages: "b194abe1561995223482dbad51c180146920dc2f637e74d01e07a388308791fb",
  "passive-client-handling-commit": "b24949fdf857bf79d511f57504a8bdc7ce3247eb199684745e439c11b1a1da21",
  "passive-client-random": "0095d863e9d316872e237fc708debcd20ba2687ee905a3e831f97dd3e578d3c1",
  "passive-client-welcome": "92ebb04b67b1aca4290965ae363650921842ceebe275bd79a2733414078d849c",
  psk_secret: "2b534969dba0b65a04b7d790496af5c0ccdb472b3fc4ca25c8c82df3e8523784",
  "secret-tree": "08f92e6272452e2c832e32d38e16cf0c4aa28967e47d3842c60bc354c6b67a94",
  "transcript-hashes": "58046b58fbd98519b4e60953a105f550e4b427e2b140ea67dedcb751260eecb8",
  "tree-math": "27f04891f56106593b74b674445f01b845e173953770c084deb2f8cf5592e2fc",
  "tree-operations": "9a25f8720714d1256ba2dad8d83a660ba0bae0d33ed15c682b9d74a5d67aad0a",
  "tree-validation": "b66a432d93b520623f0640835ed43b9dfc95e116b8be081d81581d7c11e67a37",
  treekem: "d8bbdf78394797f21db7476fd286af6830ebcb18d2e3b2c839fecd4eb11056f8",
  welcome: "06be9d5c99817ef2545e4b15b8e73fd9b604685a8e55b59ca168eda98e236502",
};

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function fetchVectors(): Promise<string> {
  const local = process.env.MLS_VECTORS_DIR;
  const dir = local ?? join(root, "node_modules", ".cache", "mls-vectors", VECTORS_COMMIT);
  const update = process.env.MLS_VECTORS_UPDATE === "1";
  if (!local) mkdirSync(dir, { recursive: true });
  for (const [name, want] of Object.entries(SHA256)) {
    const file = join(dir, `${name}.json`);
    if (!existsSync(file)) {
      if (local) throw new Error(`${file} missing`);
      const url = `https://raw.githubusercontent.com/mlswg/mls-implementations/${VECTORS_COMMIT}/test-vectors/${name}.json`;
      let res: Response | undefined;
      for (let i = 0; i < 4 && !res?.ok; i++) {
        if (i) await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
        res = await fetch(url).catch(() => undefined);
      }
      if (!res?.ok) throw new Error(`download failed: ${url} (${res?.status ?? "network error"})`);
      const body = new Uint8Array(await res.arrayBuffer());
      if (!update && sha256(body) !== want) throw new Error(`checksum mismatch for ${name}.json (pinned ${want}, got ${sha256(body)})`);
      writeFileSync(file, body);
    }
    const got = sha256(readFileSync(file));
    if (update) console.log(`  ${JSON.stringify(name)}: "${got}",`);
    else if (got !== want) throw new Error(`checksum mismatch for ${file} (pinned ${want}, got ${got})`);
  }
  return dir;
}

async function main() {
  const filter = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  setVectorDir(await fetchVectors());

  // Veil's own suite must be the one these vectors call suite 1.
  const veilSuite = (await getCiphersuiteImpl(CIPHERSUITE)).id;
  if (veilSuite !== 1) throw new Error(`Veil's cipher suite ${CIPHERSUITE} has id ${veilSuite}, expected 1`);

  const dir = join(root, "tests", "mls-vectors");
  const files = readdirSync(dir).filter((f) => f.endsWith(".test.ts") && (!filter.length || filter.some((p) => f.includes(p)))).sort();
  if (!files.length) throw new Error(`no test files match ${filter.join(" ")}`);
  for (const f of files) {
    setCurrentFile(f.replace(/\.test\.ts$/, ""));
    await import(pathToFileURL(join(dir, f)).href);
  }

  // Suites whose crypto can't be loaded here are skipped, not failed.
  const runnable = new Set<number>();
  const skippedWhy = new Map<number, string>();
  for (const id of new Set(cases.map((c) => c.suite).filter((s): s is number => s !== undefined))) {
    try {
      await defaultCryptoProvider.getCiphersuiteImpl(id as any);
      runnable.add(id);
    } catch (e) {
      if (!(e instanceof DependencyError)) throw e;
      skippedWhy.set(id, e.message.replace(/^Optional dependency '([^']+)'.*/, "needs $1"));
    }
  }
  if (!runnable.has(1)) throw new Error("cipher suite 1 (Veil's) could not be loaded");

  const ts = JSON.parse(readFileSync(join(root, "node_modules", "ts-mls", "package.json"), "utf8")).version;
  console.log(`ts-mls ${ts}, IETF MLS test vectors @ ${VECTORS_COMMIT.slice(0, 12)}: ${cases.length} cases in ${files.length} files`);

  const failures: { name: string; err: unknown }[] = [];
  const bySuite = new Map<string, { pass: number; fail: number; skip: number }>();
  const byFile = new Map<string, { pass: number; fail: number; ms: number }>();
  let next = 0;
  const started = Date.now();
  async function worker() {
    while (next < cases.length) {
      const c = cases[next++];
      if (c.suite !== undefined && !runnable.has(c.suite)) {
        const s = bySuite.get(`suite ${c.suite}`) ?? { pass: 0, fail: 0, skip: 0 };
        s.skip++;
        bySuite.set(`suite ${c.suite}`, s);
        continue;
      }
      const t0 = Date.now();
      let ok = true;
      try {
        await c.run();
      } catch (err) {
        ok = false;
        failures.push({ name: `${c.file}: ${c.name}${c.suite ? ` (suite ${c.suite})` : ""}`, err });
      }
      const sk = c.suite ? `suite ${c.suite}${c.suite === 1 ? " (Veil)" : ""}` : "suite-independent";
      const s = bySuite.get(sk) ?? { pass: 0, fail: 0, skip: 0 };
      s[ok ? "pass" : "fail"]++;
      bySuite.set(sk, s);
      const fs = byFile.get(c.file) ?? { pass: 0, fail: 0, ms: 0 };
      fs[ok ? "pass" : "fail"]++;
      fs.ms += Date.now() - t0;
      byFile.set(c.file, fs);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));

  for (const [f, s] of [...byFile].sort()) console.log(`  ${s.fail ? "✗" : "✓"} ${f.padEnd(24)} ${s.pass} passed${s.fail ? `, ${s.fail} FAILED` : ""}`);
  console.log("  by cipher suite:");
  for (const [k, s] of [...bySuite].sort()) {
    const why = skippedWhy.get(Number(k.split(" ")[1]));
    console.log(`    ${k.padEnd(20)} ${s.skip ? `${s.skip} skipped (${why}, not installed in Veil)` : `${s.pass} passed${s.fail ? `, ${s.fail} FAILED` : ""}`}`);
  }
  for (const f of failures) {
    console.error(`\nFAIL ${f.name}`);
    console.error(f.err instanceof Error ? (f.err.stack ?? f.err.message).split("\n").slice(0, 8).join("\n") : f.err);
  }
  const skipped = [...bySuite.values()].reduce((n, s) => n + s.skip, 0);
  const ran = cases.length - skipped;
  console.log(`\n${ran - failures.length}/${ran} passed (${skipped} skipped) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
