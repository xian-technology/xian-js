import { describe, expect, it, vi } from "vitest";
import {
  AbciError, NO_COMMAS, STAKING, amountToTakeOut, awaitsPayout, costWarning, daysText, endangersValidator, readStakeAmount, rewardsReceived, stakeAmountText, stakeFacts, stakeToFetch, stakingCalls,
  stakingOverview, stakingRefusal, stakingRoom, takeOutFacts, validatorStatus,
  type StakingOverview, type StakingValidator
} from "../src/index.js";

const ME = "a".repeat(64);
const FRIEND = "f".repeat(64);
const fixed = (value: string) => ({ __fixed__: value });
const id = (n: number) => n.toString(16).padStart(64, "0");
const POLICY = { unbonding_period_days: 14, min_self_bond: 100_000, min_total_bond: 500_000, selection_mode: "manual" };

interface Position { amount?: unknown; rewards?: unknown; shares: unknown; rewardKey?: string }
interface Chain {
  validators?: Record<string, unknown>[];
  positions?: Record<string, Position>;
  unbonds?: Record<string, unknown>[];
  policy?: Record<string, unknown> | null;
  approved?: unknown;
  events?: { recipient: string; amount: unknown }[];
  index?: boolean;
  /** A page of waiting entries that changes under the reader, once. */
  stale?: boolean;
}

function validator(account: string, change: Record<string, unknown> = {}) {
  return {
    account, status: "active", active: true, meets_min_bonds: true, jailed: false, moniker: "", commission_bps: 500, pending_slash_count: 0,
    pending_leave_at: false, self_bond: fixed("500000"), locked_bonus: 0, locked_bonus_until: null, total_bond: fixed("600000"), ...change
  };
}

function unbond(number: number, change: Record<string, unknown> = {}) {
  return {
    unbond_id: number, id: number, owner: ME, validator: id(1), amount: fixed("5.5"), kind: "delegation", claimed: false,
    created_at: "2026-12-01 10:00:00", unlock_at: "2026-12-15 10:00:00.250000", unbonding_period_days: 14, ...change
  };
}

function node({ validators = [], positions = {}, unbonds = [], policy = POLICY, approved = null, events = [], index = true, stale = false }: Chain = {}) {
  let running = 0;
  const slice = (items: unknown[], cursor: unknown, limit: number) => {
    const start = Number(cursor ?? 0);
    return { items: items.slice(start, start + limit), next_cursor: start + limit < items.length ? start + limit : null };
  };
  const answers: Record<string, (kwargs: Record<string, unknown>) => unknown> = {
    get_policy_config: () => policy,
    get_validators_page: ({ cursor, limit }) => {
      expect(limit).toBe(25);
      const { items, next_cursor } = slice(validators, cursor, 25);
      return { validators: items, next_cursor };
    },
    get_delegation: ({ delegator, validator: account }) => {
      const { amount, rewards, shares, rewardKey } = positions[account as string]!;
      return { delegator, validator: account, amount, shares, pending_rewards: rewards ?? 0, reward_key: rewardKey ?? delegator };
    },
    get_pending_unbond_page: ({ owner, cursor }) => {
      expect(owner).toBe(ME);
      if (stale && cursor != null) {
        stale = false;
        throw new Error("Invalid or stale unbond cursor.");
      }
      const start = cursor === null ? 0 : unbonds.findIndex((entry) => entry.unbond_id === cursor);
      const end = start + 100;
      return { unbonds: unbonds.slice(start, end), next_cursor: unbonds[end]?.unbond_id ?? null };
    }
  };
  return {
    call: vi.fn(async ({ contract, function: method, kwargs }: { contract: string; function: string; kwargs: Record<string, unknown> }) => {
      expect(contract).toBe(STAKING);
      if (++running > 1) throw new Error("Simulation capacity exceeded on this node; retry later");
      await Promise.resolve();
      running--;
      return answers[method]!(kwargs);
    }),
    getContractMethods: vi.fn(async () => policy === null ? [{ name: "vote" }] : [{ name: "delegate" }, { name: "get_validators_page" }]),
    getState: vi.fn(async (contract: string, variable: string, keys: string[] = []) => {
      if (contract === "currency") {
        expect([variable, ...keys]).toEqual(["approvals", ME, STAKING]);
        return approved;
      }
      if (contract === "validator_penalties") {
        expect(variable).toBe("pending_counts");
        return validators.find(({ account }) => account === keys[0])?.pending_slash_count || null;
      }
      expect([contract, variable, keys[0]]).toEqual([STAKING, "delegation_shares", ME]);
      return positions[keys[1]!]?.shares ?? null;
    }),
    getEventPage: vi.fn(async (contract: string, event: string, filters: Record<string, string>, { afterId = 0 } = {}) => {
      if (!index) throw new AbciError("Unknown query path: event_page");
      expect([contract, event, filters]).toEqual([STAKING, "DelegatorRewardClaimed", { delegator: ME }]);
      const items = events.slice(afterId, afterId + 2).map(({ recipient, amount }) =>
        ({ contract, event, dataIndexed: { delegator: ME, validator: id(1), recipient }, data: { amount } }));
      return { items, scannedId: afterId + items.length, full: items.length === 2 };
    })
  };
}

