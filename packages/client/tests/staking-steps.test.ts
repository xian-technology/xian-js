import { describe, expect, it } from "vitest";
import {
  NO_COMMAS, STAKING_TEXT, chooseStakeAmount, isStakeAllowed, leavingText, requireStakingRoom, roomToStake, stakePositionWith, stakingActionCall, stakingCalls, stakingReview, validatorName,
  type LeavingStake, type StakePosition, type StakingOverview, type StakingValidator
} from "../src/index.js";

const id = (n: number) => n.toString(16).padStart(64, "0");
const entry = (n: number, change: Partial<StakingValidator> = {}): StakingValidator =>
  ({ account: id(n), name: null, fee: "7.25", total: "600000", state: "earning", penalty: false, open: true, ...change });
const [berlin, other, stopped] = [entry(1, { name: "Berlin" }), entry(2), entry(3, { state: "left", open: false })];
const stake = (validator: StakingValidator, amount: string, change: Partial<StakePosition> = {}): StakePosition => ({ validator, amount, rewards: "0", rewardsTo: null, ...change });
const leaving = (change: Partial<LeavingStake> = {}): LeavingStake => ({ id: 7, validator: berlin, amount: "5.5", free: 1_000, days: 14, own: false, ...change });
const overview = (change: Partial<StakingOverview> = {}): StakingOverview => ({
  terms: { days: 14, minimumOwn: "100000", minimumTotal: "500000", voted: true },
  validators: [berlin, other, stopped],
  positions: [stake(berlin, "100.123456789", { rewards: "1.5" })],
  leaving: [leaving()],
  own: null,
  totals: { staked: "0", rewards: "0", leaving: "0" },
  approved: "50",
  ...change
});
const funds = (change: object = {}) => ({ balance: "1000", chiRate: 500, overview: overview(), ...change });

describe("what can be staked", () => {
  it("leaves the fees of taking everything out, also what is staked with others", () => {
    expect(roomToStake(funds(), berlin.account)).toEqual({ fee: "9", reserve: "20", max: "971" });
    expect(roomToStake(funds(), other.account)).toEqual({ fee: "9", reserve: "40", max: "951" });
    expect(roomToStake(funds({ overview: overview({ positions: [stake(berlin, "0")] }) }), other.account)).toMatchObject({ reserve: "20" });
    expect(roomToStake(funds(), berlin.account, 3_000)).toMatchObject({ fee: "6", max: "974" });
  });

  it("is unknown while the balance or the fee is unknown", () => {
    for (const change of [{ balance: null }, { chiRate: null }, { overview: undefined }, { overview: null }]) expect(roomToStake(funds(change), berlin.account)).toBeNull();
  });

  it("is checked before a step, with a sentence that says how much is possible", () => {
    expect(() => requireStakingRoom(funds(), { validator: berlin.account, amount: "971" })).not.toThrow();
    expect(() => requireStakingRoom(funds(), { validator: berlin.account, amount: "971.1" })).toThrow("at most 971 XIAN");
    expect(() => requireStakingRoom(funds(), { validator: berlin.account, amount: "974" }, 3_000)).not.toThrow();
    expect(() => requireStakingRoom(funds({ balance: null }), { validator: berlin.account, amount: "1" })).toThrow("unknown at the moment");
  });
});

describe("a typed amount", () => {
  it("becomes a step", () => {
    expect(chooseStakeAmount(funds(), "stake", berlin.account, " 12.50 ")).toEqual({ kind: "stake", validator: berlin.account, amount: "12.5" });
    expect(chooseStakeAmount(funds(), "takeOut", berlin.account, "100.12345678")).toEqual({ kind: "takeOut", validator: berlin.account, amount: "100.123456789" });
    expect(chooseStakeAmount(funds(), "takeOut", berlin.account, null)).toEqual({ kind: "takeOut", validator: berlin.account, amount: "100.123456789" });
  });

  it("is refused with the reason", () => {
    expect(() => chooseStakeAmount(funds(), "stake", berlin.account, "1,5")).toThrow(NO_COMMAS);
    expect(() => chooseStakeAmount(funds(), "stake", berlin.account, "5000")).toThrow("at most 971 XIAN");
    expect(() => chooseStakeAmount(funds(), "takeOut", berlin.account, "101")).toThrow("You have 100.12345678 XIAN here");
    expect(() => chooseStakeAmount(funds(), "takeOut", other.account, "1")).toThrow("You have 0 XIAN here");
    expect(() => chooseStakeAmount(funds(), "takeOut", other.account, null)).toThrow("You have 0 XIAN here");
  });

  it("needs the permission of the account once", () => {
    expect(isStakeAllowed(overview(), "50")).toBe(true);
    expect(isStakeAllowed(overview(), "50.1")).toBe(false);
  });
});

