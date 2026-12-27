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

/**
 * Chi added for the calls of a DAO. Measured on 26 December 2026: a vote that
 * turns the result needs 170 chi more than one that does not, and the first call
 * in a block that asks for the block's time 60 more than the next one.
 */
export const DAO_CHI_MARGIN = 250;

/**
 * Chi added for a vote of the validators. The vote that decides also carries out
 * the proposal, but it is often simulated while an earlier vote is still missing.
 * Measured on 27 December 2026: a change of the validator policy (1,550) and the
 * removal of a member (1,300) need the most with five validators, and this covers
 * every proposal with up to 13. With more, or with `hybrid` selection, a deciding
 * vote can still run out of chi, then vote again. A vote that does not decide pays
 * half of the margin.
 */
export const VALIDATOR_VOTE_CHI_MARGIN = 1_900;

/**
 * Chi added for a cancelled treasury payout. Measured on 27 December 2026: the
 * cancellation that stops the payout needs up to 29 chi more than one before it, and
 * two validators often cancel at the same moment.
 */
export const CANCEL_PAYOUT_CHI_MARGIN = 40;

const CALL_MARGINS = new Map([
  ["validators.undelegate", WITHDRAWAL_CHI_MARGIN],
  ["validators.unbond_self", WITHDRAWAL_CHI_MARGIN],
  ["validators.claim_unbond", CLAIM_UNBOND_CHI_MARGIN],
  ["con_dao_power.unlock", DAO_CHI_MARGIN],
  ["validators.vote", VALIDATOR_VOTE_CHI_MARGIN],
  ["governance.vote", VALIDATOR_VOTE_CHI_MARGIN],
  ["dao.cancel_payout", CANCEL_PAYOUT_CHI_MARGIN]
]);
/** Every DAO is a contract of its own, so these are known by their function. */
const DAO_CALL = /^con_\w+\.(propose|vote)$/;

type ContractCall = Pick<SimulateRequest, "contract" | "function">;

/** The chi to add to the estimate of `call`. */
export function chiEstimateMargin(call?: ContractCall): number {
  const name = `${call?.contract}.${call?.function}`;
  return DAO_CALL.test(name) ? DAO_CHI_MARGIN : CALL_MARGINS.get(name) ?? CHI_ESTIMATE_MARGIN;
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
