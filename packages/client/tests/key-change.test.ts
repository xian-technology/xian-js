import { beforeEach, describe, expect, it } from "vitest";
import { KEY_CHANGE_TEXT, upgradeNotice } from "../src/account-upgrade.js";
import { XianAccount, accountBackupFromMaster, createAccountMaster, exportAccountMaster, importAccountMaster, readAccountCredential } from "../src/account-master.js";
import type { AccountVaultState } from "../src/account-vault.js";
import { canonicalAccountJson, verifyAccountAuthorization, type AccountRecord } from "../src/hybrid.js";
import { prepareTransaction } from "../src/transaction.js";
import type { XianSignedTransaction } from "../src/types.js";
import { CHAIN, World, sender as OLD_ADDRESS } from "./strict-world.js";

const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const own = XianAccount.fromPhrase(PHRASE), me = own.address, second = XianAccount.fromPhrase(PHRASE, 1);
const PASSWORD = "password of the file";
const refused = (code: string) => expect.objectContaining({ code });
const spend = { payload: { chain_id: CHAIN, sender: me, nonce: 9, chi_supplied: 100, contract: "currency", function: "transfer", kwargs: { to: "x", amount: 1 } } };

/** A wallet that shows the first account of a phrase, which has sent something before. */
function phraseWallet(record: AccountRecord | null = own.record): World {
  const world = new World();
  Object.assign(world, { own, record, listed: null });
  return world;
}
/** New keys, saved in a file that was opened again. */
async function saved(world: World): Promise<string> {
  const file = await exportAccountMaster(await world.vault.prepareKeyChange(me), PASSWORD);
  await world.vault.confirmKeyChange(me, file, PASSWORD);
  world.log = [];
  return file;
}
/** Whose keys signed this transaction. */
const signedBy = (tx: XianSignedTransaction, record: AccountRecord) =>
  verifyAccountAuthorization(record.active, record.epoch, tx.payload, tx.metadata.auth!.signature, "transaction");

let world: World;
beforeEach(() => { world = phraseWallet(); });

