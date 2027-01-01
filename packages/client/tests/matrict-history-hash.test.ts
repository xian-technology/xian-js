import { expect, it } from "vitest";
import { sha3_384 } from "@noble/hashes/sha3.js";
import { historyHash } from "../src/matrict/history-hash.js";

it("keeps the existing SHA3-384 prefix and complete digest on both backends", () => {
  const block = new Uint8Array(8064).fill(17);
  for (const hash of [historyHash(), historyHash(null)]) {
    hash.update(block);
    expect([...hash.clone().digest()]).toEqual([...sha3_384(block)]);
    hash.update(Uint8Array.of(1));
    expect([...hash.digest()]).toEqual([...sha3_384(new Uint8Array([...block, 1]))]);
  }
});
