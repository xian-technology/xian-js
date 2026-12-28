import {
  AccountTransitionDraft,
  HybridAccountSigner,
  canonicalAccountJson,
  isNativeAccount,
  parseAccountBackup,
  parseAccountPolicy,
  parseAccountRecord,
  type AccountBackup,
  type AccountKeyRole,
  type AccountOperation,
  type AccountPolicy,
  type AccountRecord,
} from "./hybrid.js";
import { AccountError } from "./errors.js";
import {
  MasterAccountTransitionDraft,
  accountBackupFromMaster,
  parseAccountMaster,
  readAccountCredential,
  type AccountMasterBackup,
  type XianAccount,
} from "./account-master.js";
import { isListedAccount } from "./old-accounts.js";
import { canonicalizeRuntime, decodeRuntime } from "./encoding.js";
import type {
  XianSignedTransaction,
  XianUnsignedTransaction,
  XianSigner,
} from "./types.js";
import type { TransactionSubmission } from "./types.js";

export interface AccountVaultState {
  version: 1;
  active: AccountBackup[];
  retained?: AccountBackup[];
  pending: Array<{
    candidate: AccountBackup;
    transaction: XianSignedTransaction;
  }>;
  /** New keys on their way, see `AccountUpgradeVault`. Gone once the network has them, or others in their place. */
  upgrades?: AccountUpgradeKeys[];
}
export interface AccountUpgradeKeys {
  master: AccountMasterBackup;
  /** Whether a backup file with these keys was opened again. Nothing is signed before. */
  saved: boolean;
}
/** Adapters must encrypt secrets and atomically finish save before resolving.
 * Reuse one store object per vault. Independent processes/adapters must coordinate
 * writes themselves; the in-process queue cannot provide cross-process locking.
 */
export interface AccountVaultStore {
  load(): Promise<AccountVaultState | null>;
  save(state: AccountVaultState): Promise<void>;
}
export interface AccountRegistryClient {
  getChainId(): Promise<string>;
  getNonce(sender: string): Promise<number | bigint>;
  getState(
    contract: string,
    variable: string,
    keys?: string[],
  ): Promise<unknown>;
  broadcastTx(tx: XianSignedTransaction): Promise<TransactionSubmission>;
}
export const same = (a: unknown, b: unknown) =>
  canonicalAccountJson(a) === canonicalAccountJson(b);
/** What a network knows about an account, and which rules it has if it knows nothing. */
interface Committed { record: AccountRecord | null; strict: boolean }
/** Whether these keys sign for their account now. The keys of a native account do before the network knows them. */
const areCurrent = (backup: AccountBackup, { record, strict }: Committed) =>
  record === null ? strict && isNativeAccount(backup) : same(backup.record, record);
export const matches = (a: { chain_id: string; sender: string }, chain: string, sender: string) =>
  a.chain_id === chain && a.sender === sender;