const read = async (chain: Chain) => (await stakingOverview(node(chain) as never, ME))!;
const states = ({ validators }: StakingOverview) => Object.fromEntries(validators.map((entry) => [Number.parseInt(entry.account, 16), entry.state]));

describe("the staking of an account", () => {
  it("is null on a network that has none", async () => {
    expect(await stakingOverview(node({ policy: null }) as never, ME)).toBeNull();
  });

  it("takes its terms from the network and never guesses one", async () => {
    expect((await read({})).terms).toEqual({ days: 14, minimumOwn: "100000", minimumTotal: "500000", voted: true });
    expect((await read({ policy: { ...POLICY, selection_mode: "hybrid" } })).terms.voted).toBe(false);
    await expect(read({ policy: { ...POLICY, unbonding_period_days: null } })).rejects.toThrow("terms this version cannot read");
    await expect(read({ policy: { ...POLICY, min_total_bond: "x" } })).rejects.toThrow("cannot read");
    await expect(read({ policy: { ...POLICY, selection_mode: null } })).rejects.toThrow("cannot read");
  });

  it("shows every stake at what it is worth now, with its rewards", async () => {
    const overview = await read({
      validators: [validator(id(1), { moniker: "Berlin", commission_bps: 725 }), validator(id(2)), validator(id(3))],
      positions: {
        [id(1)]: { amount: fixed("95.000000000000000000000000000001"), rewards: fixed("0.25"), shares: fixed("100") },
        [id(3)]: { amount: 5, rewards: 1, shares: 5, rewardKey: FRIEND }
      },
      approved: fixed("12.5")
    });
    expect(overview.positions).toEqual([
      { validator: overview.validators.find(({ account }) => account === id(1)), amount: "95.000000000000000000000000000001", rewards: "0.25", rewardsTo: null },
      { validator: overview.validators.find(({ account }) => account === id(3)), amount: "5", rewards: "1", rewardsTo: FRIEND }
    ]);
    expect(overview.totals).toEqual({ staked: "100.000000000000000000000000000001", rewards: "1.25", leaving: "0" });
    expect(overview.approved).toBe("12.5");
    expect(overview.positions[0]!.validator).toMatchObject({ name: "Berlin", fee: "7.25", total: "600000", state: "earning", penalty: false, open: true });
  });

  it("keeps a stake that a penalty has taken completely", async () => {
    const { positions, totals } = await read({ validators: [validator(id(1))], positions: { [id(1)]: { amount: 0, shares: fixed("100") } } });
    expect(positions).toMatchObject([{ amount: "0", rewards: "0" }]);
    expect(totals.staked).toBe("0");
  });

  it("does not show an amount it cannot read", async () => {
    await expect(read({ validators: [validator(id(1))], positions: { [id(1)]: { amount: null, shares: 1 } } })).rejects.toThrow("cannot read");
    await expect(read({ validators: [validator(id(1), { total_bond: undefined })] })).rejects.toThrow("cannot read");
  });

  it("reads more validators and waiting entries than fit on one page", async () => {
    const chain = node({
      validators: Array.from({ length: 60 }, (_, index) => validator(id(index + 1))),
      positions: { [id(60)]: { amount: 7, shares: 7 } },
      unbonds: Array.from({ length: 230 }, (_, index) => unbond(index + 1, { amount: 1 }))
    });
    const overview = (await stakingOverview(chain as never, ME))!;
    expect(overview.validators).toHaveLength(60);
    expect(overview.positions).toMatchObject([{ amount: "7", validator: { account: id(60) } }]);
    expect(overview.leaving).toHaveLength(230);
    expect(overview.totals.leaving).toBe("230");
  });

  it("follows the next unbond ID across gaps, not its index in the list", async () => {
    const unbonds = Array.from({ length: 102 }, (_, index) => unbond(10 * index + 3));
    const overview = await read({ validators: [validator(id(1))], unbonds });
    expect(overview.leaving.map(({ id }) => id)).toEqual(unbonds.map((entry) => entry.unbond_id));
  });

  it.each([
    [{ unbonds: [unbond(1)], next_cursor: 3 }, { unbonds: [unbond(1)], next_cursor: null }],
    [{ unbonds: [unbond(1)], next_cursor: 3 }, { unbonds: [unbond(4)], next_cursor: null }],
    [{ unbonds: [unbond(1)], next_cursor: 3 }, { unbonds: [], next_cursor: null }],
    [{ unbonds: [unbond(1)], next_cursor: 1 }],
    [{ unbonds: [unbond(2), unbond(2)], next_cursor: null }],
    [{ unbonds: [unbond(3), unbond(1)], next_cursor: null }],
    [{ unbonds: [unbond(1)] }],
    [{ unbonds: [unbond(0)], next_cursor: null }],
  ])("rejects repeated or incomplete unbonds before totaling them (%#)", async (...pages) => {
    const chain = node({ validators: [validator(id(1))] });
    const answer = chain.call.getMockImplementation()!;
    chain.call.mockImplementation(async (request) => {
      if (request.function !== "get_pending_unbond_page") return answer(request);
      if (pages.length === 0) throw new Error("Fetched past an invalid page");
      return pages.shift();
    });
    await expect(stakingOverview(chain as never, ME)).rejects.toThrow("cannot read");
  });

  it.each([undefined, 0, 2, 1.5, "1", Number.MAX_SAFE_INTEGER + 1])(
    "stops on an invalid next validator offset %s", async (cursor) => {
      const chain = node();
      const answer = chain.call.getMockImplementation()!;
      chain.call.mockImplementation(async (request) => {
        if (request.function !== "get_validators_page") return answer(request);
        if (request.kwargs.cursor !== null) throw new Error("Fetched past an invalid page");
        return { validators: [validator(id(1))], next_cursor: cursor };
      });
      await expect(stakingOverview(chain as never, ME)).rejects.toThrow("cannot read");
    }
  );

  it("starts over when the waiting entries change while it reads them", async () => {
    const overview = await read({ stale: true, validators: [validator(id(1))], unbonds: Array.from({ length: 130 }, (_, index) => unbond(index + 1)) });
    expect(new Set(overview.leaving.map(({ id }) => id)).size).toBe(130);
    expect(overview.leaving).toHaveLength(130);
  });

  it("does not ask again after any other failure", async () => {
    const chain = node();
    const answer = chain.call.getMockImplementation()!;
    chain.call.mockImplementation(async (request) => {
      if (request.function === "get_pending_unbond_page") throw new Error("The node is away");
      return answer(request);
    });
    await expect(stakingOverview(chain as never, ME)).rejects.toThrow("The node is away");
    expect(chain.call.mock.calls.filter(([request]) => request.function === "get_pending_unbond_page")).toHaveLength(1);
  });

  it("offers no validator whose pool was taken completely", async () => {
    const { validators } = await read({
      validators: [validator(id(1), { total_shares: fixed("100"), total_delegated: 0 }), validator(id(2), { total_shares: fixed("100"), total_delegated: fixed("95") }), validator(id(3), { total_shares: 0, total_delegated: 0 })]
    });
    expect(validators.map(({ open }) => open)).toEqual([true, true, false]);
    expect(validators[2]!.account).toBe(id(1));
  });

  it("tells what a validator is doing", async () => {
    const overview = await read({
      validators: [
        validator(id(1)),
        validator(id(2), { status: "pending", active: false }),
        validator(id(3), { status: "approved", active: false, meets_min_bonds: false }),
        validator(id(4), { meets_min_bonds: false }),
        validator(id(5), { jailed: true, active: false }),
        validator(id(6), { status: "leaving", pending_leave_at: "2026-12-20 10:00:00" }),
        validator(id(7), { status: "left", active: false, meets_min_bonds: false }),
        validator(id(8), { status: "removed", active: false }),
        validator(id(9), { status: "approved", active: false }),
        validator(id(10), { pending_slash_count: 1 }),
        validator(id(11), { status: "pending", active: false, meets_min_bonds: false })
      ],
      positions: Object.fromEntries([5, 6, 7, 8].map((number) => [id(number), { amount: 1, shares: 1 }]))
    });
    expect(states(overview)).toEqual({ 1: "earning", 2: "waiting", 3: "low", 4: "low", 5: "jailed", 6: "leaving", 7: "left", 8: "left", 9: "waiting", 10: "earning", 11: "low" });
    const open = overview.validators.filter((entry) => entry.open).map(({ account }) => Number.parseInt(account, 16));
    expect(open.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 9, 11]);
    expect(overview.validators.find(({ account }) => account === id(10))!.penalty).toBe(true);
  });

  it("lists the validators to choose first, those that earn and take the least before the others", async () => {
    const { validators } = await read({
      validators: [
        validator(id(1), { status: "pending", active: false, commission_bps: 0 }), validator(id(2), { commission_bps: 900 }),
        validator(id(3), { jailed: true, commission_bps: 0 }), validator(id(4), { commission_bps: 100 }),
        validator(id(5), { commission_bps: 100, total_bond: 700_000 })
      ]
    });
    expect(validators.map(({ account }) => Number.parseInt(account, 16))).toEqual([5, 4, 2, 1, 3]);
  });

  it("leaves out validators that left and hold nothing of the account", async () => {
    const { validators, leaving } = await read({
      validators: [validator(id(1)), validator(id(2), { status: "left", active: false }), validator(id(3), { status: "withdrawn", active: false })],
      unbonds: [unbond(1, { validator: id(3) })]
    });
    expect(validators.map(({ account }) => account)).toEqual([id(1)]);
    expect(leaving[0]!.validator).toMatchObject({ account: id(3), state: "left" });
  });

  it("cleans names, which are texts of strangers", async () => {
    const name = async (moniker: unknown) => (await read({ validators: [validator(id(1), { moniker })] })).validators[0]!.name;
    expect(await name("  Anna's\n<b>node</b> \u202e\u200b\u0007 ok ")).toBe("Anna's <b>node</b> ok");
    expect(await name("x".repeat(500))).toBe(`${"x".repeat(31)}…`);
    expect(await name("x".repeat(32))).toBe("x".repeat(32));
    expect(await name("\u{1f600}".repeat(40))).toBe(`${"\u{1f600}".repeat(31)}…`);
    expect(await name("नमस्ते cafe\u0301")).toBe("नमस्ते café");
    expect(await name(`z${"\u0301".repeat(40)}`)).toHaveLength(3);
    for (const none of ["", " \u200e ", null, 5]) expect(await name(none)).toBeNull();
  });

  it("shows the stake of a validator's own account apart, without mixing it into the rest", async () => {
    const overview = await read({
      validators: [validator(ME, { self_bond: fixed("526000.5"), locked_bonus: fixed("500000"), locked_bonus_until: "2027-12-27 10:00:00", status: "active" }), validator(id(2))]
    });
    expect(overview.own).toMatchObject({ amount: "526000.5", bonus: "500000", bonusUntil: Date.parse("2027-12-27T10:00:01Z"), validator: { state: "earning" } });
    expect(overview.validators.map(({ account }) => account)).toEqual([id(2)]);
    expect(overview.totals.staked).toBe("0");
    expect((await read({ validators: [validator(id(2))] })).own).toBeNull();
    expect((await read({ validators: [validator(ME, { status: "left", self_bond: 0 })] })).own).toBeNull();
  });
});

