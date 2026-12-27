import {
  InjectedXianWallet,
  XIAN_INITIALIZED_EVENT,
  getInjectedXianProvider,
  transactionFailureReason,
  waitForInjectedXianProvider,
  type BroadcastMode,
  type FindInjectedXianProviderOptions,
  type InjectedXianProviderRecord,
  type TransactionSubmission,
  type WaitForInjectedXianProviderOptions,
  type XianInjectionTarget,
  type XianTransactionIntent,
  type XianWalletInfo
} from "@xian-tech/provider";

import type { Toast } from "./toast-react.js";
import { createWalletConnection, type WalletConnectOptions } from "./walletconnect.js";

export type WalletInfo = XianWalletInfo;
export type CallIntent = XianTransactionIntent;

export type SendCallResult = Pick<
  TransactionSubmission, "status" | "submitted" | "admission" | "finalized" | "txHash" | "message" | "receipt"
>;

export interface SendCallOptions {
  mode?: BroadcastMode;
  waitForTx?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  wallet?: InjectedXianWallet;
  target?: XianInjectionTarget;
}

function resolveTarget(target?: XianInjectionTarget): XianInjectionTarget | undefined {
  if (target) {
    return target;
  }
  if (typeof window !== "undefined") {
    return window as unknown as XianInjectionTarget;
  }
  return undefined;
}

function walletFromRecord(
  record: InjectedXianProviderRecord | undefined
): InjectedXianWallet | undefined {
  return record ? InjectedXianWallet.fromRecord(record) : undefined;
}

let connection: InjectedXianWallet | undefined;

/**
 * Offer WalletConnect next to the browser extension. From then on this site's
 * wallet is the one the user picks when connecting, and there always is one to
 * connect. Without a project ID only the extension is offered.
 */
export function enableWalletConnect(options: WalletConnectOptions): void {
  if (options.projectId) connection = new InjectedXianWallet(createWalletConnection(options));
}

/** The site's wallet: the user's pick with WalletConnect enabled, the injected one otherwise. */
export function getInjectedWallet(
  options?: FindInjectedXianProviderOptions
): InjectedXianWallet | undefined {
  if (connection && !options?.target && !options?.id && !options?.predicate) {
    return connection;
  }
  const target = resolveTarget(options?.target);
  if (!target) {
    return undefined;
  }

  const record = getInjectedXianProvider({ ...options, target });
  return walletFromRecord(record);
}

export async function waitForInjectedWallet(
  options?: WaitForInjectedXianProviderOptions
): Promise<InjectedXianWallet | undefined> {
  const existing = getInjectedWallet(options);
  if (existing) {
    return existing;
  }

  const target = resolveTarget(options?.target);
  if (!target) {
    return undefined;
  }

  const providerRecord = await waitForInjectedXianProvider({ ...options, target });
  const wallet = walletFromRecord(providerRecord);
  if (wallet) {
    return wallet;
  }

  const timeoutMs = options?.timeoutMs ?? 0;
  if (timeoutMs <= 0) {
    return getInjectedWallet({ ...options, target });
  }

  const started = Date.now();
  return new Promise((resolve) => {
    const interval = setInterval(() => {
      const found = getInjectedWallet({ ...options, target });
      if (found || Date.now() - started >= timeoutMs) {
        clearInterval(interval);
        resolve(found);
      }
    }, 50);
  });
}

export function isWalletAvailable(options?: FindInjectedXianProviderOptions): boolean {
  return getInjectedWallet(options) != null;
}

async function requireWallet(
  options?: FindInjectedXianProviderOptions
): Promise<InjectedXianWallet> {
  const wallet = getInjectedWallet(options);
  if (!wallet) {
    throw new Error("Xian wallet not detected. Install the Xian browser wallet to continue.");
  }
  return wallet;
}

export async function connectWallet(
  options?: FindInjectedXianProviderOptions
): Promise<string[]> {
  return (await requireWallet(options)).connect();
}

export async function disconnectWallet(
  options?: FindInjectedXianProviderOptions
): Promise<unknown> {
  return (await requireWallet(options)).disconnect();
}

export async function getAccounts(
  options?: FindInjectedXianProviderOptions
): Promise<string[]> {
  return (await requireWallet(options)).getAccounts();
}

export async function getWalletInfo(
  options?: FindInjectedXianProviderOptions
): Promise<WalletInfo> {
  return (await requireWallet(options)).getWalletInfo();
}

export async function signMessage(
  message: string,
  options?: FindInjectedXianProviderOptions
): Promise<string> {
  return (await requireWallet(options)).signMessage(message);
}

const REFUSALS: readonly [RegExp, string][] = [
  [/user rejected the request/i, "You declined this in your wallet."],
  [/approval dismissed/i, "The wallet window was closed before you answered."],
  [/wallet is locked/i, "Your wallet is locked. Unlock it and try again."],
  [/connected to a different chain/i, "Your wallet is on another network than this site. Switch it there and try again."],
  [/from this site (is|are) already pending/i, "Your wallet is still waiting for an answer. Look for its open window."],
  [/changed after this request was reviewed/i, "The account or network in your wallet changed in the meantime. Try again."],
  [/cannot cover the chi_supplied fee/i, "The account has too little XIAN to pay the transaction fee."]
];
/** Provider codes a wallet answers with before it signs anything. */
const REFUSAL_CODES: readonly unknown[] = [4001, 4100, 4200, 4901];
/**
 * The same without a code, which WalletConnect does not carry over from a phone.
 * A contract's own error is one too: it comes from the simulation, and a transaction
 * that ran and failed is answered with its receipt instead.
 */
