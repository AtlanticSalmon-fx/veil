// The few pieces of vitest that the ts-mls test-vector files use (test.concurrent.each,
// expect), so those files can run here almost unchanged. See tests/mls-vectors/README.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deepStrictEqual, strictEqual, fail } from "node:assert/strict";

export type Case = { name: string; file: string; suite?: number; run: () => unknown };
export const cases: Case[] = [];
let currentFile = "";
export function setCurrentFile(name: string) {
  currentFile = name;
}

// Where tests/mls-vectors.ts put the downloaded, checksum-verified vector files.
export let vectorDir = "";
export function setVectorDir(dir: string) {
  vectorDir = dir;
}
export function vectors(name: string): any[] {
  if (!vectorDir) throw new Error("vector directory not set (run through tests/mls-vectors.ts)");
  return JSON.parse(readFileSync(join(vectorDir, `${name}.json`), "utf8"));
}

type Fn = (...args: any[]) => unknown;
function each(rows: any[][]) {
  return (name: string, fn: Fn) => {
    for (const row of rows) {
      const suite = row.find((v) => v && typeof v === "object" && typeof v.cipher_suite === "number")?.cipher_suite;
      cases.push({ name: name.replace("%i", String(row[0])), file: currentFile, suite, run: () => fn(...row) });
    }
  };
}
export const test = Object.assign(
  (name: string, fn: Fn) => {
    cases.push({ name, file: currentFile, run: fn });
  },
  { each, concurrent: { each } },
);

type ErrorClass = new (...args: any[]) => Error;
function checkThrown(e: unknown, cls?: ErrorClass) {
  if (cls && !(e instanceof cls)) fail(`expected ${cls.name} to be thrown, got ${e instanceof Error ? e.constructor.name + ": " + e.message : String(e)}`);
}

export function expect(actual: any) {
  return {
    toBe(expected: unknown) {
      strictEqual(actual, expected);
    },
    toBeNull() {
      strictEqual(actual, null);
    },
    toStrictEqual(expected: unknown) {
      deepStrictEqual(actual, expected);
    },
    toThrow(cls?: ErrorClass) {
      try {
        actual();
      } catch (e) {
        return checkThrown(e, cls);
      }
      fail("expected function to throw");
    },
    rejects: {
      async toThrow(cls?: ErrorClass) {
        try {
          await actual;
        } catch (e) {
          return checkThrown(e, cls);
        }
        fail("expected promise to reject");
      },
    },
  };
}
