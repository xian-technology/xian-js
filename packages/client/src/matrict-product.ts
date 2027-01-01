import { inspect } from "./matrict/records.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, invoiceFrame, utf8 } from "./matrict/bytes.js";
import { NO_COMMAS } from "./decimal-input.js";
import { fixed, fixedValueText } from "./numeric.js";
import { chiToSupply, isNativePoolRecordCall } from "./chi.js";
import { base64ToBytes } from "./encoding.js";
import { TxNotFoundError } from "./errors.js";
import { privatePaymentMessage, PrivatePaymentRefused, PrivatePaymentUnknown } from "./private-payment-message.js";
export { privatePaymentMessage, PrivatePaymentRefused, PrivatePaymentUnknown };
import {
  decodeSubmittedTransaction,
  prepareTransaction,
  type PreparedTransaction,
} from "./transaction.js";
import type {
  SimulateRequest,
  TransactionReceipt,
  TransactionSubmission,
  XianSignedTransaction,
} from "./types.js";
import type {
  MatRiCTHistory,
  MatRiCTOperation,
  MatRiCTRequest,
} from "./matrict/types.js";
/** Wallet product boundary. Secrets and proofs run locally, only a public contract call reaches send. */
export interface PrivatePaymentScope {
  chain_id: string;
  pool: "con_native_shielded_pool";
  pool_id: string;
}

export type PrivatePaymentOperation =
  "allowance" | "deposit" | "transfer" | "withdraw";

/**
 * What each pool call needs, rounded up a little. The proof and the record have a fixed size,
 * so the cost hardly moves: current spends used about 43,400 chi before the unused-budget charge.
 */
export const PRIVATE_PAYMENT_CHI = {
  deposit: 5_600,
  transfer: 43_800,
  withdraw: 43_800,
} as const satisfies Record<Exclude<PrivatePaymentOperation, "allowance">, number>;

export interface PrivatePaymentText {
  title: string;
  /** What becomes public, or why the step is needed. */
  note: string;
  /** Said once the transaction is final. */
  done: string;
}
const PAYMENT_TEXT: Record<PrivatePaymentOperation, PrivatePaymentText> = {
  allowance: {
    title: "Step 1 of 2: give permission",
    note: "This lets the private pool take exactly this amount from your public account. Nothing moves yet.",
    done: "Step 1 is done. Continue with step 2 to add the XIAN.",
  },
  deposit: {
    title: "Step 2 of 2: add XIAN",
    note: "Your account and this amount are public. Similar amounts and timing can link a deposit to a withdrawal.",
    done: "Done. The XIAN is in the private balance.",
  },
  transfer: {
    title: "Pay privately",
    note: "The amount and the receiver stay private on chain. The fee payer and time are public. Anyone with the invoice can recognize the payment.",
    done: "Payment sent.",
  },
  withdraw: {
    title: "Withdraw XIAN",
    note: "The amount, receiving account, fee payer and time are public. Reusing an address can link withdrawals.",
    done: "Done. The XIAN is on the public account.",
  },
};
const EMPTY_PAYMENT_TEXT: Partial<Record<PrivatePaymentOperation, PrivatePaymentText>> = {
  allowance: {
    title: "Remove the permission",
    note: "The private pool can then no longer take XIAN from your public account.",
    done: "Permission removed.",
  },
  deposit: {
    title: "Prepare for spending",
    note: "A payment always uses two private pieces. An empty deposit costs a fee and is public. Waiting for another private payment can avoid this step.",
    done: "Done. You can spend your private XIAN now.",
  },
};
/** The same words in every wallet. */
export function describePrivatePayment({ op, amount, poolActivity }: {
  op: PrivatePaymentOperation; amount: string; poolActivity?: PoolActivity;
}): PrivatePaymentText {
  const text = (amount === "0" ? EMPTY_PAYMENT_TEXT[op] : undefined) ?? PAYMENT_TEXT[op];
  if (!poolActivity || (op !== "transfer" && op !== "withdraw")) return text;
  const { outputs, pairs } = poolActivity;
  const warning = outputs <= 100 || pairs <= 50 ? " Limited pool activity." : "";
  return { ...text, note: text.note + warning +
    ` The pool has ${outputs} outputs and ${pairs} co-created pairs. These counts do not tell you how many independent owners there are.` };
}
interface PoolActivity { outputs: number; pairs: number }

/** The estimate for a pool allowance needs a node; this is what one costs at most (266 chi measured). */
const ALLOWANCE_CHI = 300;

/** The public XIAN of the account that pays the fee, in atomic units. */
export interface PublicXian {
  balance: string;
  allowance: string;
}

