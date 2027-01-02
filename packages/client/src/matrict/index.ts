import { requireBackupPassword } from "../backup-key.js";
import { fixedHex, hex, random, scopeBytes } from "./bytes.js";
import { emptyCache, freshRecipient, invoice, lock, unlock } from "./crypto.js";
import { scanHistory, type Scan } from "./history.js";
import { inspect, prepare, spendable } from "./records.js";
import type {
  MatRiCTRequest,
  MatRiCTResponse,
  MatRiCTProver,
} from "./types.js";
import { hashSubmittedTransaction } from "../transaction.js";
import { privateFrame } from "./private-fees.js";
export { privateFeeQuote } from "./private-fees.js";
export * from "./types.js";
export { verifySponsorablePayment } from "./sponsorship.js";
export { createMatRiCTProver } from "./prover.js";
export { createMatRiCTHistoryLoader, loadMatRiCTCheckpoint, discoverMatRiCTPool, loadMatRiCTHistory, loadPrivatePaymentFeeCap } from "./rpc.js";
export type { MatRiCTHistoryOptions, MatRiCTTrust } from "./rpc.js";

export async function executeMatRiCTWallet(
  request: MatRiCTRequest | { version: 1; op: "inspect"; record: string },
  options: { prover?: MatRiCTProver } = {},
): Promise<MatRiCTResponse> {
  let master: Uint8Array | undefined, scan: Scan | undefined;
  try {
    if (!request || request.version !== 1 || typeof request.op !== "string")
      throw Error("unsupported private wallet request");
    if (request.op === "inspect")
      return { ok: true, ...inspect(request.record) };
    const scope = scopeBytes(request.scope),
      password = request.password;
    if (typeof password !== "string" || !password.length)
      throw Error("wallet password is required");
    if (request.op === "create") {
      if (request.backup !== undefined)
        throw Error("refusing to overwrite an existing wallet");
      requireBackupPassword(password);
      master = random(32);
      const backup = await lock(
        { master: hex(master), cache: { ...emptyCache } },
        password,
        scope,
      );
      return { ok: true, backup, balance: "0", note_count: 0 };
    }
    const state = await unlock(request.backup, password, scope);
    if (request.op === "restore" || request.op === "balance")
      return {
        ok: true,
        backup: request.backup,
        balance: state.cache.balance,
        note_count: state.cache.note_count,
      };
    const native = options.prover;
    if (!native) throw Error("local MatRiCT prover is required");
    master = fixedHex(state.master, 32);
    if (request.op === "invoice") {
      const recipients = [
        freshRecipient(master, scope, native),
        freshRecipient(master, scope, native),
      ];
      return {
        ok: true,
        backup: request.backup,
        invoice: invoice(scope, recipients),
        balance: state.cache.balance,
        note_count: state.cache.note_count,
      };
    }
    scan = scanHistory(request.history, scope, master, state, native);
    const fromPool = request.op === "private-fee-single" || request.op === "private-fee-transfer" || request.op === "private-fee-withdraw";
    if (!fromPool && request.privateFee !== undefined) throw Error("explicit private-fee operation required");
    const frame = fromPool ? privateFrame(request, scope, master, scan, native) : undefined;
    const transaction =
      request.op === "sync" || fromPool
        ? undefined
        : prepare(request, scope, master, scan, native);
    const backup = await lock(
      { master: state.master, cache: scan.cache },
      password,
      scope,
    );
    return {
      ok: true,
      backup,
      balance: scan.cache.balance,
      note_count: scan.cache.note_count,
      spendable: spendable(scan.owned).toString(),
      ...(transaction ? { transaction } : {}),
      ...(frame ? { privateFrame: frame, privateFrameHash: hashSubmittedTransaction(frame) } : {}),
    };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "private wallet request failed",
    };
  } finally {
    master?.fill(0);
    if (scan) for (const n of scan.owned) n.opening.fill(0);
  }
}
