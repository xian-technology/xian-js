import { feeReservation, type XianFeePolicy } from "./fees.js";
import { matchingEvents, type EventHistoryClient } from "./event-history.js";
import type { NameLookupClient } from "./names.js";
import { amountText, amountUnits, fixed, fixedValueText } from "./numeric.js";
import { readTime } from "./owned-names.js";

/** The contract that keeps validators and everybody's stake. */
export const STAKING = "validators";

const READER = "0".repeat(64);
const VALIDATORS_PER_PAGE = 25;
const READS_AT_A_TIME = 8;
const MAX_NAME_LENGTH = 32;
const BPS_PER_PERCENT = 100;
/** A wallet shows amounts with 8 decimals, so the most to stake has no more. */
const SHOWN_STEP = 10n ** 22n;

/**
 * What the steps cost at most, measured on 27 December 2026 on a local network:
 * the permission takes 265 chi, staking 3,300 and 500 more when it also pays
 * rewards; taking out takes 4,520 and moving it to the wallet 3,980.
 */
const STAKE_CHI = 4_500;
const TAKE_OUT_CHI = 10_000;

/** What the staking questions need from a client; `XianClient` has it. */
export interface StakingClient extends NameLookupClient, EventHistoryClient {}

export interface StakingTerms {
  /** Days between taking out and the date the money is free. */
  days: number;
  /** What a validator needs itself and in total to be active, in XIAN. */
  minimumOwn: string;
  minimumTotal: string;
  /** Whether validators vote on who is active; otherwise the stake decides. */
  voted: boolean;
}

/**
 * earning: active. waiting: not active yet. low: has less stake than it needs.
 * jailed: shut out for a fault. leaving: announced its end. left: is none anymore.
 */
export type StakingValidatorState = "earning" | "waiting" | "low" | "jailed" | "leaving" | "left";

export interface StakingValidator {
  account: string;
  /** What it calls itself: short and without control characters, but anybody can take any name. */
  name: string | null;
  /** The part of the rewards it keeps, in percent. */
  fee: string;
  /** Everything staked with it, its own stake included. */
  total: string;
  state: StakingValidatorState;
  /** A penalty is being decided. Until then nobody can stake, take out or move anything. */
  penalty: boolean;
  /** Whether it takes new stake. */
  open: boolean;
}

export interface StakePosition {
  validator: StakingValidator;
  /** What the stake is worth now: penalties have already been taken off. */
  amount: string;
  /** Rewards to collect. */
  rewards: string;
  /** The address the rewards go to if it is not the account, or null. */
  rewardsTo: string | null;
}

/** Stake that was taken out and is not in the wallet yet. */
export interface LeavingStake {
  id: number;
  validator: StakingValidator;
  amount: string;
  /** In milliseconds; null for a block or two, until the network has set the date. */
  free: number | null;
  days: number;
  /** Whether it was the own stake of a validator's account. */
  own: boolean;
}

/** The own stake of an account that is a validator. It is no stake with a validator to choose. */
export interface OwnStake {
  validator: StakingValidator;
  /** The locked part included. */
  amount: string;
  /** The part that the account can't take out before `bonusUntil`. */
  bonus: string;
  bonusUntil: number | null;
}

/** Everything a wallet shows, as plain data that survives a message between two pages. */
export interface StakingOverview {
  terms: StakingTerms;
  /** Those to choose from first: active ones with the lowest fee at the top. */
  validators: StakingValidator[];
  positions: StakePosition[];
  /** The earliest date first. */
  leaving: LeavingStake[];
  own: OwnStake | null;
  totals: { staked: string; rewards: string; leaving: string };
  /** How much XIAN the contract may already take from the account. */
  approved: string;
}

/**
 * The staking of an account, or null on a network without it. Whatever the node
 * could not answer throws: an amount is never guessed.
 */
export async function stakingOverview(client: StakingClient, account: string): Promise<StakingOverview | null> {
  if (!(await hasStaking(client))) return null;
  // One after the other: a node answers only a few such questions at a time.
  const terms = readTerms(asRecord(await ask(client, "get_policy_config")));
  const records = await validatorRecords(client);
  const known = new Map(records.map((record) => [record.account as string, readValidator(record)]));
  const approved = readAmount((await client.getState("currency", "approvals", [account, STAKING])) ?? 0);
  const positions = await stakePositions(client, account, known);
  const leaving = (await waitingEntries(client, account)).map((entry) => readLeaving(entry, known)).sort(byDate);
  const own = records.find((record) => record.account === account);
  const held = new Set(positions.map(({ validator }) => validator));
  return {
    terms,
    validators: [...known.values()].filter((entry) => entry.account !== account && (entry.state !== "left" || held.has(entry))).sort(byChoice),
    positions,
    leaving,
    own: own ? readOwn(own, known.get(account)!) : null,
    totals: { staked: sum(positions, "amount"), rewards: sum(positions, "rewards"), leaving: sum(leaving, "amount") },
    approved
  };
}

