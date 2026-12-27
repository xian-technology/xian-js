import { describe, expect, it, vi } from "vitest";

import {
  CANCEL_PAYOUT_CHI_MARGIN,
  CHI_ESTIMATE_MARGIN,
  CLAIM_UNBOND_CHI_MARGIN,
  DAO_CHI_MARGIN,
  Ed25519Signer,
  MAX_TX_CHI,
  SimulationError,
  TransactionError,
  VALIDATOR_VOTE_CHI_MARGIN,
  XianClient,
  chiEstimateMargin,
  chiToSupply,
  WITHDRAWAL_CHI_MARGIN
} from "../src/index";

function simulationFetch(chiUsed: number, status = 0, result = "ok"): typeof fetch {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (!url.includes("simulate_tx")) throw new Error(`unexpected URL: ${url}`);
    const value = btoa(JSON.stringify({ status, result, chi_used: chiUsed }));
    return new Response(JSON.stringify({ result: { response: { code: 0, value } } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
}

/** The JSON payload a simulate_tx query carried. */
function simulatedPayload(fetchFn: typeof fetch): Record<string, unknown> {
  const url = String(vi.mocked(fetchFn).mock.calls[0]![0]);
  const hex = decodeURIComponent(url).match(/simulate_tx\/([0-9a-f]+)/)![1]!;
  return JSON.parse(Buffer.from(hex, "hex").toString("utf8"));
}

const signer = new Ed25519Signer("2".repeat(64));
const request = {
  sender: signer.address,
  contract: "currency",
  function: "transfer",
  kwargs: { to: "b".repeat(64), amount: 1 },
  nonce: 1
};

describe("chiToSupply", () => {
  it("adds the fixed margin to the simulated estimate", () => {
    expect(CHI_ESTIMATE_MARGIN).toBe(2);
    expect(chiToSupply(255)).toBe(257);
    expect(chiToSupply(0)).toBe(2);
  });

  it("never exceeds the per-transaction cap", () => {
    expect(MAX_TX_CHI).toBe(200_000);
    expect(chiToSupply(MAX_TX_CHI - 3)).toBe(MAX_TX_CHI - 1);
    expect(chiToSupply(MAX_TX_CHI - 2)).toBe(MAX_TX_CHI);
    expect(chiToSupply(MAX_TX_CHI - 1)).toBe(MAX_TX_CHI);
    expect(chiToSupply(MAX_TX_CHI)).toBe(MAX_TX_CHI);
  });

  it.each([
    ["undelegate", WITHDRAWAL_CHI_MARGIN, 20],
    ["unbond_self", WITHDRAWAL_CHI_MARGIN, 20],
    ["claim_unbond", CLAIM_UNBOND_CHI_MARGIN, 120]
  ])("gives a validator's %s its own margin", (method, constant, margin) => {
    const call = { contract: "validators", function: method };
    expect(constant).toBe(margin);
    expect(chiEstimateMargin(call)).toBe(margin);
    expect(chiToSupply(4_968, undefined, call)).toBe(4_968 + margin);
    expect(chiToSupply(MAX_TX_CHI - margin + 1, MAX_TX_CHI, call)).toBe(MAX_TX_CHI);
  });

  it.each([["con_any_dao", "vote"], ["con_any_dao", "propose"], ["con_dao_power", "unlock"]])(
    "covers a vote that turns the result in %s.%s", (contract, method) => {
      expect(DAO_CHI_MARGIN).toBe(250);
      expect(chiToSupply(1_556, undefined, { contract, function: method })).toBe(1_806);
    });

  it.each([
    ["validators", "delegate"], ["con_other", "claim_unbond"], ["con_other", "unlock"],
    ["currency", "transfer"]
  ])(
    "keeps the small margin for %s.%s", (contract, method) => {
      const call = { contract, function: method };
      expect(chiEstimateMargin(call)).toBe(CHI_ESTIMATE_MARGIN);
      expect(chiToSupply(255, undefined, call)).toBe(257);
    });

  it("covers the cancellation that stops a treasury payout", () => {
    expect(CANCEL_PAYOUT_CHI_MARGIN).toBe(40);
    expect(chiToSupply(250, undefined, { contract: "dao", function: "cancel_payout" })).toBe(290);
    expect(chiToSupply(571, undefined, { contract: "dao", function: "pay" })).toBe(573);
  });

  it.each(["validators", "governance"])("covers the vote that decides in %s", (contract) => {
    expect(VALIDATOR_VOTE_CHI_MARGIN).toBe(1_900);
    expect(chiToSupply(2_808, undefined, { contract, function: "vote" })).toBe(4_708);
  });

  it("refuses an estimate above the cap", () => {
    expect(() => chiToSupply(MAX_TX_CHI + 1)).toThrow(TransactionError);
    expect(() => chiToSupply(MAX_TX_CHI + 1)).toThrow(/200001 chi exceeds .* 200000 chi/);
  });
});

describe("automatic chi", () => {
  it.each(["deposit", "pay", "withdraw"])("keeps native pool %s records out of RPC simulation", async (method) => {
    const fetchFn = simulationFetch(77);
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", chainId: "xian-local", fetchFn });
    const call = {
      ...request,
      contract: "con_native_shielded_pool",
      function: method,
      kwargs: { record: "local-test-record" }
    };

    await expect(client.simulate(call)).rejects.toThrow(/explicit chi/);
    await expect(client.buildTx(call)).rejects.toThrow(/explicit chi/);
    const explicit = await client.buildTx({ ...call, chiSupplied: 100 });
    expect(explicit.payload.chi_supplied).toBe(100);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports the simulated chi as the estimate", async () => {
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", fetchFn: simulationFetch(1001) });
    const estimate = await client.estimateChi(request);
    expect(estimate).toEqual({
      estimated: 1001,
      simulation: { status: 0, result: "ok", chi_used: 1001 }
    });
  });

  it("supplies the margin of a withdrawal", async () => {
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", chainId: "xian-local", fetchFn: simulationFetch(77) });
    const withdrawal = { ...request, contract: "validators", function: "undelegate" };
    expect((await client.buildTx(withdrawal)).payload.chi_supplied).toBe(97);
  });

  it("supplies the estimate plus the margin unless the request sets chi", async () => {
    const fetchFn = simulationFetch(77);
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", chainId: "xian-local", fetchFn });
    expect((await client.buildTx(request)).payload.chi_supplied).toBe(79);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((await client.buildTx({ ...request, chi: 5 })).payload.chi_supplied).toBe(5);
    expect((await client.buildTx({ ...request, chiSupplied: 77 })).payload.chi_supplied).toBe(77);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("refuses to build a transaction whose estimate exceeds the cap", async () => {
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:1",
      chainId: "xian-local",
      fetchFn: simulationFetch(MAX_TX_CHI + 1)
    });
    await expect(client.buildTx(request)).rejects.toThrow(TransactionError);
  });

  it("simulates with the nonce the transaction is signed with", async () => {
    // The node sizes the estimated envelope with the payload's nonce, else
    // its committed next nonce, which ignores this sender's pending
    // transactions: 9 committed and 10 pending makes the envelope a byte longer.
    const fetchFn = simulationFetch(77);
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", chainId: "xian-local", fetchFn });
    await client.buildTx({ ...request, nonce: 10 });
    expect(simulatedPayload(fetchFn).nonce).toBe(10);
  });

  it.each([
    [23, "AssertionError: Not enough coins to send!"],
    [200_000, "Out of chi."],
    [0, "Simulation capacity exceeded on this node; retry later"]
  ])("refuses a call whose simulation failed (chi_used %i)", async (chiUsed, result) => {
    // A failed dry run describes a transaction that fails on chain and pays
    // its fee (or one CheckTx rejects for supplying 0 chi).
    const client = new XianClient({
      rpcUrl: "http://127.0.0.1:1",
      chainId: "xian-local",
      fetchFn: simulationFetch(chiUsed, 1, result)
    });
    const attempt = client.buildTx(request);
    await expect(attempt).rejects.toBeInstanceOf(SimulationError);
    await expect(attempt).rejects.toThrow(result);
  });

  it("refuses a simulation answer that is not a JSON object", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ result: { response: { code: 0, value: btoa("not json") } } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    ) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://127.0.0.1:1", fetchFn });
    await expect(client.simulate(request)).rejects.toThrow("did not decode");
  });
});