export function parseAccountVault(value: unknown): AccountVaultState {
  const v = value as AccountVaultState;
  if (
    !v ||
    v.version !== 1 ||
    !Array.isArray(v.active) ||
    !Array.isArray(v.pending) ||
    v.active.length > 1000 ||
    (v.retained !== undefined &&
      (!Array.isArray(v.retained) || v.retained.length > 1000)) ||
    v.pending.length > 1000 ||
    (v.upgrades !== undefined &&
      (!Array.isArray(v.upgrades) || v.upgrades.length > 1000))
  )
    throw new Error("invalid account vault");
  const active = v.active.map(parseAccountBackup);
  const retained = (v.retained ?? []).map(parseAccountBackup);
  const upgrades = (v.upgrades ?? []).map((u) => ({
    master: parseAccountMaster(u.master),
    saved: u.saved === true,
  }));
  const pending = v.pending.map((p) => ({
    candidate: parseAccountBackup(p.candidate),
    transaction: p.transaction,
  }));
  if (
    [...active, ...retained].some((b) => b.role !== "active") ||
    pending.some(
      (p) =>
        p.candidate.role !== "active" ||
        !p.transaction ||
        !same(p.transaction.payload.kwargs.record, p.candidate.record) ||
        p.transaction.payload.sender !== p.candidate.sender ||
        p.transaction.payload.chain_id !== p.candidate.chain_id ||
        p.transaction.payload.contract !== "_accounts",
    )
  )
    throw new Error("invalid account vault binding");
  return { version: 1, active, retained, pending, ...(upgrades.length ? { upgrades } : {}) };
}
const storeOperations = new WeakMap<AccountVaultStore, Promise<void>>();
export async function exclusive<T>(
  store: AccountVaultStore,
  action: () => Promise<T>,
): Promise<T> {
  const previous = storeOperations.get(store) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  storeOperations.set(store, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (storeOperations.get(store) === current) storeOperations.delete(store);
  }
}
function retain(state: AccountVaultState, backups: AccountBackup[]): void {
  state.retained ??= [];
  for (const backup of backups)
    if (!state.retained.some((b) => same(b, backup)))
      state.retained.push(backup);
}
/** The keys for `role` that a file has for a network. The error says what is wrong with the file if there are none. */
function keysOf(opened: AccountVaultState, role: AccountKeyRole, chain: string): AccountBackup[] {
  const masters = (opened.upgrades ?? []).map(({ master }) => accountBackupFromMaster(master, role));
  const spending = [...opened.active, ...(opened.retained ?? []), ...opened.pending.map(({ candidate }) => candidate)];
  const here = (backups: AccountBackup[]) => backups.filter((backup) => backup.chain_id === chain);
  const found = here(role === "active" ? [...masters, ...spending] : masters);
  if (found.length > 0) return found;
  throw new Error(here(spending).length > 0
    ? "This file can't change or recover keys. Choose the one that you saved under \"Protect your account\", or the account's master backup."
    : "This file has no keys for this network.");
}