async function hasStaking(client: StakingClient): Promise<boolean> {
  return (await client.getContractMethods(STAKING)).some(({ name }) => name === "get_validators_page");
}

function readTerms(policy: Record<string, unknown>): StakingTerms {
  const days = policy.unbonding_period_days;
  if (!Number.isSafeInteger(days) || typeof policy.selection_mode !== "string") throw unreadable("terms");
  return {
    days: days as number,
    minimumOwn: readAmount(policy.min_self_bond, "terms"),
    minimumTotal: readAmount(policy.min_total_bond, "terms"),
    voted: policy.selection_mode === "manual"
  };
}

function nextCursor(page: Record<string, unknown>, previous: number): number | null {
  const next = page.next_cursor;
  if (next === null) return null;
  if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= previous) throw unreadable("cursor");
  return next;
}

async function validatorRecords(client: StakingClient): Promise<Record<string, unknown>[]> {
  const records: Record<string, unknown>[] = [];
  let cursor: number | null = null;
  do {
    const page = asRecord(await ask(client, "get_validators_page", { cursor, limit: VALIDATORS_PER_PAGE }));
    records.push(...asList(page.validators));
    cursor = nextCursor(page, cursor ?? 0);
    if (cursor !== null && cursor !== records.length) throw unreadable("validator offset");
  } while (cursor !== null);
  return records;
}

async function stakePositions(client: StakingClient, account: string, known: Map<string, StakingValidator>): Promise<StakePosition[]> {
  const held: StakingValidator[] = [];
  const validators = [...known.values()];
  for (let start = 0; start < validators.length; start += READS_AT_A_TIME) {
    const some = validators.slice(start, start + READS_AT_A_TIME);
    const shares = await Promise.all(some.map((entry) => client.getState(STAKING, "delegation_shares", [account, entry.account])));
    held.push(...some.filter((_, index) => readAmount(shares[index] ?? 0) !== "0"));
  }
  const positions: StakePosition[] = [];
  for (const validator of held) {
    const stake = asRecord(await ask(client, "get_delegation", { delegator: account, validator: validator.account }));
    positions.push({
      validator,
      amount: readAmount(stake.amount),
      rewards: readAmount(stake.pending_rewards),
      rewardsTo: stake.reward_key === account ? null : String(stake.reward_key)
    });
  }
  return positions;
}

/** Unbonds form a linked list. The next cursor is the first ID of the next page, with gaps for other owners and claims. */
function appendUnbonds(entries: Record<string, unknown>[], page: Record<string, unknown>, cursor: number | null): number | null {
  const items = asList(page.unbonds);
  if (cursor !== null && items[0]?.unbond_id !== cursor) throw unreadable("unbond cursor");
  let previous = 0;
  for (const entry of items) {
    const id = entry.unbond_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= previous) throw unreadable("unbond ID");
    previous = id;
    entries.push(entry);
  }
  return nextCursor(page, previous);
}

/** All waiting entries. One that is moved out while they are read makes the place in the list invalid: then read them again. */
async function waitingEntries(client: StakingClient, account: string): Promise<Record<string, unknown>[]> {
  for (let attempt = 1; ; attempt++) {
    const entries: Record<string, unknown>[] = [];
    let cursor: number | null = null;
    try {
      do {
        const page = asRecord(await ask(client, "get_pending_unbond_page", { owner: account, cursor }));
        cursor = appendUnbonds(entries, page, cursor);
      } while (cursor !== null);
      return entries;
    } catch (error) {
      if (attempt === 3 || !String(error).includes("stale unbond cursor")) throw error;
    }
  }
}

function readLeaving(entry: Record<string, unknown>, known: Map<string, StakingValidator>): LeavingStake {
  const validator = known.get(entry.validator as string);
  if (!validator || !Number.isSafeInteger(entry.unbonding_period_days)) throw unreadable("entry");
  return {
    id: entry.unbond_id as number,
    validator,
    amount: readAmount(entry.amount),
    free: readDate(entry.unlock_at),
    days: entry.unbonding_period_days as number,
    own: entry.kind !== "delegation"
  };
}

