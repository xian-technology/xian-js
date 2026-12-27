import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountUpgradeVault, UpgradeError, upgradeNotice, upgradeRefusal } from "../src/account-upgrade.js";
import type { AccountVaultState } from "../src/account-vault.js";
import { XianAccount, accountBackupFromMaster, createAccountMaster, exportAccountMaster, readAccountCredential, type AccountMasterBackup } from "../src/account-master.js";
import { canonicalAccountJson, verifyAccountAuthorization } from "../src/hybrid.js";
import { Ed25519Signer } from "../src/ed25519.js";
import { prepareTransaction } from "../src/transaction.js";
import type { XianSignedTransaction } from "../src/types.js";

const seed = "56".repeat(32), sender = new Ed25519Signer(seed).address;
const CHAIN = "strict-test";

/** A strict network that lists `sender`, and a wallet storage that survives restarts. */
class World {
  policy: unknown = { version: 2, transition_chi: 4096, enrollment_open: true };
  listed: unknown = true;
  record: unknown = null;
  balance: unknown = { __fixed__: "100.5" };
  rate = 500;
  nonce = 3;
  saved: AccountVaultState | null = null;
  /** The account of the phrase that the wallet shows. */
  own?: XianAccount;
  sent: XianSignedTransaction[] = [];
  receipts = new Map<string, { success: boolean; message?: unknown }>();
  answer: () => object = () => ({ submitted: true, admission: "accepted" });
  /** Writes of the wallet and broadcasts, in their order. */
  log: string[] = [];

  /** The wallet after a restart: only what was saved is left. */
  get vault(): AccountUpgradeVault {
    return new AccountUpgradeVault({
      load: async () => structuredClone(this.saved),
      save: async (state) => { this.log.push("save"); this.saved = structuredClone(state); }
    }, {
      getChainId: async () => CHAIN,
      getNonce: async () => this.nonce,
      getState: async (contract, variable) => ({
        "_accounts.policy": this.policy, "_accounts.legacy": this.listed, "_accounts.records": this.record,
        "currency.balances": this.balance, "chi_cost.S": this.rate
      })[`${contract}.${variable}`] ?? null,
      getTx: async (hash) => {
        const receipt = this.receipts.get(hash);
        if (!receipt) throw new Error("not found");
        return receipt;
      },
      broadcastTx: async (tx) => {
        this.log.push("send");
        this.sent.push(tx);
        return this.answer() as never;
      }
    }, this.own);
  }
  /** Keys that were made and opened again from a backup. */
  async ready(): Promise<void> {
    await this.vault.prepareUpgrade(sender);
    await this.vault.confirmUpgradeBackup(sender, structuredClone(this.saved));
    this.log = [];
  }
  commit(tx = this.sent[0]): void { this.record = structuredClone(tx.payload.kwargs.record); }
}
let world: World;
beforeEach(() => { world = new World(); });
const refused = (code: string) => expect.objectContaining({ code });

