import { sha3_384 } from "@noble/hashes/sha3.js";

interface Digest {
  update(input: Uint8Array): Digest;
  digest(): Uint8Array;
  clone(): Digest;
}
interface NodeHash {
  update(input: Uint8Array): NodeHash;
  digest(): Uint8Array;
  copy(): NodeHash;
}
type Crypto = { createHash(name: string): NodeHash };

function nodeCrypto() {
  // Avoid a Node import in browser and WebView bundles.
  const runtime = globalThis as { process?: { getBuiltinModule?(name: string): Crypto } };
  try {
    const crypto = runtime.process?.getBuiltinModule?.("node:crypto");
    crypto?.createHash("sha3-384").copy().digest();
    return crypto;
  } catch {
    return undefined;
  }
}
const native = nodeCrypto();

function wrap(hash: NodeHash): Digest {
  return {
    update(data) { hash.update(data); return this; },
    digest: () => hash.digest(),
    clone: () => wrap(hash.copy()),
  };
}

/** Only for public history. Both paths preserve the encrypted checkpoint format. */
export function historyHash(crypto: Crypto | null | undefined = native): Digest {
  return crypto ? wrap(crypto.createHash("sha3-384")) : sha3_384.create();
}
