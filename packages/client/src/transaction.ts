import { b64, binary, PAY_BYTES, POOL } from "./matrict/bytes.js";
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

const PAY_MAGIC = utf8ToBytes("XMP1\x02");

type Payload = XianSignedTransaction["payload"];

function isPrivatePayment(payload: Payload): boolean {
  return payload.contract === POOL && payload.function === "pay";
}

function compactBody(payload: Payload, json: Uint8Array, profile: XianVmProfile): Uint8Array {
  if (!isPrivatePayment(payload)) return json;
  const text = payload.kwargs?.record;
  if (typeof text !== "string" || Object.keys(payload.kwargs).length !== 1)
    throw new TypeError("invalid private payment arguments");
  const record = binary(text, PAY_BYTES);
  if (!startsWith(record, PAY_MAGIC)) throw new TypeError("invalid private payment record");
  const header = encodeRuntime({ ...payload, kwargs: { record: "" } }, profile);
  return concatBytes(record, utf8ToBytes(header));
}

function decodeBody(bytes: Uint8Array, profile: XianVmProfile): Payload {
  const packed = startsWith(bytes, PAY_MAGIC);
  const header = packed ? bytes.subarray(PAY_BYTES) : bytes;
  const text = bytesToUtf8(header);
  const payload = parseTransactionWire(text, profile) as Payload;
  if (profile !== "xian_vm_v2" || !payload || typeof payload !== "object" || payload.contract === "_accounts" ||
      encodeRuntime(payload, profile) !== text || utf8ToBytes(text).length !== header.length ||
      isPrivatePayment(payload) !== packed) throw new TypeError("invalid compact payload");
  if (!packed) return payload;
  if (payload.kwargs?.record !== "" || Object.keys(payload.kwargs).length !== 1 ||
      header.length + Math.ceil(PAY_BYTES / 3) * 4 > MAX_PAYLOAD_BYTES)
    throw new TypeError("invalid private payment header");
  return { ...payload, kwargs: { record: b64(bytes.subarray(0, PAY_BYTES)) } };
}

export function prepareTransaction(tx: XianSignedTransaction, profile: XianVmProfile = DEFAULT_VM_PROFILE): PreparedTransaction {
  return prepareSubmission(tx, profile).prepared;
}

// Keep the raw frame local to the transport. The public prepared transaction
// only exposes immutable strings, even when the caller saves it for recovery.
export function prepareSubmission(tx: XianSignedTransaction, profile: XianVmProfile) {
  const format = tx.metadata.tx_format;
  if (format !== undefined && (profile !== "xian_vm_v2" || !["xian_account_v1","xian_account_v2"].includes(format)))
    throw new TypeError("unsupported hybrid transaction format or VM profile");
  const json = encodeRuntime(tx, profile);
  let rpcHex: string | undefined, raw: Uint8Array;
  if (format === "xian_account_v2") {
    const auth = tx.metadata.auth;
    if (Object.keys(tx).length !== 2 || Object.keys(tx.metadata).length !== 2 ||
        tx.payload.contract === "_accounts" || auth?.scheme !== HYBRID_SCHEME ||
        Object.keys(auth).length !== 2 || !/^[0-9a-f]{6802}$/.test(auth.signature))
      throw new TypeError("invalid compact transaction");
    const payload = utf8ToBytes(encodeRuntime(tx.payload, profile));
    const signature = hexToBytes(auth.signature);
    checkCompact(payload, signature);
    raw = concatBytes(COMPACT_TAG, signature, compactBody(tx.payload, payload, profile));
  } else {
    rpcHex = bytesToHex(utf8ToBytes(json));
    if (format && rpcHex.length > 524288) throw new RangeError("account transaction exceeds wire limit");
    raw = utf8ToBytes(rpcHex);
  }
  const prepared = Object.freeze({
    json,
    get rpcHex() { return rpcHex ??= bytesToHex(raw); },
    get rpcBase64() { return b64(raw); },
    txHash: hashSubmittedTransaction(raw)
  });
  const binary = format === "xian_account_v2" && isPrivatePayment(tx.payload);
  return { prepared, binaryBody: binary ? raw.slice() : undefined };

}

export function decodeSubmittedTransaction(raw: Uint8Array, profile: XianVmProfile): unknown {
  if (startsWith(raw, COMPACT_TAG)) {
    const offset = COMPACT_TAG.length + COMPACT_AUTH_BYTES;
    const signature = raw.subarray(COMPACT_TAG.length, offset), bytes = raw.subarray(offset);
    checkCompact(bytes, signature);
    const payload = decodeBody(bytes, profile);
    return { payload, metadata: { tx_format: "xian_account_v2", auth: { scheme: HYBRID_SCHEME, signature: bytesToHex(signature) } } };
  }
  const ascii = bytesToUtf8(raw);
  const text = ascii.startsWith("{") ? ascii : bytesToUtf8(hexToBytes(ascii));
  return profile === "xian_vm_v2" ? parseTransactionWire(text, profile) : decodeRuntime(text, profile);
}
