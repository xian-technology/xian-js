import { describe, expect, it, vi } from "vitest";
import { createXianDappPolicyForRequest, describeTreasuryPayout, evaluateXianDappPolicy, type XianAutoApproveMethod } from "../src/index.js";

const TO = "ab".repeat(32);
const waiting = { status: "waiting", contract_name: "currency", amount: { __fixed__: "2500000.5" }, to: TO, payable_at: { __time__: [2027, 1, 3, 0, 0, 0, 0] } };
const call = (fn: string, proposal_id: unknown = 7, contract = "dao") => ({ contract, function: fn, kwargs: { proposal_id } });
const describe_ = (record: unknown, action = call("pay")) => describeTreasuryPayout(action, vi.fn(async () => record));

describe("calls about payouts of the treasury", () => {
  it("shows amount, token and full recipient of a payout", async () => {
    const read = vi.fn(async () => waiting);
    const view = await describeTreasuryPayout(call("pay"), read);
    expect(read).toHaveBeenCalledWith("dao", "payouts", ["7"]);
    expect(view).toMatchObject({ warning: null, facts: [{ label: "Payout", value: "Proposal 7" }, { label: "Amount", value: "2,500,000.5 XIAN" }, { label: "Recipient", value: TO, monospace: true }] });
    expect(view!.title).toMatch(/treasury/);
    expect((await describe_(waiting, call("cancel_payout")))!.title).toMatch(/^Cancel/);
  });

  it.each([["12345678901234567890", "12,345,678,901,234,567,890"], [12345678901234567890n, "12,345,678,901,234,567,890"], [40, "40"], [{ __fixed__: "0.00000001" }, "0.00000001"], [{ __big_int__: "1000" }, "1,000"]])(
    "writes the amount %s without rounding", async (amount, text) => {
      expect((await describe_({ ...waiting, amount }))!.facts[1]!.value).toBe(`${text} XIAN`);
    });

  it.each(["con_xian", "XIAN", "currency "])("names the token %j by its contract", async (contract_name) => {
    expect((await describe_({ ...waiting, contract_name }))!.facts[1]!.value).toBe(`2,500,000.5 of the token ${contract_name}`);
  });

  it.each([["paid", /already paid/], ["cancelled", /already cancelled/]] as const)("says that a payout was %s", async (status, words) => {
    const view = await describe_({ ...waiting, status });
    expect(view!.warning).toMatch(words);
    expect(view!.facts).toHaveLength(3);
  });

  it.each([null, "text", {}, { ...waiting, amount: "much" }, { ...waiting, amount: "1.2.3" }, { ...waiting, to: 5 }, { ...waiting, contract_name: "" }, { ...waiting, status: "?" }])(
    "says that it can't show %j", async (record) => {
      expect(await describe_(record)).toMatchObject({ facts: [{ value: "Proposal 7" }], warning: expect.stringMatching(/couldn't read/) });
    });

  it("says so if the network does not answer, or the number is none", async () => {
    const down = await describeTreasuryPayout(call("pay"), async () => { throw new Error("down"); });
    expect(down!.warning).toMatch(/couldn't read/);
    const read = vi.fn(async () => waiting);
    for (const id of ["7:x", -1, 1.5, 2 ** 60, null, { __fixed__: "7.0" }]) {
      expect(await describeTreasuryPayout(call("pay", id), read)).toMatchObject({ facts: [], warning: expect.stringMatching(/couldn't read/) });
    }
    expect(read).not.toHaveBeenCalled();
    for (const id of ["7", 7n]) expect((await describeTreasuryPayout(call("pay", id), read))!.warning).toBeNull();
  });

  it("leaves every other call alone", async () => {
    for (const action of [null, {}, call("pay", 7, "con_dao"), call("get_payout"), call("toString")]) expect(await describe_(waiting, action as never)).toBeNull();
  });

  it.each(["xian_sendCall", "xian_sendTransaction", "xian_signTransaction"] as XianAutoApproveMethod[])("is asked every time by %s, whatever rule is stored", (method) => {
    const request = (contract: string, fn: string) => ({
      method,
      params: [method === "xian_sendCall"
        ? { intent: { contract, function: fn, kwargs: { proposal_id: 7 }, chi: 100 } }
        : { tx: { payload: { contract, function: fn, kwargs: { proposal_id: 7 }, chi_supplied: 100 } } }]
    });
    const site = { origin: "https://a.example", account: TO, chainId: "xian-1" };
    const rule = { id: "1", ...site, methods: [method], maxChi: 1_000, argumentScope: "any" as const, createdAt: 1 };
    for (const fn of ["pay", "cancel_payout"]) {
      expect(evaluateXianDappPolicy(rule, site, request("dao", fn))).toMatchObject({ matched: false, reason: "always asked" });
      for (const [contract, name] of [["dao", fn], [" dao ", ` ${fn} `]] as const) {
        expect(createXianDappPolicyForRequest({ id: "2", ...site, request: request(contract, name), now: 1 })).toBeNull();
      }
    }
    expect(evaluateXianDappPolicy(rule, site, request("con_dao", "pay")).matched).toBe(true);
    expect(createXianDappPolicyForRequest({ id: "2", ...site, request: request("con_dao", "pay"), now: 1 })).not.toBeNull();
  });
});
