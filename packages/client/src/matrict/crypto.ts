import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { gcm } from "@noble/ciphers/aes.js";
import { extract, expand, hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { sha3_256, sha3_384 } from "@noble/hashes/sha3.js";
import { deriveBackupKey } from "../backup-key.js";
import {
  b64,
  binary,
  fixedHex,
  INVOICE_RECIPIENT_BYTES,
  invoiceFrame,
  join,
  random,
  same,
  utf8,
} from "./bytes.js";
import type { MatRiCTBackup, MatRiCTProver } from "./types.js";

const domain = (label: string) => utf8("XIAN-MATRICT-N50-" + label + "\0\x01");
const HPKE = join(utf8("HPKE-v1HPKE"), Uint8Array.of(0, 65, 0, 1, 0, 2));
const empty = new Uint8Array();
function labeled(salt: Uint8Array, label: string, ikm: Uint8Array) {
  return extract(sha256, join(HPKE, utf8(label), ikm), salt);
}
const pskId = labeled(empty, "psk_id_hash", empty);
function aead(shared: Uint8Array, info: Uint8Array) {
  const ctx = join(Uint8Array.of(0), pskId, labeled(empty, "info_hash", info));
  const prk = labeled(shared, "secret", empty);
  const derive = (n: number, label: string) =>
    expand(sha256, prk, join(Uint8Array.of(0, n), HPKE, utf8(label), ctx), n);
  const key = derive(32, "key"),
    nonce = derive(12, "base_nonce");
  prk.fill(0);
  return { key, nonce };
}
export function noteMac(
  master: Uint8Array,
  scope: Uint8Array,
  prefix: Uint8Array,
) {
  return hmac(sha384, master, join(domain("DISCOVERY"), scope, prefix)).slice(
    0,
    16,
  );
}
export function freshTag(master: Uint8Array, scope: Uint8Array) {
  const prefix = random(16);
  return join(prefix, noteMac(master, scope, prefix));
}
export function noteKeys(
  master: Uint8Array,
  scope: Uint8Array,
  tag: Uint8Array,
) {
  const derive = (label: string, n: number) =>
    hkdf(sha512, master, scope, join(domain(label), tag), n);
  const lattice = derive("LATTICE", 32),
    sigSeed = derive("MLDSA65", 32),
    kemSeed = derive("MLKEM768", 64);
  const sig = ml_dsa65.keygen(sigSeed),
    view = ml_kem768.keygen(kemSeed);
  sigSeed.fill(0);
  kemSeed.fill(0);
  const serial = serialFor(sig.publicKey);
  return { lattice, sig, view, serial };
}
export type NoteKeys = ReturnType<typeof noteKeys>;
export function wipe(keys: NoteKeys) {
  keys.lattice.fill(0);
  keys.sig.secretKey.fill(0);
  keys.view.secretKey.fill(0);
}
export interface Recipient {
  tag: Uint8Array;
  pk: Uint8Array;
  view: Uint8Array;
}
export function freshRecipient(
  master: Uint8Array,
  scope: Uint8Array,
  native: MatRiCTProver,
): Recipient {
  const tag = freshTag(master, scope),
    keys = noteKeys(master, scope, tag);
  const witness = join(keys.lattice, keys.serial);
  try {
    return { tag, pk: native.call(1, witness), view: keys.view.publicKey };
  } finally {
    witness.fill(0);
    wipe(keys);
  }
}
function deliveryInfo(
  scope: Uint8Array,
  tag: Uint8Array,
  pk: Uint8Array,
  coin: Uint8Array,
  slot: number,
) {
  return join(
    domain("DELIVERY"),
    scope,
    tag,
    Uint8Array.of(slot),
    sha3_384(join(pk, coin)),
  );
}
export function seal(
  recipient: Recipient,
  scope: Uint8Array,
  slot: number,
  coin: Uint8Array,
  opening: Uint8Array,
  atoms: Uint8Array,
) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(recipient.view);
  const { key, nonce } = aead(
    sharedSecret,
    deliveryInfo(scope, recipient.tag, recipient.pk, coin, slot),
  );
  const plain = join(opening, atoms);
  try {
    return join(recipient.tag, cipherText, gcm(key, nonce).encrypt(plain));
  } finally {
    key.fill(0);
    plain.fill(0);
    sharedSecret.fill(0);
  }
}
export function open(
  keys: NoteKeys,
  scope: Uint8Array,
  slot: number,
  pk: Uint8Array,
  coin: Uint8Array,
  packet: Uint8Array,
) {
  const ss = ml_kem768.decapsulate(
    packet.subarray(32, 1120),
    keys.view.secretKey,
  );
  const { key, nonce } = aead(
    ss,
    deliveryInfo(scope, packet.subarray(0, 32), pk, coin, slot),
  );
  try {
    return gcm(key, nonce).decrypt(packet.subarray(1120));
  } finally {
    key.fill(0);
    ss.fill(0);
  }
}
function serialFor(key: Uint8Array) {
  return sha3_256(join(domain("SERIAL"), key));
}
function spendDigest(scope: Uint8Array, slot: number, body: Uint8Array) {
  return sha3_384(join(domain("SPEND"), scope, Uint8Array.of(slot), body));
}

