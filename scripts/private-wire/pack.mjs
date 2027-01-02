// Research fixture writer, never used by the SDK, broadcast or account signing.
// Every byte read here already occurs in a public XMP1 record.
import {
  OUTPUT,
  RECORD_SIZES,
} from "../../packages/client/dist/matrict/bytes.js";

const KEY = 3584,
  NOTE = 8064,
  DISCLOSURE = 469,
  PROOF = 66864;
const shapes = {
  q: [28, 167770241, 2, 55, 0],
  shifted: [32, 167770241, 2, 55, 2 ** 31],
  ternary: [2, 3, 16, 26, 0],
  small: [11, 1131, 6, 61, 0],
};

// V1 polynomial digits and XPR2 groups are both least-significant first.
// The byte reservoir never holds more than 39 bits, exactly representable.
function reader(src, width, radix, offset) {
  let bits = 0,
    value = 0,
    pos = 0;
  return () => {
    while (bits < width) {
      value += src[pos++] * 2 ** bits;
      bits += 8;
    }
    const digit = (value % 2 ** width) - offset;
    value = Math.floor(value / 2 ** width);
    bits -= width;
    if (digit < 0 || digit >= radix) throw Error("noncanonical digit");
    return BigInt(digit);
  };
}

export function packDigits(src, name) {
  const [width, radix, group, packed, offset] = shapes[name];
  const count = (src.length * 8) / (width * group);
  if (!Number.isInteger(count) || (count * packed) % 8)
    throw Error("unaligned field");
  const next = reader(src, width, radix, offset);
  const out = Buffer.alloc((count * packed) / 8);
  const base = BigInt(radix);
  let bits = 0,
    word = 0n,
    pos = 0;
  for (let i = 0; i < count; i++) {
    let code = 0n,
      power = 1n;
    for (let j = 0; j < group; j++) {
      code += next() * power;
      power *= base;
    }
    word |= code << BigInt(bits);
    bits += packed;
    while (bits >= 8) {
      out[pos++] = Number(word & 255n);
      word >>= 8n;
      bits -= 8;
    }
  }
  return out;
}

// Existing 33-byte big-endian groups hold sixteen base-76693 digits.
// Their leading nibble is always zero. Keep the low nibbles in input order.
const limit = Buffer.from(
  (76693n ** 16n).toString(16).padStart(66, "0"),
  "hex",
);
function responses(src) {
  const out = Buffer.alloc((src.length / 66) * 65);
  for (let i = 0, j = 0; i < src.length; i += 66, j += 65) {
    const a = src.subarray(i, i + 33),
      b = src.subarray(i + 33, i + 66);
    if (a.compare(limit) >= 0 || b.compare(limit) >= 0)
      throw Error("invalid response");
    out[j] = (a[0] << 4) | b[0];
    out.set(a.subarray(1), j + 1);
    out.set(b.subarray(1), j + 33);
  }
  return out;
}

function packProof(src) {
  let at = 0;
  const take = (n) => src.subarray(at, (at += n));
  const fields = [
    packDigits(take(5 * 896), "q"),
    packDigits(take(1024), "shifted"),
    packDigits(take(896), "q"),
    take(5120 + 32),
    packDigits(take(64), "ternary"),
    responses(take(49 * 528)),
    packDigits(take(51 * 352), "small"),
    responses(take(10 * 528)),
    take(6144),
  ];
  if (at !== src.length) throw Error("proof layout");
  return Buffer.concat(fields);
}

function output(raw, disclosure, burn, wasm) {
  const delivery = raw.subarray(NOTE);
  if (burn && delivery.some(Boolean)) throw Error("unexpected payout delivery");
  if (!disclosure) return [packDigits(raw.subarray(0, NOTE), "q"), delivery];
  if (!raw.subarray(KEY, NOTE).equals(wasm.call(3, disclosure)))
    throw Error("invalid opening");
  return [packDigits(raw.subarray(0, KEY), "q"), ...(burn ? [] : [delivery])];
}

function recordTag(raw) {
  if (
    !Buffer.isBuffer(raw) ||
    !raw.subarray(0, 4).equals(Buffer.from("XMP1")) ||
    !raw[4] ||
    raw.length !== RECORD_SIZES[raw[4]]
  )
    throw Error("invalid XMP1 record");
  return raw[4];
}

export function pack(raw, wasm) {
  const action = recordTag(raw);
  const deposit = action === 1;
  const start = deposit ? 5 : 517,
    proof = start + 2 * OUTPUT;
  const tail = proof + (deposit ? 0 : PROOF);
  const fields = [Buffer.from("XPR2"), raw.subarray(4, start)];
  for (let slot = 0; slot < 2; slot++) {
    const burn = action === 3 && slot === 0;
    const at = start + slot * OUTPUT;
    const reveal = tail + (burn ? 32 : slot * DISCLOSURE);
    const disclosure =
      deposit || burn ? raw.subarray(reveal, reveal + DISCLOSURE) : undefined;
    fields.push(
      ...output(raw.subarray(at, at + OUTPUT), disclosure, burn, wasm),
    );
  }
  if (!deposit) fields.push(packProof(raw.subarray(proof, tail)));
  fields.push(raw.subarray(tail));
  return Buffer.concat(fields);
}
