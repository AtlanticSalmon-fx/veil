// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { computePskSecret, PreSharedKeyIdExternal, pskTypes } from "../../node_modules/ts-mls/dist/src/presharedkey.js"
import { bytesToHex, hexToBytes } from "@noble/ciphers/utils.js"
import { defaultCryptoProvider } from "../../node_modules/ts-mls/dist/src/index.js"
const json = vectors("psk_secret")

test.concurrent.each(json.map((x, index) => [index, x]))(`psk_secret test vectors %i`, async (_index, x) => {
  const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
  await testPskSecret(x.psk_secret, x.psks, impl)
})

type Psk = {
  psk_id: string
  psk: string
  psk_nonce: string
}

function toExternalPsk(p: Psk): [PreSharedKeyIdExternal, Uint8Array] {
  return [
    { psktype: pskTypes.external, pskId: hexToBytes(p.psk_id), pskNonce: hexToBytes(p.psk_nonce) },
    hexToBytes(p.psk),
  ]
}

async function testPskSecret(secret: string, psks: Psk[], impl: CiphersuiteImpl) {
  const computedSecret = await computePskSecret(psks.map(toExternalPsk), impl)
  expect(bytesToHex(computedSecret)).toBe(secret)
}
