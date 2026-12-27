/**
 * Give an account of an old network new keys, on a strict network that lists its address.
 *
 * The network accepts this once per address. The transaction is signed with the old key
 * and names the new keys, so whoever loses the new keys afterwards loses the account.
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
import { accountBackupFromMaster, createAccountMaster, type AccountMasterBackup, type XianAccount } from "./account-master.js";
import { XianClientError } from "./errors.js";
import { AccountTransitionDraft, type AccountPolicy } from "./hybrid.js";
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
  | {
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
    };

export type UpgradeErrorCode =
  | "not_available" | "closed" | "not_listed" | "balance_too_low" | "already_upgraded"
  | "backup_missing" | "price_changed" | "refused" | "failed";

/** Why the upgrade can't go on, in words for the holder. */
export class UpgradeError extends XianClientError {
  constructor(readonly code: UpgradeErrorCode, message: string) {
    super(message);
  }
}

export interface AccountUpgradeClient extends AccountRegistryClient {
  getTx(txHash: string): Promise<Pick<TransactionReceipt, "success" | "message">>;
}

/** What an account that can't be upgraded now is told. */
export function upgradeRefusal(status: AccountUpgradeStatus): UpgradeError | null {
  switch (status.state) {
    case "none":
      return new UpgradeError("not_available", "This network has no list of old accounts, so there is nothing to do.");
    case "done":
    case "elsewhere":
    case "replaced":
      return new UpgradeError("already_upgraded", "This account already got its new keys.");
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
        text: "The recovery phrase alone doesn't open this account anymore. To send, open the backup file that was saved when its keys were changed."
      };
    case "elsewhere":
      return {
        title: "This account got its new keys elsewhere",
        note: "Open the backup file from there.",
        text: "To use it here, open the backup file that was saved then. If it wasn't you, somebody else who has the old key was first, and only that person can use the account now."
      };
  }
}
export interface UpgradeNotice {
  title: string;
  /** For a line in a list. */
  note: string;
  text: string;
}

/** A vault that also upgrades old accounts. */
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
    return exclusive(this.store, async () => {
      const chain = await this.client.getChainId();
      const status = await this.statusUnlocked(sender);
      const refusal = upgradeRefusal(status);
      if (refusal) throw refusal;
      const state = await this.state();
      const known = keysOf(state, chain, sender);
      if (known) return known.master;
      const master = createAccountMaster(chain, sender, 0, undefined, 2);
      await this.save({ ...state, upgrades: [...(state.upgrades ?? []), { master, saved: false }] });
      return master;
    });
  }

  /** Takes note that a backup file was opened. `opened` is the vault in that file. */
  confirmUpgradeBackup(sender: string, opened: AccountVaultState | null): Promise<void> {
    return exclusive(this.store, async () => {
      const chain = await this.client.getChainId();
      const state = await this.state();
      const keys = keysOf(state, chain, sender), copy = opened && keysOf(opened, chain, sender);
      if (!keys || !copy || !same(keys.master, copy.master))
        throw new UpgradeError("backup_missing", "This file does not have the new keys of this account. Choose the file that you just saved.");
      keys.saved = true;
      await this.save(state);
    });
  }

  /** Signs with the old key and sends, for the cost that the holder saw. */
  sendUpgrade(sender: string, privateKey: string, cost: string): Promise<void> {
    return exclusive(this.store, async () => {
      const status = await this.statusUnlocked(sender);
      if (status.state === "sent" || status.state === "done") return;
      const refusal = upgradeRefusal(status);
      if (refusal) throw refusal;
      if (status.state !== "open" || status.keys !== "saved")
        throw new UpgradeError("backup_missing", "Save the backup file and open it once before you go on.");
      if (status.cost !== cost)
        throw new UpgradeError("price_changed", `The cost changed to ${status.cost} XIAN. Nothing was sent.`);
      const chain = await this.client.getChainId();
      const { master } = keysOf(await this.state(), chain, sender)!;
      await this.broadcast(sender, await this.signTransition(new SavedKeysDraft(master), "enroll", privateKey));
    });
  }

  /** Sends the saved transaction again, unless it already ran. */
  resendUpgrade(sender: string): Promise<void> {
    return exclusive(this.store, async () => {
      if ((await this.statusUnlocked(sender)).state !== "sent") return;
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

  /** The transaction is gone, the keys stay: the holder can sign again with the same ones. */
  private async discard(sender: string, code: "refused" | "failed", what: string, why: unknown): Promise<never> {
    const chain = await this.client.getChainId(), state = await this.state();
    state.pending = state.pending.filter((p) => !matches(p.candidate, chain, sender));
    await this.save(state);
    throw new UpgradeError(code, `${what}: ${String(why)}. Your new keys and your backup stay valid. Try again.`);
  }

  private async statusUnlocked(sender: string): Promise<AccountUpgradeStatus> {
    const policy = await this.readPolicy();
    const own = this.account?.address === sender && policy?.version === 2;
    if (!policy?.lists_accounts && !own) return { state: "none" };
    const keys = await this.reconcileUnlocked(sender);
    if (keys === "active") return { state: "done" };
    if (own) return { state: "replaced" };
    // A record that came after the look above may be this wallet's own.
    if (await this.record(sender)) return { state: await this.reconcileUnlocked(sender) === "active" ? "done" : "elsewhere" };
    return keys === "pending" ? { state: "sent" } : this.beforeUpgrade(policy, sender);
  }

  /** Nothing was sent yet: what the holder has to do, or why it is too late. */
  private async beforeUpgrade(policy: AccountPolicy, sender: string): Promise<AccountUpgradeStatus> {
    if (!(await isListedAccount(this.client, sender))) return { state: "unlisted" };
    if (!policy.enrollment_open) return { state: "closed" };
    const chain = await this.client.getChainId();
    return { state: "open", ...await this.price(policy, sender), keys: stage(keysOf(await this.state(), chain, sender)) };
  }

  private async price(policy: AccountPolicy, sender: string) {
    const rate = await this.client.getState("chi_cost", "S", ["value"]);
    const held = await this.client.getState("currency", "balances", [sender]);
    const cost = amountUnits(String(policy.transition_chi)) / BigInt(rate as number);
    const balance = amountUnits(fixedValueText(held) ?? String(held ?? 0));
    return {
      cost: amountText(cost),
      balance: amountText(balance),
      ...(balance < cost ? { missing: amountText(cost - balance), left: null } : { missing: null, left: amountText(balance - cost) })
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
