import { asRecord, readErrorMessage } from "./rpc-response.js";
import { TransportError } from "./errors.js";
import type { BroadcastMode, TransactionAdmission, TransactionSubmission } from "./types.js";

export const BROADCAST_ENDPOINTS: Record<BroadcastMode, string> = {
  async: "broadcast_tx_async",
  checktx: "broadcast_tx_sync",
  commit: "broadcast_tx_commit"
};

function isCommittedHeight(height: unknown): boolean {
  return (typeof height === "string" || typeof height === "number") && /^\d*[1-9]\d*$/.test(String(height));
}

function commitOutcome(response: Record<string, unknown>) {
  const checkTx = checkTxOutcome(rpcFields(response.check_tx));
  const txResult = rpcFields(response.tx_result);
  if (isCommittedHeight(response.height) && isResultCode(txResult.code)) {
    return { ...checkTx, submitted: true, finalized: true, message: undefined };
  }
  const message = checkTx.admission === "accepted"
    ? txResult.log ?? "transaction was not finalized"
    : checkTx.message;
  return { ...checkTx, finalized: false, message };
}

const DUPLICATE_TX = /tx already exists in (?:cache|mempool)/i;

function rpcFields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? asRecord(value) : {};
}

/** The node's duplicate-transaction message from any broadcast mode, if present. */
export function duplicateTxMessage(data: Record<string, unknown>): string | undefined {
  const error = rpcFields(data.error);
  const result = rpcFields(data.result);
  const candidates = [
    error.data,
    error.message,
    result.log,
    rpcFields(result.check_tx).log
  ];
  return candidates.find((value): value is string => typeof value === "string" && DUPLICATE_TX.test(value));
}

function rpcErrorMessage(data: Record<string, unknown>): string | undefined {
  return "error" in data ? readErrorMessage(asRecord(data.error)) : undefined;
}

/** Decode admission/finality evidence; receipt polling belongs to the client. */
export function parseBroadcastResponse(
  mode: BroadcastMode,
  data: Record<string, unknown>,
  prepared: Pick<TransactionSubmission, "nonce" | "chiSupplied" | "txHash">
): TransactionSubmission {
  const response = asRecord(data.result ?? {});
  const txHash = typeof response.hash === "string" && response.hash ? response.hash : undefined;
  const submission: TransactionSubmission = {
    submitted: !("error" in data),
    admission: "unknown",
    finalized: false,
    txHash,
    message: rpcErrorMessage(data),
    mode,
    nonce: prepared.nonce,
    chiSupplied: prepared.chiSupplied,
    response: data
  };

  const duplicate = duplicateTxMessage(data);
  if (duplicate !== undefined) {
    // The node cache holds these exact bytes, which proves neither admission
    // nor execution: unresolved until a receipt for the hash settles it.
    return { ...submission, submitted: true, txHash: txHash ?? prepared.txHash, message: duplicate };
  }
  if ("error" in data) {
    if (mode === "commit") {
      // A commit-mode response may fail after the node admitted the transaction.
      throw new TransportError(String(submission.message), { cause: data.error });
    }
    return submission;
  }
  if (mode === "commit") return { ...submission, ...commitOutcome(response) };
  if (mode === "checktx") return { ...submission, ...checkTxOutcome(response) };
  return submission;
}

function checkTxOutcome(
  response: Record<string, unknown>
): Pick<TransactionSubmission, "submitted" | "admission" | "message"> {
  const { code, codespace, log } = response;
  const [submitted, admission] = observedAdmission(code, codespace);
  const fallbackMessage = admission === "rejected" ? "CheckTx failed" : "CheckTx outcome unavailable";
  return {
    submitted,
    admission,
    message: admission === "accepted" ? undefined : log ?? (submitted ? fallbackMessage : undefined)
  };
}

function observedAdmission(code: unknown, codespace: unknown): [boolean, TransactionAdmission] {
  if (!isResultCode(code)) return [true, "unknown"];
  // The Malachite node wraps its own mempool refusals in a CheckTx-shaped result.
  if (codespace === "mempool") return [code === 0, "unknown"];
  return [true, code === 0 ? "accepted" : "rejected"];
}

function isResultCode(code: unknown): code is number {
  return typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 0xffff_ffff;
}
