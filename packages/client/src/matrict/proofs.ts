import { sha256 } from "@noble/hashes/sha2.js";
import { binary, hex, join, utf8 } from "./bytes.js";

// The V4 state tree hashes the exact stored JSON bytes. Callers reconstruct
// keys and values from the expected range, never from a server-supplied path.
const pathTag = utf8("xian-state-root-v4:path:");
const leafTag = utf8("xian-state-root-v4:leaf:");
const nodeTag = utf8("xian-state-root-v4:node:");

function size(bytes: Uint8Array) {
  const out = new Uint8Array(8);
  // The RPC body bound keeps both lengths below 2^32.
  new DataView(out.buffer).setUint32(4, bytes.length);
  return out;
}

function proofBytes(encoded: unknown) {
  if (typeof encoded !== "string" || encoded.length > 4 * Math.ceil(256 * 32 / 3))
    throw Error("invalid private pool proof path");
  const size = encoded.length * 3 / 4 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  if (size % 32 || size > 256 * 32) throw Error("invalid private pool proof path");
  try {
    return binary(encoded, size);
  } catch {
    throw Error("invalid private pool proof encoding");
  }
}

export function verifyPoolProofs(
  root: string, paths: unknown, entries: [string, unknown][],
) {
  if (!Array.isArray(paths) || paths.length !== entries.length)
    throw Error("missing private pool proofs");
  entries.forEach(([key, data], i) => {
    const siblings = proofBytes(paths[i]);
    const name = utf8(key), value = utf8(JSON.stringify(data));
    const path = sha256(join(pathTag, name));
    let hash = sha256(join(leafTag, size(name), name, size(value), value));
    for (let d = siblings.length / 32 - 1; d >= 0; d--) {
      const other = siblings.subarray(d * 32, (d + 1) * 32);
      const right = path[d >> 3]! & (128 >> (d & 7));
      hash = sha256(right ? join(nodeTag, other, hash) : join(nodeTag, hash, other));
    }
    if (hex(hash) !== root) throw Error("private pool state proof mismatch");
  });
}
