import { AccountUpgradeVault } from "../src/account-upgrade.js";
import type { XianAccount } from "../src/account-master.js";
import type { AccountVaultState } from "../src/account-vault.js";
import { Ed25519Signer } from "../src/ed25519.js";
import type { XianSignedTransaction } from "../src/types.js";

export const seed = "56".repeat(32), sender = new Ed25519Signer(seed).address;
export const CHAIN = "strict-test";

/** A strict network that lists `sender`, and a wallet storage that survives restarts. */
export class World {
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