describe("what is on its way out", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");

  it("has its date, the earliest first, and none before the network has set it", async () => {
    const { leaving } = await read({
      validators: [validator(id(1), { moniker: "Berlin" })],
      unbonds: [unbond(1, { unlock_at: null }), unbond(2, { unlock_at: "2026-12-20 10:00:00" }), unbond(3), unbond(4, { kind: "self" })]
    });
    expect(leaving.map(({ id }) => id)).toEqual([3, 4, 2, 1]);
    expect(leaving[0]).toEqual({
      id: 3, amount: "5.5", free: Date.parse("2026-12-15T10:00:01Z"), days: 14, own: false, validator: expect.objectContaining({ name: "Berlin" })
    });
    expect(leaving[1]!.own).toBe(true);
    expect(leaving[3]!.free).toBeNull();
  });

  it("can be fetched from its date on, unless a penalty is open or nothing is left", async () => {
    const { leaving } = await read({
      validators: [validator(id(1)), validator(id(2), { pending_slash_count: 1 })],
      unbonds: [unbond(1), unbond(2, { validator: id(2) }), unbond(3, { amount: 0 }), unbond(4, { unlock_at: null }), unbond(5, { unlock_at: "2026-12-16 00:00:00.5" })]
    });
    expect(leaving.filter((entry) => awaitsPayout(entry, now)).map(({ id }) => id)).toEqual([1]);
    expect(awaitsPayout(leaving.find(({ id }) => id === 5)!, Date.parse("2026-12-16T00:00:01Z"))).toBe(true);
  });
});

