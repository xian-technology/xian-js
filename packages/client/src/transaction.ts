import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { bytesToHex, bytesToUtf8, decodeRuntime, encodeRuntime, hexToBytes, parseTransactionWire, utf8ToBytes } from "./encoding.js";
import { DEFAULT_VM_PROFILE, type XianVmProfile } from "./numeric.js";
import type { XianSignedTransaction } from "./types.js";

const COMPACT_TAG = utf8ToBytes("XIAN\x01");
const AUTH_TAG = utf8ToBytes("XIAN-ACCOUNT-AUTH\0\x01\x01");
export const COMPACT_AUTH_BYTES = 3401;
const MAX_PAYLOAD_BYTES = 131072;
const HYBRID_SCHEME = "ed25519_ml_dsa_65_v1";

export interface PreparedTransaction {
  readonly json: string;
  /** ASCII hex of JSON on legacy wire, hex of the binary frame on compact wire. */
  readonly rpcHex: string;
  /** JSON-RPC body encoding of the exact bytes CometBFT stores and hashes. */
  readonly rpcBase64: string;
  readonly txHash: string;
}

export function hashSubmittedTransaction(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes)).toUpperCase();
}

function startsWith(bytes: Uint8Array, tag: Uint8Array): boolean {
  return tag.every((value, index) => bytes[index] === value);
}

function checkCompact(payload: Uint8Array, auth: Uint8Array): void {
  if (!payload.length || payload.length > MAX_PAYLOAD_BYTES ||
      auth.length !== COMPACT_AUTH_BYTES || !startsWith(auth, AUTH_TAG))
    throw new TypeError("invalid compact authorization frame");
}

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}

export function prepareTransaction(tx: XianSignedTransaction, profile: XianVmProfile = DEFAULT_VM_PROFILE): PreparedTransaction {
  const format = tx.metadata.tx_format;
  if (format !== undefined && (profile !== "xian_vm_v2" || !["xian_account_v1","xian_account_v2"].includes(format)))
    throw new TypeError("unsupported hybrid transaction format or VM profile");
  const json = encodeRuntime(tx, profile);
  let rpcHex: string, raw: Uint8Array;
  if (format === "xian_account_v2") {
    const auth = tx.metadata.auth;
    if (Object.keys(tx).length !== 2 || Object.keys(tx.metadata).length !== 2 ||
        tx.payload.contract === "_accounts" || auth?.scheme !== HYBRID_SCHEME ||
        Object.keys(auth).length !== 2 || !/^[0-9a-f]{6802}$/.test(auth.signature))
      throw new TypeError("invalid compact transaction");
    const payload = utf8ToBytes(encodeRuntime(tx.payload, profile));
    const signature = hexToBytes(auth.signature);
    checkCompact(payload, signature);
    raw = concatBytes(COMPACT_TAG, signature, payload);
    rpcHex = bytesToHex(raw);
  } else {
    rpcHex = bytesToHex(utf8ToBytes(json));
    if (format && rpcHex.length > 524288) throw new RangeError("account transaction exceeds wire limit");
    raw = utf8ToBytes(rpcHex);
  }
  return Object.freeze({ json, rpcHex, get rpcBase64() { return base64(raw); }, txHash: hashSubmittedTransaction(raw) });
}

export function decodeSubmittedTransaction(raw: Uint8Array, profile: XianVmProfile): unknown {
  if (startsWith(raw, COMPACT_TAG)) {
    const offset = COMPACT_TAG.length + COMPACT_AUTH_BYTES;
    const signature = raw.subarray(COMPACT_TAG.length, offset), bytes = raw.subarray(offset);
    checkCompact(bytes, signature);
    const text = bytesToUtf8(bytes);
    const payload = parseTransactionWire(text, profile);
    if (profile !== "xian_vm_v2" || !payload || typeof payload !== "object" || (payload as {contract?: string}).contract === "_accounts" ||
        encodeRuntime(payload, profile) !== text) throw new TypeError("invalid compact payload");
    return { payload, metadata: { tx_format: "xian_account_v2", auth: { scheme: HYBRID_SCHEME, signature: bytesToHex(signature) } } };
  }
  const ascii = bytesToUtf8(raw);
  const text = ascii.startsWith("{") ? ascii : bytesToUtf8(hexToBytes(ascii));
  return profile === "xian_vm_v2" ? parseTransactionWire(text, profile) : decodeRuntime(text, profile);
}
