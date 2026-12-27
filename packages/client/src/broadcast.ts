import { asRecord, isCommittedHeight, isResultCode, readErrorMessage, rpcFields } from "./rpc-response.js";
import { RpcError, TransportError } from "./errors.js";
import type { BroadcastMode, TransactionAdmission, TransactionReceipt, TransactionSubmission } from "./types.js";

export const BROADCAST_ENDPOINTS: Record<BroadcastMode, string> = {
  async: "broadcast_tx_async",
  checktx: "broadcast_tx_sync",
  commit: "broadcast_tx_commit"
};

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

/** Duplicate submissions are node mempool responses, independent of application logs. */
export function duplicateTxMessage(data: Record<string, unknown>): string | undefined {
  const result = rpcFields(data.result);
  const check = "check_tx" in result ? rpcFields(result.check_tx) : result;
  if (check.codespace === "mempool" && check.code === 1 && check.log === "tx already exists in mempool") {
    return check.log;
  }
  return undefined;
}

function rpcErrorMessage(data: Record<string, unknown>): string | undefined {
  return "error" in data ? readErrorMessage(asRecord(data.error)) : undefined;
}

function broadcastHash(returned: unknown, txHash: string): string | undefined {
  if (typeof returned !== "string" || !returned) return undefined;
  if (returned.toUpperCase() !== txHash) {
    throw new RpcError("Broadcast transaction hash mismatch", { txHash });
  }
  return txHash;
}

/** The receipt settles what the broadcast left open. How the first copy was admitted stays unknown. */
export function executedSubmission(
  submission: Pick<TransactionSubmission, "mode" | "nonce" | "chiSupplied" | "txHash" | "response">,
  receipt: TransactionReceipt
): TransactionSubmission {
  return { ...submission, submitted: true, admission: "unknown", finalized: true, message: receipt.message, receipt };
}

/** Decode admission/finality evidence; receipt polling belongs to the client. */
export function parseBroadcastResponse(
  mode: BroadcastMode,
  data: Record<string, unknown>,
  prepared: Required<Pick<TransactionSubmission, "nonce" | "chiSupplied" | "txHash">>
): TransactionSubmission {
  const response = asRecord(data.result ?? {});
  const submission: TransactionSubmission = {
    submitted: !("error" in data),
    admission: "unknown",
    finalized: false,
    txHash: broadcastHash(response.hash, prepared.txHash),
    message: rpcErrorMessage(data),
    mode,
    nonce: prepared.nonce,
    chiSupplied: prepared.chiSupplied,
    response: data
  };

  const duplicate = duplicateTxMessage(data);
  if (duplicate !== undefined) {
    // A duplicate response alone cannot establish the execution outcome.
    return { ...submission, submitted: true, txHash: prepared.txHash, message: duplicate };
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