describe("upgrade of an old account", { timeout: 60_000 }, () => {
  it("goes from new keys over the opened backup to an account that spends with them", async () => {
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "open", cost: "8.192", balance: "100.5", missing: null, left: "92.308", keys: "none" });
    const master = await world.vault.prepareUpgrade(sender);
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ keys: "created" });
    await world.vault.confirmUpgradeBackup(sender, structuredClone(world.saved));
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ keys: "saved" });
    world.log = [];
    await world.vault.sendUpgrade(sender, seed, "8.192");
    expect(world.log).toEqual(["save", "send"]);
    const [tx] = world.sent;
    expect(tx.payload).toEqual({ chain_id: CHAIN, sender, nonce: 3, chi_supplied: 4096, contract: "_accounts", function: "enroll", kwargs: { record: master.record } });
    expect(verifyAccountAuthorization(master.record.active, 0, tx.payload, tx.metadata.auth!.active_proof!, "new_active")).toBe(true);
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "sent" });

    world.commit();
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "done" });
    expect(await world.vault.active(sender)).toEqual(accountBackupFromMaster(master, "active"));
    expect(world.saved).toMatchObject({ pending: [] });
    expect(canonicalAccountJson(world.saved)).not.toContain(master.master_seed);
    const spend = { payload: { ...tx.payload, contract: "currency", function: "transfer", kwargs: { to: "x", amount: 1 } } };
    expect((await world.vault.sign(spend, new Ed25519Signer(seed))).metadata.tx_format).toBe("xian_account_v2");
    // The file made before the upgrade also holds the keys that replace lost ones.
    const file = await exportAccountMaster(master, "a long test password");
    expect((await readAccountCredential(file, "a long test password", "recovery")).record).toEqual(master.record);
  });

  it("never makes a second set of keys and never signs before the backup was opened", async () => {
    const master = await world.vault.prepareUpgrade(sender);
    expect(await world.vault.prepareUpgrade(sender)).toEqual(master);
    await expect(world.vault.begin(sender, "enroll")).rejects.toThrow(/created before/);
    await expect(world.vault.sendUpgrade(sender, seed, "8.192")).rejects.toEqual(refused("backup_missing"));
    const other = new World();
    await other.vault.prepareUpgrade(sender);
    for (const file of [null, { version: 1 as const, active: [], pending: [] }, other.saved])
      await expect(world.vault.confirmUpgradeBackup(sender, file)).rejects.toEqual(refused("backup_missing"));
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ keys: "created" });
    expect(world.sent).toEqual([]);
  });

  it("creates nothing if the keys can't be stored", async () => {
    const vault = new AccountUpgradeVault({ load: async () => null, save: async () => {} }, (world.vault as unknown as { client: never }).client);
    await expect(vault.prepareUpgrade(sender)).rejects.toThrow(/persistence/);
  });

  it.each([
    ["none", "not_available", () => { world.policy = null; }],
    ["none", "not_available", () => { world.policy = { version: 2, transition_chi: 4096 }; }],
    ["none", "not_available", () => { world.policy = { version: 1, transition_chi: 4096, enrollment_open: true }; }],
    ["unlisted", "not_listed", () => { world.listed = null; }],
    ["closed", "closed", () => { world.policy = { version: 2, transition_chi: 4096, enrollment_open: false }; }],
    ["open", "balance_too_low", () => { world.balance = { __fixed__: "8.1919" }; }],
    ["open", "balance_too_low", () => { world.balance = null; }]
  ])("says %s and refuses with %s, before and after keys were made", async (state, code, change) => {
    const ready = new World();
    await ready.ready();
    for (const saved of [null, ready.saved]) {
      world.saved = structuredClone(saved);
      change();
      expect(await world.vault.upgradeStatus(sender)).toMatchObject({ state });
      await expect(world.vault.prepareUpgrade(sender)).rejects.toEqual(refused(code));
      await expect(world.vault.sendUpgrade(sender, seed, "8.192")).rejects.toEqual(refused(code));
      expect(world.saved).toEqual(saved);
    }
    expect(world.sent).toEqual([]);
  });

  it("counts what is missing, to the last digit", async () => {
    world.balance = { __fixed__: "8.191999999999999999999999999999" };
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ missing: "0.000000000000000000000000000001" });
    world.balance = 3;
    const status = await world.vault.upgradeStatus(sender);
    expect(status).toMatchObject({ balance: "3", missing: "5.192", left: null });
    expect(upgradeRefusal(status)!.message).toBe("This costs 8.192 XIAN, and the account has 3 XIAN. 5.192 XIAN are missing.");
    world.balance = { __fixed__: "8.192" };
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ missing: null, left: "0" });
  });

  it("does not send for another price than the holder saw", async () => {
    await world.ready();
    world.rate = 400;
    await expect(world.vault.sendUpgrade(sender, seed, "8.192")).rejects.toEqual(refused("price_changed"));
    expect(world.sent).toEqual([]);
    await world.vault.sendUpgrade(sender, seed, "10.24");
    expect(world.sent).toHaveLength(1);
  });

  it.each([1, 2, 3])("never takes its own new keys for those of somebody else, with a block after read %i", async (reads) => {
    await world.ready();
    await world.vault.sendUpgrade(sender, seed, "8.192");
    const { record } = world.sent[0].payload.kwargs;
    Object.defineProperty(world, "record", { get: () => reads-- > 0 ? null : record });
    expect((await world.vault.upgradeStatus(sender)).state).toMatch(/^(sent|done)$/);
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "done" });
  });

  it("says of an account of the phrase that its keys were replaced", async () => {
    world.own = new XianAccount("67".repeat(32));
    const { address } = world.own;
    expect(await world.vault.upgradeStatus(address)).toEqual({ state: "done" });
    world.record = (await new World().vault.prepareUpgrade(address)).record;
    expect(await world.vault.upgradeStatus(address)).toEqual({ state: "replaced" });
  });

  it("keeps the account of somebody who upgraded first, and says so", async () => {
    const rival = new World();
    const { record } = await rival.vault.prepareUpgrade(sender);
    await world.ready();
    world.record = record;
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "elsewhere" });
    await expect(world.vault.prepareUpgrade(sender)).rejects.toEqual(refused("already_upgraded"));
    await expect(world.vault.sendUpgrade(sender, seed, "8.192")).rejects.toEqual(refused("already_upgraded"));
    expect(world.sent).toEqual([]);
  });

  it("goes on after a lost answer with the same transaction, which is paid once", async () => {
    await world.ready();
    world.answer = () => { throw new Error("connection lost"); };
    await world.vault.sendUpgrade(sender, seed, "8.192");
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "sent" });
    await world.vault.sendUpgrade(sender, seed, "8.192");
    expect(world.sent).toHaveLength(1);
    await world.vault.resendUpgrade(sender);
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1]).toEqual(world.sent[0]);
    // It is in a block now, but this node does not show the account's keys yet.
    world.receipts.set(prepareTransaction(world.sent[0]).txHash, { success: true });
    await world.vault.resendUpgrade(sender);
    expect(world.sent).toHaveLength(2);
    world.commit();
    await world.vault.resendUpgrade(sender);
    await world.vault.sendUpgrade(sender, seed, "8.192");
    expect(world.sent).toHaveLength(2);
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "done" });
  });

  it.each(["refused at once", "refused later", "failed in a block"])("signs again with the same keys if it was %s", async (how) => {
    await world.ready();
    const reject = () => ({ submitted: true, admission: "rejected", message: "nonce is used" });
    if (how === "refused at once") world.answer = reject;
    const sending = world.vault.sendUpgrade(sender, seed, "8.192");
    if (how === "refused at once") await expect(sending).rejects.toEqual(refused("refused"));
    else {
      await sending;
      if (how === "refused later") world.answer = reject;
      else world.receipts.set(prepareTransaction(world.sent[0]).txHash, { success: false, message: "out of chi" });
      const again = world.vault.resendUpgrade(sender);
      await expect(again).rejects.toEqual(refused(how === "refused later" ? "refused" : "failed"));
      await expect(again).rejects.toThrow(how === "refused later" ? /nonce is used/ : /out of chi/);
    }
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ state: "open", keys: "saved" });
    world.nonce = 4;
    world.answer = () => ({ submitted: true, admission: "accepted" });
    await world.vault.sendUpgrade(sender, seed, "8.192");
    const [first, last] = [world.sent[0], world.sent.at(-1)!];
    expect(last.payload.nonce).toBe(4);
    expect(last.payload.kwargs).toEqual(first.payload.kwargs);
    world.commit(first); // whichever of the two the network took
    expect(await world.vault.upgradeStatus(sender)).toEqual({ state: "done" });
  });

  it("does not sign with another key than that of the address", async () => {
    await world.ready();
    await expect(world.vault.sendUpgrade(sender, "57".repeat(32), "8.192")).rejects.toThrow();
    expect(world.sent).toEqual([]);
    expect(await world.vault.upgradeStatus(sender)).toMatchObject({ state: "open", keys: "saved" });
  });

  it("finds the account finished when a file from before is opened after the upgrade", async () => {
    await world.ready();
    const file = structuredClone(world.saved);
    await world.vault.sendUpgrade(sender, seed, "8.192");
    world.commit();
    const phone = new World();
    Object.assign(phone, { saved: file, record: world.record });
    expect(await phone.vault.upgradeStatus(sender)).toEqual({ state: "done" });
    expect((await phone.vault.active(sender)).record).toEqual(world.record);
  });

  it("keeps the keys of several accounts apart", async () => {
    await world.vault.prepareUpgrade(sender);
    const second = "ab".repeat(32);
    const master = await world.vault.prepareUpgrade(second);
    expect(master.sender).toBe(second);
    expect(world.saved!.upgrades).toHaveLength(2);
    await world.vault.confirmUpgradeBackup(second, structuredClone(world.saved));
    expect(world.saved!.upgrades!.map(({ saved }) => saved)).toEqual([false, true]);
  });

  it("has words for every account that can't send, and none for the others", () => {
    for (const state of ["none", "done"] as const) expect(upgradeNotice({ state })).toBeNull();
    for (const state of ["elsewhere", "replaced", "unlisted", "closed", "sent"] as const) expect(upgradeNotice({ state })!.text).toMatch(/\.$/);
    // Where money would be lost, the holder is told.
    for (const state of ["unlisted", "closed"] as const) expect(upgradeNotice({ state })!.text).toContain("Don't send anything here");
    const open = { state: "open", cost: "8.192", balance: "3", left: null, keys: "none" } as const;
    expect(upgradeNotice({ ...open, missing: null })!.text).not.toContain("8.192");
    expect(upgradeNotice({ ...open, missing: "5.192" })!.text).toContain("costs 8.192 XIAN, and 5.192 XIAN are missing");
    const words = [...(["elsewhere", "replaced", "unlisted", "closed", "sent"] as const).map((state) => upgradeNotice({ state })), upgradeNotice({ ...open, missing: "1" })];
    expect(words.map((notice) => `${notice!.title} ${notice!.text}`).join(" ")).not.toMatch(/enroll|ML-DSA|policy|legacy/i);
  });

  it("does not take an error of the node for an answer", async () => {
    vi.spyOn(world, "listed", "get").mockImplementation(() => { throw new Error("node is down"); });
    await expect(world.vault.upgradeStatus(sender)).rejects.toThrow("node is down");
    expect(new UpgradeError("closed", "x")).toBeInstanceOf(Error);
  });

  it("names the other addresses that still wait for their new keys", async () => {
    const other = "ab".repeat(32);
    expect(await world.vault.waitingAccounts([sender, other])).toEqual([sender, other]);
    world.listed = null;
    expect(await world.vault.waitingAccounts([sender])).toEqual([]);
    world.listed = true;
    await world.ready();
    await world.vault.sendUpgrade(sender, seed, "8.192");
    world.commit();
    expect(await world.vault.waitingAccounts([sender])).toEqual([]);
  });
});

