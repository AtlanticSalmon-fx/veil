// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { KeyPackage, PrivateKeyPackage } from "../../node_modules/ts-mls/dist/src/keyPackage.js"
import { hexToBytes } from "@noble/ciphers/utils.js"
import { hpkeKeysMatch, signatureKeysMatch } from "./keyMatch.js"
import { mlsMessageDecoder } from "../../node_modules/ts-mls/dist/src/message.js"
import { ratchetTreeDecoder } from "../../node_modules/ts-mls/dist/src/ratchetTree.js"

import { joinGroup } from "../../node_modules/ts-mls/dist/src/clientState.js"

import { bytesToBase64 } from "../../node_modules/ts-mls/dist/src/util/byteArray.js"
import { wireformats } from "../../node_modules/ts-mls/dist/src/wireformat.js"
import { unsafeTestingAuthenticationService } from "../../node_modules/ts-mls/dist/src/authenticationService.js"
import { defaultCryptoProvider } from "../../node_modules/ts-mls/dist/src/index.js"
import { processMessageEnsureNoMutation } from "./common.js"
import { defaultClientConfig } from "../../node_modules/ts-mls/dist/src/clientConfig.js"
const jsonCommit = vectors("passive-client-handling-commit")
const jsonRandom = vectors("passive-client-random")
const jsonWelcome = vectors("passive-client-welcome")

test.concurrent.each(jsonCommit.map((x, index) => [index, x]))(
  `passive-client-handling-commit test vectors %i`,
  async (_index, x) => {
    const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
    await testPassiveClientScenario(x, impl)
  },
)

test.concurrent.each(jsonRandom.map((x, index) => [index, x]))(
  `passive-client-random test vectors %i`,
  async (_index, x) => {
    const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
    await testPassiveClientScenario(x, impl)
  },
  60000,
)

test.concurrent.each(jsonWelcome.map((x, index) => [index, x]))(
  `passive-client-welcome test vectors %i`,
  async (_index, x) => {
    const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
    await testPassiveClientScenario(x, impl)
  },
)

async function testPassiveClientScenario(data: MlsGroupState, impl: CiphersuiteImpl) {
  const kp = mlsMessageDecoder(hexToBytes(data.key_package), 0)

  if (kp === undefined || kp[0].wireformat !== wireformats.mls_key_package)
    throw new Error("Could not decode KeyPackage")
  await verifyKeys(data, kp[0].keyPackage, impl)

  const welcome = mlsMessageDecoder(hexToBytes(data.welcome), 0)

  if (welcome === undefined || welcome[0].wireformat !== wireformats.mls_welcome)
    throw new Error("Could not decode Welcome")

  const pks: PrivateKeyPackage = {
    hpkePrivateKey: hexToBytes(data.encryption_priv),
    initPrivateKey: hexToBytes(data.init_priv),
    signaturePrivateKey: hexToBytes(data.signature_priv),
  }

  const tree = data.ratchet_tree !== null ? ratchetTreeDecoder(hexToBytes(data.ratchet_tree), 0)?.[0] : undefined

  const psks: Record<string, Uint8Array> = data.external_psks.reduce(
    (acc, psk) => ({ ...acc, [bytesToBase64(hexToBytes(psk.psk_id))]: hexToBytes(psk.psk) }),
    {},
  )
  const context = {
    cipherSuite: impl,
    authService: unsafeTestingAuthenticationService,
    externalPsks: psks,
    clientConfig: {
      ...defaultClientConfig,
      lifetimeConfig: {
        ...defaultClientConfig.lifetimeConfig,
        // Protocol vectors use lifetimes up to the full uint64 range.
        maximumTotalLifetime: (1n << 64n) - 1n,
      },
    },
  }
  let state = await joinGroup({
    context,
    welcome: welcome[0].welcome,
    keyPackage: kp[0].keyPackage,
    privateKeys: pks,
    ratchetTree: tree,
  })

  expect(state.keySchedule.epochAuthenticator).toStrictEqual(hexToBytes(data.initial_epoch_authenticator))

  for (const epoch of data.epochs) {
    for (const proposal of epoch.proposals) {
      const mlsProposal = mlsMessageDecoder(hexToBytes(proposal), 0)
      if (
        mlsProposal === undefined ||
        (mlsProposal[0].wireformat !== wireformats.mls_private_message &&
          mlsProposal[0].wireformat !== wireformats.mls_public_message)
      )
        throw new Error("Could not decode proposal message")

      const res = await processMessageEnsureNoMutation({
        context,
        state,
        message: mlsProposal[0],
      })

      state = res.newState
    }

    const mlsCommit = mlsMessageDecoder(hexToBytes(epoch.commit), 0)
    if (
      mlsCommit === undefined ||
      (mlsCommit[0].wireformat !== wireformats.mls_private_message &&
        mlsCommit[0].wireformat !== wireformats.mls_public_message)
    )
      throw new Error("Could not decode commit message")

    const res = await processMessageEnsureNoMutation({
      context,
      state,
      message: mlsCommit[0],
    })

    state = res.newState

    expect(state.keySchedule.epochAuthenticator).toStrictEqual(hexToBytes(epoch.epoch_authenticator))
  }
}

async function verifyKeys(data: MlsGroupState, kp: KeyPackage, impl: CiphersuiteImpl) {
  const hpke = await hpkeKeysMatch(kp.leafNode.hpkePublicKey, hexToBytes(data.encryption_priv), impl.hpke)
  expect(hpke).toBe(true)

  const hpkeInit = await hpkeKeysMatch(kp.initKey, hexToBytes(data.init_priv), impl.hpke)
  expect(hpkeInit).toBe(true)

  const sig = await signatureKeysMatch(kp.leafNode.signaturePublicKey, hexToBytes(data.signature_priv), impl.signature)
  expect(sig).toBe(true)
  hexToBytes(data.init_priv)
}

type MlsGroupState = {
  cipher_suite: number
  external_psks: ExternalPsk[]
  key_package: string
  signature_priv: string
  encryption_priv: string
  init_priv: string
  welcome: string
  ratchet_tree: string | null
  initial_epoch_authenticator: string
  epochs: Epoch[]
}

type ExternalPsk = {
  psk_id: string
  psk: string
}

type Epoch = {
  proposals: string[]
  commit: string
  epoch_authenticator: string
}