describe("the transaction of a step", () => {
  it("is the one the page describes", () => {
    const validator = berlin.account;
    expect(stakingActionCall({ kind: "stake", validator, amount: "5" })).toEqual(stakingCalls.stake(validator, "5"));
    expect(stakingActionCall({ kind: "takeOut", validator, amount: "5" })).toEqual(stakingCalls.takeOut(validator, "5"));
    expect(stakingActionCall({ kind: "collect", validator })).toEqual(stakingCalls.collect(validator));
    expect(stakingActionCall({ kind: "fetch", id: 7 })).toEqual(stakingCalls.fetch(7));
    expect(Object.keys(STAKING_TEXT).sort()).toEqual(["collect", "fetch", "stake", "takeOut"]);
  });
});

describe("the review of a step", () => {
  const validator = berlin.account;
  const row = (label: string, value: string) => expect.objectContaining({ label, value });

  it("shows staking with its facts and the rewards it pays", () => {
    const review = stakingReview(overview(), { kind: "stake", validator, amount: "12.5" })!;
    expect(review).toMatchObject({ title: "You stake", amount: "12.5 XIAN", note: "with Berlin", warnings: [] });
    expect(review.facts).toHaveLength(3);
    expect(review.rows).toEqual([row("With", "Berlin"), row("Rewards paid as well", "at least 1.5 XIAN")]);
    expect(stakingReview(overview({ positions: [] }), { kind: "stake", validator, amount: "1" })!.rows).toEqual([row("With", "Berlin")]);
    expect(stakingReview(overview({ positions: [stake(berlin, "1")] }), { kind: "stake", validator, amount: "1" })!.rows).toEqual([row("With", "Berlin")]);
    const jailed = overview({ validators: [entry(1, { state: "jailed" })] });
    expect(stakingReview(jailed, { kind: "stake", validator, amount: "1" })!.warnings).toEqual([expect.stringContaining("shut this validator out")]);
  });

  it("shows taking out, the harm to the validator and where rewards go", () => {
    const small = entry(1, { name: "Berlin", total: "500050" });
    const state = overview({ validators: [small, other], positions: [stake(small, "100", { rewards: "1.5", rewardsTo: id(9) })] });
    const review = stakingReview(state, { kind: "takeOut", validator, amount: "60" })!;
    expect(review).toMatchObject({ title: "You take out", amount: "60 XIAN", note: "from Berlin", warnings: [expect.stringContaining("stops being active")] });
    expect(review.rows).toEqual([row("From", "Berlin"), row("Rewards paid as well", "at least 1.5 XIAN"), { label: "Rewards go to", value: id(9), address: true }]);
    expect(stakingReview(state, { kind: "takeOut", validator, amount: "50" })!.warnings).toEqual([]);
  });

  it("shows what is collected and what moves to the wallet", () => {
    expect(stakingReview(overview(), { kind: "collect", validator })).toMatchObject({
      title: "You collect", amount: "1.5 XIAN", note: "from Berlin", facts: [expect.stringContaining("to your balance")], rows: [row("From", "Berlin"), row("Rewards", "at least 1.5 XIAN")]
    });
    const elsewhere = overview({ positions: [stake(berlin, "1", { rewards: "1", rewardsTo: id(9) })] });
    expect(stakingReview(elsewhere, { kind: "collect", validator })!.facts[0]).toContain("other address");
    expect(stakingReview(overview(), { kind: "fetch", id: 7 })).toMatchObject({ title: "You move to your wallet", amount: "5.5 XIAN", note: null, rows: [row("From", "Berlin")] });
    expect(stakingReview(overview({ leaving: [leaving({ own: true })] }), { kind: "fetch", id: 7 })!.rows).toEqual([row("From", "Your own stake")]);
  });

  it("warns when the fee takes more than the step brings, once the fee is known", () => {
    expect(stakingReview(overview(), { kind: "collect", validator })!.warnings).toEqual([]);
    expect(stakingReview(overview(), { kind: "collect", validator }, { chi: 3_000, chiRate: 500, balance: "1000" })!.warnings).toEqual([expect.stringContaining("fee is higher")]);
    expect(stakingReview(overview(), { kind: "collect", validator }, { chi: 3_000, chiRate: null, balance: "1" })!.warnings).toEqual([]);
  });

  it("warns when collecting takes the XIAN that has to stay for taking the stake out", () => {
    const warnings = (balance: string | null, rewards: string, change = {}) =>
      stakingReview(overview({ positions: [stake(berlin, "100", { rewards, ...change })] }), { kind: "collect", validator }, { chi: 3_000, chiRate: 500, balance })!.warnings;
    const short = "After this, less than 20 XIAN are left in your wallet. You need that much to take your stake out again.";
    expect(warnings("25.9", "0.01")).toEqual([expect.stringContaining("fee is higher"), short]);
    expect(warnings("26", "0.01")).toEqual([expect.stringContaining("fee is higher")]);
    // The rewards arrive in the wallet, unless they go to another address.
    expect(warnings("19", "7")).toEqual([]);
    expect(warnings("19", "7", { rewardsTo: id(9) })).toEqual([short]);
    expect(warnings(null, "7")).toEqual([]);
    // Every validator with stake needs its own way out. A stake that penalties took completely needs none.
    const review = (...positions: StakePosition[]) => stakingReview(overview({ positions }), { kind: "collect", validator }, { chi: 3_000, chiRate: 500, balance: "30" })!;
    const first = stake(berlin, "100", { rewards: "7" });
    expect(review(first, stake(other, "5")).warnings).toEqual([expect.stringContaining("less than 40 XIAN")]);
    expect(review(first, stake(other, "0")).warnings).toEqual([]);
    expect(stakingReview(overview(), { kind: "takeOut", validator, amount: "50" }, { chi: 3_000, chiRate: 500, balance: "8" })!.warnings).toEqual([]);
  });

  it("is empty when what it is about is gone", () => {
    const gone = overview({ positions: [], leaving: [] });
    for (const action of [{ kind: "fetch", id: 7 }, { kind: "collect", validator }, { kind: "takeOut", validator, amount: "1" }, { kind: "stake", validator: id(99), amount: "1" }] as const) {
      expect(stakingReview(gone, action)).toBeNull();
    }
  });
});