describe("the keys in a backup file", { timeout: 60_000 }, () => {
  it("come from the account's own file, or from one of a whole wallet, which the wallet opens", async () => {
    const master = await world.vault.prepareUpgrade(sender), vault = structuredClone(world.saved)!;
    world.record = structuredClone(master.record);
    const recovery = accountBackupFromMaster(master, "recovery"), password = "a long test password";
    const opened: unknown[] = [];
    const open = async (...input: unknown[]) => { opened.push(input); return { accountVault: vault }; };
    const own = await exportAccountMaster(master, password);
    expect(await world.vault.readCredential(own, password, "recovery", sender, open)).toEqual(recovery);
    expect(opened).toEqual([]);
    const wallet = { version: 3, kind: "xian-wallet-backup", ciphertext: "…" };
    expect(await world.vault.readCredential(JSON.stringify(wallet), password, "recovery", sender, open)).toEqual(recovery);
    expect(opened).toEqual([[wallet, password]]);
    await expect(world.vault.readCredential(JSON.stringify(wallet), password, "recovery", sender, async () => ({}))).rejects.toThrow(/no keys for this network/);
    await expect(world.vault.readCredential("no file", password, "recovery", sender, open)).rejects.toThrow("invalid backup");
  });

  it("are those that the network has now, for spending and for replacing them", async () => {
    await world.vault.prepareUpgrade(sender);
    const file = structuredClone(world.saved)!, master = file.upgrades![0]!.master;
    await expect(world.vault.credentialIn(file, "recovery", sender)).rejects.toThrow(/not the current keys/);
    world.record = structuredClone(master.record);
    for (const role of ["active", "recovery"] as const)
      expect(await world.vault.credentialIn(file, role, sender)).toEqual(accountBackupFromMaster(master, role));

    // A file from after the upgrade can spend, but not replace the keys.
    await world.vault.upgradeStatus(sender);
    const later = structuredClone(world.saved)!;
    expect(later.upgrades).toBeUndefined();
    expect(await world.vault.credentialIn(later, "active", sender)).toEqual(accountBackupFromMaster(master, "active"));
    await expect(world.vault.credentialIn(later, "recovery", sender)).rejects.toThrow(/can't change or recover keys/);
  });

  it("belong to the only account in the file, or to the one that is asked for", async () => {
    const other = createAccountMaster(CHAIN, "12".repeat(32), 0, "34".repeat(32), 2);
    const elsewhere = createAccountMaster("another-chain", sender, 0, "35".repeat(32), 2);
    const file = (...masters: AccountMasterBackup[]): AccountVaultState => ({ version: 1, active: [], pending: [], upgrades: masters.map((master) => ({ master, saved: true })) });
    world.record = other.record;
    expect((await world.vault.credentialIn(file(other, elsewhere), "recovery", "an empty wallet")).sender).toBe(other.sender);
    const mine = createAccountMaster(CHAIN, sender, 0, "36".repeat(32), 2);
    await expect(world.vault.credentialIn(file(other, mine), "recovery", "an empty wallet")).rejects.toThrow(/several accounts/);
    expect((await world.vault.credentialIn(file(mine, other), "recovery", other.sender)).sender).toBe(other.sender);
    await expect(world.vault.credentialIn(file(elsewhere), "recovery", sender)).rejects.toThrow(/no keys for this network/);
  });
});