describe("the reminder for stake that is free", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const reminder = (chain: Chain) => stakeToFetch(node(chain) as never, ME, now);

  it("adds up what can be moved now", async () => {
    const validators = [validator(id(1)), validator(id(2), { pending_slash_count: 2 })];
    const unbonds = [unbond(1), unbond(2, { amount: fixed("0.25") }), unbond(3, { validator: id(2) }), unbond(4, { unlock_at: "2026-12-20 10:00:00" }), unbond(5, { amount: 0 })];
    expect(await reminder({ validators, unbonds })).toBe("5.75");
  });

  it("is null when nothing is free or the network has no staking", async () => {
    expect(await reminder({ unbonds: [unbond(1, { unlock_at: null })] })).toBeNull();
    expect(await reminder({ policy: null })).toBeNull();
  });
});

describe("rewards received so far", () => {
  it("counts what reached the account itself", async () => {
    const events = [{ recipient: ME, amount: fixed("0.1") }, { recipient: FRIEND, amount: 9 }, { recipient: ME, amount: 2 }, { recipient: ME, amount: fixed("0.000000000000000000000000000001") }];
    expect(await rewardsReceived(node({ events }) as never, ME)).toBe("2.100000000000000000000000000001");
    expect(await rewardsReceived(node() as never, ME)).toBe("0");
  });

  it("is unknown, not zero, without an index", async () => {
    expect(await rewardsReceived(node({ index: false }) as never, ME)).toBeNull();
    expect(await rewardsReceived(node({ events: [{ recipient: ME, amount: null }] }) as never, ME)).toBeNull();
    const endless = Array.from({ length: 50 }, () => ({ recipient: ME, amount: 1 }));
    expect(await rewardsReceived(node({ events: endless }) as never, ME)).toBeNull();
  });
});

