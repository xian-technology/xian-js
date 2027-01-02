import { XianClient } from "../src/index.js";
import {
  hashSubmittedTransaction,
  privateFeeBudget,
} from "../src/transaction.js";
import { expect, it } from "vitest";
import {
  privateFeeQuote,
  privatePairs,
  privateFrame,
} from "../src/matrict/private-fees.js";
import type { Owned, Scan } from "../src/matrict/history.js";
const policy = {
  txFeeMode: "paid_metered" as const,
  chiRate: 500n,
  maxTxChi: 200000,
};
const notes = (...values: number[]) =>
  values.map((value, index) => ({ index, amount: BigInt(value) }) as Owned);

it("quotes only exact whole atoms under paid, capped policy", () => {
  expect(privateFeeQuote("transfer", policy)).toEqual({
    chi: 90000,
    atoms: "18000000000",
  });
  expect(privateFeeQuote("withdraw", policy)).toEqual({
    chi: 45000,
    atoms: "9000000000",
  });
  for (const p of [
    { maxTxChi: 89999 },
    { chiRate: 7n },
    { chiRate: 0n },
    { txFeeMode: "free_metered" as const },
  ])
    expect(() => privateFeeQuote("transfer", { ...policy, ...p })).toThrow();
});
it("covers the amount and fee independently even if the greedy choice gets stuck", () => {
  const [pay, fee] = privatePairs(notes(1, 2, 4, 5), 6n, 6n);
  for (const pair of [pay, fee])
    expect(pair[0].amount + pair[1].amount).toBe(6n);
  expect(new Set([...pay, ...fee]).size).toBe(4);
  expect(() => privatePairs(notes(1, 2, 10), 6n, 6n)).toThrow();
  expect(() => privatePairs(notes(1, 1, 1, 20), 6n, 6n)).toThrow();
});

function feeFrame(tag = "XPF2", size = 97253, action = 2) {
  const frame = new Uint8Array(size);
  frame.set(new TextEncoder().encode(tag));
  frame[4] = 1;
  frame.set(new TextEncoder().encode("XMP1"), 12);
  frame[16] = action;
  return frame;
}

it.each([
  ["XPF1", 97754, 3],
  ["XPF2", 97253, 2],
] as const)(
  "broadcasts the reviewed %s bytes without an account",
  async (tag, size, action) => {
    const frame = feeFrame(tag, size, action);
    const hash = hashSubmittedTransaction(frame);
    let calls = 0;
    const client = new XianClient({
      rpcUrl: "http://node/",
      vmProfile: "xian_vm_v2",
      fetchFn: async (url, init) => {
        calls++;
        expect(String(url)).toContain("broadcast_tx_sync");
        expect(init).toMatchObject({
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store",
        });
        expect(hashSubmittedTransaction(init!.body as Uint8Array)).toEqual(
          hash,
        );
        return new Response(JSON.stringify({ result: { code: 0, hash } }), {
          status: 200,
        });
      },
    });
    await expect(
      client.broadcastPrivateFee(frame, "00".repeat(32)),
    ).rejects.toThrow();
    const truncated = frame.slice(0, -1);
    await expect(
      client.broadcastPrivateFee(
        truncated,
        hashSubmittedTransaction(truncated),
      ),
    ).rejects.toThrow("Invalid or changed private fee frame");
    const legacy = new XianClient({
      rpcUrl: "https://local.invalid",
      vmProfile: "xian_vm_v1",
      fetchFn: async () => {
        calls++;
        throw Error("unexpected request");
      },
    });
    await expect(legacy.broadcastPrivateFee(frame, hash)).rejects.toThrow(
      "Invalid or changed",
    );
    expect(calls).toBe(0);
    expect((await client.broadcastPrivateFee(frame, hash)).admission).toBe(
      "accepted",
    );
    expect(calls).toBe(1);
  },
);

