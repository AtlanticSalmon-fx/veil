// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { hexToBytes } from "@noble/ciphers/utils.js"
import { determineLength } from "../../node_modules/ts-mls/dist/src/codec/variableLength.js"
const json = vectors("deserialization")

test.concurrent.each(json.map((x, index) => [index, x]))("deserialization test vectors %i", (_index, x) => {
  checkLength(x.vlbytes_header, x.length)
})

function checkLength(header: string, len: number) {
  const { length } = determineLength(hexToBytes(header))
  expect(length).toBe(len)
}
