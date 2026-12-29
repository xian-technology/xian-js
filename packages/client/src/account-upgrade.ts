/**
 * New keys for an account, with a backup file before anything is sent. There are two reasons:
 *
 * An account of an old network needs new keys, on a strict network that lists its address
 * (`…Upgrade`). An account of a recovery phrase can get other keys than those of its phrase,
 * for a holder who fears that somebody else saw it (`…KeyChange`). The phrase holds the
 * authority for that itself, so nobody is asked for an old backup file. An account whose keys
 * are in a file can change them as often as its holder wants, each time with the file from before.
 *
 * The network accepts each of them once per set of keys. The transaction names the new keys, and
 * from then on the old key or phrase can do nothing, so whoever loses the new keys afterwards loses the account.
 * The keys are therefore in the vault, and in a backup file that was opened again, before
 * anything is signed. Everything can stop at any point and goes on with the same keys:
 * all transactions name them, so the network accepts only one.
 *
 * `xian_py.upgrade` has the same rules and refusals for the command line.
 */
import {
  AccountVault,
  exclusive,
  matches,
  same,
  type AccountRegistryClient,
  type AccountUpgradeKeys,
  type AccountVaultState,
  type AccountVaultStore,
} from "./account-vault.js";
import { accountBackupFromMaster, createAccountMaster, importAccountMaster, type AccountMasterBackup, type XianAccount } from "./account-master.js";
import { XianClientError } from "./errors.js";
import { AccountTransitionDraft, type AccountBackup, type AccountPolicy } from "./hybrid.js";
import { amountText, amountUnits, fixedValueText } from "./numeric.js";
import { isListedAccount } from "./old-accounts.js";
import { prepareTransaction } from "./transaction.js";
import type { TransactionReceipt, TransactionSubmission, XianSignedTransaction } from "./types.js";

export type AccountUpgradeStatus =
  /** This network has no list of old addresses: everything is as before. */
  | { state: "none" }
  /** The account has new keys, and this vault has them too. */
  | { state: "done" }
  /** The account has new keys that this vault does not have. */
  | { state: "elsewhere" }
  /** The new account of this wallet got other keys later. The phrase alone doesn't open it anymore. */
  | { state: "replaced" }
  /** The network does not list the address. */
  | { state: "unlisted" }
  /** The network lists the address, but accepts no new keys anymore. */
  | { state: "closed" }
  /** The transaction is signed and saved. `resendUpgrade` until the state changes. */
  | { state: "sent" }
  | NewKeysOpen;

/** The holder can make new keys, or goes on with those of an earlier try. */
export interface NewKeysOpen {
  state: "open";
  /** In XIAN, as the other amounts. */
  cost: string;
  balance: string;
  /** What the account lacks for the cost, or null. */
  missing: string | null;
  /** What stays after the cost, or null if something is missing. */
  left: string | null;
  /** Whether new keys exist, and whether a backup file with them was opened. */
  keys: "none" | "created" | "saved";
}

/** Other keys for an account. Its address stays. */
export type KeyChangeStatus =
  /** Neither the phrase of this wallet nor a file it opened has the keys, or the network can't change them. */
  | { state: "not_from_phrase" }
  /** It never sent anything, so the network has no keys of it that could be replaced. */
  | { state: "unused" }
  /** It has other keys than those of the phrase, and this vault has them. `again` with the file from then. */
  | { state: "changed"; again: NewKeysOpen }
  /** It never belonged to the phrase. This vault has its keys from a file, which can change them. */
  | { state: "from_file"; again: NewKeysOpen }
  /** It has other keys that this vault does not have. */
  | { state: "replaced" }
  | { state: "sent" }
  | NewKeysOpen;

export type UpgradeErrorCode =
  | "not_from_phrase" | "unused"
  | "not_available" | "closed" | "not_listed" | "balance_too_low" | "already_upgraded"
  | "backup_missing" | "old_file_missing" | "price_changed" | "refused" | "failed";

/** Why the upgrade can't go on, in words for the holder. */
export class UpgradeError extends XianClientError {
  constructor(readonly code: UpgradeErrorCode, message: string) {
    super(message);
  }
}

export interface AccountUpgradeClient extends AccountRegistryClient {
  getTx(txHash: string): Promise<Pick<TransactionReceipt, "success" | "message">>;
}