describe("names and dates", () => {
  it("call a validator by its name, or a short address", () => {
    expect([berlin, other].map(validatorName)).toEqual(["Berlin", "000000...0002"]);
    expect(stakePositionWith(overview(), berlin.account)?.amount).toBe("100.123456789");
    expect(stakePositionWith(overview(), other.account)).toBeUndefined();
  });

  it("say when stake on its way out is free, or why it is not", () => {
    const free = new Date(2026, 11, 28, 16, 3).getTime();
    expect(leavingText(leaving({ free }), free - 1)).toMatch(/^Free on .*28.*2026.*\.$/);
    expect(leavingText(leaving({ free }), free)).toBe("Free.");
    expect(leavingText(leaving({ free: null }), free)).toBe("Free in 14 days, the date comes with the next block.");
    expect(leavingText(leaving({ free, amount: "0" }), free)).toBe("Penalties took all of it.");
    const held = leaving({ free, validator: entry(1, { penalty: true }) });
    expect(leavingText(held, free)).toBe("Held back until a penalty is decided.");
    expect(leavingText(held, free - 1)).toMatch(/^Free on /);
  });
});

describe("committed staking fees", () => {
  const free = { txFeeMode: "free_metered", chiRate: 500n, maxTxChi: 4000 } as const;
  const paid = { ...free, txFeeMode: "paid_metered", chiRate: 1000n } as const;
  const collect = { kind: "collect", validator: berlin.account } as const;
  it("uses free mode for Max and warnings without discarding the chi limit", () => {
    const input = { ...funds(), feePolicy: free };
    expect(roomToStake(input, berlin.account)).toEqual({ fee: "0", reserve: "0", max: "1000" });
    expect(stakingReview(overview(), collect, { ...input, chi: 3000, balance: "1" })!.warnings).toEqual([]);
    expect(() => roomToStake(input, berlin.account, 4001)).toThrow(/limit/);
  });
  it("uses the current policy over an old rate and keeps missing policy distinct", () => {
    expect(roomToStake({ ...funds(), feePolicy: paid }, berlin.account, 3000)).toEqual({ fee: "3", reserve: "10", max: "987" });
    expect(roomToStake({ ...funds(), feePolicy: null }, berlin.account)).toBeNull();
    expect(roomToStake({ ...funds(), chiRate: null, feePolicy: free }, berlin.account)?.max).toBe("1000");
    expect(stakingReview(overview(), collect, { ...funds(), feePolicy: null, chi: 3000, balance: "1" })!.warnings).toEqual([]);
  });
});