export interface PrivatePaymentIntent {
  op: PrivatePaymentOperation;
  /** Decimal integer in the native pool's atomic units. */
  amount: string;
  recipient: string;
  /** Explicit execution budget, or opt-in validating-node estimation for a pool allowance. */
  chi: number | "estimate";
}
export interface PrivatePaymentReview extends Omit<PrivatePaymentIntent, "chi"> {
  poolActivity?: PoolActivity;
  chi: number;
  /** Chi per XIAN, or null when the node did not say. */
  chiRate: number | string | null;
  id: string;
  sender: string;
  scope: PrivatePaymentScope;
  height: string;
}
export interface PrivatePaymentCall {
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
}
export interface PrivatePaymentReceipt {
  failed?: boolean;
  hash: string;
  finalized: boolean;
}
export interface PrivatePaymentEngineResult {
  ok: boolean;
  error?: string;
  backup?: unknown;
  invoice?: string;
  balance?: unknown;
  spendable?: string;
  transaction?: PrivatePaymentCall;
}
export type PrivatePaymentEngineRequest = MatRiCTRequest;
export interface PrivatePaymentHost {
  scope: PrivatePaymentScope;
  sender: string;
  /** Checks unlock generation, account, selected network and trusted checkpoint. */
  current(): Promise<void>;
  read(): Promise<string | null>;
  /** Atomic compare and save. Rejects after another window or device session updates this wallet. */
  save(previous: string | null, next: string): Promise<void>;
  /** Validates a complete history against a locally trusted finalized checkpoint. */
  checkpoint?(): Promise<string>;
  history(): Promise<{ height: string; history: MatRiCTHistory }>;
  execute(
    request: PrivatePaymentEngineRequest,
  ): Promise<PrivatePaymentEngineResult>;
  feeCap(): Promise<number>;
  /** Chi per XIAN, only to show what the fee costs. */
  chiRate?(): Promise<number | bigint | null>;
  /** Public XIAN of the sender. */
  funds?(): Promise<PublicXian>;
  estimateChi?(sender: string, call: PrivatePaymentCall, maxTxChi: number): Promise<number>;
  send(call: PrivatePaymentCall, chi: number): Promise<PrivatePaymentReceipt>;
}

/** What a person is told when a single note stops a payment. Wallets offer the empty deposit next to it. */
export const PRIVATE_XIAN_ONE_PIECE = "Your private XIAN is in one piece, and a payment needs two. Prepare it for spending first.";

/** The engine's own words are a contract: every implementation answers with them, and tools tell errors apart by them. */
const ENGINE_ERRORS = new Map([
  ["private balance does not cover this amount", "Not enough private XIAN for this amount."],
  ["a second private note is required", PRIVATE_XIAN_ONE_PIECE],
  ["no two private notes cover this amount", "Your balance covers this amount, but one payment cannot. Send a smaller amount."],
  ["at least 100 distinct funded ledger notes are required", "The private pool is still too small to hide a payment. It needs at least 100 notes."],
  ["wallet password, backup or scope is incorrect", "That password is not right, or the backup belongs to another network."],
  ["one-time invoice has already been used", "This invoice has already been used. Ask for a new one."],
  ["invoice belongs to another pool", "This invoice belongs to another network."],
  ["finalized note history changed", "The private payment history changed. Refresh your balance before trying again."],
  ["invalid encrypted wallet", "This is not a backup of a private wallet."],
  ["use a backup password of at least 12 characters", "Use a password of at least 12 characters."],
]);

/** What a person is told when the private engine refuses. */
export function engineError(error: string | undefined, fallback: string): Error {
  return Error(ENGINE_ERRORS.get(error ?? "") ?? fallback);
}

function poolAllowance(atoms: string): PrivatePaymentCall {
  const digits = atoms.padStart(9, "0");
  return {
    contract: "currency",
    function: "approve",
    kwargs: {
      to: "con_native_shielded_pool",
      amount: fixed(digits.slice(0, -8) + "." + digits.slice(-8)),
    },
  };
}

/** Calls whose fee payer authorizes a native pool movement or changes its allowance. */
export function isPrivatePaymentCall(call: { contract: string; function: string; kwargs?: Record<string, unknown> }): boolean {
  return isNativePoolRecordCall(call) || (
    call.contract === "currency" && call.function === "approve" && call.kwargs?.to === "con_native_shielded_pool"
  );
}

export function requirePrivatePaymentChi(chi: number, maxTxChi: number): void {
  if (!Number.isSafeInteger(maxTxChi) || maxTxChi < 1)
    throw Error("The validating node returned an invalid private transaction chi limit");
  if (!Number.isSafeInteger(chi) || chi < 1 || chi > maxTxChi)
    throw Error(`The fee budget must be an integer from 1 to ${maxTxChi} chi on this chain`);
}

interface PrivateAllowanceEstimator {
  estimateChi(request: SimulateRequest): Promise<{
    estimated: number;
    simulation?: Record<string, unknown>;
  }>;
}

/** Simulate only an unsigned allowance at the explicitly selected validating node. */
export async function quotePrivatePaymentChi(
  client: PrivateAllowanceEstimator,
  sender: string,
  call: PrivatePaymentCall,
  maxTxChi: number,
): Promise<{ estimated: number; supply: number }> {
  const { kwargs } = call;
  const amount = fixedValueText(kwargs?.amount);
  if (
    !/^[0-9a-f]{64}$/.test(sender) ||
    call.contract !== "currency" ||
    call.function !== "approve" ||
    kwargs?.to !== "con_native_shielded_pool" ||
    Object.keys(kwargs).length !== 2 ||
    !amount ||
    Object.keys(kwargs.amount as object).length !== 1
  ) {
    throw Error("Only a canonical public native pool allowance can be estimated");
  }
  nativeUnits(amount, 8, true);
  const canonical = fixed(amount);
  if (canonical.__fixed__ !== amount) throw Error("Noncanonical native pool allowance");
  // Construct the complete RPC input from validated primitives, never from a wallet draft.
  const { estimated, simulation } = await client.estimateChi({
    sender, contract: "currency", function: "approve",
    kwargs: { to: "con_native_shielded_pool", amount: canonical },
  });
  if (
    simulation?.status !== 0 ||
    (simulation.chi_used !== estimated && simulation.chi_used !== String(estimated))
  ) {
    throw Error("Validating node returned an unsuccessful or malformed allowance simulation");
  }
  requirePrivatePaymentChi(estimated, maxTxChi);
  return { estimated, supply: chiToSupply(estimated, maxTxChi) };
}