/** What every wallet says about other keys for an account of the phrase. */
export const KEY_CHANGE_TEXT = {
  advice: "If somebody may have seen your recovery phrase, the safe way is a new wallet: create one and send everything there. " +
    "Here you give only this one account other keys. Its address stays the same.",
  others: "All other accounts of the same recovery phrase stay open to whoever knows it. Each needs this step of its own.",
  unused: "This account never sent anything, so the network doesn't have its keys yet and can't replace them. " +
    "If somebody may have seen your recovery phrase, create a new wallet and send everything there.",
  changed: "This account has other keys now. The recovery phrase alone doesn't open it anymore, so keep the backup file and its password. " +
    "With them you get the account back in every wallet, and you can change its keys again.",
  fromFile: "If somebody may have seen the backup file of this account and its password, give the account other keys. Its address stays the same.",
  oldFile: "This file doesn't have the current keys of the account. Choose the backup file from before, not the one you just saved.",
  notFromPhrase: "The keys of this account can't be changed here. Either the network doesn't offer it, or this wallet doesn't have the account's backup file."
} as const;

/** What an account that can't get new keys now is told. */
export function upgradeRefusal(status: AccountUpgradeStatus | KeyChangeStatus): UpgradeError | null {
  switch (status.state) {
    case "not_from_phrase":
      return new UpgradeError("not_from_phrase", KEY_CHANGE_TEXT.notFromPhrase);
    case "unused":
      return new UpgradeError("unused", KEY_CHANGE_TEXT.unused);
    case "none":
      return new UpgradeError("not_available", "This network has no list of old accounts, so there is nothing to do.");
    case "changed":
    case "from_file":
      return upgradeRefusal(status.again);
    case "done":
      return new UpgradeError("already_upgraded", "This account already got its new keys.");
    case "elsewhere":
    case "replaced":
      return new UpgradeError("already_upgraded", "The keys of this account were changed, but not by this wallet.");
    case "unlisted":
      return new UpgradeError("not_listed", "This account is not on the list of old accounts of this network.");
    case "closed":
      return new UpgradeError("closed", "The time to protect old accounts is over on this network.");
    case "open":
      return status.missing === null ? null : new UpgradeError("balance_too_low",
        `This costs ${status.cost} XIAN, and the account has ${status.balance} XIAN. ${status.missing} XIAN are missing.`);
    case "sent":
      return null;
  }
}

/** What a wallet tells the holder of an account that can't send yet, or null if it can. */
export function upgradeNotice(status: AccountUpgradeStatus): UpgradeNotice | null {
  switch (status.state) {
    case "none":
    case "done":
      return null;
    case "open":
      return {
        title: "Protect your account",
        note: status.missing === null ? "It can't send before that. You do it once." : `${status.missing} XIAN are missing for it.`,
        text: "This account comes from the old network and needs new keys before it can send. Until then it can only receive." +
          (status.missing === null ? "" : ` This step costs ${status.cost} XIAN, and ${status.missing} XIAN are missing.`)
      };
    case "sent":
      return {
        title: "Your account gets its new keys",
        note: "The network is working on it.",
        text: "The network is working on it. This usually takes a few seconds."
      };
    case "closed":
      return {
        title: "This account can't be used anymore",
        note: "The time to protect it is over.",
        text: "The time to protect old accounts is over on this network. You still see the balance, but nobody can move it. Don't send anything here."
      };
    case "unlisted":
      return {
        title: "This account can't be used here",
        note: "It is not on the list of old accounts.",
        text: "This network doesn't know the key of this account, so nobody could move XIAN from its address. Don't send anything here. " +
          "If you had XIAN on the old network, import the key or recovery phrase of that account. Otherwise add a new account: it is free and ready at once."
      };
    case "replaced":
      return {
        title: "The keys of this account were changed",
        note: "Open the backup file from then.",
        text: "The recovery phrase alone doesn't open this account anymore. To send, open the backup file that was saved when its keys were changed. " +
          "If it wasn't you, somebody else knows your recovery phrase: create a new wallet and send everything from your other accounts there at once."
      };
    case "elsewhere":
      return {
        title: "This account got its new keys elsewhere",
        note: "Open the backup file from there.",
        text: "This account already has new keys. To use it here, open the backup file that was saved with them. If it wasn't you, somebody else who has the old key was first, and only that person can use the account now."
      };
  }
}
export interface UpgradeNotice {
  title: string;
  /** For a line in a list. */
  note: string;
  text: string;
}

/** A vault that also gives accounts new keys. */
export class AccountUpgradeVault extends AccountVault {
  constructor(store: AccountVaultStore, protected override readonly client: AccountUpgradeClient, account?: XianAccount) {
    super(store, client, account);
  }

  /** Where the upgrade of this address stands. Takes over the new keys once the network has them. */
  upgradeStatus(sender: string): Promise<AccountUpgradeStatus> {
    return exclusive(this.store, () => this.statusUnlocked(sender));
  }

  /** Those of these addresses that are listed and still need their new keys. */
  async waitingAccounts(addresses: string[]): Promise<string[]> {
    const waits = await Promise.all(addresses.map(async (address) =>
      await isListedAccount(this.client, address) && !(await this.record(address))));
    return addresses.filter((_, index) => waits[index]);
  }