const REFUSED_BEFORE_SIGNING =
  /^(connect a wallet first|this transaction would fail|walletconnect cannot carry this call|wallet account does not match|\w+Error\()/i;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Why the wallet did not do it, in plain words where the wallet speaks in its own. */
export function walletFailure(error: unknown): Error {
  const message = messageOf(error);
  return new Error(REFUSALS.find(([pattern]) => pattern.test(message))?.[1] ?? message, { cause: error });
}

/** Nobody knows yet whether the transaction ran. Never call it failed: sent again, it could run twice. */
export class UnconfirmedError extends Error {
  override name = "UnconfirmedError";
}

/** The toast for a transaction that did not succeed. */
export function failureNotice(error: unknown, failed: string): Omit<Toast, "id"> {
  return error instanceof UnconfirmedError
    ? { kind: "warning", title: "Not confirmed yet", message: error.message, autoDismissMs: 30_000 }
    : { kind: "error", title: failed, message: walletFailure(error).message };
}

/** What an error of a wallet that was asked to send means: a refusal, or no clear answer. */
export function sendingFailure(error: unknown): Error {
  const message = messageOf(error);
  const refused = REFUSAL_CODES.includes(Object(error).code)
    || REFUSED_BEFORE_SIGNING.test(message)
    || REFUSALS.some(([pattern]) => pattern.test(message));
  return refused
    ? walletFailure(error)
    : new UnconfirmedError(`The transaction may have been sent. Check before you send it again. The wallet reported: ${message}`);
}

/** Send a call through the site's wallet. Rejects with UnconfirmedError when the wallet gave no clear answer. */
export async function sendCall(
  intent: CallIntent,
  options?: SendCallOptions
): Promise<SendCallResult> {
  const wallet = options?.wallet ?? (await requireWallet({ target: options?.target }));
  return wallet.sendCall(intent, {
    mode: options?.mode,
    waitForTx: options?.waitForTx ?? true,
    timeoutMs: options?.timeoutMs ?? 30_000,
    pollIntervalMs: options?.pollIntervalMs
  }).catch((error: unknown) => { throw sendingFailure(error); });
}

/**
 * Transactions supply their simulated chi plus a small margin
 * (`chiToSupply`). When the chain state changes more than that between the
 * estimate and execution (a pool moved, a recipient appeared), the
 * transaction can run out of chi; the node reports "Out of chi.".
 */
export const OUT_OF_CHI_MESSAGE =
  "Out of chi: the chain state changed since the estimate. Review the transaction and try again.";

/** The user-facing text for a failed transaction's message. */
export function txFailureText(message: string): string {
  return /out of chi/i.test(message) ? OUT_OF_CHI_MESSAGE : message;
}

function incompleteCallMessage(result: SendCallResult): string {
  if (result.finalized) return "Transaction execution receipt was unavailable";
  if (result.admission === "rejected") return "Transaction was rejected by the node";
  if (result.submitted === false) return "Transaction was not submitted";
  return "Transaction was not finalized before the timeout";
}

export function sendCallFailureMessage(result: SendCallResult): string | null {
  if (result.finalized && result.receipt) {
    if (result.receipt.success) return null;
    const message = transactionFailureReason(result.receipt.message) ??
      transactionFailureReason(result.message) ?? "Transaction failed";
    return txFailureText(message.trim());
  }
  if (typeof result.message === "string" && result.message.trim()) return result.message;
  return incompleteCallMessage(result);
}

function isUnconfirmed(result: SendCallResult): boolean {
  const refused = result.submitted === false || result.admission === "rejected";
  return !refused && !(result.finalized && result.receipt);
}

export function assertSendCallSucceeded(result: SendCallResult): void {
  if (isUnconfirmed(result)) {
    throw new UnconfirmedError("It was sent, but no block has confirmed it yet. Check before you send it again.");
  }
  const message = sendCallFailureMessage(result);
  if (message) {
    throw new Error(message);
  }
}

export function onAccountsChanged(
  cb: (accounts: string[]) => void,
  options?: FindInjectedXianProviderOptions
): () => void {
  const wallet = getInjectedWallet(options);
  if (!wallet) {
    return () => {};
  }
  const handler = (accounts: unknown) => cb(accounts as string[]);
  wallet.on("accountsChanged", handler);
  return () => wallet.removeListener("accountsChanged", handler);
}

export function onChainChanged(
  cb: (chainId: string) => void,
  options?: FindInjectedXianProviderOptions
): () => void {
  const wallet = getInjectedWallet(options);
  if (!wallet) {
    return () => {};
  }
  const handler = (chainId: unknown) => cb(chainId as string);
  wallet.on("chainChanged", handler);
  return () => wallet.removeListener("chainChanged", handler);
}

export function onInjectedWalletInitialized(
  cb: () => void,
  target?: XianInjectionTarget
): () => void {
  const resolvedTarget = resolveTarget(target);
  if (!resolvedTarget) {
    return () => {};
  }
  resolvedTarget.addEventListener(XIAN_INITIALIZED_EVENT, cb);
  return () => resolvedTarget.removeEventListener(XIAN_INITIALIZED_EVENT, cb);
}
