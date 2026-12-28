import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FiatProblem, formatFiat, loadDollarRate, loadXianDollars } from "../src/fiat";

/** A DEX with one pool; reserves come as the chain sends them. */
const dex = (tokens: [string, string], reserves: [unknown, unknown]) => ({
  getState: async (contract: string, variable: string, keys: string[] = []) => {
    if (contract !== "con_pairs") throw new Error(`asked ${contract}`);
    if (variable === "toks_to_pair") return keys.join() === tokens.join() ? 7 : null;
    return keys[0] === "7" ? { reserve0: reserves[0], reserve1: reserves[1] }[keys[1]!] : null;
  }
});
const fixed = (value: string) => ({ __fixed__: value });

const mockFetch = vi.fn();
const answers = (body: unknown, ok = true) => mockFetch.mockResolvedValueOnce({ ok, json: async () => body });
let clock = Date.now();
beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
  // Later than what an earlier test remembered.
  clock += 24 * 60 * 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the price in the pool", () => {
  it.each([
    ["con_usd", dex(["con_usd", "currency"], [fixed("500"), fixed("2000")])],
    ["zusd", dex(["currency", "zusd"], [fixed("2000"), "500"])]
  ])("is dollars for one XIAN, whichever token comes first: %s", async (token, rpc) => {
    await expect(loadXianDollars(rpc, token)).resolves.toBe(0.25);
  });

  it.each([
    ["there is no pool", dex(["con_other", "currency"], [fixed("1"), fixed("1")])],
    ["the pool is empty", dex(["con_usd", "currency"], [fixed("0"), fixed("0")])]
  ])("is missing when %s", async (_, rpc) => {
    await expect(loadXianDollars(rpc, "con_usd")).rejects.toThrow(FiatProblem);
  });
});

describe("the exchange rate", () => {
  it("asks nobody for dollars", async () => {
    await expect(loadDollarRate("USD")).resolves.toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("tells the service the currency only, and asks once an hour", async () => {
    answers({ rates: { EUR: 0.5 } });
    await expect(loadDollarRate("EUR")).resolves.toBe(0.5);
    await expect(loadDollarRate("EUR")).resolves.toBe(0.5);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]![0]).toBe("https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR");
    clock += 60 * 60_000;
    answers({ rates: { EUR: 0.6 } });
    await expect(loadDollarRate("EUR")).resolves.toBe(0.6);
  });

  it.each([
    ["refuses", { rates: { EUR: 0.5 } }, false],
    ["leaves the currency out", { rates: {} }, true],
    ["sends nonsense", { rates: { EUR: -1 } }, true]
  ])("is missing when the service %s, and is asked for again", async (_, body, ok) => {
    answers(body, ok);
    await expect(loadDollarRate("EUR")).rejects.toThrow("The EUR exchange rate could not be loaded.");
    answers({ rates: { EUR: 0.5 } });
    await expect(loadDollarRate("EUR")).resolves.toBe(0.5);
  });

  it("is missing when the service cannot be reached", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("Network request failed"));
    await expect(loadDollarRate("EUR")).rejects.toThrow(FiatProblem);
  });
});

it.each([
  ["1234.5", 0.25, "EUR", "308.63"],
  ["1234.5", 100, "JPY", "123,450"],
  ["0.01", 0.25, "EUR", "< 0.01"],
  ["0.04", 0.25, "EUR", "0.01"],
  ["0", 0.25, "EUR", "0.00"],
  ["0.001", 0.25, "JPY", "< 1"],
  [null, 0.25, "EUR", "—"]
] as const)("writes %s XIAN at %s as %s", (balance, price, currency, text) => {
  expect(formatFiat(balance, price, currency)).toBe(text);
});
