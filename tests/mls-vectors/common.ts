// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { expect } from "./harness.js"
import { ClientState } from "../../node_modules/ts-mls/dist/src/clientState.js"
import { createApplicationMessage } from "../../node_modules/ts-mls/dist/src/createMessage.js"
import { processMessage, ProcessMessageResult } from "../../node_modules/ts-mls/dist/src/processMessages.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { UsageError } from "../../node_modules/ts-mls/dist/src/mlsError.js"
import { unsafeTestingAuthenticationService } from "../../node_modules/ts-mls/dist/src/authenticationService.js"
import { createCommit, CreateCommitParams, CreateCommitResult } from "../../node_modules/ts-mls/dist/src/createCommit.js"
import { ratchetTreeEncoder } from "../../node_modules/ts-mls/dist/src/ratchetTree.js"
import { encode, IncomingMessageCallback, MlsContext, MlsFramedMessage } from "../../node_modules/ts-mls/dist/src/index.js"
import { fastEqual } from "../../node_modules/ts-mls/dist/src/util/byteArray.js"

export async function testEveryoneCanMessageEveryone(
  clients: ClientState[],
  impl: CiphersuiteImpl,
): Promise<{ updatedGroups: ClientState[] }> {
  const encoder = new TextEncoder()
  const updatedGroups = [...clients]

  const leafIndices = new Set(clients.map((c) => c.privatePath.leafIndex))

  if (leafIndices.size !== clients.length) throw new Error("Client with same leafnode index detected")

  for (const [senderIndex, senderState] of updatedGroups.entries()) {
    const messageText = `Hello from member ${senderIndex}`
    const encodedMessage = encoder.encode(messageText)

    const { message, newState: newSenderState } = await createApplicationMessage({
      context: { cipherSuite: impl, authService: unsafeTestingAuthenticationService },
      state: senderState,
      message: encodedMessage,
    })
    updatedGroups[senderIndex] = newSenderState

    for (const [receiverIndex, receiverGroup] of updatedGroups.entries()) {
      if (receiverIndex === senderIndex) continue

      const result = await processMessageEnsureNoMutation({
        context: {
          cipherSuite: impl,
          authService: unsafeTestingAuthenticationService,
        },
        state: receiverGroup,
        message,
      })

      if (result.kind === "newState") {
        throw new Error(`Expected application message for member ${receiverIndex} from ${senderIndex}`)
      }

      expect(result.message).toStrictEqual(encodedMessage)
      expect(result.senderLeafIndex).toStrictEqual(senderState.privatePath.leafIndex)

      updatedGroups[receiverIndex] = result.newState
    }
  }

  return { updatedGroups }
}

export async function cannotMessageAnymore(state: ClientState, impl: CiphersuiteImpl): Promise<void> {
  await expect(
    createApplicationMessage({
      context: { cipherSuite: impl, authService: unsafeTestingAuthenticationService },
      state,
      message: new TextEncoder().encode("hello"),
    }),
  ).rejects.toThrow(UsageError)
}

export function shuffledIndices<T>(arr: T[]): number[] {
  const indices = arr.map((_, i) => i)

  for (let i = indices.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[indices[i], indices[j]] = [indices[j]!, indices[i]!]
  }

  return indices
}
export function getRandomElement<T>(arr: T[]): T {
  const index = Math.floor(Math.random() * arr.length)
  return arr[index]!
}

export async function createCommitEnsureNoMutation(params: CreateCommitParams): Promise<CreateCommitResult> {
  const encodedBefore = encode(ratchetTreeEncoder, params.state.ratchetTree)

  const res = await createCommit(params)

  if (!fastEqual(encodedBefore, encode(ratchetTreeEncoder, params.state.ratchetTree))) {
    throw new Error("Ratchet Tree should not change after commit")
  }
  return res
}

export async function processMessageEnsureNoMutation(params: {
  context: MlsContext
  state: ClientState
  message: MlsFramedMessage
  callback?: IncomingMessageCallback
}): Promise<ProcessMessageResult> {
  const encodedBefore = encode(ratchetTreeEncoder, params.state.ratchetTree)

  const res = await processMessage(params)

  if (!fastEqual(encodedBefore, encode(ratchetTreeEncoder, params.state.ratchetTree))) {
    throw new Error("Ratchet Tree should not change after commit")
  }
  return res
}
