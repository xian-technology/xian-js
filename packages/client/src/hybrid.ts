/** Production account authorization. See ACCOUNT_REGISTRY_PROTOCOL.md. */
import { exactFields as exact, accountBytes as bytes } from "./account-fields.js";
import { verifyEd25519Bytes } from "./ed25519.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { gcm } from "@noble/ciphers/aes.js";
import { deriveBackupKey, openBackup, requireBackupPassword } from "./backup-key.js";
import { sha3_256 } from "@noble/hashes/sha3.js";
import { assertUnicode, compareUnicodeCodePoints } from "./runtime-wire.js";
import { constructPermitMessage, type PermitTerms } from "./permits.js";
import { randomBytes, concatBytes } from "@noble/hashes/utils.js";
import {
  bytesToHex as hex,
  utf8ToBytes as utf8,
  decodeRuntime,
  encodeRuntime,
} from "./encoding.js";
import { AccountError } from "./errors.js";
import type {
  XianAccountKeys,
  XianAccountNetwork,
  XianAccountRecord,
  XianSigner,
  XianSignedTransaction,
  XianUnsignedTransaction,
  XianTxPayload,
} from "./types.js";

export type HybridPublicKeys = XianAccountKeys;
export interface HybridSecretKeys {
  ed25519_seed: string;
  ml_dsa_65: string;
}
export type AccountRecord = XianAccountRecord;
export type AccountKeyRole = "active" | "recovery";
export interface AccountBackup {
  version: 1 | 2;
  kind: "xian-account-backup";
  policy_version?: 1 | 2;
  chain_id: string;
  sender: string;
  record: AccountRecord;
  role: AccountKeyRole;
  secret: HybridSecretKeys;
}
export type AccountOperation = "enroll" | "rotate" | "recover";
export const SCHEME = "ed25519_ml_dsa_65_v1";
/** The scheme of a first transaction, which carries the keys. */
export const OPENING_SCHEME = "xian_account_opening_v1";
const MAX64 = (1n << 64n) - 1n;
const MAX_BACKUP = 100_000;
function uint(v: unknown): bigint {
  if (
    (typeof v !== "bigint" &&
      (typeof v !== "number" || !Number.isSafeInteger(v))) ||
    BigInt(v as number | bigint) < 0n ||
    BigInt(v as number | bigint) > MAX64
  )
    throw new Error("invalid account epoch");
  return BigInt(v as number | bigint);
}
function be(v: bigint, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = Number(v & 255n);
    v >>= 8n;
  }
  return out;
}
function publicKeys(v: unknown): HybridPublicKeys {
  exact(v, ["ed25519", "ml_dsa_65"]);
  const p = ed25519.Point.fromBytes(bytes(v.ed25519, 32), false);
  if (p.isSmallOrder() || !p.isTorsionFree())
    throw new Error("account Ed25519 key must be prime order");
  bytes(v.ml_dsa_65, 1952);
  return { ed25519: v.ed25519 as string, ml_dsa_65: v.ml_dsa_65 as string };
}
export function parseAccountRecord(v: unknown): AccountRecord {
  exact(v, ["version", "epoch", "active", "recovery"]);
  if (v.version !== 1) throw new Error("unsupported account version");
  uint(v.epoch);
  const active = publicKeys(v.active),
    recovery = publicKeys(v.recovery);
  if (
    active.ed25519 === recovery.ed25519 ||
    active.ml_dsa_65 === recovery.ml_dsa_65
  )
    throw new Error("active and recovery keys must differ");
  return { version: 1, epoch: v.epoch as number | bigint, active, recovery };
}
/** Canonical JSON used by the account protocol: uint64 tokens stay integers. */
export function canonicalAccountJson(value: unknown, depth = 0): string {
  if (depth > 128) throw new Error("account JSON too deep");
  if (typeof value === "bigint" || typeof value === "number") {
    if (typeof value === "number" && !Number.isSafeInteger(value))
      throw new Error(
        "use bigint for large integers; decimal values need runtime markers",
      );
    const n = BigInt(value);
    if (n < -(1n << 63n) || n > MAX64)
      throw new Error("integer outside wire range");
    return String(n);
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    if (typeof value === "string") assertUnicode(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map((v) => canonicalAccountJson(v, depth + 1)).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    // Sort this level only. Recursively copying the subtree here bypasses the
    // depth bound on cyclic/deep inputs and repeats work at every parent.
    const keys = Object.keys(value).sort(compareUnicodeCodePoints);
    return `{${keys.map((k) => `${canonicalAccountJson(k)}:${canonicalAccountJson((value as Record<string, unknown>)[k], depth + 1)}`).join(",")}}`;
  }
  throw new Error("invalid account JSON value");
}
export function generateHybridKeys(): {
  public: HybridPublicKeys;
  secret: HybridSecretKeys;
} {
  const seed = randomBytes(32),
    pq = ml_dsa65.keygen();
  return {
    public: {
      ed25519: hex(ed25519.getPublicKey(seed)),
      ml_dsa_65: hex(pq.publicKey),
    },
    secret: { ed25519_seed: hex(seed), ml_dsa_65: hex(pq.secretKey) },
  };
}
function checkSecret(secret: HybridSecretKeys, keys: HybridPublicKeys): void {
  exact(secret, ["ed25519_seed", "ml_dsa_65"]);
  if (
    hex(ed25519.getPublicKey(bytes(secret.ed25519_seed, 32))) !==
      keys.ed25519 ||
    hex(ml_dsa65.getPublicKey(expandPqSecret(secret))) !== keys.ml_dsa_65
  )
    throw new Error("backup private keys do not match registry");
}
function expandPqSecret(secret: HybridSecretKeys): Uint8Array {
  return secret.ml_dsa_65.length === 64
    ? ml_dsa65.keygen(bytes(secret.ml_dsa_65, 32)).secretKey
    : bytes(secret.ml_dsa_65, 4032);
}
export function accountAddress(record: AccountRecord): string {
  const r = parseAccountRecord(record);
  if (uint(r.epoch) !== 0n) throw new Error("native address requires the initial record");
  return hex(sha3_256(concatBytes(utf8("XIAN_ACCOUNT_ADDRESS_V1\0"),
    bytes(r.active.ed25519, 32), bytes(r.active.ml_dsa_65, 1952),
    bytes(r.recovery.ed25519, 32), bytes(r.recovery.ml_dsa_65, 1952))));
}
/**
 * Whether the address follows from the keys. Such an account can send before the network
 * knows it: its first transactions carry the keys. All others have to be known first.
 */
export function isNativeAccount(account: { sender: string; record: AccountRecord }): boolean {
  return uint(account.record.epoch) === 0n && accountAddress(account.record) === account.sender;
}

const ROLES = ["transaction", "opening", "authority", "new_active", "new_recovery", "contract_proof", "wallet_approval"];
function lengthFramed(message: Uint8Array): Uint8Array {
  if (!message.length || message.length > 131072)
    throw new Error("account payload exceeds limit");
  return concatBytes(be(BigInt(message.length), 4), message);
}
function payloadBytes(payload: XianTxPayload): Uint8Array {
  return lengthFramed(utf8(encodeRuntime(payload)));
}
/** The signed account transcript; the VM's `verify_account_proof` builds the same bytes. */
function transcript(
  keys: HybridPublicKeys,
  epoch: number | bigint,
  message: Uint8Array,
  role: string,
): Uint8Array {
  if (!ROLES.includes(role)) throw new Error("invalid role");
  return concatBytes(
    utf8("XIAN-ACCOUNT-TX\0"),
    new Uint8Array([1, 1, role.length]),
    utf8(role),
    be(uint(epoch), 8),
    bytes(keys.ed25519, 32),
    bytes(keys.ml_dsa_65, 1952),
    lengthFramed(message),
  );
}
function frameHead(epoch: number | bigint): Uint8Array {
  return concatBytes(utf8("XIAN-ACCOUNT-AUTH\0"), new Uint8Array([1, 1]), be(uint(epoch), 8));
}
function signProof(
  keys: HybridPublicKeys,
  secret: HybridSecretKeys,
  epoch: number | bigint,
  message: Uint8Array,
  role: string,
): string {
  publicKeys(keys);
  checkSecret(secret, keys);
  const msg = transcript(keys, epoch, message, role);
  const sig = hex(concatBytes(
    frameHead(epoch),
    ed25519.sign(msg, bytes(secret.ed25519_seed, 32)),
    ml_dsa65.sign(msg, expandPqSecret(secret)),
  ));
  if (!verifyProof(keys, epoch, message, sig, role))
    throw new Error("account signature self-check failed");
  return sig;
}
function verifyProof(
  keys: HybridPublicKeys,
  epoch: number | bigint,
  message: Uint8Array,
  signature: string,
  role: string,
): boolean {
  try {
    publicKeys(keys);
    const sig = bytes(signature, 3401),
      head = frameHead(epoch);
    if (hex(sig.subarray(0, head.length)) !== hex(head)) return false;
    const msg = transcript(keys, epoch, message, role);
    return (
      verifyEd25519Bytes(bytes(keys.ed25519, 32), msg, sig.subarray(head.length, head.length + 64)) &&
      ml_dsa65.verify(sig.subarray(head.length + 64), msg, bytes(keys.ml_dsa_65, 1952))
    );
  } catch {
    return false;
  }
}
/**
 * What `crypto.verify_account(owner, message, signature)` checks inside `contract`:
 * `u8 contract length | contract | owner (32 bytes) | message`, signed with role `contract_proof`.
 */
function contractProofPayload(contract: string, owner: string, message: string): Uint8Array {
  const name = typeof contract === "string" ? utf8(contract) : new Uint8Array();
  if (!name.length || name.length > 255) throw new Error("invalid contract name");
  return concatBytes(new Uint8Array([name.length]), name, bytes(owner, 32), utf8(message));
}
export function verifyContractProof(
  keys: HybridPublicKeys,
  epoch: number | bigint,
  contract: string,
  owner: string,
  message: string,
  signature: string,
): boolean {
  try {
    return verifyProof(keys, epoch, contractProofPayload(contract, owner, message), signature, "contract_proof");
  } catch {
    return false;
  }
}
/** The 32 digest bytes of one wallet proposal (canonical uppercase hex), signed with role `wallet_approval`. */
function walletApprovalPayload(proposalId: string): Uint8Array {
  if (typeof proposalId !== "string" || !/^[0-9A-F]{64}$/.test(proposalId))
    throw new Error("expected a canonical wallet proposal ID");
  return bytes(proposalId.toLowerCase(), 32);
}
export function verifyWalletApproval(
  keys: HybridPublicKeys,
  epoch: number | bigint,
  proposalId: string,
  signature: string,
): boolean {
  try {
    return verifyProof(keys, epoch, walletApprovalPayload(proposalId), signature, "wallet_approval");
  } catch {
    return false;
  }
}
export function signAccountAuthorization(
  keys: HybridPublicKeys,
  secret: HybridSecretKeys,
  epoch: number | bigint,
  payload: XianTxPayload,
  role = "transaction",
): string {
  return signProof(keys, secret, epoch, utf8(encodeRuntime(payload)), role);
}
export function verifyAccountAuthorization(
  keys: HybridPublicKeys,
  epoch: number | bigint,
  payload: XianTxPayload,
  signature: string,
  role = "transaction",
): boolean {
  try {
    return verifyProof(keys, epoch, utf8(encodeRuntime(payload)), signature, role);
  } catch {
    return false;
  }
}
export function parsePolicyVersion(version: unknown): 1 | 2 {
  if (version !== 1 && version !== 2) throw new TypeError("expected account policy version 1 or 2");
  return version;
}

export interface AccountPolicy {
  version: 1 | 2;
  transition_chi: number | bigint;
  enrollment_open: boolean;
  /** Whether this network is strict and lists the addresses of an old one. */
  lists_accounts: boolean;
}
/** The account policy of a network, or null if it only has Ed25519 accounts. */
export function parseAccountPolicy(value: unknown): AccountPolicy | null {
  if (value === null) return null;
  const p = value as Record<string, unknown> | undefined;
  // Version 2 has `enrollment_open` only where old addresses are listed.
  const enrolls = p?.version === 1 || Object.hasOwn(p ?? {}, "enrollment_open");
  if (
    !p ||
    (p.version !== 1 && p.version !== 2) ||
    Object.keys(p).sort().join(",") !== (enrolls ? "enrollment_open,transition_chi,version" : "transition_chi,version") ||
    (enrolls && typeof p.enrollment_open !== "boolean") ||
    !["number", "bigint"].includes(typeof p.transition_chi) ||
    (typeof p.transition_chi === "number" && !Number.isSafeInteger(p.transition_chi)) ||
    BigInt(p.transition_chi as number | bigint) <= 0n ||
    BigInt(p.transition_chi as number | bigint) >= 1n << 64n
  )
    throw new Error("account authorization is not enabled on this network");
  return {
    transition_chi: p.transition_chi as number | bigint,
    version: p.version,
    enrollment_open: p.enrollment_open === true,
    lists_accounts: p.version === 2 && enrolls,
  };
}

function checkBackupKeys(secret: HybridSecretKeys, keys: HybridPublicKeys): void {
  checkSecret(secret, keys);
  // Public-key derivation ignores cached fields in an expanded ML-DSA secret.
  // A usable backup must also produce a valid signature (not just the same pk).
  const challenge = utf8("XIAN-ACCOUNT-BACKUP-CHECK\0v1");
  const proof = ml_dsa65.sign(
    challenge,
    expandPqSecret(secret),
  );
  if (!ml_dsa65.verify(proof, challenge, bytes(keys.ml_dsa_65, 1952)))
    throw new Error("backup private key signing check failed");
}
const CHECKED_KEYS = 1000;
const checkedKeys = new Set<string>();
/**
 * Runs a check of keys unless exactly the same content passed it before. A wallet reads its keys
 * several times for each step, and a phone needs a third of a second for each check. Only a digest is kept.
 */
export function checkKeysOnce(content: unknown, check: () => void): void {
  const id = hex(sha3_256(utf8(canonicalAccountJson(content))));
  if (checkedKeys.has(id)) return;
  check();
  if (checkedKeys.size >= CHECKED_KEYS) checkedKeys.clear();
  checkedKeys.add(id);
}

export function parseAccountBackup(value: unknown): AccountBackup {
  exact(value, [
    "version",
    "kind",
    "chain_id",
    "sender",
    "record",
    "role",
    "secret",
    ...(value && typeof value === "object" && Object.hasOwn(value, "policy_version") ? ["policy_version"] : []),
  ]);
  if (
    (value.version !== 1 && value.version !== 2) ||
    value.kind !== "xian-account-backup" ||
    typeof value.chain_id !== "string" ||
    !value.chain_id.length ||
    Array.from(value.chain_id).length > 256 ||
    typeof value.sender !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sender) ||
    !["active", "recovery"].includes(value.role as string)
  )
    throw new Error("invalid account backup");
  const record = parseAccountRecord(value.record),
    role = value.role as AccountKeyRole;
  exact(value.secret, ["ed25519_seed", "ml_dsa_65"]);
  bytes(value.secret.ml_dsa_65, value.version === 2 ? 32 : 4032);
  checkKeysOnce([value.version, value.secret, record[role]], () => checkBackupKeys(value.secret as unknown as HybridSecretKeys, record[role]));
  return {
    version: value.version,
    kind: "xian-account-backup",
    chain_id: value.chain_id,
    sender: value.sender,
    record,
    role,
    secret: { ...(value.secret as unknown as HybridSecretKeys) },
    ...(Object.hasOwn(value, "policy_version") ? {policy_version: parsePolicyVersion(value.policy_version)} : {}),
  };
}
const AAD = utf8("XIAN-ACCOUNT-BACKUP\0v1");
export async function encryptAccountBackup(
  value: AccountBackup,
  password: string,
): Promise<string> {
  const clear = utf8(canonicalAccountJson(parseAccountBackup(value)));
  requireBackupPassword(password);
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const key = await deriveBackupKey(password, salt);
  try {
    return JSON.stringify({
      version: 1,
      kind: "xian-account-backup-encrypted",
      iterations: 600000,
      salt: hex(salt),
      iv: hex(iv),
      ciphertext: hex(gcm(key, iv, AAD).encrypt(clear)),
    });
  } finally {
    key.fill(0);
    clear.fill(0);
  }
}
export async function decryptAccountBackup(
  text: string,
  password: string,
): Promise<AccountBackup> {
  if (typeof text !== "string" || text.length > MAX_BACKUP)
    throw new Error("account backup too large");
  const v = JSON.parse(text);
  exact(v, ["version", "kind", "iterations", "salt", "iv", "ciphertext"]);
  if (
    v.version !== 1 ||
    v.kind !== "xian-account-backup-encrypted" ||
    v.iterations !== 600000 ||
    typeof v.ciphertext !== "string" ||
    v.ciphertext.length > MAX_BACKUP ||
    v.ciphertext.length < 32
  )
    throw new Error("invalid encrypted account backup");
  const salt = bytes(v.salt, 16),
    iv = bytes(v.iv, 12),
    ciphertext = bytes(v.ciphertext, v.ciphertext.length / 2);
  const key = await deriveBackupKey(password, salt);
  try {
    const clear = openBackup(key, iv, AAD, ciphertext);
    try {
      return parseAccountBackup(decodeRuntime(new TextDecoder("utf-8", {fatal: true}).decode(clear), "xian_vm_v1"));
    } finally {
      clear.fill(0);
    }
  } finally {
    key.fill(0);
  }
}
export class HybridAccountSigner implements XianSigner {
  readonly backup: AccountBackup;
  readonly policyVersion?: 1 | 2;
  /** Whether the network has the record of this account. Undefined: nobody asked yet. */
  private known?: boolean;
  constructor(backup: AccountBackup, policyVersion?: 1 | 2) {
    this.backup = parseAccountBackup(backup);
    this.policyVersion = policyVersion === undefined ? this.backup.policy_version : parsePolicyVersion(policyVersion);
    if (this.backup.policy_version !== undefined && this.backup.policy_version !== this.policyVersion)
      throw new Error("account policy version does not match backup");
    if (this.backup.role !== "active")
      throw new Error("recovery keys cannot spend");
  }
  getAddress(): string {
    return this.backup.sender;
  }
  private get opens(): boolean {
    return !this.known && this.policyVersion === 2 && isNativeAccount(this.backup);
  }
  /** Asks the network, as long as it matters, whether it has the keys of this account already. */
  async forNetwork(chainId: string, network: XianAccountNetwork): Promise<this> {
    if (chainId !== this.backup.chain_id) throw new Error("the account keys belong to another chain");
    if (!this.opens) return this;
    const committed = await network.getState("_accounts", "records", [this.backup.sender]);
    if (committed === null && parseAccountPolicy(await network.getState("_accounts", "policy"))?.version !== 2)
      throw new AccountError("not_here");
    return this.forRecord(committed);
  }
  /** The same with the record that a strict network has. Refuses if it has other keys. */
  forRecord(committed: unknown): this {
    if (committed !== null && canonicalAccountJson(committed) !== canonicalAccountJson(this.backup.record))
      throw new AccountError("keys_replaced");
    this.known = committed !== null;
    return this;
  }
  signMessage(): never {
    throw new Error(
      "hybrid account message signing is not supported by the legacy message protocol",
    );
  }
  /** A contract proof (for example an XSC-002 permit) for `crypto.verify_account` in `contract`. */
  signContractProof(contract: string, message: string): string {
    if (this.known === false) throw new AccountError("first_transaction_needed");
    const b = this.backup;
    return signProof(
      b.record.active, b.secret, b.record.epoch, contractProofPayload(contract, b.sender, message), "contract_proof",
    );
  }
  /** An XSC-002 permit by this account on its chain, verified by `permit` in `terms.tokenContract`. */
  signPermit(terms: Omit<PermitTerms, "chainId" | "owner">): string {
    if (!terms.spender || !terms.tokenContract) throw new Error("permit requires a token and spender");
    const b = this.backup;
    return this.signContractProof(
      terms.tokenContract, constructPermitMessage({ ...terms, chainId: b.chain_id, owner: b.sender }),
    );
  }
  /** Approve exactly one wallet proposal digest, as `xian-wallet-cli approve` does. */
  signWalletApproval(proposalId: string): string {
    const b = this.backup;
    return signProof(b.record.active, b.secret, b.record.epoch, walletApprovalPayload(proposalId), "wallet_approval");
  }
  signTransaction(tx: XianUnsignedTransaction): XianSignedTransaction {
    const b = this.backup;
    if (!this.policyVersion) throw new Error("specify the committed account policy before offline signing");
    if (
      tx.payload.sender !== b.sender ||
      tx.payload.chain_id !== b.chain_id ||
      tx.payload.contract === "_accounts"
    )
      throw new Error("account, chain or operation mismatch");
    const sign = (role: string) =>
      signAccountAuthorization(b.record.active, b.secret, b.record.epoch, tx.payload, role);
    return {
      payload: tx.payload,
      metadata: {
        tx_format: this.policyVersion === 2 ? "xian_account_v2" : "xian_account_v1",
        auth: this.opens
          ? { scheme: OPENING_SCHEME, signature: sign("opening"), record: b.record }
          : { scheme: SCHEME, signature: sign("transaction") },
      },
    };
  }
}

