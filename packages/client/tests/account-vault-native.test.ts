import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNT_TEXT, accountToShow } from "../src/account-choice.js";
import { XianAccount, accountBackupFromMaster, createAccountMaster } from "../src/account-master.js";
import { AccountUpgradeVault, upgradeNotice, upgradeRefusal } from "../src/account-upgrade.js";
import type { AccountVaultState } from "../src/account-vault.js";
import { Ed25519Signer } from "../src/ed25519.js";
import { OPENING_SCHEME, SCHEME, canonicalAccountJson, decryptAccountBackup, encryptAccountBackup, signAccountAuthorization, type AccountRecord } from "../src/hybrid.js";
import type { XianSignedTransaction } from "../src/types.js";

const CHAIN = "strict-test";
const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const account = XianAccount.fromPhrase(PHRASE);
const legacy = new Ed25519Signer("56".repeat(32));
const LISTING = { version: 2, transition_chi: 4096, enrollment_open: true };

/** A network, and the storage of a wallet that survives restarts. */
class World {
  chain = CHAIN;
  policy: unknown = LISTING;
  listed: string[] = [];
  records: Record<string, AccountRecord> = {};
  saved: AccountVaultState | null = null;
  sent: XianSignedTransaction[] = [];
  vault(shown?: XianAccount): AccountUpgradeVault {
    return new AccountUpgradeVault({
      load: async () => structuredClone(this.saved),
      save: async (state) => { this.saved = structuredClone(state); }
    }, {
      getChainId: async () => this.chain,
      getNonce: async () => 0,
      getState: async (_, variable, keys = []) => variable === "policy" ? this.policy
        : variable === "legacy" ? this.listed.includes(keys[0]!) || null : this.records[keys[0]!] ?? null,
      getTx: async () => { throw new Error("not found"); },
      broadcastTx: async (tx) => { this.sent.push(tx); return { admission: "accepted" } as never; }
    }, shown);
  }
  spend(vault: AccountUpgradeVault, sender = account.address) {
    return vault.sign({ payload: { chain_id: this.chain, sender, nonce: 0, chi_supplied: 100, contract: "currency", function: "transfer", kwargs: { amount: 1, to: "x" } } }, legacy);
  }
}
let world: World;
beforeEach(() => { world = new World(); });
/** Master of keys that replaced those of `sender`. */
const replaced = (sender: string) => createAccountMaster(CHAIN, sender, 1, undefined, 2);

