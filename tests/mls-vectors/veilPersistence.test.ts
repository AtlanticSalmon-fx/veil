// Veil-specific: Veil saves each room's MLS state to the browser (src/client/persist.ts,
// clientStateEncoder / clientStateDecoder) and continues from the saved copy after a reload.
// Replay the passive-client vectors for Veil's cipher suite, but save and reload the state
// after joining and after every proposal and commit, the way a reload between any two
// messages would. The reloaded state must reach the same epoch authenticators.
import { hexToBytes } from "@noble/ciphers/utils.js"
import {
  type ClientState,
  bytesToBase64,
  clientStateDecoder,
  clientStateEncoder,
  decode,
  defaultCryptoProvider,
  encode,
  joinGroup,
  mlsMessageDecoder,
  processMessage,
  unsafeTestingAuthenticationService,
  wireformats,
} from "ts-mls"
// Not exported from the package root; same files the package root loads.
import { defaultClientConfig } from "../../node_modules/ts-mls/dist/src/clientConfig.js"
import { ratchetTreeDecoder } from "../../node_modules/ts-mls/dist/src/ratchetTree.js"
import { vectors, test, expect } from "./harness.js"

const VEIL_SUITE = 1

function reload(state: ClientState): ClientState {
  const bytes = encode(clientStateEncoder, state)
  const back = decode(clientStateDecoder, bytes)
  if (!back) throw new Error("saved state did not decode")
  // Saving the reloaded copy again must give the same bytes.
  expect(encode(clientStateEncoder, back)).toStrictEqual(bytes)
  return back
}

function decodeMessage(hex: string) {
  const m = mlsMessageDecoder(hexToBytes(hex), 0)?.[0]
  if (!m || (m.wireformat !== wireformats.mls_private_message && m.wireformat !== wireformats.mls_public_message))
    throw new Error("could not decode handshake message")
  return m
}

for (const file of ["passive-client-welcome", "passive-client-handling-commit", "passive-client-random"]) {
  const rows = vectors(file)
    .map((x, i) => [i, x] as [number, any])
    .filter(([, x]) => x.cipher_suite === VEIL_SUITE)
  test.concurrent.each(rows)(`${file} with save/reload after every message %i`, async (_i: number, data: any) => {
    const impl = await defaultCryptoProvider.getCiphersuiteImpl(data.cipher_suite)
    const kp = mlsMessageDecoder(hexToBytes(data.key_package), 0)?.[0]
    const welcome = mlsMessageDecoder(hexToBytes(data.welcome), 0)?.[0]
    if (kp?.wireformat !== wireformats.mls_key_package || welcome?.wireformat !== wireformats.mls_welcome)
      throw new Error("could not decode KeyPackage / Welcome")

    const context = {
      cipherSuite: impl,
      authService: unsafeTestingAuthenticationService,
      externalPsks: Object.fromEntries(
        data.external_psks.map((p: any) => [bytesToBase64(hexToBytes(p.psk_id)), hexToBytes(p.psk)]),
      ),
      clientConfig: {
        ...defaultClientConfig,
        lifetimeConfig: { ...defaultClientConfig.lifetimeConfig, maximumTotalLifetime: (1n << 64n) - 1n },
      },
    }
    let state = await joinGroup({
      context,
      welcome: welcome.welcome,
      keyPackage: kp.keyPackage,
      privateKeys: {
        hpkePrivateKey: hexToBytes(data.encryption_priv),
        initPrivateKey: hexToBytes(data.init_priv),
        signaturePrivateKey: hexToBytes(data.signature_priv),
      },
      ratchetTree: data.ratchet_tree !== null ? ratchetTreeDecoder(hexToBytes(data.ratchet_tree), 0)?.[0] : undefined,
    })
    state = reload(state)
    expect(state.keySchedule.epochAuthenticator).toStrictEqual(hexToBytes(data.initial_epoch_authenticator))

    for (const epoch of data.epochs) {
      for (const hex of [...epoch.proposals, epoch.commit]) {
        const res = await processMessage({ context, state, message: decodeMessage(hex) })
        if (res.kind !== "newState") throw new Error(`message was not applied (${res.kind})`)
        state = reload(res.newState)
      }
      expect(state.keySchedule.epochAuthenticator).toStrictEqual(hexToBytes(epoch.epoch_authenticator))
    }
  })
}