  /** The new keys of this address: those of an earlier try, or new ones, which are saved first. */
  prepareUpgrade(sender: string): Promise<AccountMasterBackup> {
    return exclusive(this.store, async () => this.prepare(sender, await this.statusUnlocked(sender), 0));
  }

  /** Takes note that a backup file was opened. `opened` is the vault in that file. */
  confirmUpgradeBackup(sender: string, opened: AccountVaultState | null): Promise<void> {
    return exclusive(this.store, async () =>
      this.confirm(sender, opened ? keysOf(opened, await this.client.getChainId(), sender)?.master : undefined));
  }

  /** Signs with the old key and sends, for the cost that the holder saw. */
  sendUpgrade(sender: string, privateKey: string, cost: string): Promise<void> {
    return exclusive(this.store, async () => this.send(sender, await this.statusUnlocked(sender), cost, "enroll", () => privateKey));
  }

  /** Whether this account can get other keys than those of its phrase. Takes them over once the network has them. */
  keyChangeStatus(sender: string): Promise<KeyChangeStatus> {
    return exclusive(this.store, () => this.keyChangeUnlocked(sender));
  }

  /** The master of the other keys, for its backup file. The same one until the network has it, then the next. */
  prepareKeyChange(sender: string): Promise<AccountMasterBackup> {
    return exclusive(this.store, async () =>
      this.prepare(sender, await this.keyChangeUnlocked(sender), Number((await this.record(sender))?.epoch ?? 0) + 1));
  }

  /** Opens the master backup file that the holder saved, and takes note of it. */
  async confirmKeyChange(sender: string, file: string, password: string): Promise<void> {
    const master = await importAccountMaster(file, password).catch(() => {
      throw new UpgradeError("backup_missing", "This file doesn't open with this password. Choose the file that you just saved, and type the password you gave it.");
    });
    return exclusive(this.store, () => this.confirm(sender, master));
  }

  /**
   * Signs with the authority of the phrase and sends, for the cost that the holder saw. Once the
   * phrase has none anymore, `old` is that of the backup file from before.
   */
  sendKeyChange(sender: string, cost: string, old?: AccountBackup): Promise<void> {
    return exclusive(this.store, async () => {
      const status = await this.keyChangeUnlocked(sender);
      await this.send(sender, status, cost, "rotate", async (chain) => {
        if (status.state === "open") return accountBackupFromMaster(this.account!.master(chain), "recovery");
        if (old && same(old.record, await this.record(sender))) return old;
        throw new UpgradeError("old_file_missing", KEY_CHANGE_TEXT.oldFile);
      });
    });
  }

  private async prepare(sender: string, status: AccountUpgradeStatus | KeyChangeStatus, epoch: number): Promise<AccountMasterBackup> {
    const refusal = upgradeRefusal(status);
    if (refusal) throw refusal;
    const chain = await this.client.getChainId(), state = await this.state();
    const known = keysOf(state, chain, sender);
    if (known) return known.master;
    const master = createAccountMaster(chain, sender, epoch, undefined, 2);
    await this.save({ ...state, upgrades: [...(state.upgrades ?? []), { master, saved: false }] });
    return master;
  }

  private async confirm(sender: string, copy: AccountMasterBackup | undefined): Promise<void> {
    const state = await this.state(), keys = keysOf(state, await this.client.getChainId(), sender);
    if (!keys || !copy || !same(keys.master, copy))
      throw new UpgradeError("backup_missing", "This file does not have the new keys of this account. Choose the file that you just saved.");
    keys.saved = true;
    await this.save(state);
  }

  private async send(sender: string, status: AccountUpgradeStatus | KeyChangeStatus, cost: string,
    operation: "enroll" | "rotate", authority: (chain: string) => string | AccountBackup | Promise<AccountBackup>): Promise<void> {
    const open = "again" in status ? status.again : status;
    // Changed, and no other keys were made since: this is the change that already ran.
    if (["sent", "done"].includes(status.state) || (open !== status && open.state === "open" && open.keys === "none")) return;
    const refusal = upgradeRefusal(status);
    if (refusal) throw refusal;
    if (open.state !== "open" || open.keys !== "saved")
      throw new UpgradeError("backup_missing", "Save the backup file and open it once before you go on.");
    if (open.cost !== cost)
      throw new UpgradeError("price_changed", `The cost changed to ${open.cost} XIAN. Nothing was sent.`);
    const chain = await this.client.getChainId();
    const { master } = keysOf(await this.state(), chain, sender)!;
    await this.broadcast(sender, await this.signTransition(new SavedKeysDraft(master), operation, await authority(chain)));
  }