describe("the new account in a wallet", { timeout: 60_000 }, () => {
  it.each([LISTING, { version: 2, transition_chi: 4096 }])("is ready at once and stores nothing", async (policy) => {
    world.policy = policy;
    const vault = world.vault(account);
    expect(await vault.reconcile(account.address)).toBe("active");
    expect(upgradeNotice(await vault.upgradeStatus(account.address))).toBeNull();
    expect((await world.spend(vault)).metadata.auth!.scheme).toBe(OPENING_SCHEME);
    expect((await world.spend(vault)).metadata.auth!.scheme).toBe(OPENING_SCHEME);
    world.records[account.address] = account.record;
    expect((await world.spend(vault)).metadata.auth!.scheme).toBe(SCHEME);
    expect(await vault.reconcile(account.address)).toBe("active");
    expect(await vault.active(account.address)).toEqual(account.onChain(CHAIN).backup);
    expect(world.saved).toBeNull();
    await expect(vault.assertLegacyMessageSigning(account.address)).rejects.toThrow();
  });

  it("asks for the backup file after the keys were replaced, and then sends with it", async () => {
    const next = replaced(account.address);
    world.records[account.address] = next.record;
    for (const policy of [LISTING, { version: 2, transition_chi: 4096 }]) {
      world.policy = policy;
      const status = await world.vault(account).upgradeStatus(account.address);
      expect(status).toEqual({ state: "replaced" });
      expect(upgradeNotice(status)!.text).toMatch(/backup file/);
      expect(upgradeRefusal(status)).toMatchObject({ code: "already_upgraded" });
      await expect(world.spend(world.vault(account))).rejects.toMatchObject({ code: "keys_replaced" });
    }
    await world.vault(account).importActive(accountBackupFromMaster(next, "active"));
    expect(await world.vault(account).upgradeStatus(account.address)).toEqual({ state: "done" });
    expect((await world.spend(world.vault(account))).metadata.auth!.scheme).toBe(SCHEME);
  });

  it("replaces its keys with the phrase as authority, once the network knows it", async () => {
    const vault = world.vault(account), recovery = accountBackupFromMaster(account.master(CHAIN), "recovery");
    await expect(vault.begin(account.address, "rotate")).rejects.toThrow(/first transaction/);
    world.records[account.address] = account.record;
    const draft = await vault.begin(account.address, "rotate"), file = await draft.exportMasterBackup("a long test password");
    await draft.verifyMasterBackup(file, "a long test password");
    await vault.submit(draft, "rotate", recovery);
    world.records[account.address] = draft.active.record;
    expect(await world.vault(account).reconcile(account.address)).toBe("active");
    expect((await world.spend(world.vault(account))).payload.sender).toBe(account.address);
  });

  it.each([null, { version: 1, transition_chi: 4096, enrollment_open: true }])("signs nothing where the network has no such accounts", async (policy) => {
    world.policy = policy;
    await expect(world.spend(world.vault(account))).rejects.toMatchObject({ code: "not_here" });
    await expect(world.vault(account).assertLegacyMessageSigning(account.address)).rejects.toMatchObject({ code: "not_here" });
    await expect(world.vault(account).active(account.address)).rejects.toMatchObject({ code: "not_here" });
    expect(await world.vault(account).upgradeStatus(account.address)).toEqual({ state: "none" });
  });

  it("leaves other accounts of the wallet alone", async () => {
    expect(await world.vault(account).upgradeStatus(legacy.address)).toEqual({ state: "unlisted" });
    await expect(world.spend(world.vault(account), legacy.address)).rejects.toThrow("Nothing was sent. The home page of your wallet shows what to do.");
    expect(await world.vault(account).reconcile(legacy.address)).toBe("missing-keys");
    world.policy = null;
    expect(await world.vault(account).reconcile(legacy.address)).toBe("legacy");
    expect((await world.spend(world.vault(account), legacy.address)).metadata.signature).toHaveLength(128);
  });
});

