import { describe, expect, it, vi } from "vitest";

import { TransactionError, TransportError, TxTimeoutError, XianClient } from "../src/index";
import { prepareTransaction } from "../src/transaction";
import type { BroadcastMode, TransactionReceipt, XianSignedTransaction } from "../src/types";

const tx: XianSignedTransaction = {
  payload: {
    chain_id: "local", sender: "a".repeat(64), nonce: 7, chi_supplied: 100,
    contract: "currency", function: "transfer", kwargs: { amount: "1.25", to: "bob" }
  },
  metadata: { signature: "b".repeat(128) }
};

function clientFor(data: Record<string, unknown>) {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(data), { status: 200 }));
  return { client: new XianClient({ rpcUrl: "http://node/", fetchFn }), fetchFn };
}

const failedReceipt: TransactionReceipt = {
  success: false, txHash: "hash", message: "contract rejected", response: { result: {} }
};

describe("broadcast response and finality behavior", () => {
  it.each([
    ["async", "broadcast_tx_async"], ["checktx", "broadcast_tx_sync"], ["commit", "broadcast_tx_commit"]
  ] as const)("uses the %s RPC method and canonical wire transaction", async (mode, method) => {
    const { client, fetchFn } = clientFor({ result: { code: 0 } });
    const submission = await client.broadcastTx(tx, { mode });
    const [input, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(input);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      jsonrpc: "2.0", id: 1, method, params: { tx: prepareTransaction(tx).rpcBase64 }
    });
    expect(submission).toMatchObject({ nonce: 7, chiSupplied: 100, mode });
  });

  it("submits a large Ed25519 contract deployment through a bounded request target", async () => {
    const deployment: XianSignedTransaction = {
      ...tx,
      payload: {
        ...tx.payload,
        contract: "submission",
        function: "submit_contract",
        kwargs: { name: "con_hello", code: `@export\ndef hello():\n    return "${"h".repeat(4096)}"\n` }
      }
    };
    const prepared = prepareTransaction(deployment);
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      const { pathname, search } = new URL(input);
      if (pathname.length + search.length > 8192) {
        return new Response(null, { status: 414 });
      }
      return Response.json({ result: { code: 0, hash: prepared.txHash } });
    });
    const client = new XianClient({ rpcUrl: "http://node/", fetchFn: fetchFn as typeof fetch });

    await expect(client.broadcastTx(deployment)).resolves.toMatchObject({
      accepted: true, txHash: prepared.txHash
    });
    const [input, init] = fetchFn.mock.calls[0]!;
    expect(new URL(input).pathname).toBe("/");
    expect(new URL(input).search).toBe("");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: prepared.rpcBase64 }
    });
  });

  it("defaults to CheckTx", async () => {
    const { client, fetchFn } = clientFor({ result: { code: 0 } });
    expect((await client.broadcastTx(tx)).mode).toBe("checktx");
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).method).toBe("broadcast_tx_sync");
  });

  it.each([
    [{ data: "details", message: "summary" }, "details"],
    [{ data: "", message: "summary" }, "summary"],
    [{ data: 123, message: "" }, "RPC error"],
    [{ data: "x", message: "summary" }, "x"],
    [{ data: "", message: "x" }, "x"]
  ])("preserves structured RPC rejection and message precedence", async (error, message) => {
    const data = { error, result: { hash: "hash", code: 0 } };
    const { client } = clientFor(data);
    const wait = vi.spyOn(client, "waitForTx");
    await expect(client.broadcastTx(tx, { mode: "async", waitForTx: true })).resolves.toEqual({
      submitted: false, accepted: null, admission: "unknown", finalized: false, txHash: "hash", message,
      mode: "async", nonce: 7, chiSupplied: 100, response: data
    });
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 0 }, true, "accepted", undefined],
    [{ code: 1 }, false, "rejected", "CheckTx failed"],
    [{ code: 0xffff_ffff }, false, "rejected", "CheckTx failed"],
    [{ code: "0" }, false, "unknown", "CheckTx failed"],
    [{ code: true }, false, "unknown", "CheckTx failed"],
    [{ code: 1.5 }, false, "unknown", "CheckTx failed"],
    [{ code: -1 }, false, "unknown", "CheckTx failed"],
    [{ code: 0x1_0000_0000 }, false, "unknown", "CheckTx failed"],
    [{}, false, "unknown", "CheckTx failed"],
    [{ code: 1, codespace: "mempool" }, false, "unknown", "CheckTx failed"]
  ])("reports observed CheckTx admission for %j", async (result, accepted, admission, message) => {
    const { client } = clientFor({ result: { ...result, hash: "hash" } });
    await expect(client.broadcastTx(tx)).resolves.toMatchObject({
      accepted, admission, message, finalized: false
    });
  });

  it.each(["", { reason: "nonce" }])("preserves CheckTx rejection log %j", async (log) => {
    const { client } = clientFor({ result: { code: 7, log } });
    expect((await client.broadcastTx(tx)).message).toEqual(log);
  });

  it.each([
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: "5" }, true, true, undefined],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: 5 }, true, true, undefined],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: 0 }, true, false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 } }, true, false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: 9, log: "execution failed" }, height: "5" }, true, true, "execution failed"],
    [{ check_tx: { code: 0 }, tx_result: { code: 0, log: "delivery" }, height: "0" }, true, false, "delivery"],
    [{ check_tx: { code: 7, log: "admission failed" }, tx_result: { code: 0 }, height: "5" }, false, false, "admission failed"],
    [{ check_tx: { code: "0" }, tx_result: { code: 0 }, height: "5" }, false, false, "CheckTx failed"],
    [{ check_tx: { code: 7, log: "" } }, false, false, ""],
    [{ check_tx: { code: 0 }, tx_result: { code: 7, log: "" }, height: "5" }, true, true, ""],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: "invalid" }, true, false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: "0" }, height: "5" }, true, false, "transaction was not finalized"],
    [{}, false, false, "CheckTx failed"]
  ])("preserves commit response outcome: %j", async (result, accepted, finalized, message) => {
    const data = { result: { hash: "hash", ...result } };
    const { client } = clientFor(data);
    const wait = vi.spyOn(client, "waitForTx");
    const submission = await client.broadcastTx(tx, { mode: "commit", waitForTx: true });
    expect(submission).toMatchObject({ accepted, finalized, message, response: data });
    if (finalized) {
      expect(submission.receipt).toMatchObject({ success: message === undefined, txHash: "hash", transaction: tx });
    } else {
      expect(submission.receipt).toBeUndefined();
    }
    expect(wait).not.toHaveBeenCalled();
  });

  it("decodes commit execution data into a receipt without a separate lookup", async () => {
    const signed = structuredClone(tx);
    const execution = { status: 1, result: "contract rejected" };
    const { client, fetchFn } = clientFor({ result: {
      check_tx: { code: 0 }, hash: "hash", height: "5",
      tx_result: { code: 1, data: Buffer.from(JSON.stringify(execution)).toString("base64") }
    } });

    const pending = client.broadcastTx(signed, { mode: "commit" });
    signed.payload.nonce = 99;
    signed.payload.kwargs.amount = "9";
    const submission = await pending;
    expect(submission).toMatchObject({ accepted: true, admission: "accepted", finalized: true, nonce: 7, receipt: {
      success: false, execution, transaction: tx
    } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(["async", "checktx"] as const)("attaches a finalized failed receipt in %s mode", async (mode) => {
    const { client } = clientFor({ result: { hash: "hash", code: 0 } });
    const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(failedReceipt);
    const options = { mode, waitForTx: true, timeoutMs: 123, pollIntervalMs: 4 };
    const submission = await client.broadcastTx(tx, options);
    expect(submission.accepted).toBe(mode === "async" ? null : true);
    expect(submission.admission).toBe(mode === "async" ? "unknown" : "accepted");
    expect(submission.finalized).toBe(true);
    expect(submission.receipt).toBe(failedReceipt);
    expect(wait).toHaveBeenCalledWith("hash", options);
  });

  it.each([
    ["async", true, undefined, 0], ["checktx", true, "hash", 7],
    ["async", false, "hash", 0], ["checktx", false, "hash", 0]
  ] as const)("does not poll without eligible admission/hash/wait: %s %s %s %s", async (mode, waitForTx, hash, code) => {
    const { client } = clientFor({ result: { hash, code } });
    const wait = vi.spyOn(client, "waitForTx");
    const submission = await client.broadcastTx(tx, { mode, waitForTx });
    expect(submission.finalized).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it("does not infer admission from an async response code", async () => {
    const { client } = clientFor({ result: { hash: "hash", code: 9, log: "ignored" } });
    expect(await client.broadcastTx(tx, { mode: "async" })).toMatchObject({
      submitted: true, accepted: null, admission: "unknown", finalized: false, message: undefined
    });
  });

  it("preserves finality error identity", async () => {
    const { client } = clientFor({ result: { hash: "hash", code: 0 } });
    const failure = new TxTimeoutError("deadline");
    vi.spyOn(client, "waitForTx").mockRejectedValue(failure);
    await expect(client.broadcastTx(tx, { waitForTx: true })).rejects.toBe(failure);
  });

  it("validates payload before mode and performs no network request on invalid input", async () => {
    const { client, fetchFn } = clientFor({});
    const options = { mode: "bad" as BroadcastMode };
    await expect(client.broadcastTx({ ...tx, payload: { ...tx.payload, contract: "bad-name" } }, options))
      .rejects.toThrow("contract must be a valid identifier");
    await expect(client.broadcastTx(tx, options)).rejects.toBeInstanceOf(TransactionError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects an empty mode rather than applying the default", async () => {
    const { client, fetchFn } = clientFor({ result: { code: 0 } });
    await expect(client.broadcastTx(tx, { mode: "" as BroadcastMode })).rejects.toThrow(
      "mode must be one of: async, checktx, commit"
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([{ result: 7 }, { result: 0 }, { result: { check_tx: 0 } }, { result: { check_tx: 7 } }, { result: { tx_result: 7 } }])(
    "preserves malformed response errors: %j", async (data) => {
      const { client } = clientFor(data);
      await expect(client.broadcastTx(tx, { mode: "commit" })).rejects.toBeInstanceOf(TransportError);
    }
  );
  describe("duplicate transactions", () => {
    const localHash = prepareTransaction(tx).txHash;
    const duplicates = [
      ["checktx", { result: { code: 19, log: "tx already exists in cache" } }],
      ["async", { error: { code: -32603, message: "Internal error", data: "tx already exists in mempool" } }],
      ["checktx", { error: { message: "tx already exists in cache" } }],
      ["commit", { result: { check_tx: { code: 19, log: "tx already exists in cache" }, height: "0" } }]
    ] as const;

    it.each(duplicates)("reports a %s duplicate as unresolved under the local hash: %j", async (mode, data) => {
      const { client } = clientFor(data);
      const wait = vi.spyOn(client, "waitForTx");
      const submission = await client.broadcastTx(tx, { mode });
      expect(submission).toMatchObject({
        submitted: true, accepted: null, admission: "unknown", finalized: false, txHash: localHash
      });
      expect(String(submission.message)).toMatch(/already exists/);
      expect(wait).not.toHaveBeenCalled();
    });

    it.each(duplicates)("confirms a %s duplicate only by its receipt: %j", async (mode, data) => {
      const { client } = clientFor(data);
      const receipt: TransactionReceipt = { success: true, txHash: localHash, response: { result: {} } };
      const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(receipt);
      const options = { mode, waitForTx: true, timeoutMs: 50, pollIntervalMs: 1 };
      await expect(client.broadcastTx(tx, options)).resolves.toMatchObject({
        submitted: true, accepted: true, admission: "unknown", finalized: true, txHash: localHash, receipt
      });
      expect(wait).toHaveBeenCalledWith(localHash, options);
    });
  });
});
