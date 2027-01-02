import { b64, binary, RECORD_SIZES, POOL } from "./matrict/bytes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { bytesToHex, bytesToUtf8, decodeRuntime, encodeRuntime, hexToBytes, parseTransactionWire, utf8ToBytes } from "./encoding.js";
import { DEFAULT_VM_PROFILE, type XianVmProfile } from "./numeric.js";
import { OPENING_SCHEME, SCHEME, isNativeAccount, parseAccountRecord } from "./hybrid.js";
import type { XianAccountRecord, XianSignedTransaction } from "./types.js";

const COMPACT_TAG = utf8ToBytes("XIAN\x01");
/** A first transaction: the public keys of the account stand between the frame and the body. */
const OPENING_TAG = utf8ToBytes("XIAN\x02");
const KEY_BYTES = { ed25519: 32, ml_dsa_65: 1952 };
const OPENING_KEY_BYTES = 2 * (KEY_BYTES.ed25519 + KEY_BYTES.ml_dsa_65);
const AUTH_TAG = utf8ToBytes("XIAN-ACCOUNT-AUTH\0\x01\x01");
/** The keys that a transaction carries are those of epoch 0. */
const OPENING_AUTH_TAG = concatBytes(AUTH_TAG, new Uint8Array(8));
export const COMPACT_AUTH_BYTES = 3401;
const MAX_PAYLOAD_BYTES = 131072;

export interface PreparedTransaction {
  readonly json: string;
  /** ASCII hex of JSON on legacy wire, hex of the binary frame on compact wire. */
  readonly rpcHex: string;
  /** JSON-RPC body encoding of the exact bytes the node stores and hashes. */
  readonly rpcBase64: string;
  readonly txHash: string;
}

/** Structural classification only. The validator verifies all note authorizations. */
export function privateFeeBudget(raw: Uint8Array): number | undefined {
  const magic = (at: number, tag: string) => Array.from(tag).every((c,i) => raw[at+i] === c.charCodeAt(0));
  if (!raw.subarray(4,12).some(Boolean)) return;
  if (magic(0,"XPF2") && raw.length===12+RECORD_SIZES[2] && magic(12,"XMP1") && raw[16]===2) return 45000;
  if (!magic(0,"XPF1")) return;
  const withdrawal = (at: number) => magic(at,"XMP1") && raw[at+4]===3;
  if (raw.length===12+RECORD_SIZES[3] && withdrawal(12)) return 45000;
  const debit = 12+RECORD_SIZES[2];
  if (raw.length===debit+RECORD_SIZES[3] && magic(12,"XMP1") && raw[16]===2 && withdrawal(debit)) return 90000;
}

export function hashSubmittedTransaction(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes)).toUpperCase();
}

function startsWith(bytes: Uint8Array, tag: Uint8Array): boolean {
  return tag.every((value, index) => bytes[index] === value);
}

function checkCompact(payload: Uint8Array, auth: Uint8Array, opening: boolean): void {
  if (!payload.length || payload.length > MAX_PAYLOAD_BYTES ||
      auth.length !== COMPACT_AUTH_BYTES || !startsWith(auth, opening ? OPENING_AUTH_TAG : AUTH_TAG))
    throw new TypeError("invalid compact authorization frame");
}

function keyBytes({ active, recovery }: XianAccountRecord): Uint8Array {
  return concatBytes(...[active, recovery].flatMap((keys) => [hexToBytes(keys.ed25519), hexToBytes(keys.ml_dsa_65)]));
}

/** The record of a first transaction. Its keys have to give the sender's address. */
function openingRecord(value: unknown, sender: string): XianAccountRecord {
  const record = parseAccountRecord(value);
  if (!isNativeAccount({ sender, record })) throw new TypeError("the carried keys do not belong to the sender");
  return record;
}

function readKeys(bytes: Uint8Array): unknown {
  let at = 0;
  const next = (size: number) => bytesToHex(bytes.subarray(at, at += size));
  const pair = () => ({ ed25519: next(KEY_BYTES.ed25519), ml_dsa_65: next(KEY_BYTES.ml_dsa_65) });
  return { version: 1, epoch: 0, active: pair(), recovery: pair() };
}

/** Whether this is a complete hybrid authorization of a spend, and nothing else. */
export function isHybridSpend({ metadata }: XianSignedTransaction): boolean {
  if (metadata.tx_format === undefined || Object.keys(metadata).length !== 2) return false;
  const { auth, tx_format } = metadata;
  if (auth === undefined || !/^[0-9a-f]{6802}$/.test(auth.signature)) return false;
  const fields = Object.keys(auth).sort().join();
  return auth.scheme === SCHEME ? fields === "scheme,signature"
    : auth.scheme === OPENING_SCHEME && tx_format === "xian_account_v2" && fields === "record,scheme,signature";
}

