/** One user backup; independent, domain-separated active/recovery children. */
import { exactFields as exact, accountBytes as bytes } from "./account-fields.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { deriveBackupKey } from "./backup-key.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { gcm } from "@noble/ciphers/aes.js";
import { bytesToHex as hex, utf8ToBytes as utf8, decodeRuntime } from "./encoding.js";
import { AccountTransitionDraft, accountAddress, canonicalAccountJson, decryptAccountBackup,
  parseAccountRecord, parsePolicyVersion, type AccountBackup, type AccountKeyRole,
  type AccountRecord } from "./hybrid.js";
import type { XianTxPayload } from "./types.js";

export interface AccountMasterBackup {
  version: 1 | 2;
  kind: "xian-account-master";
  policy_version?: 1 | 2;
  chain_id: string;
  sender: string;
  record: AccountRecord;
  master_seed: string;
}
const DOMAIN = utf8("XIAN-ACCOUNT-MASTER\0v1");
const AAD = utf8("XIAN-ACCOUNT-MASTER-BACKUP\0v1");
const MAX = 100_000;
function material(chain: string, sender: string, epoch: number | bigint, seed: string, version: 1 | 2) {
  if (typeof chain !== "string" || !chain.length || Array.from(chain).length > 256 ||
      typeof sender !== "string" || !/^[0-9a-f]{64}$/.test(sender) ||
      (typeof epoch !== "bigint" && (typeof epoch !== "number" || !Number.isSafeInteger(epoch))) ||
      BigInt(epoch) < 0n || BigInt(epoch) >= 1n << 64n) throw new Error("invalid master identity");
  if (version === 2 && BigInt(epoch) !== 0n) throw new Error("a native account starts at epoch zero");
  const derivationSender = version === 1 ? sender : "00".repeat(32);
  const salt = version === 1 ? DOMAIN : utf8("XIAN-ACCOUNT-MASTER\0v2");
  const root = bytes(seed, 32);
  const pair = (role: AccountKeyRole) => {
    const derive = (algorithm: string) => hkdf(sha512, root, salt,
      utf8(canonicalAccountJson([chain, derivationSender, epoch, role, algorithm])), 32);
    const ed = derive("ed25519"), pq = derive("ml-dsa-65");
    return { public: { ed25519: hex(ed25519.getPublicKey(ed)), ml_dsa_65: hex(ml_dsa65.keygen(pq).publicKey) },
      secret: { ed25519_seed: hex(ed), ml_dsa_65: hex(pq) } };
  };
  try {
    const active = pair("active"), recovery = pair("recovery");
    const record = parseAccountRecord({ version: 1, epoch, active: active.public, recovery: recovery.public });
    const address = version === 1 ? sender : accountAddress(record);
    const backup = (role: AccountKeyRole): AccountBackup => ({
      version: 2, kind: "xian-account-backup", chain_id: chain, sender: address, record, role,
      secret: role === "active" ? active.secret : recovery.secret,
    });
    return { record, active: backup("active"), recovery: backup("recovery") };
  } finally { root.fill(0); }
}
export function createAccountMaster(chain: string, sender?: string, epoch: number | bigint = 0,
  seed = hex(randomBytes(32)), policyVersion?: 1 | 2): AccountMasterBackup {
  const version = sender === undefined ? 2 : 1;
  const { active, record } = material(chain, sender ?? "00".repeat(32), epoch, seed, version);
  return { version, kind: "xian-account-master", chain_id: chain, sender: active.sender, record, master_seed: seed,
    ...(policyVersion !== undefined ? {policy_version: parsePolicyVersion(policyVersion)} : {}) };
}
export function parseAccountMaster(value: unknown): AccountMasterBackup {
  exact(value, ["version", "kind", "chain_id", "sender", "record", "master_seed",
    ...(value && typeof value === "object" && Object.hasOwn(value, "policy_version") ? ["policy_version"] : [])]);
  if ((value.version !== 1 && value.version !== 2) || value.kind !== "xian-account-master") throw new Error("unsupported master backup");
  const record = parseAccountRecord(value.record);
  const derived = material(value.chain_id as string, value.sender as string, record.epoch, value.master_seed as string, value.version);
  if (canonicalAccountJson(derived.record) !== canonicalAccountJson(record) || derived.active.sender !== value.sender)
    throw new Error("master does not match account keys");
  return { version: value.version, kind: "xian-account-master", chain_id: value.chain_id as string,
    sender: value.sender as string, record, master_seed: value.master_seed as string,
    ...(Object.hasOwn(value, "policy_version") ? {policy_version: parsePolicyVersion(value.policy_version)} : {}) };
}
export function accountBackupFromMaster(value: AccountMasterBackup, role: AccountKeyRole): AccountBackup {
  if (role !== "active" && role !== "recovery") throw new Error("invalid account role");
  const master = parseAccountMaster(value);
  return { ...material(master.chain_id, master.sender, master.record.epoch, master.master_seed, master.version)[role],
    policy_version: master.policy_version ?? master.version };
}
function requireMasterPassword(password: string): void {
  if (typeof password !== "string" || Array.from(password).length < 12)
    throw new Error("use a backup password of at least 12 characters");
}
export async function exportAccountMaster(value: AccountMasterBackup, password: string): Promise<string> {
  requireMasterPassword(password);
  const text = canonicalAccountJson(parseAccountMaster(value));
  const salt = randomBytes(16), iv = randomBytes(12), clear = utf8(text);
  const key = await deriveBackupKey(password, salt);
  try {
    return JSON.stringify({ version: 1, kind: "xian-account-master-encrypted", iterations: 600000,
      salt: hex(salt), iv: hex(iv), ciphertext: hex(gcm(key, iv, AAD).encrypt(clear)) });
  } finally { key.fill(0); clear.fill(0); }
}
function read(text: string): Record<string, unknown> {
  if (typeof text !== "string" || text.length > MAX) throw new Error("account backup too large");
  const v = decodeRuntime(text, "xian_vm_v1");
  if (!v || Object.getPrototypeOf(v) !== Object.prototype) throw new Error("invalid backup");
  return v as Record<string, unknown>;
}
export async function importAccountMaster(text: string, password: string): Promise<AccountMasterBackup> {
  return decryptMaster(read(text), password);
}
async function decryptMaster(v: Record<string, unknown>, password: string): Promise<AccountMasterBackup> {
  requireMasterPassword(password);
  if (v.kind !== "xian-account-master-encrypted") throw new Error("expected an encrypted master backup");
  exact(v, ["version", "kind", "iterations", "salt", "iv", "ciphertext"]);
  if (v.version !== 1 || v.iterations !== 600000 ||
      typeof v.ciphertext !== "string" || v.ciphertext.length < 32 || v.ciphertext.length > MAX)
    throw new Error("invalid encrypted master backup");
  const salt = bytes(v.salt, 16), iv = bytes(v.iv, 12), ciphertext = bytes(v.ciphertext, v.ciphertext.length / 2);
  const key = await deriveBackupKey(password, salt);
  try {
    const clear = gcm(key, iv, AAD).decrypt(ciphertext);
    try { return parseAccountMaster(read(new TextDecoder().decode(clear))); }
    finally { clear.fill(0); }
  } finally { key.fill(0); }
}
/** Read only authenticated, encrypted credential files. */
export async function readAccountCredential(text: string, password: string, role: AccountKeyRole): Promise<AccountBackup> {
  const file = read(text);
  const backup = file.kind === "xian-account-backup-encrypted"
    ? await decryptAccountBackup(text, password)
    : accountBackupFromMaster(await decryptMaster(file, password), role);
  if (backup.role !== role) throw new Error("wrong backup role");
  return backup;
}
/** Recommended transition: exactly one reopened master backup authorizes signing. */
export class MasterAccountTransitionDraft extends AccountTransitionDraft {
  private readonly master: AccountMasterBackup;
  private verifiedMaster: string | null = null;
  static create(chain: string, policyVersion: 1 | 2 = 2): MasterAccountTransitionDraft {
    return new MasterAccountTransitionDraft(chain, undefined, 0, policyVersion);
  }
  constructor(chain: string, sender: string | undefined, epoch: number | bigint, policyVersion?: 1 | 2) {
    const master = createAccountMaster(chain, sender, epoch, undefined, policyVersion);
    super(chain, master.sender, epoch, { active: accountBackupFromMaster(master, "active"),
      recovery: accountBackupFromMaster(master, "recovery") });
    this.master = master;
  }
  exportMasterBackup(password: string): Promise<string> { return exportAccountMaster(this.master, password); }
  async verifyMasterBackup(text: string, password: string): Promise<void> {
    this.verifiedMaster = null;
    const master = await importAccountMaster(text, password);
    if (canonicalAccountJson(master) !== canonicalAccountJson(this.master) ||
        canonicalAccountJson(accountBackupFromMaster(master, "active")) !== canonicalAccountJson(this.active) ||
        canonicalAccountJson(accountBackupFromMaster(master, "recovery")) !== canonicalAccountJson(this.recovery))
      throw new Error("not the master backup for this draft");
    this.verifiedMaster = this.fingerprint();
  }
  private fingerprint(): string { return canonicalAccountJson([this.master, this.active, this.recovery]); }
  override get ready(): boolean { return this.verifiedMaster === this.fingerprint(); }
  override sign(payload: XianTxPayload, authority?: string | AccountBackup) {
    if (!this.ready) throw new Error("reopen and verify the new master backup first");
    return super.sign(payload, authority);
  }
}
