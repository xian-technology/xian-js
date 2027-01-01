import { concatBytes, bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { base64ToBytes, binaryStringToBytes, utf8ToBytes } from "../encoding.js";
import { assertUnicode } from "../runtime-wire.js";
import type { MatRiCTScope } from "./types.js";

export { concatBytes as join, bytesToHex as hex, utf8ToBytes as utf8 };
export const MAX = (1n << 63n) - 1n;
export const OUTPUT = 3584 + 4480 + 1605;
export const PAY_BODY = 5 + 48 + 400 + 64 + 2 * OUTPUT + 66864;
export const PAY_BYTES = PAY_BODY + 2 * (1952 + 3309);
export const RECORD_SIZES = [0, 5 + 2 * OUTPUT + 2 * 469, PAY_BYTES, PAY_BYTES + 32 + 469] as const;
export const POOL = "con_native_shielded_pool";

export function fixedHex(s: string, size: number): Uint8Array {
  if (typeof s !== "string" || s.length !== 2 * size || !/^[0-9a-f]+$/.test(s))
    throw Error("invalid lowercase hex");
  return hexToBytes(s);
}
// Typed-array Base64 is available on newer browsers and Node. Keep the
// string path for deployed WebViews which only expose atob and btoa.
const base64Array = Uint8Array as typeof Uint8Array & {
  fromBase64?: (value: string) => Uint8Array;
  prototype: { toBase64?: () => string };
};
export function b64(raw: Uint8Array): string {
  if (base64Array.prototype.toBase64)
    return base64Array.prototype.toBase64.call(raw);
  let s = "";
  for (let i = 0; i < raw.length; i += 8192)
    s += String.fromCharCode(...raw.subarray(i, i + 8192));
  return btoa(s);
}
export function binary(input: string, size: number): Uint8Array {
  if (typeof input !== "string" || input.length !== 4 * Math.ceil(size / 3))
    throw Error("invalid binary length");
  if (!base64Array.fromBase64 && typeof atob === "function") {
    const decoded = atob(input);
    if (decoded.length !== size || btoa(decoded) !== input)
      throw Error("noncanonical base64");
    return binaryStringToBytes(decoded);
  }
  const raw = base64Array.fromBase64
    ? base64Array.fromBase64(input)
    : base64ToBytes(input);
  if (raw.length !== size || b64(raw) !== input)
    throw Error("noncanonical base64");
  return raw;
}

export const INVOICE_RECIPIENT_BYTES = 32 + 3584 + 1184;
export function invoiceFrame(value: string): Uint8Array {
  if (typeof value !== "string" || !value.startsWith("xmi1:"))
    throw Error("invalid one-time native XIAN invoice");
  return binary(value.slice(5), 48 + 2 * INVOICE_RECIPIENT_BYTES);
}
export function amount(s: unknown): bigint {
  if (
    typeof s !== "string" ||
    s.length > 19 ||
    !/^(0|[1-9][0-9]*)$/.test(s) ||
    BigInt(s) > MAX
  )
    throw Error("invalid atomic XIAN amount");
  return BigInt(s);
}
export function u64(x: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, x, true);
  return b;
}
export function read64(b: Uint8Array, at = 0): bigint {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(
    at,
    true,
  );
}
export function u32(x: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, x, true);
  return b;
}
export function scopeBytes(s: MatRiCTScope): Uint8Array {
  if (!s || s.pool !== POOL || typeof s.chain_id !== "string")
    throw Error("invalid native pool scope");
  assertUnicode(s.chain_id);
  const id = utf8ToBytes(s.chain_id);
  if (!id.length || id.length > 50) throw Error("invalid chain ID length");
  const poolId = fixedHex(s.pool_id, 32);
  if (!poolId.some((byte) => byte !== 0)) throw Error("zero pool ID");
  return concatBytes(
    Uint8Array.of(id.length),
    id,
    poolId,
    utf8ToBytes(POOL + "\0currency\0"),
  );
}
export function random(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}
export function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