  /** Sends the saved transaction again, unless it already ran. */
  resendUpgrade(sender: string): Promise<void> {
    return exclusive(this.store, async () => {
      if (await this.reconcileUnlocked(sender) !== "pending") return;
      const chain = await this.client.getChainId();
      const { transaction } = (await this.state()).pending.find((p) => matches(p.candidate, chain, sender))!;
      const receipt = await this.client.getTx(prepareTransaction(transaction).txHash).catch(() => null);
      if (receipt?.success === false) await this.discard(sender, "failed", "The transaction failed, which can cost the fee", receipt.message);
      if (!receipt) await this.broadcast(sender, transaction);
    });
  }

  private async broadcast(sender: string, transaction: XianSignedTransaction): Promise<void> {
    let submission: TransactionSubmission;
    try {
      submission = await this.client.broadcastTx(transaction);
    } catch {
      return; // the answer is lost, not necessarily the transaction
    }
    if (submission.admission === "rejected")
      await this.discard(sender, "refused", "The network refused the transaction", submission.message);
  }

  /** The transaction is given up, the keys stay: the holder can sign again with the same ones. */
  private async discard(sender: string, code: "refused" | "failed", what: string, why: unknown): Promise<never> {
    await this.archivePendingUnlocked(sender);
    throw new UpgradeError(code, `${what}: ${String(why)}. Your new keys and your backup stay valid. Try again.`);
  }

  private async statusUnlocked(sender: string): Promise<AccountUpgradeStatus> {
    const policy = await this.readPolicy();
    const own = this.account?.address === sender && policy?.version === 2;
    if (!policy?.lists_accounts && !own) return { state: "none" };
    let keys = await this.reconcileUnlocked(sender);
    // A record that came after the look above may be this wallet's own.
    const taken = (await this.record(sender)) !== null;
    if (taken) keys = await this.reconcileUnlocked(sender);
    if (keys === "active") return { state: "done" };
    if (keys === "pending") return { state: "sent" };
    if (own) return { state: "replaced" };
    return taken ? { state: "elsewhere" } : this.beforeUpgrade(policy, sender);
  }

  private async keyChangeUnlocked(sender: string): Promise<KeyChangeStatus> {
    const policy = await this.readPolicy();
    if (policy?.version !== 2) return { state: "not_from_phrase" };
    const own = this.account?.address === sender ? this.account : null;
    let keys = await this.reconcileUnlocked(sender);
    const record = await this.record(sender);
    // Other keys may have come after the look above, and may be this wallet's own.
    if (record && !(own && same(record, own.record))) {
      keys = await this.reconcileUnlocked(sender);
      if (keys === "active") return { state: own ? "changed" : "from_file", again: await this.open(policy, sender) };
      if (keys !== "pending") return { state: own ? "replaced" : "not_from_phrase" };
    }
    if (keys === "pending") return { state: "sent" };
    if (record) return this.open(policy, sender);
    return { state: own || keys === "active" ? "unused" : "not_from_phrase" };
  }

  /** Nothing was sent yet: what the holder has to do, or why it is too late. */
  private async beforeUpgrade(policy: AccountPolicy, sender: string): Promise<AccountUpgradeStatus> {
    if (!(await isListedAccount(this.client, sender))) return { state: "unlisted" };
    if (!policy.enrollment_open) return { state: "closed" };
    return this.open(policy, sender);
  }

  private async open(policy: AccountPolicy, sender: string): Promise<NewKeysOpen> {
    const keys = keysOf(await this.state(), await this.client.getChainId(), sender);
    const rate = await this.client.getState("chi_cost", "S", ["value"]);
    const held = await this.client.getState("currency", "balances", [sender]);
    const cost = amountUnits(String(policy.transition_chi)) / BigInt(rate as number);
    const balance = amountUnits(fixedValueText(held) ?? String(held ?? 0));
    return {
      state: "open",
      cost: amountText(cost),
      balance: amountText(balance),
      ...(balance < cost ? { missing: amountText(cost - balance), left: null } : { missing: null, left: amountText(balance - cost) }),
      keys: stage(keys)
    };
  }
}

const keysOf = (state: AccountVaultState, chain: string, sender: string): AccountUpgradeKeys | undefined =>
  state.upgrades?.find(({ master }) => matches(master, chain, sender));
const stage = (keys?: AccountUpgradeKeys) => keys ? (keys.saved ? "saved" : "created") : "none";

/** The transition to keys whose backup file was opened: ready to sign. */
class SavedKeysDraft extends AccountTransitionDraft {
  constructor(master: AccountMasterBackup) {
    super(master.chain_id, master.sender, master.record.epoch,
      { active: accountBackupFromMaster(master, "active"), recovery: accountBackupFromMaster(master, "recovery") });
  }
  override get ready(): boolean { return true; }
}
