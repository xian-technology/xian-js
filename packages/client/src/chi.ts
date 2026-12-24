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

/**
 * Chi added for the calls that change a validator's withdrawal queue. The queue
 * is sorted by unlock time, so other withdrawals that land first can move the
 * entry: each level it moves costs about 58 chi. Measured on 24 December 2026:
 * starting a withdrawal needs at most 116 more, claiming one rarely up to 225.
 */
export const WITHDRAWAL_CHI_MARGIN = 120;
const WITHDRAWAL_METHODS = ["undelegate", "unbond_self", "claim_unbond"];

type ContractCall = Pick<SimulateRequest, "contract" | "function">;

/** The chi to add to the estimate of `call`. */
export function chiEstimateMargin(call?: ContractCall): number {
  return call?.contract === "validators" && WITHDRAWAL_METHODS.includes(call.function)
    ? WITHDRAWAL_CHI_MARGIN
    : CHI_ESTIMATE_MARGIN;
}

/** Default for callers that do not supply a chain-specific fee policy. */
export const MAX_TX_CHI = 200_000;

/**
 * The chi to supply for a call whose simulation used `estimated` chi. Name the
 * call: some calls need a larger margin (`chiEstimateMargin`).
 */
export function chiToSupply(estimated: number, maxTxChi = MAX_TX_CHI, call?: ContractCall): number {
  if (!Number.isSafeInteger(maxTxChi) || maxTxChi < 1)
    throw new TransactionError("invalid per-transaction chi limit");
  if (estimated > maxTxChi) {
    throw new TransactionError(
      `the simulated cost of ${estimated} chi exceeds the per-transaction limit of ${maxTxChi} chi`
    );
  }
  return Math.min(estimated + chiEstimateMargin(call), maxTxChi);
}

export function isNativePoolRecordCall(request: ContractCall): boolean {
  return request.contract === "con_native_shielded_pool" && ["deposit", "pay", "withdraw"].includes(request.function);
}

export function requireSafeSimulation(request: ContractCall): void {
  if (isNativePoolRecordCall(request)) {
    throw new TransactionError("Keep native pool records local and supply an explicit chi budget.");
  }
}