export function checkAttestation(
  scope: Uint8Array, slot: number, body: Uint8Array,
  serial: Uint8Array, attestation: Uint8Array,
) {
  const key = attestation.subarray(0, 1952);
  if (!same(serialFor(key), serial) ||
      !ml_dsa65.verify(attestation.subarray(1952), spendDigest(scope, slot, body), key))
    throw Error("Invalid private payment authorization");
}

export function attest(
  keys: NoteKeys,
  scope: Uint8Array,
  slot: number,
  body: Uint8Array,
) {
  const digest = spendDigest(scope, slot, body);
  const sig = ml_dsa65.sign(digest, keys.sig.secretKey);
  if (!ml_dsa65.verify(sig, digest, keys.sig.publicKey))
    throw Error("ML-DSA-65 note signature self-check failed");
  return join(keys.sig.publicKey, sig);
}

export interface Cache {
  height: number;
  block_hash: string;
  balance: string;
  note_count: number;
  notes_hash: string;
  spent_hash: string;
  note_total: number;
  spent_total: number;
}
export const emptyCache: Cache = {
  height: 0,
  block_hash: "",
  balance: "0",
  note_count: 0,
  notes_hash: "",
  spent_hash: "",
  note_total: 0,
  spent_total: 0,
};
export interface State {
  master: string;
  cache: Cache;
}
export async function lock(
  state: State,
  password: string,
  scope: Uint8Array,
): Promise<MatRiCTBackup> {
  if (typeof password !== "string" || !password.length)
    throw Error("wallet password is required");
  const salt = random(16),
    nonce = random(12),
    key = await deriveBackupKey(password, salt);
  const plain = utf8(JSON.stringify(state));
  try {
    return {
      format: "xian-matrict-wallet-v1",
      salt: b64(salt),
      nonce: b64(nonce),
      ciphertext: b64(
        gcm(key, nonce, join(domain("BACKUP"), scope)).encrypt(plain),
      ),
    };
  } finally {
    plain.fill(0);
    key.fill(0);
  }
}
export async function unlock(
  backup: MatRiCTBackup | undefined,
  password: string,
  scope: Uint8Array,
): Promise<State> {
  if (
    !backup ||
    backup.format !== "xian-matrict-wallet-v1" ||
    typeof password !== "string" ||
    !password.length ||
    typeof backup.ciphertext !== "string" ||
    backup.ciphertext.length > 4096
  )
    throw Error("invalid encrypted wallet");
  const salt = binary(backup.salt, 16),
    nonce = binary(backup.nonce, 12);
  const cipher = Uint8Array.from(atob(backup.ciphertext), (c) =>
    c.charCodeAt(0),
  );
  if (b64(cipher) !== backup.ciphertext)
    throw Error("invalid encrypted wallet");
  const key = await deriveBackupKey(password, salt);
  let plain: Uint8Array | undefined;
  try {
    plain = gcm(key, nonce, join(domain("BACKUP"), scope)).decrypt(cipher);
    const s = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(plain),
    ) as State;
    fixedHex(s.master, 32);
    if (!s.cache || !Number.isSafeInteger(s.cache.height) || s.cache.height < 0)
      throw Error("invalid wallet cache");
    return s;
  } catch {
    throw Error("wallet password, backup or scope is incorrect");
  } finally {
    key.fill(0);
    plain?.fill(0);
  }
}
export function invoice(scope: Uint8Array, recipients: Recipient[]): string {
  return (
    "xmi1:" +
    b64(
      join(
        sha3_384(join(domain("INVOICE"), scope)),
        ...recipients.flatMap((v) => [v.tag, v.pk, v.view]),
      ),
    )
  );
}
export function decodeInvoice(
  value: string,
  scope: Uint8Array,
  native: MatRiCTProver,
): Recipient[] {
  const raw = invoiceFrame(value);
  if (!same(raw.subarray(0, 48), sha3_384(join(domain("INVOICE"), scope))))
    throw Error("invoice belongs to another pool");
  const entries = [0, 1].map((i) => {
    const p = 48 + i * INVOICE_RECIPIENT_BYTES;
    return {
      tag: raw.subarray(p, p + 32),
      pk: raw.subarray(p + 32, p + 3616),
      view: raw.subarray(p + 3616, p + INVOICE_RECIPIENT_BYTES),
    };
  });
  if (
    same(entries[0]!.pk, entries[1]!.pk) ||
    same(entries[0]!.tag, entries[1]!.tag) ||
    same(entries[0]!.view, entries[1]!.view)
  )
    throw Error("invoice reuses a one-time descriptor");
  for (const e of entries) native.call(6, e.pk);
  return entries;
}