it.each(["async", "checktx", "commit"] as const)(
  "keeps %s private through receipt recovery",
  async (mode) => {
    const frame = feeFrame();
    const hash = hashSubmittedTransaction(frame);
    const calls: Request[] = [];
    const client = new XianClient({
      rpcUrl: "https://local.invalid",
      vmProfile: "xian_vm_v2",
      fetchFn: async (url, init) => {
        const request = new Request(url, init);
        calls.push(request);
        if (request.method === "POST") throw new TypeError("redirect refused");
        return Response.json({
          result: { hash, height: "8", tx_result: { code: 0 } },
        });
      },
    });
    const result = await client.broadcastPrivateFee(frame, hash, {
      mode,
      waitForTx: true,
      timeoutMs: 200,
    });
    expect(result.receipt?.txHash).toBe(hash);
    expect(calls.map((r) => r.method)).toEqual(["POST", "GET"]);
    for (const request of calls) {
      expect(request.credentials).toBe("omit");
      expect(request.redirect).toBe("error");
      expect(request.referrerPolicy).toBe("no-referrer");
      expect(request.cache).toBe("no-store");
    }
  },
);

it("retains the local hash on interrupted submission and rejects invalid receipt IDs locally", async () => {
  const frame = feeFrame();
  const hash = hashSubmittedTransaction(frame);
  let calls = 0;
  const client = new XianClient({
    rpcUrl: "https://local.invalid",
    fetchFn: async () => {
      calls++;
      throw TypeError("disconnected");
    },
  });
  await expect(client.broadcastPrivateFee(frame, hash)).rejects.toMatchObject({
    txHash: hash,
  });
  await expect(
    client.waitForPrivateFee("invalid", { timeoutMs: 20 }),
  ).rejects.toThrow("Invalid private fee hash");
  expect(calls).toBe(1);
});

it("reconciles private receipts without changing concurrent public reads", async () => {
  const hash = "AB".repeat(32);
  const reads: RequestInit[] = [];
  const client = new XianClient({
    rpcUrl: "https://local.invalid",
    fetchFn: async (_url, init) => {
      reads.push(init!);
      return Response.json({
        result: { hash, height: "8", tx_result: { code: 0 } },
      });
    },
  });
  const receipts = await Promise.all([
    client.waitForPrivateFee(hash),
    client.getTx(hash),
  ]);
  expect(receipts.map((r) => r.txHash)).toEqual([hash, hash]);
  expect(reads.map((r) => r.credentials)).toEqual(["omit", undefined]);
});

it("quotes and classifies only the new single payment layout", () => {
  expect(privateFeeQuote("single", policy)).toEqual({
    chi: 45000,
    atoms: "9000000000",
  });
  expect(privateFeeBudget(feeFrame())).toBe(45000);
  for (const size of [97_252, 97_254, 97_754, 194_995]) {
    expect(privateFeeBudget(feeFrame("XPF2", size))).toBeUndefined();
  }
  // Change only one of the envelope version, fee, record version or action.
  for (const [offset, value] of [[3, 0x31], [4, 0], [15, 0x32], [16, 3]] as const) {
    const bytes = feeFrame();
    bytes[offset] = value;
    expect(privateFeeBudget(bytes)).toBeUndefined();
  }
});

it("never substitutes a separate fee pair or approves a higher price", () => {
  const owned = notes(20e9, 20e9, 9e9, 9e9);
  expect(privatePairs(owned, 40_000_000_000n, 18_000_000_000n)).toHaveLength(2);
  const spend = (approvedAtoms: string) =>
    privateFrame(
      {
        version: 1,
        op: "private-fee-single",
        scope: {
          chain_id: "lab",
          pool_id: "ab".repeat(32),
          pool: "con_native_shielded_pool",
        },
        amount: "40000000000",
        privateFee: { policy, approvedAtoms },
      },
      new Uint8Array(),
      new Uint8Array(),
      { owned } as Scan,
      {
        call() {
          throw Error("unexpected proof");
        },
      },
    );
  expect(() => spend("8999999999")).toThrow("private fee has changed");
  expect(() => spend("9000000000")).toThrow("no two private notes cover");
});
