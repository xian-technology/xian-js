import type { XianFeePolicy } from "./fees.js";
import { amountUnits } from "./numeric.js";
import { amountToTakeOut, awaitsPayout, stakingCalls, stakingRoom, type LeavingStake, type StakePosition, type StakingCall, type StakingOverview, type StakingRoom, type StakingValidator } from "./staking.js";
import { costWarning, daysText, readStakeAmount, stakeAmountText, stakeFacts, takeOutFacts, validatorStatus } from "./staking-words.js";

/** A step that moves an amount somebody typed. */
export interface StakeAmountAction {
  kind: "stake" | "takeOut";
  validator: string;
  amount: string;
}

export type StakingAction = StakeAmountAction | { kind: "collect"; validator: string } | { kind: "fetch"; id: number };

export const STAKING_TEXT: Record<StakingAction["kind"], { title: string; sending: string; done: string; failed: string }> = {
  stake: { title: "Stake", sending: "Staking", done: "Staked.", failed: "Nothing was staked." },
  takeOut: { title: "Take out", sending: "Taking out", done: "On its way out. Come back when it is free.", failed: "Nothing was taken out." },
  collect: { title: "Collect rewards", sending: "Collecting the rewards", done: "Rewards collected.", failed: "The rewards were not collected." },
  fetch: { title: "Move to wallet", sending: "Moving it to your wallet", done: "It is in your wallet.", failed: "It was not moved." }
};

export function stakingActionCall(action: StakingAction): StakingCall {
  switch (action.kind) {
    case "stake":
      return stakingCalls.stake(action.validator, action.amount);
    case "takeOut":
      return stakingCalls.takeOut(action.validator, action.amount);
    case "collect":
      return stakingCalls.collect(action.validator);
    case "fetch":
      return stakingCalls.fetch(action.id);
  }
}

/** A name for a page. Anybody can take any name, so show the address with it where it matters. */
export function validatorName({ name, account }: StakingValidator): string {
  return name ?? `${account.slice(0, 6)}...${account.slice(-4)}`;
}

export function stakePositionWith(overview: StakingOverview, account: string): StakePosition | undefined {
  return overview.positions.find(({ validator }) => validator.account === account);
}

/* ── How much ──────────────────────────────────────────────── */

/** What a wallet knows about the money; null and undefined are unknown. */
export interface StakingFunds {
  balance: string | null;
  chiRate: number | bigint | null;
  /** Supply the current policy when available. Explicit null means unknown. */
  feePolicy?: XianFeePolicy | null;
  overview: StakingOverview | null | undefined;
}

/** How much can be staked with a validator, or null while that is unknown. `chi` is the exact cost, once known. */
export function roomToStake({ balance, chiRate, feePolicy, overview }: StakingFunds, account: string, chi?: number): StakingRoom | null {
  if (balance === null || !overview || feePolicy === null || (!feePolicy && chiRate === null)) return null;
  return stakingRoom({ balance, chiRate, feePolicy, stakes: stakesBeside(overview, account) + 1, chi });
}

function stakesBeside({ positions }: StakingOverview, account: string): number {
  return positions.filter(({ validator, amount }) => validator.account !== account && amount !== "0").length;
}

/** Refuses a stake whose fees, or those of taking it out again, the balance does not cover. */
export function requireStakingRoom(funds: StakingFunds, { validator, amount }: Omit<StakeAmountAction, "kind">, chi?: number): void {
  const room = roomToStake(funds, validator, chi);
  if (!room) throw new Error("Your balance or the network fee is unknown at the moment. Try again.");
  if (amountUnits(amount) > amountUnits(room.max)) {
    throw new Error(`You can stake at most ${stakeAmountText(room.max)} XIAN. The rest has to stay for the fees of staking and of taking it out again.`);
  }
}

/** The step for a typed amount, null for everything there is to take out. The error says what to type instead. */
export function chooseStakeAmount(funds: StakingFunds, kind: StakeAmountAction["kind"], validator: string, typed: string | null): StakeAmountAction {
  if (kind === "takeOut") return { kind, validator, amount: takeOutAmount(funds, validator, typed) };
  const action = { kind, validator, amount: readStakeAmount(typed ?? "") };
  requireStakingRoom(funds, action);
  return action;
}

function takeOutAmount({ overview }: StakingFunds, validator: string, typed: string | null): string {
  const held = overview ? stakePositionWith(overview, validator)?.amount : undefined;
  const amount = typed === null ? held : amountToTakeOut(held ?? "0", readStakeAmount(typed));
  if (amount == null) throw new Error(`You have ${stakeAmountText(held ?? "0")} XIAN here. Take out this much or less.`);
  return amount;
}

/** Whether staking needs no permission before: the first of its two transactions is done. */
export function isStakeAllowed({ approved }: StakingOverview, amount: string): boolean {
  return amountUnits(approved) >= amountUnits(amount);
}

/* ── What a page says ──────────────────────────────────────── */

export interface StakingReviewRow {
  label: string;
  value: string;
  /** An address that the account does not hold: show all of it, and that it matters. */
  address?: true;
}