export async function estimatePrivatePaymentChi(
  client: PrivateAllowanceEstimator,
  sender: string,
  call: PrivatePaymentCall,
  maxTxChi: number,
): Promise<number> {
  return (await quotePrivatePaymentChi(client, sender, call, maxTxChi)).supply;
}

/** An amount as a person types it. */
export function parsePrivateXianAmount(
  text: string,
  decimals = 8,
  allowZero = false,
): string {
  if (text.includes(",")) throw Error(NO_COMMAS);
  return nativeUnits(text.trim(), decimals, allowZero);
}

function nativeUnits(text: string, decimals: number, allowZero: boolean): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    throw Error("Invalid native XIAN denomination");
  if (!/^(0|[1-9][0-9]{0,19})(?:\.[0-9]+)?$/.test(text))
    throw Error("Enter a positive XIAN amount, like 1000 or 0.5");
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > decimals)
    throw Error("Amount exceeds native XIAN precision");
  const units = BigInt(whole! + fraction.padEnd(decimals, "0"));
  if ((!allowZero && units < 1n) || units > 0x7fffffffffffffffn)
    throw Error("Amount outside the native payment range");
  return units.toString();
}

/** Display atomic native XIAN units exactly, including aggregate balances above one note's limit. */
export function formatPrivateXianAmount(atoms: string): string {
  if (typeof atoms !== "string" || !/^(0|[1-9][0-9]*)$/.test(atoms))
    throw Error("Invalid atomic XIAN amount");
  const digits = atoms.padStart(9, "0");
  const fraction = digits.slice(-8).replace(/0+$/, "");
  return digits.slice(0, -8) + (fraction ? "." + fraction : "");
}

export const PRIVATE_XIAN_INVOICE_FILE_MAX_BYTES = 32_768;

/** Read the public ASCII envelope. The local prover checks its network and recipient keys at payment review. */
export function readPrivateXianInvoice(text: string): string {
  if (typeof text !== "string" || text.length > PRIVATE_XIAN_INVOICE_FILE_MAX_BYTES)
    throw Error("Choose a one-time XIAN invoice file of at most 32 KiB");
  const invoice = text.replace(/\r?\n$/, "");
  try {
    invoiceFrame(invoice);
  } catch {
    throw Error("Expected one complete xmi1: private XIAN invoice");
  }
  return invoice;
}

/** Public comparison code for a one-time destination. Share privately with its payer. */
export function privateXianInvoiceFingerprint(text: string): string {
  return hex(sha256(utf8(readPrivateXianInvoice(text))));
}

function packedBackup(value: unknown): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Missing encrypted private wallet backup");
  return JSON.stringify(value);
}

/** Chi in atomic XIAN, rounded up to whole cents so that the text stays short. */
function feeAtoms(chi: number, chiRate: number | bigint): bigint {
  const rate = BigInt(chiRate);
  return ((BigInt(chi) * 100n + rate - 1n) / rate) * 1_000_000n;
}

/** Who a payment goes to. A withdrawal without an account goes to the wallet's own one. */
function paymentDestination({ op, recipient }: PrivatePaymentIntent, sender: string): string {
  if (op === "allowance" && recipient) throw Error("Invalid payment destination");
  if (op === "transfer" && !recipient) throw Error("Enter the invoice of the receiver.");
  if (op !== "withdraw") return recipient;
  const account = recipient || sender;
  if (!/^[0-9a-f]{64}$/.test(account)) throw Error("This is not the address of a XIAN account.");
  return account;
}
function requirePublicXian({ op, amount }: PrivatePaymentIntent, chi: number, chiRate: number | bigint, funds: PublicXian): void {
  const deposits = op === "deposit" || (op === "allowance" && amount !== "0");
  // The deposit follows its allowance: checking both at once spares the fee of the first.
  const fee = feeAtoms(op === "allowance" && deposits ? chi + PRIVATE_PAYMENT_CHI.deposit : chi, chiRate);
  const moved = deposits ? BigInt(amount) : 0n;
  if (BigInt(funds.balance) >= moved + fee) return;
  const has = `Your public account has ${formatPrivateXianAmount(funds.balance)} XIAN.`;
  const cost = formatPrivateXianAmount(String(fee));
  throw Error(
    moved
      ? `${has} You need ${formatPrivateXianAmount(amount)} XIAN, plus up to ${cost} XIAN for network fees.`
      : `${has} The network fee can be up to ${cost} XIAN.`,
  );
}

/** Zero revokes an allowance. An empty deposit to oneself adds the second note a payment needs. */
function mayBeEmpty({ op, recipient }: Pick<PrivatePaymentIntent, "op" | "recipient">): boolean {
  return op === "allowance" || (op === "deposit" && !recipient);
}