describe("how much can be staked", () => {
  it("keeps the fees of this step and of taking everything out again", () => {
    const room = stakingRoom({ balance: "1000.123456789123", chiRate: 500, stakes: 1 });
    expect(room).toEqual({ fee: "9", reserve: "20", max: "971.12345678" });
    expect(stakingRoom({ balance: "1000", chiRate: 500, stakes: 3 })).toEqual({ fee: "9", reserve: "60", max: "931" });
  });

  it("takes the exact fee once it is known", () => {
    expect(stakingRoom({ balance: "1000", chiRate: 500, stakes: 1, chi: 3_292 })).toEqual({ fee: "6.584", reserve: "20", max: "973.416" });
    expect(stakingRoom({ balance: "100", chiRate: 3, stakes: 1, chi: 1 }).fee).toBe("0.333333333333333333333333333334");
  });

  it("offers nothing when the balance only covers the fees", () => {
    expect(stakingRoom({ balance: "29", chiRate: 500, stakes: 1 }).max).toBe("0");
    expect(stakingRoom({ balance: "0", chiRate: 500, stakes: 1 }).max).toBe("0");
  });
});

describe("taking out below the minimum of a validator", () => {
  const terms = { days: 14, minimumOwn: "100000", minimumTotal: "500000", voted: true };
  const earning = (total: string, change: Partial<StakingValidator> = {}): StakingValidator =>
    ({ account: id(1), name: null, fee: "5", total, state: "earning", penalty: false, open: true, ...change });
  const overview = (...validators: StakingValidator[]) => ({ terms, validators, own: null }) as unknown as StakingOverview;

  it("is noticed exactly at the limit", () => {
    const first = earning("500100");
    const all = overview(first, earning("900000", { account: id(2) }));
    expect(endangersValidator(all, first, "100")).toBe(false);
    expect(endangersValidator(all, first, "100.000000000000000000000000000001")).toBe(true);
  });

  it("does not matter for one that does not earn, or for the last one that does", () => {
    const low = earning("400000", { state: "low" });
    expect(endangersValidator(overview(low, earning("900000", { account: id(2) })), low, "5")).toBe(false);
    const last = earning("500000");
    expect(endangersValidator(overview(last, low), last, "5")).toBe(false);
    expect(endangersValidator({ ...overview(last), own: { validator: earning("900000", { account: ME }) } } as StakingOverview, last, "5")).toBe(true);
  });
});