/** A draft cannot sign until both independently saved files have been reopened. */
export class AccountTransitionDraft {
  readonly active: AccountBackup;
  readonly recovery: AccountBackup;
  private verified = new Map<AccountKeyRole, string>();
  constructor(chainId: string, sender: string, epoch: number | bigint,
    material?: { active: AccountBackup; recovery: AccountBackup }) {
    if (material) {
      this.active = parseAccountBackup(material.active);
      this.recovery = parseAccountBackup(material.recovery);
      if (this.active.chain_id !== chainId || this.active.sender !== sender ||
          uint(this.active.record.epoch) !== uint(epoch) || this.active.role !== "active" ||
          this.recovery.role !== "recovery" || this.recovery.chain_id !== chainId ||
          this.recovery.sender !== sender ||
          canonicalAccountJson(this.active.record) !== canonicalAccountJson(this.recovery.record))
        throw new Error("draft credential binding mismatch");
      return;
    }
    const active = generateHybridKeys(),
      recovery = generateHybridKeys();
    const record: AccountRecord = {
      version: 1,
      epoch,
      active: active.public,
      recovery: recovery.public,
    };
    this.active = parseAccountBackup({
      version: 1,
      kind: "xian-account-backup",
      chain_id: chainId,
      policy_version: 1,
      sender,
      record,
      role: "active",
      secret: active.secret,
    });
    this.recovery = parseAccountBackup({
      ...this.active,
      role: "recovery",
      secret: recovery.secret,
    });
  }
  async exportBackup(role: AccountKeyRole, password: string): Promise<string> {
    return encryptAccountBackup(this[role], password);
  }
  async verifyBackup(
    role: AccountKeyRole,
    file: string,
    password: string,
  ): Promise<void> {
    this.verified.delete(role);
    if (
      canonicalAccountJson(await decryptAccountBackup(file, password)) !==
      canonicalAccountJson(this[role])
    )
      throw new Error("this is not the new backup for this account and role");
    this.verified.set(role, canonicalAccountJson(this[role]));
  }
  get ready(): boolean {
    return (
      this.verified.get("active") === canonicalAccountJson(this.active) &&
      this.verified.get("recovery") === canonicalAccountJson(this.recovery)
    );
  }
  sign(
    payload: XianTxPayload,
    authority?: string | AccountBackup,
  ): XianSignedTransaction {
    if (!this.ready)
      throw new Error(
        "reopen and verify both new backup files before enrollment or recovery",
      );
    if (
      payload.chain_id !== this.active.chain_id ||
      payload.sender !== this.active.sender ||
      payload.contract !== "_accounts" ||
      !["enroll", "rotate", "recover"].includes(payload.function) ||
      Object.keys(payload.kwargs).join() !== "record" ||
      canonicalAccountJson(payload.kwargs.record) !==
        canonicalAccountJson(this.active.record)
    )
      throw new Error("transition draft does not match payload");
    let signature: string;
    if (payload.function === "enroll") {
      if (
        typeof authority !== "string" ||
        hex(ed25519.getPublicKey(bytes(authority, 32))) !==
          payload.sender ||
        uint(this.active.record.epoch) !== 0n
      )
        throw new Error("invalid enrollment authority");
      signature = hex(
        ed25519.sign(
          concatBytes(
            utf8("XIAN-ACCOUNT-ENROLL\0"),
            new Uint8Array([1, 1]),
            payloadBytes(payload),
          ),
          bytes(authority, 32),
        ),
      );
    } else {
      const old = parseAccountBackup(authority);
      if (
        old.role !== "recovery" ||
        old.sender !== payload.sender ||
        old.chain_id !== payload.chain_id ||
        uint(old.record.epoch) + 1n !== uint(this.active.record.epoch)
      )
        throw new Error("invalid transition authority");
      signature = signAccountAuthorization(
        old.record.recovery,
        old.secret,
        old.record.epoch,
        payload,
        "authority",
      );
    }
    return {
      payload,
      metadata: {
        tx_format: "xian_account_v1",
        auth: {
          scheme: payload.function === "enroll" ? "ed25519_enroll_v1" : SCHEME,
          signature,
          active_proof: signAccountAuthorization(
            this.active.record.active,
            this.active.secret,
            this.active.record.epoch,
            payload,
            "new_active",
          ),
          recovery_proof: signAccountAuthorization(
            this.recovery.record.recovery,
            this.recovery.secret,
            this.recovery.record.epoch,
            payload,
            "new_recovery",
          ),
        },
      },
    };
  }
}
