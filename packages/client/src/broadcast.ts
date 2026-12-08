import { asRecord, readErrorMessage } from "./rpc-response.js";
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
  const checkTx = checkTxOutcome(asRecord(response.check_tx ?? {}));
  const txResult = asRecord(response.tx_result ?? {});
  if (!checkTx.accepted) {
    return { ...checkTx, finalized: false };
  }
  const finalized = isCommittedHeight(response.height) && Number.isInteger(txResult.code);
  return {
    ...checkTx,
    finalized,
    message: finalized ? undefined : txResult.log ?? "transaction was not finalized"
  };
}

const DUPLICATE_TX = /tx already exists in (?:cache|mempool)/i;

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** The node's duplicate-transaction message from any broadcast mode, if present. */
export function duplicateTxMessage(data: Record<string, unknown>): string | undefined {
  const candidates = [
    field(data.error, "data"),
    field(data.error, "message"),
    field(data.result, "log"),
    field(field(data.result, "check_tx"), "log")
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
  const txHash = typeof response.hash === "string" ? response.hash : undefined;
  const submission: TransactionSubmission = {
    submitted: !("error" in data),
    accepted: null,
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
  if ("error" in data) return submission;
  if (mode === "commit") return { ...submission, ...commitOutcome(response) };
  if (mode === "checktx") return { ...submission, ...checkTxOutcome(response) };
  return submission;
}

function checkTxOutcome(
  response: Record<string, unknown>
): Pick<TransactionSubmission, "accepted" | "admission" | "message"> {
  const { code, codespace, log } = response;
  const accepted = code === 0;
  return {
    accepted,
    admission: observedAdmission(code, codespace),
    message: accepted ? undefined : log ?? "CheckTx failed"
  };
}

function observedAdmission(code: unknown, codespace: unknown): TransactionAdmission {
  // The Malachite node wraps its own mempool refusals in a CheckTx-shaped result.
  if (codespace === "mempool" || typeof code !== "number" ||
      !Number.isInteger(code) || code < 0 || code > 0xffff_ffff) {
    return "unknown";
  }
  return code === 0 ? "accepted" : "rejected";
}
