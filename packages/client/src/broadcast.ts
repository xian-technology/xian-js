import { asRecord, readErrorMessage } from "./rpc-response.js";
import type { BroadcastMode, TransactionSubmission } from "./types.js";

export const BROADCAST_ENDPOINTS: Record<BroadcastMode, string> = {
  async: "broadcast_tx_async",
  checktx: "broadcast_tx_sync",
  commit: "broadcast_tx_commit"
};

function isCommittedHeight(height: unknown): boolean {
  return (typeof height === "string" || typeof height === "number") && /^\d*[1-9]\d*$/.test(String(height));
}

function commitOutcome(response: Record<string, unknown>) {
  const admission = checkTxOutcome(asRecord(response.check_tx ?? {}));
  const txResult = asRecord(response.tx_result ?? {});
  if (!admission.accepted) {
    return { ...admission, finalized: false };
  }
  const finalized = isCommittedHeight(response.height) && Number.isInteger(txResult.code);
  return {
    accepted: true,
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

function checkTxOutcome(response: Record<string, unknown>): Pick<TransactionSubmission, "accepted" | "message"> {
  const accepted = response.code === 0;
  return { accepted, message: accepted ? undefined : response.log ?? "CheckTx failed" };
}