describe("what wallets of today have stored", { timeout: 60_000 }, () => {
  const old = createAccountMaster(CHAIN, undefined, 0, "02".repeat(32), 2, 2);
  const active = accountBackupFromMaster(old, "active"), recovery = accountBackupFromMaster(old, "recovery");
  /** The registration that a wallet signed before, which strict networks refuse now. */
  const registration = (() => {
    const payload = { chain_id: CHAIN, sender: old.sender, nonce: 0, chi_supplied: 4096, contract: "_accounts", function: "create", kwargs: { record: old.record } };
    return { payload, metadata: { tx_format: "xian_account_v1" as const, auth: { scheme: "xian_account_create_v1",
      signature: signAccountAuthorization(old.record.active, active.secret, 0, payload, "new_active"),
      recovery_proof: signAccountAuthorization(old.record.recovery, recovery.secret, 0, payload, "new_recovery") } } };
  })();

  it.each([
    ["registered", { active: [active], pending: [] }],
    ["waiting for its registration", { active: [], pending: [{ candidate: active, transaction: registration }] }],
    ["given up", { active: [], retained: [active], pending: [] }]
  ])("opens an account that was %s, before and after the network knows it", async (_, stored) => {
    for (const record of [undefined, old.record]) {
      world = new World();
      world.saved = { version: 1, ...structuredClone(stored) } as AccountVaultState;
      if (record) world.records[old.sender] = record;
      expect((await world.spend(world.vault(), old.sender)).metadata.auth!.scheme).toBe(record ? SCHEME : OPENING_SCHEME);
      expect(await world.vault().upgradeStatus(old.sender)).toEqual({ state: "done" });
      expect(await world.vault().reconcile(old.sender)).toBe("active");
      expect(world.saved).toMatchObject({ active: [active], pending: [] });
      expect(world.sent).toEqual([]);
    }
  });

  it("keeps waiting for a registration on a network that still takes one", async () => {
    world.policy = { version: 1, transition_chi: 4096, enrollment_open: true };
    world.saved = { version: 1, active: [], pending: [{ candidate: active, transaction: registration }] };
    expect(await world.vault().reconcile(old.sender)).toBe("pending");
    await world.vault().retry(old.sender);
    expect(world.sent).toEqual([registration]);
    await expect(world.spend(world.vault(), old.sender)).rejects.toThrow(/changing the keys of this account/);
  });

  it("takes the saved file of an account that the network never saw", async () => {
    const file = await encryptAccountBackup(active, "a long test password");
    await world.vault().importActive(await decryptAccountBackup(file, "a long test password"));
    expect((await world.spend(world.vault(), old.sender)).metadata.auth!.scheme).toBe(OPENING_SCHEME);
    // Not of an address that has to be enrolled first, and not on another network.
    const enrolled = accountBackupFromMaster(createAccountMaster(CHAIN, "cd".repeat(32), 0, undefined, 2), "active");
    await expect(world.vault().importActive(enrolled)).rejects.toThrow(/not the current keys/);
    world.chain = "another";
    await expect(world.vault().importActive(active)).rejects.toThrow(/not the current keys/);
  });

  it("sends with a file of such an account that names no policy, and notes the policy", async () => {
    const { policy_version: _, ...unmarked } = account.onChain(CHAIN).backup;
    await world.vault().importActive(unmarked);
    expect((await world.spend(world.vault())).metadata.auth!.scheme).toBe(OPENING_SCHEME);
    expect(world.saved!.active).toEqual([account.onChain(CHAIN).backup]);
  });

  it("finds the keys of such an account in the backup of a whole wallet", async () => {
    const opened: AccountVaultState = { version: 1, active: [active], pending: [] };
    expect(canonicalAccountJson(await world.vault().credentialIn(opened, "active", old.sender))).toBe(canonicalAccountJson(active));
    world.records[old.sender] = replaced(old.sender).record;
    await expect(world.vault().credentialIn(opened, "active", old.sender)).rejects.toThrow(/not the current keys/);
  });
});

describe("which address a wallet shows", () => {
  const ask = (address: string | null = account.address) =>
    accountToShow({ getState: (c, v, k) => (world.vault() as unknown as { client: { getState(c: string, v: string, k?: string[]): Promise<unknown> } }).client.getState(c, v, k) }, legacy.address, address);
  it("is the new one on a strict network, unless the old one is of use there", async () => {
    expect(await ask()).toEqual({ kind: "new", address: account.address });
    expect(await ask(null)).toEqual({ kind: "none" });
    world.listed = [legacy.address];
    expect(await ask()).toEqual({ kind: "old", address: legacy.address });
    world.listed = [];
    world.records[legacy.address] = replaced(legacy.address).record;
    expect(await ask()).toEqual({ kind: "old", address: legacy.address });
  });
  it.each([null, { version: 1, transition_chi: 4096, enrollment_open: false }])("is the old one elsewhere", async (policy) => {
    world.policy = policy;
    expect(await ask()).toEqual({ kind: "old", address: legacy.address });
  });
  it("is no guess when the network does not answer or makes no sense", async () => {
    world.policy = { version: 3 };
    await expect(ask()).rejects.toThrow();
    await expect(accountToShow({ getState: async () => { throw new Error("offline"); } }, legacy.address, account.address)).rejects.toThrow("offline");
    expect(ACCOUNT_TEXT.waiting).not.toMatch(/key|regist/i);
  });
});
