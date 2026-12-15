import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { fixedHex, hex, scopeBytes, u64, join } from "../src/matrict/bytes.js";
import { attest, noteKeys, noteMac, open, wipe } from "../src/matrict/crypto.js";

it("recovers the independent Go FIPS 203/204 and HPKE fixture with its exact scoped note context", () => {
  const v = JSON.parse(
    readFileSync(
      new URL("./fixtures/matrict/vector.json", import.meta.url),
      "utf8",
    ),
  );
  const scope = scopeBytes({
    chain_id: "vector",
    pool: "con_native_shielded_pool",
    pool_id: "a1".repeat(32),
  });
  const master = new Uint8Array(32).fill(7),
    prefix = new Uint8Array(16).fill(3);
  const tag = join(prefix, noteMac(master, scope, prefix));
  expect(hex(scope)).toBe(v.scope);
  expect(hex(tag)).toBe(v.tag);
  const keys = noteKeys(master, scope, tag);
  try {
    expect(hex(keys.lattice)).toBe(v.lattice_seed);
    expect(hex(keys.serial)).toBe(v.serial);
    const pk = new Uint8Array(3584).fill(0x31),
      coin = new Uint8Array(4480).fill(0x25),
      packet = fixedHex(v.packet, 1605);
    expect(open(keys, scope, 1, pk, coin, packet)).toEqual(
      join(new Uint8Array(461).fill(3), u64(32n)),
    );
    expect(() => open(keys, scope, 0, pk, coin, packet)).toThrow();
    coin[0] = 0;
    expect(() => open(keys, scope, 1, pk, coin, packet)).toThrow();
    packet[1604] ^= 1;
    expect(() => open(keys, scope, 1, pk, coin, packet)).toThrow();
  } finally {
    wipe(keys);
  }
});

it("checks each ML-DSA authorization before returning a private spend", () => {
  const scope = new Uint8Array(32);
  const keys = noteKeys(new Uint8Array(32).fill(7), scope, new Uint8Array(32));
  const body = Uint8Array.of(1, 2, 3);
  try {
    expect(attest(keys, scope, 0, body)).toHaveLength(1952 + 3309);
    keys.sig.publicKey[0] ^= 1;
    expect(() => attest(keys, scope, 1, body)).toThrow(
      "signature self-check failed",
    );
  } finally {
    wipe(keys);
  }
});