describe("the words", () => {
  const terms = { days: 14, minimumOwn: "100000", minimumTotal: "500000", voted: true };
  const entry = (change: Partial<StakingValidator> = {}): StakingValidator =>
    ({ account: id(1), name: null, fee: "7.25", total: "500100", state: "earning", penalty: false, open: true, ...change });
  const overview = { terms, validators: [entry(), entry({ account: id(2) })], own: null } as unknown as StakingOverview;

  it("write amounts to the last digit shown and never call a rest 0", () => {
    expect(["0", "1234567.5", "0.123456789", "999", "1000.000000001", "0.00000001", "0.000000009"].map(stakeAmountText))
      .toEqual(["0", "1,234,567.5", "0.12345678", "999", "1,000", "0.00000001", "less than 0.00000001"]);
    expect([1, 14].map(daysText)).toEqual(["1 day", "14 days"]);
  });

  it("name the days of the network, the risk and the part of the validator before staking", () => {
    const facts = stakeFacts({ ...terms, days: 21 }, entry()).join("\n");
    expect(facts).toContain("takes 21 days");
    expect(facts).toContain("the same part of yours");
    expect(facts).toContain("nobody can promise");
    expect(facts).toContain("keeps 7.25 %");
  });

  it("say what a state means for stake there", () => {
    expect(validatorStatus(entry())).toEqual({ label: "Active", text: null });
    for (const state of ["waiting", "low", "jailed", "leaving", "left"] as const) {
      expect(validatorStatus(entry({ state })).text).toContain("earns nothing");
    }
    // It can still be active, for example as the last one, and then it still earns.
    expect(validatorStatus(entry({ state: "low" })).text).toContain("While it is not active, stake there earns nothing.");
    expect(validatorStatus(entry({ penalty: true }))).toMatchObject({ label: "Penalty open", text: expect.stringMatching(/^A penalty/) });
    expect(validatorStatus(entry({ penalty: true, state: "jailed" })).text).toMatch(/shut this validator out.*A penalty/);
  });

  it("explain the second step and warn about the minimum when taking out", () => {
    const position = { validator: entry(), amount: "300", rewards: "0", rewardsTo: null };
    const harmless = takeOutFacts(overview, position, "100");
    expect(harmless.facts.join(" ")).toMatch(/free in 14 days.*second transaction/);
    expect(harmless.warning).toBeNull();
    expect(takeOutFacts(overview, position, "101").warning).toMatch(/less than 500,000 XIAN.*let it in again/);
    expect(takeOutFacts({ ...overview, terms: { ...terms, voted: false } }, position, "101").warning).not.toContain("let it in again");
    expect(takeOutFacts(overview, { ...position, validator: entry({ state: "left" }) }, "1").facts[0]).toContain("at the latest");
    expect(takeOutFacts(overview, { ...position, amount: "0" }, "0")).toMatchObject({ facts: [expect.stringContaining("all of this stake")], warning: null });
  });

  it("warn when the fees take more than a step brings", () => {
    expect(costWarning("collect", "6.2", 3_100, 500)).toBeNull();
    expect(costWarning("collect", "6.199999999999999999999999999999", 3_100, 500)).toContain("Wait until more has come together");
    // Taking out needs a second transaction, so its fees count as well.
    expect(costWarning("takeOut", "19.9", 4_500, 500)).toContain("higher than what you get");
    expect(costWarning("takeOut", "20", 4_500, 500)).toBeNull();
    expect(costWarning("fetch", "7", 3_900, 500)).toContain("higher than what you get");
    expect(costWarning("fetch", "8", 3_900, 500)).toBeNull();
    expect(costWarning("stake", "19", 3_300, 500)).toContain("Taking it out again");
    expect(costWarning("stake", "20", 3_300, 500)).toBeNull();
    expect(costWarning("collect", "0", 3_100, null)).toBeNull();
  });
});