describe("other keys for an account of the phrase", { timeout: 60_000 }, () => {
  it("come with the authority of the phrase and a new file, and the account then spends with them", async () => {
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "open", cost: "8.192", balance: "100.5", missing: null, left: "92.308", keys: "none" });
    const master = await world.vault.prepareKeyChange(me);
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ keys: "created" });
    const file = await saved(world);
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ keys: "saved" });
    expect(await importAccountMaster(file, PASSWORD)).toEqual(master);
    await world.vault.sendKeyChange(me, "8.192");
    expect(world.log).toEqual(["save", "send"]);
    const [tx] = world.sent;
    expect(tx!.payload).toEqual({ chain_id: CHAIN, sender: me, nonce: 3, chi_supplied: 4096, contract: "_accounts", function: "rotate", kwargs: { record: master.record } });
    expect(master.record.epoch).toBe(1);
    const proofs = tx!.metadata.auth!;
    expect(verifyAccountAuthorization(own.record.recovery, 0, tx!.payload, proofs.signature, "authority")).toBe(true);
    expect(verifyAccountAuthorization(master.record.active, 1, tx!.payload, proofs.active_proof!, "new_active")).toBe(true);
    expect(verifyAccountAuthorization(master.record.recovery, 1, tx!.payload, proofs.recovery_proof!, "new_recovery")).toBe(true);
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "sent" });
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "sent" });

    world.commit();
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "done" });
    const spent = await world.vault.sign(spend, own);
    expect(signedBy(spent, master.record)).toBe(true);
    // The keys that replace keys are in the file only.
    expect(world.saved).toMatchObject({ pending: [] });
    expect(canonicalAccountJson(world.saved)).not.toContain(master.master_seed);
    expect((await readAccountCredential(file, PASSWORD, "recovery")).record).toEqual(master.record);
  });

  it("leaves words that open nothing alone, and the file brings the account back beside them", async () => {
    const file = await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    world.commit();
    const phone = phraseWallet(world.record as AccountRecord);
    for (const status of [await phone.vault.keyChangeStatus(me), await phone.vault.upgradeStatus(me)]) expect(status).toEqual({ state: "replaced" });
    await expect(phone.vault.sign(spend, own)).rejects.toEqual(refused("keys_replaced"));
    await expect(phone.vault.prepareKeyChange(me)).rejects.toEqual(refused("already_upgraded"));
    expect(phone.saved).toBeNull();
    await phone.vault.importActive(await readAccountCredential(file, PASSWORD, "active"));
    expect(await phone.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
    expect(signedBy(await phone.vault.sign(spend, own), world.record as AccountRecord)).toBe(true);
    // The other accounts of the phrase have keys of their own.
    Object.assign(phone, { own: second, record: second.record });
    expect(signedBy(await phone.vault.sign({ payload: { ...spend.payload, sender: second.address } }, second), second.record)).toBe(true);
  });

  it("wait for a first transaction, and say so in plain words", async () => {
    world = phraseWallet(null);
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "unused" });
    await expect(world.vault.prepareKeyChange(me)).rejects.toEqual(refused("unused"));
    await expect(world.vault.sendKeyChange(me, "8.192")).rejects.toThrow(KEY_CHANGE_TEXT.unused);
    expect(world.saved).toBeNull();
    expect(world.sent).toEqual([]);
  });

  it.each([
    ["another address than that of the phrase", OLD_ADDRESS, {}],
    ["no account of a phrase", me, { own: undefined }],
    ["a network without such accounts", me, { policy: null }],
    ["a network with the rules from before", me, { policy: { version: 1, transition_chi: 4096, enrollment_open: true } }]
  ])("are not for %s", async (_, address, difference) => {
    Object.assign(world, difference);
    expect(await world.vault.keyChangeStatus(address)).toEqual({ state: "not_from_phrase" });
    await expect(world.vault.prepareKeyChange(address)).rejects.toEqual(refused("not_from_phrase"));
    await expect(world.vault.sendKeyChange(address, "8.192")).rejects.toEqual(refused("not_from_phrase"));
    expect(world.saved).toBeNull();
  });

  it("cost what the holder saw, and are refused without the money", async () => {
    await saved(world);
    world.rate = 400;
    await expect(world.vault.sendKeyChange(me, "8.192")).rejects.toEqual(refused("price_changed"));
    world.balance = 3;
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ missing: "7.24", left: null });
    await expect(world.vault.sendKeyChange(me, "10.24")).rejects.toEqual(refused("balance_too_low"));
    expect(world.sent).toEqual([]);
  });

  it("are made once and not used before exactly this file was opened again", async () => {
    const master = await world.vault.prepareKeyChange(me);
    expect(await world.vault.prepareKeyChange(me)).toEqual(master);
    await expect(world.vault.sendKeyChange(me, "8.192")).rejects.toEqual(refused("backup_missing"));
    const other = phraseWallet();
    const wrong = await exportAccountMaster(await other.vault.prepareKeyChange(me), PASSWORD);
    const right = await exportAccountMaster(master, PASSWORD);
    for (const [file, password] of [[wrong, PASSWORD], [right, "another password"], ["no file", PASSWORD], [right, "short"]])
      await expect(world.vault.confirmKeyChange(me, file!, password!)).rejects.toEqual(refused("backup_missing"));
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ keys: "created" });
    expect(world.sent).toEqual([]);
    await world.vault.confirmKeyChange(me, right, PASSWORD);
    await world.vault.sendKeyChange(me, "8.192");
    expect(world.sent).toHaveLength(1);
  });

  it("survive a lost answer: the same transaction again, paid once", async () => {
    await saved(world);
    world.answer = () => { throw new Error("connection lost"); };
    await world.vault.sendKeyChange(me, "8.192");
    await world.vault.sendKeyChange(me, "8.192");
    expect(world.sent).toHaveLength(1);
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "sent" });
    await world.vault.resendUpgrade(me);
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1]).toEqual(world.sent[0]);
    world.commit();
    await world.vault.resendUpgrade(me);
    await world.vault.sendKeyChange(me, "8.192");
    expect(world.sent).toHaveLength(2);
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
  });

  it.each(["refused at once", "refused later", "failed in a block"])("are signed again as they are if the transaction was %s", async (how) => {
    await saved(world);
    const reject = () => ({ submitted: true, admission: "rejected", message: "nonce is used" });
    if (how === "refused at once") world.answer = reject;
    const sending = world.vault.sendKeyChange(me, "8.192");
    if (how === "refused at once") await expect(sending).rejects.toEqual(refused("refused"));
    else {
      await sending;
      if (how === "refused later") world.answer = reject;
      else world.receipts.set(prepareTransaction(world.sent[0]!).txHash, { success: false, message: "out of chi" });
      await expect(world.vault.resendUpgrade(me)).rejects.toEqual(refused(how === "refused later" ? "refused" : "failed"));
    }
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "open", keys: "saved" });
    // Until then the account pays with the keys that the network has.
    expect(signedBy(await world.vault.sign(spend, own), own.record)).toBe(true);
    Object.assign(world, { nonce: 4, answer: () => ({ submitted: true, admission: "accepted" }) });
    await world.vault.sendKeyChange(me, "8.192");
    expect(world.sent.at(-1)!.payload).toEqual({ ...world.sent[0]!.payload, nonce: 4 });
    world.commit(world.sent[0]); // whichever of the two the network took
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
  });

  it.each([1, 2, 3])("are never taken for those of somebody else, with a block after read %i", async (reads) => {
    await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    const { record } = world.sent[0]!.payload.kwargs;
    Object.defineProperty(world, "record", { get: () => reads-- > 0 ? own.record : record });
    expect((await world.vault.keyChangeStatus(me)).state).toMatch(/^(sent|changed)$/);
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
  });

  it("keep the account still while the network decides: no payment and no second change", async () => {
    await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    await expect(world.vault.sign(spend, own)).rejects.toThrow(/changing the keys of this account/);
    await expect(world.vault.begin(me, "rotate")).rejects.toThrow(/pending/);
    world.commit();
    expect(signedBy(await world.vault.sign(spend, own), world.record as AccountRecord)).toBe(true);
  });

  it("lose against a change that was first, and that file still opens the account", async () => {
    const rival = createAccountMaster(CHAIN, me, 1, "42".repeat(32), 2);
    await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    world.record = rival.record;
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "replaced" });
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "replaced" });
    await world.vault.resendUpgrade(me);
    await expect(world.vault.sendKeyChange(me, "8.192")).rejects.toThrow("The keys of this account were changed, but not by this wallet.");
    expect(world.sent).toHaveLength(1);
    await world.vault.importActive(accountBackupFromMaster(rival, "active"));
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
    expect(signedBy(await world.vault.sign(spend, own), rival.record)).toBe(true);
    // The next change is one with the file, and the lost attempt is not in its way.
    const next = await world.vault.begin(me, "rotate");
    expect(next.active.record.epoch).toBe(2n);
  });

  it("lose without a look in between, and the prepared keys of other accounts stay", async () => {
    const rival = createAccountMaster(CHAIN, me, 1, "42".repeat(32), 2);
    await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    const other = createAccountMaster(CHAIN, second.address, 1, "43".repeat(32), 2);
    world.saved!.upgrades!.push({ master: other, saved: true });
    world.record = rival.record;
    const loser = structuredClone(world.saved);
    await world.vault.importActive(accountBackupFromMaster(rival, "active"));
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "done" });
    expect(world.saved!.upgrades!.map(({ master }) => master.sender)).toEqual([second.address]);
    world.saved = loser;
    expect((await world.vault.begin(me, "rotate")).active.record.epoch).toBe(2n);
  });

  it("are not given up because a node is behind or lies", async () => {
    await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    const { record } = world.sent[0]!.payload.kwargs;
    for (const other of [null, own.record, createAccountMaster(CHAIN, me, 1, "42".repeat(32), 2).record]) {
      world.record = other;
      await world.vault.keyChangeStatus(me);
    }
    world.record = record;
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
  });

  it("go on in another wallet from its full backup, made before or while they were sent", async () => {
    await saved(world);
    const before = structuredClone(world.saved);
    await world.vault.sendKeyChange(me, "8.192");
    const during = structuredClone(world.saved);
    world.commit();
    for (const state of [before, during] as Array<AccountVaultState | null>) {
      const phone = phraseWallet(world.record as AccountRecord);
      phone.saved = state;
      expect(await phone.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
    }
  });

  it("change a second time with the file, which the notice follows as well", async () => {
    const file = await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    world.commit();
    await world.vault.keyChangeStatus(me);
    const draft = await world.vault.begin(me, "rotate");
    await draft.verifyMasterBackup(await draft.exportMasterBackup(PASSWORD), PASSWORD);
    await world.vault.submit(draft, "rotate", await readAccountCredential(file, PASSWORD, "recovery"));
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "sent" });
    world.commit(world.sent.at(-1));
    expect(await world.vault.upgradeStatus(me)).toEqual({ state: "done" });
  });

  it("are taken from their file, by the account they belong to", async () => {
    const file = await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    const open = async () => ({});
    const phone = phraseWallet();
    await expect(phone.vault.openFile(me, file, PASSWORD, open)).rejects.toThrow("The keys in this file are not the current keys of the account.");
    world.commit();
    phone.record = world.record;
    await expect(phone.vault.openFile(me, file, "another password", open)).rejects.toThrow("That password is not right.");
    await expect(phone.vault.openFile(second.address, file, PASSWORD, open)).rejects.toThrow("This file belongs to another account.");
    expect(phone.saved).toBeNull();
    await phone.vault.openFile(me, file, PASSWORD, open);
    expect(await phone.vault.keyChangeStatus(me)).toMatchObject({ state: "changed" });
  });

  it("have words that say what they do and what they don't", () => {
    const { advice, others, unused, changed } = KEY_CHANGE_TEXT;
    expect(advice).toMatch(/new wallet.*send everything/);
    expect(others).toMatch(/other accounts/);
    expect(unused).toMatch(/new wallet.*send everything/);
    expect(changed).toMatch(/backup file/);
    expect(upgradeNotice({ state: "replaced" })!.text).toMatch(/If it wasn't you/);
    expect(Object.values(KEY_CHANGE_TEXT).join(" ")).not.toMatch(/rotat|ML-DSA|policy|legacy|hybrid|epoch|master/i);
  });
});

