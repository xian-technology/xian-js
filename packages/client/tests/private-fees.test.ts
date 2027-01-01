import { XianClient } from "../src/index.js";
import { hashSubmittedTransaction } from "../src/transaction.js";
import { expect, it } from "vitest";
import { privateFeeQuote, privatePairs } from "../src/matrict/private-fees.js";
import type { Owned } from "../src/matrict/history.js";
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

it("sends a reviewed binary withdrawal without attaching an account or changing the bytes", async () => {
  const frame = new Uint8Array(97754);
  frame.set(new TextEncoder().encode("XPF1"));
  frame[4] = 1;
  frame.set(new TextEncoder().encode("XMP1"), 12);
  frame[16] = 3;
  const hash = hashSubmittedTransaction(frame);
  let calls = 0;
  const client = new XianClient({
    rpcUrl: "http://node/",
    vmProfile: "xian_vm_v2",
    fetchFn: async (url, init) => {
      calls++;
      expect(String(url)).toContain("broadcast_tx_sync");
      expect(hashSubmittedTransaction(init!.body as Uint8Array)).toEqual(hash);
      return new Response(JSON.stringify({ result: { code: 0, hash } }), {
        status: 200,
      });
    },
  });
  await expect(
    client.broadcastPrivateFee(frame, "00".repeat(32)),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  expect((await client.broadcastPrivateFee(frame, hash)).admission).toBe(
    "accepted",
  );
  expect(calls).toBe(1);
});