export class PrivatePaymentSession {
  private review: {
    view: PrivatePaymentReview;
    call: PrivatePaymentCall;
    backup: string;
  } | null = null;
  private tail: Promise<void> = Promise.resolve();
  private cancellation = 0;
  constructor(private readonly host: PrivatePaymentHost) {}

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn);
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  private async run(
    op: MatRiCTOperation,
    password: string,
    previous: string | null,
    fields: Pick<MatRiCTRequest, "amount" | "recipient" | "history"> = {},
  ): Promise<PrivatePaymentEngineResult> {
    await this.host.current();
    const result = await this.host.execute({
      version: 1,
      op,
      password,
      scope: this.host.scope,
      ...fields,
      ...(previous === null ? {} : { backup: JSON.parse(previous) }),
    });
    if (!result.ok) throw engineError(result.error, "Private payment failed");
    await this.host.current();
    return result;
  }
  private async stored(): Promise<string> {
    await this.host.current();
    const value = await this.host.read();
    if (!value) throw Error("Create or restore a private wallet first");
    return value;
  }
  private async save(previous: string | null, next: unknown): Promise<string> {
    const box = packedBackup(next);
    await this.host.current();
    await this.host.save(previous, box);
    return box;
  }
  /** Offline operations; only encrypted boxes leave the local engine. */
  create(password: string): Promise<void> {
    return this.exclusive(async () => {
      await this.host.current();
      if ((await this.host.read()) !== null)
        throw Error("Private wallet already exists for this pool");
      await this.save(null, (await this.run("create", password, null)).backup);
    });
  }
  restore(password: string, file: string): Promise<void> {
    return this.exclusive(async () => {
      await this.host.current();
      const current = await this.host.read();
      if (current !== null && current !== file)
        throw Error("A private wallet already exists for this pool");
      const restored = await this.run("restore", password, file);
      await this.save(current, restored.backup ?? file);
    });
  }
  exportBackup(): Promise<string> {
    return this.stored();
  }
  invoice(password: string): Promise<string> {
    return this.exclusive(async () => {
      const previous = await this.stored();
      const result = await this.run("invoice", password, previous);
      if (typeof result.invoice !== "string" || !result.invoice)
        throw Error("Missing private payment invoice");
      await this.save(previous, result.backup);
      return result.invoice;
    });
  }
  private async sync(password: string) {
    const previous = await this.stored();
    const { height, history } = await this.host.history();
    const result = await this.run("sync", password, previous, { history });
    const backup = await this.save(previous, result.backup ?? previous);
    return { height, backup, balance: result.balance, spendable: result.spendable };
  }
  balance(password: string): Promise<{ height: string; balance: unknown; spendable?: string }> {
    return this.exclusive(async () => {
      const { height, backup, balance, spendable } = await this.sync(password);
      return {
        height,
        ...(spendable === undefined ? {} : { spendable }),
        balance:
          balance ?? (await this.run("balance", password, backup)).balance,
      };
    });
  }
  prepare(
    password: string,
    draft: PrivatePaymentIntent,
  ): Promise<PrivatePaymentReview> {
    const { op, amount, recipient, chi } = draft;
    const intent = { op, amount, recipient, chi };
    const revision = this.cancellation;
    return this.exclusive(async () => {
      this.review = null;
      if (
        !/^(0|[1-9][0-9]{0,19})$/.test(intent.amount) ||
        (intent.amount === "0" && !mayBeEmpty(intent)) ||
        BigInt(intent.amount) > 0x7fffffffffffffffn
      )
        throw Error("Invalid positive atomic XIAN amount");
      if (intent.chi === "estimate") {
        if (intent.op !== "allowance")
          throw Error("Only a public allowance can be estimated before approval");
        if (!this.host.estimateChi) throw Error("Fee estimation is unavailable");
      } else if (!Number.isSafeInteger(intent.chi) || intent.chi < 1) {
        throw Error("Enter an exact positive maximum chi");
      }
      intent.recipient = paymentDestination(intent, this.host.sender);
      const backup = await this.stored();
      const maxTxChi = await this.host.feeCap();
      requirePrivatePaymentChi(intent.chi === "estimate" ? 1 : intent.chi, maxTxChi);
      const chiRate = await this.chiRate();
      await this.checkFunds(intent, chiRate);
      let height: string;
      let poolActivity: PoolActivity | undefined;
      let call: PrivatePaymentCall,
        saved = backup;
      if (intent.op === "allowance") {
        height = this.host.checkpoint ? await this.host.checkpoint() : (await this.host.history()).height;
        call = poolAllowance(intent.amount);
      } else {
        const current = await this.host.history();
        height = current.height;
        const history = current.history;
        if (intent.op === "transfer" || intent.op === "withdraw")
          poolActivity = {
            outputs: history.notes.length,
            pairs: history.notes.reduce((n, row) => n + Number(row.delivery.output_index === 0), 0),
          };
        const result = await this.run(intent.op, password, backup, {
          amount: intent.amount,
          ...(intent.recipient ? { recipient: intent.recipient } : {}),
          history,
        });
        const payment = result.transaction;
        if (
          !payment ||
          payment.contract !== this.host.scope.pool ||
          payment.function !== (intent.op === "transfer" ? "pay" : intent.op) ||
          typeof payment.kwargs?.record !== "string" ||
          Object.keys(payment.kwargs).length !== 1
        )
          throw Error(
            "Local prover returned an unexpected native payment call",
          );
        const publicRecord = inspect(payment.kwargs.record);
        if (
          publicRecord.operation !== payment.function ||
          (publicRecord.operation !== "pay" &&
            publicRecord.amount !== intent.amount) ||
          (publicRecord.operation === "withdraw" &&
            publicRecord.recipient !== intent.recipient)
        )
          throw Error("Private record does not match the reviewed payment");
        call = payment;
        if (result.backup !== undefined)
          saved = await this.save(backup, result.backup);
      }
      let budget = intent.chi;
      if (budget === "estimate") {
        const checkFresh = async () => {
          if ((await this.stored()) !== saved)
            throw Error("Private wallet changed during estimation");
          await this.host.current();
          if (revision !== this.cancellation) throw Error("Fee estimate cancelled");
        };
        await checkFresh();
        // The RPC adapter receives an independent public object; the approved call stays local.
        budget = await this.host.estimateChi!(this.host.sender, poolAllowance(intent.amount), maxTxChi);
        requirePrivatePaymentChi(budget, maxTxChi);
        await checkFresh();
      }
      if (revision !== this.cancellation) throw Error("Payment review cancelled");
      const view = {
        ...intent,
        ...(poolActivity ? {poolActivity} : {}),
        chi: budget,
        chiRate: typeof chiRate === "bigint" ? String(chiRate) : chiRate,
        recipient:
          intent.op === "allowance" ? this.host.scope.pool : intent.recipient,
        id: globalThis.crypto.randomUUID(),
        scope: { ...this.host.scope },
        height,
        sender: this.host.sender,
      };
      this.review = { view, call, backup: saved };
      return { ...view, scope: { ...view.scope } };
    });
  }
  /** A node that cannot tell the rate does not stop the payment: the review then shows chi alone. */
  private async chiRate(): Promise<number | bigint | null> {
    return (await this.host.chiRate?.().catch(() => null)) ?? null;
  }
  /** Only a hint, before the slow proof: the node still decides about the payment itself. */
  private async checkFunds(intent: PrivatePaymentIntent, chiRate: number | bigint | null): Promise<void> {
    const funds = chiRate ? await this.host.funds?.().catch(() => null) : null;
    if (chiRate && funds)
      requirePublicXian(intent, intent.chi === "estimate" ? ALLOWANCE_CHI : intent.chi, chiRate, funds);
  }
  /** What the pool may take from the sender now. The fee cap is read first because that verifies the node. */
  allowance(): Promise<string> {
    return this.exclusive(async () => {
      await this.host.feeCap();
      if (!this.host.funds) throw Error("Cannot read the public allowance");
      const { allowance } = await this.host.funds();
      await this.host.current();
      return allowance;
    });
  }
  approve(id: string): Promise<PrivatePaymentReceipt> {
    return this.exclusive(async () => {
      const pending = this.review;
      this.review = null;
      if (!pending || pending.view.id !== id)
        throw Error("Review this private payment again");
      const revision = this.cancellation;
      requirePrivatePaymentChi(pending.view.chi, await this.host.feeCap());
      if ((await this.stored()) !== pending.backup)
        throw Error("Private wallet changed after review");
      await this.host.current();
      if (revision !== this.cancellation) throw Error("Payment review cancelled");
      return this.host.send(pending.call, pending.view.chi);
    });
  }
  cancel(): void {
    this.cancellation++;
    this.review = null;
  }
}

