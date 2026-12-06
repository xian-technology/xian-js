import { TransactionError } from "./errors.js";
import type { SimulateRequest } from "./types.js";

/**
 * Chi added to the simulated estimate. A simulation is exact for the state it
 * ran on, but a transaction that lands between simulation and execution can
 * change that state: a stored value can grow by a byte, so execution can need
 * one chi more than the estimate and would fail with "Out of chi". A paid
 * transaction pays half of the chi it leaves unused (rounded down), so the
 * margin costs the sender at most one chi.
 */
export const CHI_ESTIMATE_MARGIN = 2;

/** Default for callers that do not supply a chain-specific fee policy. */
export const MAX_TX_CHI = 200_000;

/** The chi to supply for a call whose simulation used `estimated` chi. */
export function chiToSupply(estimated: number, maxTxChi = MAX_TX_CHI): number {
  if (!Number.isSafeInteger(maxTxChi) || maxTxChi < 1)
    throw new TransactionError("invalid per-transaction chi limit");
  if (estimated > maxTxChi) {
    throw new TransactionError(
      `the simulated cost of ${estimated} chi exceeds the per-transaction limit of ${maxTxChi} chi`
    );
  }
  return Math.min(estimated + CHI_ESTIMATE_MARGIN, maxTxChi);
}

export function isNativePoolRecordCall(request: Pick<SimulateRequest, "contract" | "function">): boolean {
  return request.contract === "con_native_shielded_pool" && ["deposit", "pay", "withdraw"].includes(request.function);
}

export function requireSafeSimulation(request: Pick<SimulateRequest, "contract" | "function">): void {
  if (isNativePoolRecordCall(request)) {
    throw new TransactionError("Keep native pool records local and supply an explicit chi budget.");
  }
}