describe("an amount that somebody types", () => {
  it("is exact, or says what is wrong", () => {
    expect(["12", " 0.50 ", ".5", "1000000.000000000000000000000000000001"].map(readStakeAmount)).toEqual(["12", "0.5", "0.5", "1000000.000000000000000000000000000001"]);
    for (const wrong of ["", "0", "0.0", "-1", "1e3", "abc", "0x10", `0.${"0".repeat(30)}1`]) expect(() => readStakeAmount(wrong)).toThrow("Enter an amount");
    expect(() => readStakeAmount("1,5")).toThrow(NO_COMMAS);
  });

  it("takes everything out when only an invisible rest would stay", () => {
    expect(amountToTakeOut("999.123456789", "999.12345678")).toBe("999.123456789");
    expect(amountToTakeOut("999.123456789", "999.123456789")).toBe("999.123456789");
    expect(amountToTakeOut("999.123456789", "999.12345677")).toBe("999.12345677");
    expect(amountToTakeOut("999.123456789", "999.12345679")).toBeNull();
  });
});

describe("the transactions", () => {
  it("name the contract, the validator and the exact amount", () => {
    expect(stakingCalls.approve("12.50")).toEqual({ contract: "currency", function: "approve", kwargs: { amount: fixed("12.5"), to: "validators" } });
    expect(stakingCalls.stake(id(1), "12.5")).toEqual({ contract: "validators", function: "delegate", kwargs: { validator: id(1), amount: fixed("12.5") } });
    expect(stakingCalls.takeOut(id(1), "0")).toEqual({ contract: "validators", function: "undelegate", kwargs: { validator: id(1), amount: fixed("0") } });
    expect(stakingCalls.collect(id(1))).toEqual({ contract: "validators", function: "claim_rewards", kwargs: { validator: id(1) } });
    expect(stakingCalls.fetch(7)).toEqual({ contract: "validators", function: "claim_unbond", kwargs: { unbond_id: 7 } });
  });
});

describe("a refusal", () => {
  it.each([
    ["AssertionError('Validator penalty pending.')", "penalty"],
    ["AssertionError('Closed.')", "Choose another"],
    ["AssertionError('Delegation pool fully slashed.')", "Choose another"],
    ["AssertionError('Not enough delegated stake.')", "worth less"],
    ["AssertionError('Undelegation too small.')", "larger amount"],
    ["AssertionError('Unbond time anchor pending.')", "a minute"],
    ["AssertionError('Unbond is still locked.')", "a minute"],
    ["AssertionError('Unbond already claimed.')", "already in your wallet"],
    ["AssertionError('Use bond_self.')", "own validator"],
    ["AssertionError('Not enough coins approved to send. You have 0 approved and are trying to spend 5')", "first step"],
    ["AssertionError('Not enough coins to send. You have 3 and are trying to spend 5')", "smaller amount"],
    ["This transaction would fail: Closed.", "Choose another"]
  ])("%s says what to do", (message, words) => {
    expect(stakingRefusal(message)).toContain(words);
  });

  it("leaves other messages alone", () => {
    expect(stakingRefusal("The node is away")).toBeNull();
    expect(stakingRefusal("AssertionError('Token frozen: Closed.x')")).toBeNull();
  });
});
