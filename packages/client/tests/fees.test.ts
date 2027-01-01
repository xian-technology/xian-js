import { describe, expect, it } from "vitest";

import { XianClient, executionFee, feePolicyFromSimulation, feeReservation } from "../src/index";

const paid = { txFeeMode: "paid_metered", chiRate: 3n, maxTxChi: 50 } as const;
const free = { ...paid, txFeeMode: "free_metered" } as const;
const third = "0." + "3".repeat(30);
const state = { tx_fee_mode: "paid_metered", max_tx_chi: 50, max_block_chi: 51 };
const simulation = {
  status: 0, chi_used: 1, estimated_fee: third, tx_fee_mode: "paid_metered", chi_rate: "3", max_tx_chi: 50
};

function clientFor(policy: unknown = state, rate = "3", overrides: Record<string, unknown> = {}, heights: string[] = []) {
  const values = new Map([
    ["__fee_policy", { info: "dict", data: typeof policy === "string" ? policy : JSON.stringify(policy) }],
    ["chi_cost.S:value", { info: "int", data: rate }]
  ]);
  const fetchFn = async (input: string) => {
    const path = JSON.parse(new URL(input).searchParams.get("path")!);
    const key = path.slice("/get/".length);
    const { info, data } = values.get(key)!;
    const response = { code: 0, key: btoa(key), height: heights.shift() ?? "7", info, value: btoa(data), ...overrides };
    return Response.json({ result: { response } });
  };
  return new XianClient({ rpcUrl: "http://127.0.0.1:26657", fetchFn: fetchFn as typeof fetch });
}

describe("network fees", () => {
  it("uses the simulation's rate, mode and cap, including failed contract executions", () => {
    expect(feePolicyFromSimulation(simulation)).toEqual(paid);
    expect(feePolicyFromSimulation({ ...simulation, status: 1, tx_fee_mode: "free_metered", estimated_fee: "0" })).toEqual(free);
    expect(feePolicyFromSimulation({ ...simulation, chi_used: 0, estimated_fee: "0" })).toEqual(paid);
    expect(feePolicyFromSimulation({ chi_used: 1 })).toBeNull();
    expect(feePolicyFromSimulation(null)).toBeNull();
  });

  it.each([
    { tx_fee_mode: "unknown" }, { estimated_fee: "0" }, { chi_used: true }, { chi_used: 1.1 },
    { max_tx_chi: 1_000_001 }, { max_tx_chi: 0 }, { chi_rate: "0" }, { chi_rate: 3 },
    { chi_rate: "03" }, { chi_rate: "9".repeat(62) }, { estimated_fee: undefined }
  ])("rejects malformed or contradictory simulation fee fields %j", (change) => {
    expect(() => feePolicyFromSimulation({ ...simulation, ...change })).toThrow();
  });

  it("does not mistake a partial policy for an old node", () => {
    expect(() => feePolicyFromSimulation({ estimated_fee: "0" })).toThrow();
  });

  it("rounds charges down and admission budgets up to the nearest 10^-30 XIAN", () => {
    expect(executionFee(1, paid)).toBe(third);
    expect(feeReservation(1n, paid)).toBe("0." + "3".repeat(29) + "4");
    expect(feeReservation(3, paid)).toBe("1");
    expect(executionFee(50, { ...paid, chiRate: 100n })).toBe("0.5");
    expect(executionFee(1, free)).toBe("0");
    expect(feeReservation(50, free)).toBe("0");
    expect(feeReservation(0, paid)).toBe("0");
  });

  it.each([51, -1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid budgets even on free networks: %s", (chi) => {
    expect(() => feeReservation(chi, free)).toThrow();
    expect(() => executionFee(chi, paid)).toThrow();
  });

  it("accepts exact heights as safe numbers or decimal text", async () => {
    for (const height of [Number.MAX_SAFE_INTEGER, "9007199254740993"]) {
      await expect(clientFor(state, "3", { height }).getFeePolicy()).resolves.toEqual(paid);
    }
  });

  it("rechecks policies across a block boundary and refuses a second split", async () => {
    const heights = ["6", "7", "8", "8"];
    await expect(clientFor(state, "3", {}, heights).getFeePolicy()).resolves.toEqual(paid);
    expect(heights).toEqual([]);
    await expect(clientFor(state, "3", {}, ["6", "7", "8", "9"]).getFeePolicy()).rejects.toThrow(/height/);
  });

  it("rejects invalid policies supplied by a caller", () => {
    expect(() => feeReservation(0, { ...free, chiRate: 0n })).toThrow();
    expect(() => executionFee(0, { ...free, maxTxChi: 0 })).toThrow();
  });

  it("reads exact committed policy for pre-simulation estimates without inferring free from a tiny fee", async () => {
    const rate = "9".repeat(61);
    const policy = await clientFor(state, rate).getFeePolicy();
    expect(policy).toEqual({ ...paid, chiRate: BigInt(rate) });
    expect(executionFee(1, policy)).toBe("0");
    expect(feeReservation(1, policy)).toBe("0." + "0".repeat(29) + "1");
    await expect(clientFor({ ...state, tx_fee_mode: "free_metered" }).getFeePolicy()).resolves.toEqual(free);
  });

  it.each([
    [null, "3", {}], [{ ...state, max_block_chi: 49 }, "3", {}],
    [{ ...state, max_block_chi: 10_000_001 }, "3", {}], [{ ...state, extra: 1 }, "3", {}],
    [state, "0", {}], [state, "1.5", {}], [state, "3", { height: "0" }],
    [state, "3", { height: [7] }], [state, "3", { height: Number.MAX_SAFE_INTEGER + 1 }],
    [state, "3", { key: btoa("other") }], [state, "3", { info: "str" }],
    ['{"tx_fee_mode":"paid_metered","tx_fee_mode":"free_metered","max_tx_chi":50,"max_block_chi":51}', "3", {}],
  ] as const)("refuses untrusted policy or rate %j", async (policy, rate, overrides) => {
    await expect(clientFor(policy, rate, overrides).getFeePolicy()).rejects.toThrow();
  });
});

it("caps an automatic budget, including the margin, at the simulated network limit", async () => {
  const request = { sender: "1".repeat(64), chainId: "local", contract: "currency", function: "transfer", kwargs: { to: "bob", amount: 1 }, nonce: 1 };
  const client = clientFor();
  client.simulate = async () => ({ ...simulation, max_tx_chi: 2 });
  await expect(client.buildTx(request)).resolves.toMatchObject({ payload: { chi_supplied: 2 } });
});
