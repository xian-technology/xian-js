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
 * Chi added for the calls that change a validator's withdrawal queue, which is
 * sorted by unlock time. Measured on 24 December 2026 with withdrawal periods of
 * 1 to 14 days: a new withdrawal waits at the end of the queue and needs at most
 * 12 chi more when others land first. A claim takes an entry out, which moves
 * another one: about 58 chi per level, almost always below 120.
 */
export const WITHDRAWAL_CHI_MARGIN = 20;
export const CLAIM_UNBOND_CHI_MARGIN = 120;
const VALIDATOR_MARGINS = new Map([
  ["undelegate", WITHDRAWAL_CHI_MARGIN],
  ["unbond_self", WITHDRAWAL_CHI_MARGIN],
  ["claim_unbond", CLAIM_UNBOND_CHI_MARGIN]
]);

type ContractCall = Pick<SimulateRequest, "contract" | "function">;

/** The chi to add to the estimate of `call`. */
export function chiEstimateMargin(call?: ContractCall): number {
  const margin = call?.contract === "validators" ? VALIDATOR_MARGINS.get(call.function) : undefined;
  return margin ?? CHI_ESTIMATE_MARGIN;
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