describe("other keys for an account whose keys are in a file", { timeout: 60_000 }, () => {
  const nothing = { cost: "8.192", balance: "100.5", missing: null, left: "92.308", keys: "none" };
  const next = async (address: string) => {
    const file = await exportAccountMaster(await world.vault.prepareKeyChange(address), PASSWORD);
    await world.vault.confirmKeyChange(address, file, PASSWORD);
    return file;
  };

  it("come after the first change with the file from then, once, and only with that file", async () => {
    const first = await saved(world);
    await world.vault.sendKeyChange(me, "8.192");
    world.commit();
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "changed", again: { state: "open", ...nothing } });
    const second = await next(me);
    expect(await world.vault.keyChangeStatus(me)).toMatchObject({ state: "changed", again: { keys: "saved" } });
    const authority = (file: string) => readAccountCredential(file, PASSWORD, "recovery");
    await expect(world.vault.sendKeyChange(me, "8.192")).rejects.toEqual(refused("old_file_missing"));
    await expect(world.vault.sendKeyChange(me, "8.192", await authority(second))).rejects.toEqual(refused("old_file_missing"));
    expect(world.sent).toHaveLength(1);
    await world.vault.sendKeyChange(me, "8.192", await authority(first));
    expect(world.sent.at(-1)!.payload).toMatchObject({ sender: me, function: "rotate", kwargs: { record: { epoch: 2 } } });
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "sent" });
    world.commit(world.sent.at(-1));
    expect(await world.vault.keyChangeStatus(me)).toEqual({ state: "changed", again: { state: "open", ...nothing } });
    await world.vault.sendKeyChange(me, "8.192", await authority(first));
    expect(world.sent).toHaveLength(2);
    expect(signedBy(await world.vault.sign(spend, own), (await importAccountMaster(second, PASSWORD)).record)).toBe(true);
  });

  it.each([true, false])("work for an account without a phrase, on a network with a list of old accounts: %s", async (lists_accounts) => {
    const master = createAccountMaster(CHAIN, OLD_ADDRESS, 0, "31".repeat(32), 2);
    world = new World();
    Object.assign(world, { record: master.record, policy: { version: 2, transition_chi: 4096, ...(lists_accounts ? { enrollment_open: true } : {}) } });
    expect(await world.vault.keyChangeStatus(OLD_ADDRESS)).toEqual({ state: "not_from_phrase" });
    await world.vault.importActive(accountBackupFromMaster(master, "active"));
    expect(await world.vault.keyChangeStatus(OLD_ADDRESS)).toEqual({ state: "from_file", again: { state: "open", ...nothing } });
    await next(OLD_ADDRESS);
    await world.vault.sendKeyChange(OLD_ADDRESS, "8.192", accountBackupFromMaster(master, "recovery"));
    await world.vault.resendUpgrade(OLD_ADDRESS);
    expect(world.sent).toHaveLength(2);
    expect(world.sent[1]).toEqual(world.sent[0]);
    world.commit();
    expect(await world.vault.keyChangeStatus(OLD_ADDRESS)).toMatchObject({ state: "from_file", again: { keys: "none" } });
  });

  it("can't be paid without the money, and wait for a first transaction as well", async () => {
    const account = createAccountMaster(CHAIN, undefined, 0, undefined, 2);
    world = new World();
    Object.assign(world, { record: account.record, balance: 3 });
    await world.vault.importActive(accountBackupFromMaster(account, "active"));
    expect(await world.vault.keyChangeStatus(account.sender)).toMatchObject({ again: { missing: "5.192" } });
    await expect(world.vault.prepareKeyChange(account.sender)).rejects.toEqual(refused("balance_too_low"));
    world.record = null;
    expect(await world.vault.keyChangeStatus(account.sender)).toEqual({ state: "unused" });
  });
});