function readOwn(record: Record<string, unknown>, validator: StakingValidator): OwnStake | null {
  const amount = readAmount(record.self_bond);
  if (amount === "0" && validator.state === "left") return null;
  return { validator, amount, bonus: readAmount(record.locked_bonus), bonusUntil: readDate(record.locked_bonus_until) };
}

function readValidator(record: Record<string, unknown>): StakingValidator {
  if (typeof record.account !== "string" || !Number.isSafeInteger(record.commission_bps)) throw unreadable("validator");
  const penalty = record.pending_slash_count !== 0;
  const registered = ["pending", "active", "approved"].includes(record.status as string);
  // All of its pool was taken by penalties, but shares are left: the contract takes nothing new.
  const emptied = readAmount(record.total_shares ?? 0) !== "0" && readAmount(record.total_delegated ?? 0) === "0";
  return {
    account: record.account,
    name: cleanName(record.moniker),
    fee: String((record.commission_bps as number) / BPS_PER_PERCENT),
    total: readAmount(record.total_bond),
    state: validatorState(record, registered),
    penalty,
    open: registered && record.jailed !== true && !penalty && !emptied
  };
}

function validatorState(record: Record<string, unknown>, registered: boolean): StakingValidatorState {
  if (record.jailed === true) return "jailed";
  if (record.status === "leaving") return "leaving";
  if (!registered) return "left";
  if (record.meets_min_bonds !== true) return "low";
  return record.active === true ? "earning" : "waiting";
}

