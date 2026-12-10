// Ported from ts-mls v2.0.0 (https://github.com/LukaJCB/ts-mls, MIT License,
// Copyright (c) 2025 Luka Jacobowitz): see tests/mls-vectors/README.md for what changed.
import { vectors, test, expect } from "./harness.js"
import { CiphersuiteImpl } from "../../node_modules/ts-mls/dist/src/crypto/ciphersuite.js"
import { ratchetTreeDecoder, resolution } from "../../node_modules/ts-mls/dist/src/ratchetTree.js"
import { hexToBytes } from "@noble/ciphers/utils.js"
import { treeHash } from "../../node_modules/ts-mls/dist/src/treeHash.js"
import { verifyLeafNodeSignature } from "../../node_modules/ts-mls/dist/src/leafNode.js"
import { nodeToLeafIndex, toNodeIndex } from "../../node_modules/ts-mls/dist/src/treemath.js"
import { verifyParentHashes } from "../../node_modules/ts-mls/dist/src/parentHash.js"
import { nodeTypes } from "../../node_modules/ts-mls/dist/src/nodeType.js"
import { defaultCryptoProvider } from "../../node_modules/ts-mls/dist/src/index.js"
const json = vectors("tree-validation")

test.concurrent.each(json.map((x, index) => [index, x]))(`tree-validation test vectors %i`, async (_index, x) => {
  const impl = await defaultCryptoProvider.getCiphersuiteImpl(x.cipher_suite)
  await treeOperationsTest(x, impl)
})

type TreeValidationData = {
  tree: string
  group_id: string
  tree_hashes: string[]
  resolutions: number[][]
}

async function treeOperationsTest(data: TreeValidationData, impl: CiphersuiteImpl) {
  const tree = ratchetTreeDecoder(hexToBytes(data.tree), 0)

  if (tree === undefined) throw new Error("could not decode tree")

  for (const [i, h] of data.tree_hashes.entries()) {
    const hash = await treeHash(tree[0], toNodeIndex(i), impl.hash)
    expect(hash).toStrictEqual(hexToBytes(h))
  }

  for (const [i, r] of data.resolutions.entries()) {
    const reso = resolution(tree[0], toNodeIndex(i))
    expect(reso).toStrictEqual(r)
  }

  expect(await verifyParentHashes(tree[0], impl.hash, [])).toBe(true)

  for (const [i, n] of tree[0].entries()) {
    if (n !== undefined) {
      if (n.nodeType === nodeTypes.leaf) {
        expect(
          await verifyLeafNodeSignature(
            n.leaf,
            hexToBytes(data.group_id),
            nodeToLeafIndex(toNodeIndex(i)),
            impl.signature,
          ),
        ).toBe(true)
      }
    }
  }
}