describe("an old account whose keys are replaced with its file", { timeout: 60_000 }, () => {
  it("is not said to have got its keys elsewhere while the network decides", async () => {
    world = new World();
    await world.ready();
    const master = world.saved!.upgrades![0]!.master;
    await world.vault.sendUpgrade(OLD_ADDRESS, "56".repeat(32), "8.192");
    world.commit();
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "done" });
    const draft = await world.vault.begin(OLD_ADDRESS, "rotate");
    await draft.verifyMasterBackup(await draft.exportMasterBackup(PASSWORD), PASSWORD);
    await world.vault.submit(draft, "rotate", accountBackupFromMaster(master, "recovery"));
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "sent" });
    // Refused: the network keeps the keys it has, and so does the wallet, but it forgets none.
    world.answer = () => ({ submitted: true, admission: "rejected", message: "no" });
    await expect(world.vault.resendUpgrade(OLD_ADDRESS)).rejects.toEqual(refused("refused"));
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "done" });
    world.commit(world.sent.at(-1));
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "done" });
  });

  it("forgets no keys that it signed for because a node lied", async () => {
    world = new World();
    const master = createAccountMaster(CHAIN, OLD_ADDRESS, 0, "31".repeat(32), 2);
    world.record = master.record;
    await world.vault.importActive(accountBackupFromMaster(master, "active"));
    const draft = await world.vault.begin(OLD_ADDRESS, "rotate");
    await draft.verifyMasterBackup(await draft.exportMasterBackup(PASSWORD), PASSWORD);
    await world.vault.submit(draft, "rotate", accountBackupFromMaster(master, "recovery"));
    world.record = createAccountMaster(CHAIN, OLD_ADDRESS, 1, "32".repeat(32), 2).record;
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "elsewhere" });
    world.commit();
    expect(await world.vault.upgradeStatus(OLD_ADDRESS)).toEqual({ state: "done" });
  });
});
