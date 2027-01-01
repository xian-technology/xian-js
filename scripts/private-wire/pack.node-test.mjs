import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMatRiCTProver } from "../../packages/client/dist/matrict/prover.js";
import { pack, packDigits } from "./pack.mjs";

const wasm = await createMatRiCTProver(
  readFileSync(
    new URL(
      "../../packages/client/assets/xian_matrict_n50.wasm",
      import.meta.url,
    ),
  ),
);
const deposit = () => {
  const openings = [Buffer.alloc(469), Buffer.alloc(469)];
  openings[1][0] = 42;
  const outputs = openings.map((opening, i) =>
    Buffer.concat([
      Buffer.alloc(3584),
      wasm.call(3, opening),
      Buffer.alloc(1605, 1 + i),
    ]),
  );
  return Buffer.concat([Buffer.from("XMP1\x01"), ...outputs, ...openings]);
};

test("fixed size deposit removes only reconstructible public coins", () => {
  const raw = deposit(),
    packed = pack(raw, wasm);
  assert.equal(packed.length, 11193);
  assert.equal(packed.subarray(0, 5).toString("hex"), "5850523201");
  assert.deepEqual(
    packed.subarray(5 + 3520, 5 + 3520 + 1605),
    Buffer.alloc(1605, 1),
  );
  raw[3589] ^= 1;
  assert.throws(() => pack(raw, wasm), /opening/);
});

test("rejects unknown records, wrong lengths and noncanonical digits", () => {
  const raw = deposit();
  for (const bad of [
    Buffer.alloc(0),
    raw.subarray(0, -1),
    Buffer.concat([raw, Buffer.alloc(1)]),
    pack(raw, wasm),
  ])
    assert.throws(() => pack(bad, wasm));
  raw[0] = 0;
  assert.throws(() => pack(raw, wasm), /XMP1/);
  raw[0] = 88;
  raw.fill(255, 5, 12);
  assert.throws(() => pack(raw, wasm), /digit/);
  raw[4] = 0;
  assert.throws(() => pack(raw, wasm));
});
test("little endian groups preserve the highest legal digit and reject overflow", () => {
  const src = Buffer.alloc(56);
  assert.deepEqual(packDigits(src, "q"), Buffer.alloc(55));
  const q = 167770241n;
  const word = q - 1n + ((q - 1n) << 28n);
  for (let i = 0; i < 7; i++) src[i] = Number((word >> BigInt(8 * i)) & 255n);
  assert.equal(packDigits(src, "q").readBigUInt64LE(), q * q - 1n);
  const last = Buffer.alloc(56);
  src.copy(last, 49, 0, 7);
  assert.equal(packDigits(last, "q")[54], Number((q * q - 1n) >> 47n));
  last.writeUInt32LE(Number(q), 0);
  assert.throws(() => packDigits(last, "q"), /digit/);
  assert.throws(() => packDigits(Buffer.alloc(7), "q"), /unaligned/);
  assert.throws(() => packDigits(Buffer.alloc(56, 255), "q"), /digit/);
  assert.throws(() => packDigits(Buffer.alloc(64), "shifted"), /digit/);
});
test("a public withdrawal must already have an empty first delivery", () => {
  const raw = Buffer.alloc(97742);
  raw.write("XMP1\x03");
  raw[517 + 8064] = 1;
  assert.throws(() => pack(raw, wasm), /delivery/);
});

test("the public response boundary is exact for each half of a group", () => {
  const pay = Buffer.alloc(97241);
  pay.write("XMP1\x02");
  const proof = 517 + 2 * 9669;
  for (let i = 0; i < 256; i++)
    pay.writeUInt32LE(2 ** 31, proof + 5 * 896 + 4 * i);
  const at = proof + 6 * 896 + 1024 + 5120 + 32 + 64;
  const tooLarge = Buffer.from(
    (76693n ** 16n).toString(16).padStart(66, "0"),
    "hex",
  );
  for (const slot of [0, 33]) {
    tooLarge.copy(pay, at + slot);
    assert.throws(() => pack(pay, wasm), /response/);
    pay[at + slot + 32]--;
    assert.equal(pack(pay, wasm).length, 94869);
  }
  const packed = pack(pay, wasm);
  const start = 517 + 2 * (3520 + 4400 + 1605) + 7 * 880 + 5120 + 32 + 52;
  const last = Buffer.from(tooLarge);
  last[32]--;
  assert.deepEqual(
    packed.subarray(start, start + 65),
    Buffer.concat([Buffer.from([0xcc]), last.subarray(1), last.subarray(1)]),
  );
  assert.throws(() => packDigits(Buffer.alloc(1), "q"), /unaligned/);
  assert.throws(() => pack(new Uint8Array(pay), wasm), /XMP1/);
});