/** A name is a text of a stranger: one line without characters that hide or turn other text, or towers of accents. */
function cleanName(moniker: unknown): string | null {
  if (typeof moniker !== "string") return null;
  const text = moniker.normalize("NFC").replace(/\s+/g, " ").replace(/\p{C}/gu, "").replace(/(\p{M}{2})\p{M}+/gu, "$1");
  const name = [...text.replace(/ +/g, " ").trim()];
  if (name.length === 0) return null;
  return name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH - 1).join("")}…` : name.join("");
}

function byChoice(left: StakingValidator, right: StakingValidator): number {
  const rank = ({ open, state }: StakingValidator) => (open ? (state === "earning" ? 0 : 1) : 2);
  const difference = amountUnits(right.total) - amountUnits(left.total);
  return rank(left) - rank(right) || Number(left.fee) - Number(right.fee) || (difference > 0n ? 1 : difference < 0n ? -1 : 0);
}

function byDate(left: LeavingStake, right: LeavingStake): number {
  const date = ({ free }: LeavingStake) => free ?? Number.MAX_SAFE_INTEGER;
  return date(left) - date(right) || left.id - right.id;
}

function sum<Key extends string>(entries: Record<Key, string>[], key: Key): string {
  return amountText(entries.reduce((total, entry) => total + amountUnits(entry[key]), 0n));
}

/** Whether this can be moved to the wallet now. The network's clock can be some seconds behind. */
export function awaitsPayout({ free, amount, validator }: LeavingStake, now = Date.now()): boolean {
  return isDue(free, amount, now) && !validator.penalty;
}

function isDue(free: number | null, amount: string, now: number): boolean {
  return free !== null && free <= now && amount !== "0";
}

/** How much taken out stake the account can move to its wallet now, or null for none. */
export async function stakeToFetch(client: StakingClient, account: string, now = Date.now()): Promise<string | null> {
  if (!(await hasStaking(client))) return null;
  const penalties = new Map<string, boolean>();
  let total = 0n;
  for (const entry of await waitingEntries(client, account)) {
    const amount = readAmount(entry.amount);
    if (!isDue(readDate(entry.unlock_at), amount, now)) continue;
    const validator = String(entry.validator);
    if (!penalties.has(validator)) penalties.set(validator, Boolean(await client.getState("validator_penalties", "pending_counts", [validator])));
    if (!penalties.get(validator)) total += amountUnits(amount);
  }
  return total === 0n ? null : amountText(total);
}

/**
 * The rewards that reached the account so far, or null if this node can't tell:
 * only one with an index knows the past.
 */
export async function rewardsReceived(client: StakingClient, account: string): Promise<string | null> {
  try {
    const { events, complete } = await matchingEvents(client, STAKING, "DelegatorRewardClaimed", { delegator: account });
    const own = events.filter(({ dataIndexed }) => dataIndexed?.recipient === account);
    return complete ? sum(own.map(({ data }) => ({ amount: readAmount(data?.amount) })), "amount") : null;
  } catch {
    return null;
  }
}

export interface StakingRoom {
  /** What staking costs, at most. */
  fee: string;
  /** What has to stay so that everything can be taken out again. */
  reserve: string;
  /** The most that can be staked. */
  max: string;
}

/**
 * How much an account can stake and still pay for taking it out again. `stakes` is
 * the number of validators it has stake with afterwards, `chi` what the next
 * transaction takes once that is known.
 */
export function stakingRoom(input: {
  balance: string;
  chiRate: number | bigint | null;
  feePolicy?: XianFeePolicy | null;
  stakes: number;
  chi?: number;
}): StakingRoom {
  const policy = input.feePolicy;
  const rate = policy === undefined ? input.chiRate : policy?.chiRate;
  if (!rate) throw new Error("The network fee is unknown.");
  const free = policy?.txFeeMode === "free_metered";
  const fee = policy && input.chi !== undefined
    ? amountUnits(feeReservation(input.chi, policy))
    : free ? 0n : feeUnits(input.chi ?? STAKE_CHI, rate);
  const reserve = free ? 0n : feeUnits(TAKE_OUT_CHI * input.stakes, rate);
  const rest = amountUnits(input.balance) - fee - reserve;
  return { fee: amountText(fee), reserve: amountText(reserve), max: amountText(rest > 0n ? rest - (rest % SHOWN_STEP) : 0n) };
}

/** What `chi` cost at `chiRate` chi per XIAN, rounded up. */
function feeUnits(chi: number, chiRate: number | bigint): bigint {
  return (amountUnits(String(chi)) + BigInt(chiRate) - 1n) / BigInt(chiRate);
}

/** Whether a step, and for `both` the one that has to follow, cost more than `amount`. */
export function costsMore(amount: string, chi: number, chiRate: number | bigint, both = false): boolean {
  return feeUnits(both ? Math.max(chi, TAKE_OUT_CHI) : chi, chiRate) > amountUnits(amount);
}

/** What to take out for a typed amount: everything if only a rest that no wallet shows would stay, null if it is too much. */
export function amountToTakeOut(held: string, amount: string): string | null {
  const rest = amountUnits(held) - amountUnits(amount);
  if (rest < 0n) return null;
  return rest < SHOWN_STEP ? held : amount;
}

/** Whether a validator stops being active when `amount` is taken out. The last one stays. */
export function endangersValidator(overview: StakingOverview, validator: StakingValidator, amount: string): boolean {
  if (validator.state !== "earning") return false;
  const others = [...overview.validators, ...(overview.own ? [overview.own.validator] : [])].some(({ account, state }) =>
    state === "earning" && account !== validator.account);
  return others && amountUnits(validator.total) - amountUnits(amount) < amountUnits(overview.terms.minimumTotal);
}

export interface StakingCall {
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
}

/** The transactions of somebody who stakes. `stake` needs `approve` for the amount before. */
export const stakingCalls = {
  approve: (amount: string): StakingCall => ({ contract: "currency", function: "approve", kwargs: { amount: fixed(amount), to: STAKING } }),
  /** Also pays the open rewards of this validator. */
  stake: (validator: string, amount: string): StakingCall => stakingCall("delegate", { validator, amount: fixed(amount) }),
  /** Also pays the open rewards of this validator. For everything, pass the exact amount of the position. */
  takeOut: (validator: string, amount: string): StakingCall => stakingCall("undelegate", { validator, amount: fixed(amount) }),
  collect: (validator: string): StakingCall => stakingCall("claim_rewards", { validator }),
  /** Moves an entry of `leaving` to the wallet. */
  fetch: (id: number): StakingCall => stakingCall("claim_unbond", { unbond_id: id })
};

function stakingCall(method: string, kwargs: Record<string, unknown>): StakingCall {
  return { contract: STAKING, function: method, kwargs };
}

async function ask(client: StakingClient, method: string, kwargs: Record<string, unknown> = {}): Promise<unknown> {
  return client.call({ sender: READER, contract: STAKING, function: method, kwargs });
}

/** An amount as decimal text. */
function readAmount(value: unknown, what = "amount"): string {
  const text = fixedValueText(value) ?? (typeof value === "bigint" || Number.isSafeInteger(value) ? String(value) : null);
  if (text === null) throw unreadable(what);
  return text;
}

/** The first full second at or after a time of the chain, so that nothing is called free too early. */
function readDate(value: unknown): number | null {
  const time = readTime(value == null ? null : String(value), STAKING);
  return time && time.getTime() + 1_000;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== "object") throw unreadable("answer");
  return value as Record<string, unknown>;
}

function asList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw unreadable("list");
  return value.map(asRecord);
}

function unreadable(what: string): TypeError {
  return new TypeError(`${STAKING} has ${what} this version cannot read.`);
}
