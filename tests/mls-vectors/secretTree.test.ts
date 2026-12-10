// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { hexToBytes } from "@noble/ciphers/utils.js"
import { expandSenderDataKey, expandSenderDataNonce, ReuseGuard } from "../../node_modules/ts-mls/dist/src/sender.js"
import { createSecretTree, ratchetToGeneration } from "../../node_modules/ts-mls/dist/src/secretTree.js"
import { toLeafIndex } from "../../node_modules/ts-mls/dist/src/treemath.js"
import { defaultKeyRetentionConfig } from "../../node_modules/ts-mls/dist/src/keyRetentionConfig.js"
import { contentTypes } from "../../node_modules/ts-mls/dist/src/contentType.js"
import { defaultCryptoProvider } from "../../node_modules/ts-mls/dist/src/index.js"
const json = vectors("secret-tree")

test.concurrent.each(json.map((x, index) => [index, x]))(`secret-tree test vectors %i`, async (_index, x) => {
  const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
  await testSecretTree(
    x.sender_data.sender_data_secret,
    x.sender_data.ciphertext,
    x.sender_data.key,
    x.sender_data.nonce,
    x.encryption_secret,
    x.leaves,
    impl,
  )
})

type Leaf = {
  generation: number
  handshake_key: string
  handshake_nonce: string
  application_key: string
  application_nonce: string
}

async function testSecretTree(
  senderSecret: string,
  ciphertext: string,
  key: string,
  nonce: string,
  encryptionSecret: string,
  leaves: Leaf[][],
  impl: CiphersuiteImpl,
) {
  // key == sender_data_key(sender_data_secret, ciphertext)
  const derivedKey = await expandSenderDataKey(impl, hexToBytes(senderSecret), hexToBytes(ciphertext))
  expect(derivedKey).toStrictEqual(hexToBytes(key))

  //nonce == sender_data_nonce(sender_data_secret, ciphertext)
  const derivedNonce = await expandSenderDataNonce(impl, hexToBytes(senderSecret), hexToBytes(ciphertext))
  expect(derivedNonce).toStrictEqual(hexToBytes(nonce))

  let tree = createSecretTree(leaves.length, hexToBytes(encryptionSecret))
  for (const [index, leaf] of leaves.entries()) {
    const leafIndex = toLeafIndex(index)
    for (const gen of leaf) {
      const senderData = { leafIndex, generation: gen.generation, reuseGuard: new Uint8Array(4) as ReuseGuard }
      const app = await ratchetToGeneration(tree, senderData, contentTypes.application, defaultKeyRetentionConfig, impl)

      expect(app.generation).toBe(gen.generation)
      // application_key = application_ratchet_key_[i]_[generation]
      expect(app.key).toStrictEqual(hexToBytes(gen.application_key))
      // application_nonce = application_ratchet_nonce_[i]_[generation]
      expect(app.nonce).toStrictEqual(hexToBytes(gen.application_nonce))

      const handshake = await ratchetToGeneration(
        app.newTree,
        senderData,
        contentTypes.commit,
        defaultKeyRetentionConfig,
        impl,
      )

      expect(handshake.generation).toBe(gen.generation)
      //handshake_key = handshake_ratchet_key_[i]_[generation]
      expect(handshake.key).toStrictEqual(hexToBytes(gen.handshake_key))
      // handshake_nonce = handshake_ratchet_nonce_[i]_[generation]
      expect(handshake.nonce).toStrictEqual(hexToBytes(gen.handshake_nonce))
      tree = handshake.newTree
    }
  }
}
