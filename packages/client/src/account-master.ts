/** One user backup; independent, domain-separated active/recovery children. */
import { exactFields as exact, accountBytes as bytes } from "./account-fields.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { deriveBackupKey, openBackup, requireBackupPassword } from "./backup-key.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { gcm } from "@noble/ciphers/aes.js";
import { bytesToHex as hex, utf8ToBytes as utf8, decodeRuntime } from "./encoding.js";
import { AccountTransitionDraft, HybridAccountSigner, accountAddress, canonicalAccountJson, checkKeysOnce, decryptAccountBackup,
  parseAccountRecord, parsePolicyVersion, type AccountBackup, type AccountKeyRole,
  type AccountRecord } from "./hybrid.js";
import type { XianAccountNetwork, XianSignedTransaction, XianSigner, XianTxPayload, XianUnsignedTransaction } from "./types.js";

/**
 * How the keys follow from the seed. 1: for an address that existed before (old accounts,
 * replaced keys). 2: the address follows from the keys, for one network. 3: the same on every
 * network; new accounts use this.
 */
export type AccountMasterVersion = 1 | 2 | 3;
export interface AccountMasterBackup {
  version: AccountMasterVersion;
  kind: "xian-account-master";
  policy_version?: 1 | 2;
  chain_id: string;
  sender: string;
  record: AccountRecord;
  master_seed: string;
}
const AAD = utf8("XIAN-ACCOUNT-MASTER-BACKUP\0v1");
const MAX = 100_000;
function material(chain: string, sender: string, epoch: number | bigint, seed: string, version: AccountMasterVersion) {
  if (typeof chain !== "string" || !chain.length || Array.from(chain).length > 256 ||
      typeof sender !== "string" || !/^[0-9a-f]{64}$/.test(sender) ||
      (typeof epoch !== "bigint" && (typeof epoch !== "number" || !Number.isSafeInteger(epoch))) ||
      BigInt(epoch) < 0n || BigInt(epoch) >= 1n << 64n) throw new Error("invalid master identity");
  if (version !== 1 && BigInt(epoch) !== 0n) throw new Error("a native account starts at epoch zero");
  const salt = utf8(`XIAN-ACCOUNT-MASTER\0v${version}`);
  const context = { 1: [chain, sender, epoch], 2: [chain, "00".repeat(32), epoch], 3: [epoch] }[version];
  const root = bytes(seed, 32);
  const pair = (role: AccountKeyRole) => {
    const derive = (algorithm: string) => hkdf(sha512, root, salt,
      utf8(canonicalAccountJson([...context, role, algorithm])), 32);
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
/**
 * New keys, for a given address or for one of their own. Who recomputes an address of its own from
 * a bare seed has to say which rule made it: 2 before this release, 3 since. Backups say it themselves.
 */
export function createAccountMaster(chain: string, sender?: string, epoch: number | bigint = 0,
  seed?: string, policyVersion?: 1 | 2, nativeVersion?: 2 | 3): AccountMasterBackup {
  if (sender === undefined && seed !== undefined && nativeVersion === undefined)
    throw new Error("a seed without an address needs the version of its master");
  const version = sender === undefined ? nativeVersion ?? 3 : 1;
  seed ??= hex(randomBytes(32));
  const { active, record } = material(chain, sender ?? "00".repeat(32), epoch, seed, version);
  return { version, kind: "xian-account-master", chain_id: chain, sender: active.sender, record, master_seed: seed,
    ...(policyVersion !== undefined ? {policy_version: parsePolicyVersion(policyVersion)} : {}) };
}
export function parseAccountMaster(value: unknown): AccountMasterBackup {
  exact(value, ["version", "kind", "chain_id", "sender", "record", "master_seed",
    ...(value && typeof value === "object" && Object.hasOwn(value, "policy_version") ? ["policy_version"] : [])]);
  if (!([1, 2, 3] as unknown[]).includes(value.version) || value.kind !== "xian-account-master") throw new Error("unsupported master backup");
  const version = value.version as AccountMasterVersion, record = parseAccountRecord(value.record);
  checkKeysOnce(value, () => {
    const derived = material(value.chain_id as string, value.sender as string, record.epoch, value.master_seed as string, version);
    if (canonicalAccountJson(derived.record) !== canonicalAccountJson(record) || derived.active.sender !== value.sender)
      throw new Error("master does not match account keys");
  });
  return { version, kind: "xian-account-master", chain_id: value.chain_id as string,
    sender: value.sender as string, record, master_seed: value.master_seed as string,
    ...(Object.hasOwn(value, "policy_version") ? {policy_version: parsePolicyVersion(value.policy_version)} : {}) };
}
export function accountBackupFromMaster(value: AccountMasterBackup, role: AccountKeyRole): AccountBackup {
  if (role !== "active" && role !== "recovery") throw new Error("invalid account role");
  const master = parseAccountMaster(value);
  return { ...material(master.chain_id, master.sender, master.record.epoch, master.master_seed, master.version)[role],
    policy_version: master.policy_version ?? (master.version === 1 ? 1 : 2) };
}
export async function exportAccountMaster(value: AccountMasterBackup, password: string): Promise<string> {
  requireBackupPassword(password);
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
  requireBackupPassword(password);
  if (v.kind !== "xian-account-master-encrypted") throw new Error("expected an encrypted master backup");
  exact(v, ["version", "kind", "iterations", "salt", "iv", "ciphertext"]);
  if (v.version !== 1 || v.iterations !== 600000 ||
      typeof v.ciphertext !== "string" || v.ciphertext.length < 32 || v.ciphertext.length > MAX)
    throw new Error("invalid encrypted master backup");
  const salt = bytes(v.salt, 16), iv = bytes(v.iv, 12), ciphertext = bytes(v.ciphertext, v.ciphertext.length / 2);
  const key = await deriveBackupKey(password, salt);
  try {
    const clear = openBackup(key, iv, AAD, ciphertext);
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
  constructor(chain: string, sender: string, epoch: number | bigint, policyVersion?: 1 | 2) {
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

const MAX_ACCOUNT = 2 ** 31 - 1;
/** The master seed of one account of a recovery phrase. `bip39` is the 64-byte seed of the phrase, without a passphrase. */
export function phraseMasterSeed(bip39: Uint8Array, index: number): string {
  if (!(bip39 instanceof Uint8Array) || bip39.length !== 64) throw new Error("expected the 64 bytes of a BIP39 seed");
  if (!Number.isInteger(index) || index < 0 || index > MAX_ACCOUNT) throw new Error(`the account number must be between 0 and ${MAX_ACCOUNT}`);
  return hex(hkdf(sha512, bip39, utf8("XIAN-ACCOUNT-MASTER-MNEMONIC\0v1"), utf8(canonicalAccountJson([index])), 32));
}

/**
 * An account that exists as soon as its keys do: free, offline, and with the same address on
 * every strict network. It can receive at once and simply send. Its first transactions carry
 * its public keys, which the network then keeps; the signer finds out by itself which form is due.
 */
export class XianAccount implements XianSigner {
  readonly address: string;
  /** The public keys, as the network stores them. */
  readonly record: AccountRecord;
  private readonly active: AccountBackup;
  private readonly signers = new Map<string, HybridAccountSigner>();

  /** `masterSeed`: 32 bytes as hex. It is all there is to know about the account, so keep it secret. */
  constructor(readonly masterSeed: string) {
    // The keys don't depend on the network, so the name stands for any of them.
    this.active = { ...material("any", "00".repeat(32), 0, masterSeed, 3).active, policy_version: 2 };
    this.address = this.active.sender;
    this.record = this.active.record;
  }
  /** Account number `index` of a recovery phrase of 12 to 24 words. */
  static fromPhrase(phrase: string, index = 0): XianAccount {
    const words = phrase.trim().toLowerCase().split(/\s+/).join(" ");
    if (!validateMnemonic(words, wordlist)) throw new Error("This is not a recovery phrase. Check its words and their order.");
    return new XianAccount(phraseMasterSeed(mnemonicToSeedSync(words), index));
  }
  /** An account without a phrase. Keep its master seed, or a file made from `master`. */
  static generate(): XianAccount {
    return new XianAccount(hex(randomBytes(32)));
  }
  getAddress(): string { return this.address; }
  /** The master backup for one network, for a file or as the authority to replace the keys. */
  master(chainId: string): AccountMasterBackup {
    return createAccountMaster(chainId, undefined, 0, this.masterSeed, 2, 3);
  }
  /** The signer of this account on one network, also for permits and approvals. */
  onChain(chainId: string): HybridAccountSigner {
    const signer = this.signers.get(chainId) ?? new HybridAccountSigner({ ...this.active, chain_id: chainId });
    this.signers.set(chainId, signer);
    return signer;
  }
  async forNetwork(chainId: string, network: XianAccountNetwork): Promise<HybridAccountSigner> {
    return this.onChain(chainId).forNetwork(chainId, network);
  }
  signTransaction(tx: XianUnsignedTransaction): XianSignedTransaction {
    return this.onChain(tx.payload.chain_id).signTransaction(tx);
  }
  signMessage(): never {
    throw new Error("this kind of account can't sign messages");
  }
}