/** An explicit operator-selected validating endpoint. The chain cannot silently enable this trust. */
export interface PrivateNodePin {
  version: 1;
  trust: "validating-node";
  rpc_url: string;
  chain_id: string;
  pool_id: string;
  first_block_hash: string;
  height?: string;
  app_hash?: string;
}
export interface PendingPrivatePayment {
  hash: string;
  wire: string;
}
export type StoredPrivateProfile = {
  verified?: true;
  pending?: PendingPrivatePayment;
  network: string;
  pin: PrivateNodePin;
  backup: string | null;
};
const INVALID_NODE_PIN = "This is not a validating node profile. Paste the complete JSON from its operator.";
function parsePinText(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    throw Error(INVALID_NODE_PIN);
  }
}
export function parsePrivateNodePin(raw: unknown): PrivateNodePin {
  const p = typeof raw === "string" ? parsePinText(raw) : raw;
  if (
    !p ||
    p.version !== 1 ||
    p.trust !== "validating-node" ||
    typeof p.chain_id !== "string" ||
    !/^[\x21-\x7e]{1,50}$/.test(p.chain_id) ||
    typeof p.pool_id !== "string" ||
    !/^[0-9a-f]{64}$/.test(p.pool_id) ||
    typeof p.first_block_hash !== "string" ||
    !/^[0-9a-f]{64}$/.test(p.first_block_hash) ||
    typeof p.rpc_url !== "string"
  )
    throw Error(INVALID_NODE_PIN);
  const url = new URL(p.rpc_url);
  const loop = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loop)) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw Error("Use HTTPS or your loopback validating node");
  if (
    (p.height !== undefined || p.app_hash !== undefined) &&
    (typeof p.height !== "string" ||
      !/^[1-9][0-9]{0,18}$/.test(p.height) ||
      typeof p.app_hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(p.app_hash))
  )
    throw Error("Invalid finalized height and app hash");
  return {
    version: 1,
    trust: "validating-node",
    rpc_url: url.href,
    chain_id: p.chain_id,
    pool_id: p.pool_id,
    first_block_hash: p.first_block_hash,
    ...(p.height === undefined
      ? {}
      : { height: p.height, app_hash: p.app_hash }),
  };
}
export function parsePrivateProfiles(raw: unknown): StoredPrivateProfile[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 128)
    throw Error("Invalid private wallet profiles");
  const seen = new Set<string>();
  return raw.map((item) => {
    if (
      !item ||
      typeof item.network !== "string" ||
      !item.network ||
      seen.has(item.network) ||
      (item.backup !== null &&
        (typeof item.backup !== "string" || !item.backup))
    )
      throw Error("Damaged private wallet storage");
    seen.add(item.network);
    if (
      item.pending !== undefined &&
      (!item.pending ||
        typeof item.pending.hash !== "string" ||
        !/^[0-9A-F]{64}$/.test(item.pending.hash) ||
        typeof item.pending.wire !== "string" ||
        !item.pending.wire.length ||
        item.pending.wire.length > 1048576)
    )
      throw Error("Invalid pending private transaction");
    return {
      ...(item.pending
        ? { pending: { hash: item.pending.hash, wire: item.pending.wire } }
        : {}),
      ...(item.verified === true ? { verified: true as const } : {}),
      network: item.network,
      pin: parsePrivateNodePin(item.pin),
      backup: item.backup,
    };
  });
}
export interface PrivateWalletIdentity {
  network: string;
  rpcUrl: string;
  expectedChain?: string;
  sender: string;
  lease: string;
}
export type PrivateWalletCommand =
  | { action: "status" | "allowance" }
  /** Without a file, the profile is read from the node the wallet uses. The person must have agreed to trust it. */
  | { action: "configure"; file?: string }
  | { action: "create" | "invoice" | "balance"; password: string }
  | { action: "restore"; password: string; file: string }
  | {
      action: "restoreOffline";
      password: string;
      file: string;
      profile: string;
    }
  | { action: "export" | "cancel" | "resume" }
  | { action: "prepare"; password: string; intent: PrivatePaymentIntent }
  | { action: "approve"; id: string };
