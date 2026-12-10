// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { hexToBytes } from "@noble/ciphers/utils.js"
import { authenticatedContentDecoder } from "../../node_modules/ts-mls/dist/src/authenticatedContent.js"
import { createConfirmedHash, createInterimHash } from "../../node_modules/ts-mls/dist/src/transcriptHash.js"
import { contentTypes } from "../../node_modules/ts-mls/dist/src/contentType.js"
import { defaultCryptoProvider } from "../../node_modules/ts-mls/dist/src/index.js"
const json = vectors("transcript-hashes")

test.concurrent.each(json.map((x, index) => [index, x]))(`transcript-hashes test vectors %i`, async (_index, x) => {
  const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
  await testTranscriptHash(
    x.authenticated_content,
    x.confirmation_key,
    x.confirmed_transcript_hash_after,
    x.interim_transcript_hash_after,
    x.interim_transcript_hash_before,
    impl,
  )
})

async function testTranscriptHash(
  authenticatedContent: string,
  confirmationKey: string,
  confirmedHashAfter: string,
  interimHashAfter: string,
  interimHashBefore: string,
  impl: CiphersuiteImpl,
) {
  const auth = authenticatedContentDecoder(hexToBytes(authenticatedContent), 0)
  if (
    auth === undefined ||
    auth[0].content.contentType !== contentTypes.commit ||
    auth[0].auth.contentType !== contentTypes.commit
  ) {
    throw new Error("Could not decode authenticated content")
  }

  const confirmationTag = auth[0].auth.confirmationTag

  const verified = await impl.hash.verifyMac(
    hexToBytes(confirmationKey),
    confirmationTag,
    hexToBytes(confirmedHashAfter),
  )
  expect(verified).toBe(true)

  const input = { wireformat: auth[0].wireformat, content: auth[0].content, signature: auth[0].auth.signature }

  const computedConfirmedHash = await createConfirmedHash(hexToBytes(interimHashBefore), input, impl.hash)

  expect(computedConfirmedHash).toStrictEqual(hexToBytes(confirmedHashAfter))

  const computedInterimHash = await createInterimHash(hexToBytes(confirmedHashAfter), confirmationTag, impl.hash)
  expect(computedInterimHash).toStrictEqual(hexToBytes(interimHashAfter))
}