const POOL_RECORDS = ["deposit", "pay", "withdraw"].map((operation, i) => ({
  operation, magic: utf8ToBytes("XMP1" + String.fromCharCode(i + 1)), size: RECORD_SIZES[i + 1]!,
}));

type Payload = XianSignedTransaction["payload"];

function poolRecord(payload: Payload) {
  return payload.contract === POOL ? POOL_RECORDS.find(r => r.operation === payload.function) : undefined;
}

function compactBody(payload: Payload, json: Uint8Array, profile: XianVmProfile): Uint8Array {
  const layout = poolRecord(payload);
  if (!layout) return json;
  const text = payload.kwargs?.record;
  if (typeof text !== "string" || Object.keys(payload.kwargs).length !== 1)
    throw new TypeError("invalid private payment arguments");
  const record = binary(text, layout.size);
  if (!startsWith(record, layout.magic)) throw new TypeError("invalid private payment record");
  const header = encodeRuntime({ ...payload, kwargs: { record: "" } }, profile);
  return concatBytes(record, utf8ToBytes(header));
}

function decodeBody(bytes: Uint8Array, profile: XianVmProfile): Payload {
  const packed = POOL_RECORDS.find(r => startsWith(bytes, r.magic));
  const header = packed ? bytes.subarray(packed.size) : bytes;
  const text = bytesToUtf8(header);
  const payload = parseTransactionWire(text, profile) as Payload;
  if (profile !== "xian_vm_v2" || !payload || typeof payload !== "object" || payload.contract === "_accounts" ||
      encodeRuntime(payload, profile) !== text || utf8ToBytes(text).length !== header.length ||
      poolRecord(payload) !== packed) throw new TypeError("invalid compact payload");
  if (!packed) return payload;
  if (payload.kwargs?.record !== "" || Object.keys(payload.kwargs).length !== 1 ||
      header.length + Math.ceil(packed.size / 3) * 4 > MAX_PAYLOAD_BYTES)
    throw new TypeError("invalid private payment header");
  return { ...payload, kwargs: { record: b64(bytes.subarray(0, packed.size)) } };
}

export function prepareTransaction(tx: XianSignedTransaction, profile: XianVmProfile = DEFAULT_VM_PROFILE): PreparedTransaction {
  return prepareSubmission(tx, profile).prepared;
}

// Keep the raw frame local to the transport. The public prepared transaction
// only exposes immutable strings, even when the caller saves it for recovery.
export function prepareSubmission(tx: XianSignedTransaction, profile: XianVmProfile) {
  const format = tx.metadata.tx_format;
  if (format !== undefined && (profile !== "xian_vm_v2" || !["xian_account_v1", "xian_account_v2"].includes(format)))
    throw new TypeError("unsupported hybrid transaction format or VM profile");
  const json = encodeRuntime(tx, profile);
  let rpcHex: string | undefined, raw: Uint8Array;
  const compact = format === "xian_account_v2", opening = compact && tx.metadata.auth?.scheme === OPENING_SCHEME;
  if (compact) {
    if (Object.keys(tx).length !== 2 || tx.payload.contract === "_accounts" || !isHybridSpend(tx))
      throw new TypeError("invalid compact transaction");
    const payload = utf8ToBytes(encodeRuntime(tx.payload, profile));
    const signature = hexToBytes(tx.metadata.auth!.signature);
    checkCompact(payload, signature, opening);
    const keys = opening ? keyBytes(openingRecord(tx.metadata.auth!.record, tx.payload.sender)) : new Uint8Array();
    raw = concatBytes(opening ? OPENING_TAG : COMPACT_TAG, signature, keys, compactBody(tx.payload, payload, profile));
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
  const binary = compact && poolRecord(tx.payload);
  return { prepared, binaryBody: binary ? raw.slice() : undefined };

}

export function decodeSubmittedTransaction(raw: Uint8Array, profile: XianVmProfile): unknown {
  const opening = startsWith(raw, OPENING_TAG);
  if (opening || startsWith(raw, COMPACT_TAG)) {
    const offset = COMPACT_TAG.length + COMPACT_AUTH_BYTES, body = offset + (opening ? OPENING_KEY_BYTES : 0);
    const frame = raw.subarray(COMPACT_TAG.length, offset), bytes = raw.subarray(body);
    checkCompact(bytes, frame, opening);
    const payload = decodeBody(bytes, profile), signature = bytesToHex(frame);
    const auth = opening
      ? { scheme: OPENING_SCHEME, signature, record: openingRecord(readKeys(raw.subarray(offset, body)), payload.sender) }
      : { scheme: SCHEME, signature };
    return { payload, metadata: { tx_format: "xian_account_v2", auth } };
  }
  const ascii = bytesToUtf8(raw);
  const text = ascii.startsWith("{") ? ascii : bytesToUtf8(hexToBytes(ascii));
  return profile === "xian_vm_v2" ? parseTransactionWire(text, profile) : decodeRuntime(text, profile);
}