/** What somebody reads before the wallet signs a step. */
export interface StakingReview {
  title: string;
  amount: string;
  note: string | null;
  facts: string[];
  warnings: string[];
  rows: StakingReviewRow[];
}

/** What a step costs, and what pays for it. */
export interface StakingCost {
  chi: number;
  chiRate: number | bigint | null;
  /** Supply the current policy when available. Explicit null means unknown. */
  feePolicy?: XianFeePolicy | null;
  balance: string | null;
}

/** What a step does, or null if there is nothing to act on anymore. With `cost` it also says when the fee is not worth it or takes too much. */
export function stakingReview(overview: StakingOverview, action: StakingAction, cost?: StakingCost): StakingReview | null {
  const review = action.kind === "fetch" ? fetchReview(overview, action.id) : validatorReview(overview, action);
  if (!review) return null;
  const { moves, warnings, ...rest } = review;
  const costs: (string | null)[] = [];
  if (cost) {
    const policy = cost.feePolicy;
    const rate = policy === undefined ? cost.chiRate : policy?.txFeeMode === "paid_metered" ? policy.chiRate : null;
    costs.push(costWarning(action.kind, moves, cost.chi, rate));
    if (action.kind === "collect") costs.push(leftWarning(overview, action.validator, { ...cost, chiRate: rate }));
  }
  return { ...rest, amount: xian(moves), warnings: [...warnings, ...costs].filter((text) => text !== null) };
}

/** Says so if the fee of collecting takes the XIAN that has to stay for taking the stake out. */
function leftWarning(overview: StakingOverview, account: string, { chi, chiRate, feePolicy, balance }: StakingCost): string | null {
  if (chiRate === null || balance === null) return null;
  const { rewards, rewardsTo } = stakePositionWith(overview, account)!;
  const { fee, reserve } = stakingRoom({ balance, chiRate, feePolicy, chi, stakes: stakesBeside(overview, account) + 1 });
  const left = amountUnits(balance) - amountUnits(fee) + (rewardsTo === null ? amountUnits(rewards) : 0n);
  return left < amountUnits(reserve) ? `After this, less than ${xian(reserve)} are left in your wallet. You need that much to take your stake out again.` : null;
}

interface Draft extends Omit<StakingReview, "amount" | "warnings"> {
  moves: string;
  warnings: (string | null)[];
}

const xian = (amount: string) => `${stakeAmountText(amount)} XIAN`;

function fetchReview({ leaving }: StakingOverview, id: number): Draft | null {
  const entry = leaving.find((candidate) => candidate.id === id);
  if (!entry) return null;
  return {
    title: "You move to your wallet",
    moves: entry.amount,
    note: null,
    facts: ["After this you can spend it like the rest of your balance."],
    warnings: [],
    rows: [{ label: "From", value: entry.own ? "Your own stake" : validatorName(entry.validator) }]
  };
}

function validatorReview(overview: StakingOverview, action: Exclude<StakingAction, { kind: "fetch" }>): Draft | null {
  const validator = overview.validators.find(({ account }) => account === action.validator);
  const position = stakePositionWith(overview, action.validator);
  if (!validator) return null;
  const name = validatorName(validator);
  if (action.kind === "stake") {
    return {
      title: "You stake",
      moves: action.amount,
      note: `with ${name}`,
      facts: stakeFacts(overview.terms, validator),
      warnings: [validatorStatus(validator).text],
      rows: [{ label: "With", value: name }, ...rewardRows(position, "Rewards paid as well")]
    };
  }
  if (!position) return null;
  const note = `from ${name}`;
  const from = { label: "From", value: name };
  if (action.kind === "takeOut") {
    const { facts, warning } = takeOutFacts(overview, position, action.amount);
    return { title: "You take out", moves: action.amount, note, facts, warnings: [warning], rows: [from, ...rewardRows(position, "Rewards paid as well")] };
  }
  return {
    title: "You collect",
    moves: position.rewards,
    note,
    facts: [position.rewardsTo ? "The rewards go to the other address below, not to this account." : "The rewards go to your balance at once. Your stake stays where it is."],
    warnings: [],
    rows: [from, ...rewardRows(position, "Rewards")]
  };
}

/** Every step with a validator pays the open rewards. They grow until then. */
function rewardRows(position: StakePosition | undefined, label: string): StakingReviewRow[] {
  if (!position || position.rewards === "0") return [];
  const rows: StakingReviewRow[] = [{ label, value: `at least ${xian(position.rewards)}` }];
  return position.rewardsTo ? [...rows, { label: "Rewards go to", value: position.rewardsTo, address: true }] : rows;
}

/** When taken out stake is free, or why it is not. */
export function leavingText(entry: LeavingStake, now = Date.now()): string {
  if (entry.amount === "0") return "Penalties took all of it.";
  if (entry.free === null) return `Free in ${daysText(entry.days)}, the date comes with the next block.`;
  if (awaitsPayout(entry, now)) return "Free.";
  return entry.free <= now ? "Held back until a penalty is decided." : `Free on ${stakeDateText(entry.free)}.`;
}

export function stakeDateText(time: number): string {
  return new Date(time).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}