export interface PrivateWalletResult {
  pendingHash?: string;
  /** The node the wallet uses, which is the one to trust. */
  node?: string;
  /** Atomic XIAN the pool may take from the public account. */
  allowance?: string;
  configured?: boolean;
  exists?: boolean;
  scope?: PrivatePaymentScope;
  invoice?: string;
  backup?: string;
  balance?: unknown;
  spendable?: string;
  height?: string;
  review?: PrivatePaymentReview;
  receipt?: PrivatePaymentReceipt;
}
export interface PrivateWalletPlatform {
  identity(): Promise<PrivateWalletIdentity>;
  read(network: string): Promise<StoredPrivateProfile | null>;
  save(
    network: string,
    previous: StoredPrivateProfile | null,
    next: StoredPrivateProfile,
  ): Promise<void>;
  feeCap(pin: PrivateNodePin): Promise<number>;
  chiRate?(): Promise<number | bigint | null>;
  funds?(sender: string): Promise<PublicXian>;
  /** Reads the private pool of a node the person has decided to trust. */
  discover?(rpcUrl: string): Promise<Pick<PrivateNodePin, "chain_id" | "pool_id" | "first_block_hash">>;
  checkpoint?(pin: PrivateNodePin): Promise<string>;
  history(pin: PrivateNodePin): ReturnType<PrivatePaymentHost["history"]>;
  execute: PrivatePaymentHost["execute"];
  /** Choose the pinned node locally, then guard immediately before disclosing the public allowance. */
  estimateChi?(
    sender: string,
    call: PrivatePaymentCall,
    pin: PrivateNodePin,
    current: () => Promise<void>,
    maxTxChi: number,
  ): Promise<number>;
  send(
    call: PrivatePaymentCall,
    chi: number,
    current: () => Promise<void>,
    beforeBroadcast: (p: PreparedTransaction) => Promise<void>,
  ): Promise<PrivatePaymentReceipt>;
  recover(
    pending: PendingPrivatePayment,
    pin: PrivateNodePin,
    sender: string,
    current: () => Promise<void>,
  ): Promise<PrivatePaymentReceipt>;
}
/** One host per unlocked UI/worker. Replacing the host invalidates every outstanding review. */
export class PrivateWalletProduct {
  private active?: {
    identity: string;
    pin: string;
    session: PrivatePaymentSession;
  };
  private tail: Promise<void> = Promise.resolve();
  private cancellation = 0;
  constructor(private readonly platform: PrivateWalletPlatform) {}
  run(command: PrivateWalletCommand): Promise<PrivateWalletResult> {
    if (command.action === "cancel") {
      this.cancellation++;
      this.active?.session.cancel();
    }
    const revision = this.cancellation;
    const run = this.tail.then(() => this.dispatch(command, revision));
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  private async selectedNode(rpcUrl: string): Promise<PrivateNodePin> {
    if (!this.platform.discover) throw Error("Choose a network profile file.");
    return {
      version: 1,
      trust: "validating-node",
      rpc_url: rpcUrl,
      ...(await this.platform.discover(rpcUrl)),
    };
  }
  private async dispatch(
    cmd: PrivateWalletCommand,
    revision: number,
  ): Promise<PrivateWalletResult> {
    const host = this.platform,
      user = await host.identity(),
      identity = JSON.stringify(user);
    const record = await host.read(user.network);
    const bound =
      !!record &&
      record.pin.rpc_url === new URL(user.rpcUrl).href &&
      (!user.expectedChain || user.expectedChain === record.pin.chain_id);
    if (cmd.action === "status")
      return {
        ...(record?.pending ? { pendingHash: record.pending.hash } : {}),
        node: user.rpcUrl,
        configured: bound,
        exists: !!record?.backup,
        ...(record
          ? {
              scope: {
                chain_id: record.pin.chain_id,
                pool: "con_native_shielded_pool",
                pool_id: record.pin.pool_id,
              },
            }
          : {}),
      };
    if (cmd.action === "configure" || cmd.action === "restoreOffline") {
      // Another node of the same pool can finish the payment, so choosing one stays possible.
      if (record?.pending && cmd.action === "restoreOffline")
        throw Error(
          "Resolve the previously approved private transaction before changing the profile",
        );
      const pin = parsePrivateNodePin(
        cmd.action === "configure"
          ? (cmd.file ?? (await this.selectedNode(user.rpcUrl)))
          : cmd.profile,
      );
      if (
        pin.rpc_url !== new URL(user.rpcUrl).href ||
        (user.expectedChain && user.expectedChain !== pin.chain_id)
      )
        throw Error(
          "Private profile does not match the selected wallet network",
        );
      if (
        (record?.backup || record?.pending) &&
        (record.pin.chain_id !== pin.chain_id ||
          record.pin.pool_id !== pin.pool_id ||
          record.pin.first_block_hash !== pin.first_block_hash)
      )
        throw Error("An existing private wallet is bound to a different pool");
      let backup = record?.backup ?? null;
      if (cmd.action === "configure") {
        await (host.checkpoint?.(pin) ?? host.history(pin));
      } else {
        if (backup !== null && backup !== cmd.file)
          throw Error("A private wallet already exists for this pool");
        const scope = {
          pool: "con_native_shielded_pool" as const,
          chain_id: pin.chain_id,
          pool_id: pin.pool_id,
        };
        const result = await host.execute({
          version: 1,
          op: "restore",
          scope,
          password: cmd.password,
          backup: JSON.parse(cmd.file),
        });
        if (!result.ok)
          throw engineError(result.error, "Private backup failed authentication");
        backup = packedBackup(result.backup);
      }
      if (identity !== JSON.stringify(await host.identity()))
        throw Error("Wallet changed during network verification");
      await host.save(user.network, record, {
        ...(record?.pending ? { pending: record.pending } : {}),
        ...(cmd.action === "configure" ? { verified: true as const } : {}),
        network: user.network,
        pin,
        backup,
      });
      this.active = undefined;
      return { configured: true, exists: !!backup };
    }
    if (!record)
      throw Error(
        "Private XIAN is disabled. Turn it on first.",
      );
    if (!bound)
      throw Error("Private XIAN was turned on for another node. Turn it on again for this one.");
    const pinKey = JSON.stringify(record.pin);
    const guard = async (requireNoPending = false) => {
      const currentIdentity = await host.identity();
      const profile = await host.read(user.network);
      if (identity !== JSON.stringify(currentIdentity) || pinKey !== JSON.stringify(profile?.pin))
        throw Error("Wallet locked, private profile or fee payer changed");
      if (requireNoPending && profile?.pending)
        throw Error("Resolve the previously approved private transaction first");
    };
    const stopWaiting = async (hash: string, settled = true) => {
      await guard();
      const latest = await host.read(user.network);
      if (latest?.pending?.hash !== hash.toUpperCase())
        throw Error("Private receipt does not match pending transaction");
      if (!settled) return;
      const { pending: _, ...next } = latest;
      await host.save(user.network, latest, next);
    };
    const settle = async (outcome: Promise<PrivatePaymentReceipt>, pendingHash: () => string | undefined) => {
      try {
        const receipt = await outcome;
        await stopWaiting(receipt.hash, receipt.finalized);
        return receipt;
      } catch (error) {
        if (error instanceof PrivatePaymentRefused) {
          await stopWaiting(error.hash);
          throw error;
        }
        const hash = pendingHash();
        if (hash) throw new PrivatePaymentUnknown(hash);
        throw error;
      }
    };
    if (cmd.action === "resume") {
      if (!record.pending) throw Error("No pending private transaction");
      const pending = record.pending;
      const resume = async () => {
        await (host.checkpoint?.(record.pin) ?? host.history(record.pin));
        await guard();
        return host.recover(pending, record.pin, user.sender, guard);
      };
      return { receipt: await settle(resume(), () => pending.hash) };
    }
    if (
      record.pending &&
      (cmd.action === "prepare" || cmd.action === "approve")
    )
      throw Error("Resolve the previously approved private transaction first");
    if (
      !this.active ||
      this.active.identity !== identity ||
      this.active.pin !== pinKey
    ) {
      const current = guard;
      const estimateChi = host.estimateChi?.bind(host);
      const estimateGuard = () => guard(true);
      const session = new PrivatePaymentSession({
        sender: user.sender,
        scope: {
          chain_id: record.pin.chain_id,
          pool: "con_native_shielded_pool",
          pool_id: record.pin.pool_id,
        },
        current,
        read: async () => (await host.read(user.network))?.backup ?? null,
        save: async (previous, backup) => {
          const latest = await host.read(user.network);
          if (
            !latest ||
            latest.backup !== previous ||
            JSON.stringify(latest.pin) !== pinKey
          )
            throw Error("Private wallet changed");
          await host.save(user.network, latest, { ...latest, backup });
        },
        feeCap: async () => {
          await guard(true);
          const limit = await host.feeCap(record.pin);
          await guard(true);
          return limit;
        },
        ...(host.chiRate ? { chiRate: () => host.chiRate!() } : {}),
        ...(host.funds ? { funds: () => host.funds!(user.sender) } : {}),
        checkpoint: host.checkpoint ? () => host.checkpoint!(record.pin) : undefined,
        history: () => host.history(record.pin),
        execute: (req) => host.execute(req),
        estimateChi: estimateChi && (async (sender, call, maxTxChi) => {
          await estimateGuard();
          const budget = await estimateChi(sender, call, record.pin, estimateGuard, maxTxChi);
          await estimateGuard();
          return budget;
        }),
        send: async (call, chi) => {
          await current();
          let pendingHash: string | undefined;
          const beforeBroadcast = async (prepared: PreparedTransaction) => {
            await current();
            const latest = await host.read(user.network);
            if (!latest || latest.pending)
              throw Error("Another private transaction is pending");
            await host.save(user.network, latest, {
              ...latest,
              pending: { hash: prepared.txHash, wire: prepared.rpcBase64 },
            });
            pendingHash = prepared.txHash;
            await current();
          };
          return settle(host.send(call, chi, current, beforeBroadcast), () => pendingHash);
        },
      });
      this.active = { identity, pin: pinKey, session };
    }
    const { session } = this.active;
    switch (cmd.action) {
      case "create":
        await session.create(cmd.password);
        return { exists: true };
      case "restore":
        await session.restore(cmd.password, cmd.file);
        return { exists: true };
      case "export":
        return { backup: await session.exportBackup() };
      case "invoice":
        // Offline imports authenticate the backup, not the operator's node.
        if (!record.verified) await (host.checkpoint?.(record.pin) ?? host.history(record.pin));
        return { invoice: await session.invoice(cmd.password) };
      case "allowance":
        return { allowance: await session.allowance() };
      case "balance":
        return await session.balance(cmd.password);
      case "prepare":
        if (revision !== this.cancellation) throw Error("Payment review cancelled");
        return { review: await session.prepare(cmd.password, cmd.intent) };
      case "approve":
        return { receipt: await session.approve(cmd.id) };
      case "cancel":
        session.cancel();
        return {};
    }
  }
}

/** The whole atomic units in a public amount, which can have up to 30 decimals. */
function atoms(value: unknown): string {
  const [whole, fraction = ""] = fixed(fixedValueText(value) ?? String(value ?? 0)).__fixed__.split(".");
  return String(BigInt(whole + fraction.slice(0, 8).padEnd(8, "0")));
}
/** Reads what the public account holds and what the pool may take from it. */
export async function readPublicXian(
  read: (contract: string, variable: string, keys: string[]) => Promise<unknown>,
  sender: string,
): Promise<PublicXian> {
  const [balance, allowance] = await Promise.all([
    read("currency", "balances", [sender]),
    read("currency", "approvals", [sender, "con_native_shielded_pool"]),
  ]);
  return { balance: atoms(balance), allowance: atoms(allowance) };
}

export function privateHistoryOptions(pin: PrivateNodePin) {
  const base = { first_block_hash: pin.first_block_hash };
  const trust =
    pin.height === undefined
      ? { mode: "trusted_validating_node" as const, ...base }
      : {
          mode: "pinned_app_hash" as const,
          ...base,
          height: Number(pin.height),
          app_hash: pin.app_hash!,
        };
  if ("height" in trust && !Number.isSafeInteger(trust.height))
    throw Error("Checkpoint height too large");
  return {
    rpcUrl: pin.rpc_url,
    scope: {
      chain_id: pin.chain_id,
      pool: "con_native_shielded_pool" as const,
      pool_id: pin.pool_id,
    },
    trust,
  };
}

export function privatePaymentReceipt(result: {
  admission: TransactionSubmission["admission"];
  submitted: boolean;
  finalized: boolean;
  txHash?: string;
  receipt?: { success: boolean; message?: unknown };
  message?: unknown;
}): PrivatePaymentReceipt {
  if (result.finalized && result.receipt && result.txHash)
    return {
      hash: result.txHash,
      finalized: true,
      ...(!result.receipt.success ? { failed: true } : {}),
    };
  if (result.admission === "rejected") {
    if (result.txHash) throw new PrivatePaymentRefused(result.txHash, result.message);
    throw Error(privatePaymentMessage("rejected", result.message));
  }
  if (!result.submitted || !result.txHash) throw new PrivatePaymentUnknown(result.txHash);
  return { hash: result.txHash, finalized: false };
}

/** Check the exact transaction on the trusted node, then replay identical bytes only if it is absent. */
export async function recoverPrivatePayment(
  pending: PendingPrivatePayment,
  pin: PrivateNodePin,
  sender: string,
  guard: () => Promise<void>,
  lookup: (hash: string) => Promise<TransactionReceipt>,
  broadcast: (tx: XianSignedTransaction) => Promise<TransactionSubmission>,
): Promise<PrivatePaymentReceipt> {
  await guard();
  const tx = decodeSubmittedTransaction(
    base64ToBytes(pending.wire),
    "xian_vm_v2",
  ) as XianSignedTransaction;
  const prepared = prepareTransaction(tx, "xian_vm_v2");
  const allowance =
    tx.payload.contract === "currency" &&
    tx.payload.function === "approve" &&
    Object.keys(tx.payload.kwargs).length === 2 &&
    tx.payload.kwargs.to === "con_native_shielded_pool" &&
    typeof (tx.payload.kwargs.amount as { __fixed__?: unknown })?.__fixed__ ===
      "string";
  if (allowance)
    nativeUnits(
      (tx.payload.kwargs.amount as { __fixed__: string }).__fixed__,
      8,
      true,
    );
  const poolCall = isNativePoolRecordCall(tx.payload);
  if (
    prepared.txHash !== pending.hash ||
    prepared.rpcBase64 !== pending.wire ||
    tx.payload.sender !== sender ||
    tx.payload.chain_id !== pin.chain_id ||
    (!poolCall && !allowance)
  )
    throw Error(
      "Pending private transaction does not match this fee payer or network",
    );
  const executed = async (): Promise<PrivatePaymentReceipt | undefined> => {
    try {
      const receipt = await lookup(pending.hash);
      if (receipt.txHash?.toUpperCase() !== pending.hash)
        throw Error("RPC receipt hash mismatch");
      return {
        hash: pending.hash,
        finalized: true,
        ...(!receipt.success ? { failed: true } : {}),
      };
    } catch (error) {
      if (!(error instanceof TxNotFoundError)) throw new PrivatePaymentUnknown(pending.hash);
    }
  };
  const known = await executed();
  if (known) return known;
  await guard();
  let submission: TransactionSubmission;
  try {
    submission = await broadcast(tx);
  } catch {
    throw new PrivatePaymentUnknown(pending.hash);
  }
  // It can be confirmed between the two questions, and then its own nonce is used.
  const confirmed = submission.admission === "rejected" ? await executed() : undefined;
  if (confirmed) return confirmed;
  const receipt = privatePaymentReceipt(submission);
  if (receipt.hash.toUpperCase() !== pending.hash)
    throw Error("RPC submission hash mismatch");
  return receipt;
}