/** Stateful wallet boundary: never treats CheckTx acceptance as activation. */
export class AccountVault {
  constructor(
    protected readonly store: AccountVaultStore,
    protected readonly client: AccountRegistryClient,
    /** The new account that this wallet shows, if it does. Its keys come from the wallet, so nothing of it is stored. */
    protected readonly account?: XianAccount,
  ) {}
  begin(
    sender: string,
    operation: AccountOperation,
  ): Promise<MasterAccountTransitionDraft> {
    return exclusive(this.store, () => this.beginUnlocked(sender, operation));
  }
  submit(
    draft: AccountTransitionDraft,
    operation: AccountOperation,
    authority?: string | AccountBackup,
  ): Promise<TransactionSubmission> {
    return exclusive(this.store, async () =>
      this.client.broadcastTx(await this.signTransition(draft, operation, authority)),
    );
  }
  reconcile(
    sender: string,
  ): Promise<"pending" | "active" | "legacy" | "missing-keys"> {
    return exclusive(this.store, () => this.reconcileUnlocked(sender));
  }
  archivePending(sender: string): Promise<void> {
    return exclusive(this.store, () => this.archivePendingUnlocked(sender));
  }
  retry(sender: string): Promise<TransactionSubmission> {
    return exclusive(this.store, () => this.retryUnlocked(sender));
  }
  importActive(backup: AccountBackup): Promise<void> {
    return exclusive(this.store, () => this.importActiveUnlocked(backup));
  }
  active(sender: string): Promise<AccountBackup> {
    return exclusive(this.store, () => this.activeUnlocked(sender));
  }
  /** Takes the current keys of `sender` from a backup file, see `readCredential`. The account keeps its place in the wallet. */
  async openFile(
    sender: string,
    file: string,
    password: string,
    openWallet: (backup: never, password: string) => Promise<{ accountVault?: unknown }>,
  ): Promise<void> {
    const backup = await this.readCredential(file, password, "active", sender, openWallet);
    if (backup.sender !== sender) throw new Error("This file belongs to another account.");
    await this.importActive(backup);
  }
  /**
   * The current keys of an account in a backup file: the account's own, or one of a
   * whole wallet, which `openWallet` decrypts.
   */
  async readCredential(
    file: string,
    password: string,
    role: AccountKeyRole,
    sender: string,
    openWallet: (backup: never, password: string) => Promise<{ accountVault?: unknown }>,
  ): Promise<AccountBackup> {
    const backup = decodeRuntime(file, "xian_vm_v1") as { kind?: unknown } | null;
    if (backup?.kind !== "xian-wallet-backup") return readAccountCredential(file, password, role);
    const { accountVault } = await openWallet(backup as never, password);
    return this.credentialIn(parseAccountVault(accountVault ?? { version: 1, active: [], pending: [] }), role, sender);
  }
  /**
   * The current keys of an account in `opened`, the vault of a wallet's backup file.
   * `sender` chooses between the accounts of a file that has several.
   */
  async credentialIn(opened: AccountVaultState, role: AccountKeyRole, sender: string): Promise<AccountBackup> {
    const found = keysOf(opened, role, await this.client.getChainId());
    const senders = new Set(found.map((backup) => backup.sender));
    if (!senders.has(sender) && senders.size > 1)
      throw new Error("This file has the keys of several accounts. Enter the address of the account you mean.");
    const account = senders.has(sender) ? sender : found[0]!.sender;
    const committed = await this.committed(account);
    const current = found.find((backup) => backup.sender === account && areCurrent(backup, committed));
    if (!current) throw new Error("The keys in this file are not the current keys of the account.");
    return current;
  }
  sign(
    tx: XianUnsignedTransaction,
    legacy: XianSigner,
  ): Promise<XianSignedTransaction> {
    return exclusive(this.store, () => this.signUnlocked(tx, legacy));
  }
  protected async save(state: AccountVaultState): Promise<void> {
    const validated = parseAccountVault(state);
    await this.store.save(validated);
    // Never broadcast after a dropped or altered write, even if save resolved.
    if (!same(await this.state(), validated))
      throw new Error("account storage persistence verification failed");
  }
  protected async state(): Promise<AccountVaultState> {
    const s = await this.store.load();
    return s ? parseAccountVault(s) : { version: 1, active: [], pending: [] };
  }
  async record(sender: string): Promise<AccountRecord | null> {
    const raw = await this.client.getState("_accounts", "records", [sender]);
    return raw === null ? null : parseAccountRecord(raw);
  }
  private async committed(sender: string): Promise<Committed> {
    const record = await this.record(sender);
    return { record, strict: record === null && (await this.readPolicy())?.version === 2 };
  }
  /** The keys of the shown new account on this chain, if `sender` is that account. */
  private own(chain: string, sender: string): AccountBackup[] {
    return this.account?.address === sender ? [this.account.onChain(chain).backup] : [];
  }
  async policy(): Promise<AccountPolicy> {
    const policy = await this.readPolicy();
    if (!policy) throw new Error("account authorization is not enabled on this network");
    return policy;
  }
  protected async readPolicy(): Promise<AccountPolicy | null> {
    return parseAccountPolicy(await this.client.getState("_accounts", "policy"));
  }
  private async requireListed(policy: AccountPolicy, sender: string): Promise<void> {
    if (policy.version === 2 && !(await isListedAccount(this.client, sender)))
      throw new Error("account is not listed for an upgrade on this network");
  }
  private async beginUnlocked(
    sender: string,
    operation: AccountOperation,
  ): Promise<MasterAccountTransitionDraft> {
    const chain = await this.client.getChainId(),
      policy = await this.policy(),
      record = await this.record(sender);
    if (record === null && operation !== "enroll")
      throw new Error("The keys of this account can be replaced after its first transaction.");
    if (operation === "enroll") {
      if (record !== null || !policy.enrollment_open) throw new Error("account is not eligible for this transition");
      await this.requireListed(policy, sender);
    }
    await this.reconcileUnlocked(sender);
    const state = await this.state();
    if (state.pending.some((p) => matches(p.candidate, chain, sender)))
      throw new Error(
        "resolve the pending transition before creating new keys",
      );
    if (state.upgrades?.some((u) => matches(u.master, chain, sender)))
      throw new Error("finish the change with the keys that were created before");
    return new MasterAccountTransitionDraft(
      chain,
      sender,
      record ? BigInt(record.epoch) + 1n : 0,
      policy.version,
    );
  }
  /** Signs a transition and saves it with its keys, ready to broadcast. */
  protected async signTransition(
    draft: AccountTransitionDraft,
    operation: AccountOperation,
    authority?: string | AccountBackup,
  ): Promise<XianSignedTransaction> {
    const chain = await this.client.getChainId(),
      b = draft.active,
      record = await this.record(b.sender),
      policy = await this.policy();
    if (
      chain !== b.chain_id ||
      (operation === "enroll"
        ? record !== null || !policy.enrollment_open
        : !authority || typeof authority === "string" || !same(record, authority.record))
    )
      throw new Error("account state changed; do not enroll with stale keys");
    if (operation === "enroll") await this.requireListed(policy, b.sender);
    const state = await this.state();
    if (state.pending.some((p) => matches(p.candidate, chain, b.sender)))
      throw new Error("pending transition must be resolved first");
    const tx = draft.sign(
      {
        chain_id: chain,
        sender: b.sender,
        nonce: await this.client.getNonce(b.sender),
        chi_supplied: policy.transition_chi,
        contract: "_accounts",
        function: operation,
        kwargs: { record: b.record },
      },
      authority,
    );
    // Commit the only future spending keys and exact retry bytes BEFORE network I/O.
    state.pending.push({ candidate: parseAccountBackup(b), transaction: tx });
    await this.save(state);
    return tx;
  }
  protected async reconcileUnlocked(
    sender: string,
  ): Promise<"pending" | "active" | "legacy" | "missing-keys"> {
    const chain = await this.client.getChainId(),
      known = await this.committed(sender),
      { record } = known,
      state = await this.state();
    const current = (b: AccountBackup) => matches(b, chain, sender) && areCurrent(b, known);
    const pending = state.pending.find((p) =>
      matches(p.candidate, chain, sender),
    );
    const recovered = (state.retained ?? []).find(current);
    if (recovered && !state.active.some(current)) {
      state.active.push(recovered);
      await this.save(state);
    }
    const upgrade = state.upgrades?.find(
      (u) => matches(u.master, chain, sender) && same(record, u.master.record),
    );
    const committed = upgrade
      ? accountBackupFromMaster(upgrade.master, "active")
      : pending && current(pending.candidate) && pending.candidate;
    if (committed) {
      // Recovered wallets may use an older seed as their encrypted local identity
      // anchor. Preserve its binding across rotations and full-backup restoration.
      retain(
        state,
        state.active.filter((b) => matches(b, chain, sender)),
      );
      state.active = state.active.filter((b) => !matches(b, chain, sender));
      state.active.push(committed);
      state.pending = state.pending.filter((p) => p !== pending);
      state.upgrades = state.upgrades?.filter((u) => u !== upgrade);
      await this.save(state);
      return "active";
    }
    if (await this.dropOvertaken(state, chain, sender, record)) return this.reconcileUnlocked(sender);
    if (pending) return "pending";
    if ([...state.active, ...this.own(chain, sender)].some(current)) return "active";
    return record === null && !known.strict ? "legacy" : "missing-keys";
  }
  /**
   * Gives up new keys that lost to others: each epoch belongs to the first. Those that were sent
   * stay for signing, should the node have been wrong.
   */
  private async dropOvertaken(state: AccountVaultState, chain: string, sender: string, record: AccountRecord | null): Promise<boolean> {
    const lost = (b: { chain_id: string; sender: string; record: AccountRecord }) =>
      matches(b, chain, sender) && record !== null && BigInt(b.record.epoch) <= BigInt(record.epoch);
    const pending = state.pending.filter((p) => lost(p.candidate));
    const upgrades = (state.upgrades ?? []).filter((u) => lost(u.master));
    if (pending.length + upgrades.length === 0) return false;
    retain(state, pending.map((p) => p.candidate));
    state.pending = state.pending.filter((p) => !pending.includes(p));
    state.upgrades = state.upgrades?.filter((u) => !upgrades.includes(u));
    await this.save(state);
    return true;
  }
  /** Stops local retries only. A broadcast may still commit: retain its spending keys. */
  protected async archivePendingUnlocked(sender: string): Promise<void> {
    const chain = await this.client.getChainId();
    await this.reconcileUnlocked(sender);
    const state = await this.state();
    const pending = state.pending.filter((p) =>
      matches(p.candidate, chain, sender),
    );
    retain(
      state,
      pending.map((p) => p.candidate),
    );
    state.pending = state.pending.filter(
      (p) => !matches(p.candidate, chain, sender),
    );
    await this.save(state);
  }
  private async retryUnlocked(sender: string): Promise<TransactionSubmission> {
    const chain = await this.client.getChainId(),
      state = await this.state();
    const pending = state.pending.find((p) =>
      matches(p.candidate, chain, sender),
    );
    if (!pending) throw new Error("no pending transition");
    if ((await this.reconcileUnlocked(sender)) === "active")
      throw new Error("this account is ready; there is nothing to send again");
    return this.client.broadcastTx(pending.transaction);
  }
  private async importActiveUnlocked(backup: AccountBackup): Promise<void> {
    const b = parseAccountBackup(backup),
      chain = await this.client.getChainId();
    if (
      b.role !== "active" ||
      b.chain_id !== chain ||
      !areCurrent(b, await this.committed(b.sender))
    )
      throw new Error(
        "The keys in this file are not the current keys of the account.",
      );
    const state = await this.state();
    retain(
      state,
      state.active.filter((old) => matches(old, chain, b.sender)),
    );
    state.active = state.active.filter((old) => !matches(old, chain, b.sender));
    state.active.push(b);
    await this.save(state);
  }
  private async activeUnlocked(sender: string): Promise<AccountBackup> {
    await this.reconcileUnlocked(sender);
    const chain = await this.client.getChainId(),
      known = await this.committed(sender),
      state = await this.state(),
      own = this.own(chain, sender);
    const b = [...state.active, ...own].find(
      (b) => matches(b, chain, sender) && areCurrent(b, known),
    );
    if (!b && own.length > 0) throw new AccountError(known.record ? "keys_replaced" : "not_here");
    if (!b)
      throw new Error(
        "current hybrid keys unavailable; restore the active backup or recover with the recovery backup",
      );
    return b;
  }
  async assertLegacyMessageSigning(sender: string): Promise<void> {
    return exclusive(this.store, async () => {
      const chain = await this.client.getChainId();
      if (await this.record(sender) || (await this.readPolicy())?.version === 2) throw new Error("This account can't sign messages for sites yet. Sending works.");
      await this.assertLegacyAllowed(chain, sender);
    });
  }
  private async assertLegacyAllowed(chain: string, sender: string): Promise<void> {
    const state = await this.state();
    const bound = (b: AccountBackup) => matches(b, chain, sender);
    if (state.active.some(bound) || state.retained?.some(bound) ||
        state.pending.some(p => bound(p.candidate))) {
      throw new Error("hybrid account state unavailable or transition pending");
    }
    if ((await this.readPolicy())?.version === 2)
      throw new Error("This network doesn't accept the keys of this account. Nothing was sent. The home page of your wallet shows what to do.");
    if (this.account?.address === sender) throw new AccountError("not_here");
  }
  private async signUnlocked(
    tx: XianUnsignedTransaction,
    legacy: XianSigner,
  ): Promise<XianSignedTransaction> {
    const {sender, chain_id: chain} = tx.payload;
    if (chain !== await this.client.getChainId()) throw new Error("wrong account chain");
    if ((await this.state()).pending.some((p) => matches(p.candidate, chain, sender)) && await this.reconcileUnlocked(sender) === "pending")
      throw new Error("The network is changing the keys of this account. Wait a few seconds, then try again.");
    const known = await this.committed(sender), { record } = known;
    if (record !== null || (known.strict && await this.reconcileUnlocked(sender) === "active")) {
      const backup = (await this.state()).active.find(b => matches(b, chain, sender) && areCurrent(b, known))
        ?? await this.activeUnlocked(sender);
      const policy = await this.policy();
      if (backup.policy_version === 2 && policy.version === 1) {
        throw new Error("account policy downgrade refused");
      }
      if (backup.policy_version !== policy.version) {
        // Pin a confirmed upgrade before signing. A stale peer cannot revert it.
        const state = await this.state();
        const index = state.active.findIndex(b => matches(b, chain, sender) && areCurrent(b, known));
        if (index < 0) throw new Error("active account changed while recording policy");
        state.active[index] = { ...backup, policy_version: policy.version };
        await this.save(state);
      }
      return new HybridAccountSigner({ ...backup, policy_version: policy.version }).forRecord(record).signTransaction(tx);
    }
    await this.assertLegacyAllowed(chain, sender);
    if (tx.payload.contract === "_accounts")
      throw new Error("use the verified backup transition flow");
    const address = await legacy.getAddress?.();
    if (address !== tx.payload.sender)
      throw new Error("legacy signer address mismatch");
    return {
      payload: tx.payload,
      metadata: {
        signature: await legacy.signMessage(canonicalizeRuntime(tx.payload)),
      },
    };
  }
}
