import { describe, expect, it, vi } from "vitest";

import { Ed25519Signer, TransactionError, TransportError, TxTimeoutError, XianClient } from "../src/index";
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

const localHash = prepareTransaction(tx).txHash;
const failedReceipt: TransactionReceipt = {
  success: false, txHash: localHash, message: "contract rejected", response: { result: {} }
};

describe("signer selection", () => {
  const alice = new Ed25519Signer("2".repeat(64));
  const payment = { payload: { ...tx.payload, sender: alice.address } };

  it("allows adapters without an address but checks a supplied address before network selection", async () => {
    const { client } = clientFor({});
    const adapter = { forNetwork: vi.fn(async () => alice), signMessage: vi.fn() };
    await expect(client.signTx(payment, { ...adapter, getAddress: () => tx.payload.sender }))
      .rejects.toThrow("signer address");
    expect(adapter.forNetwork).not.toHaveBeenCalled();
    await expect(client.signTx(payment, adapter)).resolves.toEqual(await client.signTx(payment, alice));
  });

  it("checks the account returned by the network adapter before signing", async () => {
    const { client } = clientFor({});
    const other = new Ed25519Signer("3".repeat(64));
    const sign = vi.spyOn(other, "signMessage");
    const adapter = { getAddress: () => alice.address, forNetwork: async () => other, signMessage: vi.fn() };
    await expect(client.signTx(payment, adapter)).rejects.toThrow("signer address");
    expect(sign).not.toHaveBeenCalled();
    await expect(client.signTx(payment, { ...adapter, forNetwork: async () => alice }))
      .resolves.toEqual(await client.signTx(payment, alice));
  });

  it("rejects a changed account on the same adapter", async () => {
    const { client } = clientFor({});
    const adapter = {
      getAddress: vi.fn().mockReturnValueOnce(alice.address).mockReturnValue(""),
      async forNetwork() { return this; },
      signMessage: vi.fn()
    };
    await expect(client.signTx(payment, adapter)).rejects.toThrow("signer address");
    expect(adapter.signMessage).not.toHaveBeenCalled();
  });

  it("checks the account workflow against the payload that would be signed", async () => {
    const { client } = clientFor({});
    const request = { payload: { ...payment.payload, contract: "_accounts" } };
    const pending = client.signTx(request, alice);
    request.payload.contract = "currency";
    await expect(pending).rejects.toThrow("account transition workflow");
  });
});

describe("broadcast response and finality behavior", () => {
  it("keeps the submitted nonce with the hash on a failed broadcast", async () => {
    const { client } = clientFor({ result: { code: 0, hash: "0".repeat(64) } });
    const signed = structuredClone(tx);
    const pending = client.broadcastTx(signed);
    signed.payload.nonce = 99;
    await expect(pending).rejects.toMatchObject({ name: "RpcError", txHash: localHash, nonce: 7 });
  });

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
      admission: "accepted", txHash: prepared.txHash
    });
    const [input, init] = fetchFn.mock.calls[0]!;
    expect(new URL(input).pathname).toBe("/");
    expect(new URL(input).search).toBe("");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: prepared.rpcBase64 }
    });
  });

  it.each([
    ["async", {}],
    ["checktx", { code: 0 }],
    ["checktx", { code: 7 }],
    ["commit", { check_tx: { code: 0 }, height: "5", tx_result: { code: 0 } }],
    ["checktx", { code: 1, codespace: "mempool", log: "tx already exists in mempool" }]
  ] as const)("rejects an unrelated %s reply before using it: %j", async (mode, outcome) => {
    const hash = prepareTransaction({ ...tx, payload: { ...tx.payload, nonce: 8 } }).txHash;
    const { client } = clientFor({ result: { hash, ...outcome } });
    const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(failedReceipt);
    await expect(client.broadcastTx(tx, { mode, waitForTx: true })).rejects.toMatchObject({
      name: "RpcError", details: { txHash: localHash }
    });
    expect(wait).not.toHaveBeenCalled();
  });

  it("accepts a matching lowercase hash and keeps the local identifier", async () => {
    const { client } = clientFor({ result: { code: 0, hash: localHash.toLowerCase() } });
    await expect(client.broadcastTx(tx)).resolves.toMatchObject({
      admission: "accepted", txHash: localHash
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
    const data = { error, result: { hash: localHash, code: 0 } };
    const { client } = clientFor(data);
    const wait = vi.spyOn(client, "waitForTx");
    await expect(client.broadcastTx(tx, { mode: "async", waitForTx: true })).resolves.toEqual({
      submitted: false, admission: "unknown", finalized: false, txHash: localHash, message,
      mode: "async", nonce: 7, chiSupplied: 100, response: data
    });
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 0 }, true, "accepted", undefined],
    [{ code: 1 }, true, "rejected", "CheckTx failed"],
    [{ code: 0xffff_ffff }, true, "rejected", "CheckTx failed"],
    [{ code: "0" }, true, "unknown", "CheckTx outcome unavailable"],
    [{ code: true }, true, "unknown", "CheckTx outcome unavailable"],
    [{ code: 1.5 }, true, "unknown", "CheckTx outcome unavailable"],
    [{ code: -1 }, true, "unknown", "CheckTx outcome unavailable"],
    [{ code: 0x1_0000_0000 }, true, "unknown", "CheckTx outcome unavailable"],
    [{}, true, "unknown", "CheckTx outcome unavailable"],
    [{ code: 1, codespace: "xian", log: "tx already exists in mempool" }, true, "rejected", "tx already exists in mempool"],
    [{ code: 1, codespace: "mempool" }, false, "unknown", undefined]
  ])("reports observed CheckTx admission for %j", async (result, submitted, admission, message) => {
    const { client } = clientFor({ result: { ...result, hash: localHash } });
    await expect(client.broadcastTx(tx)).resolves.toMatchObject({
      submitted, admission, message, finalized: false
    });
  });

  it.each(["", { reason: "nonce" }])("preserves CheckTx rejection log %j", async (log) => {
    const { client } = clientFor({ result: { code: 7, log } });
    expect((await client.broadcastTx(tx)).message).toEqual(log);
  });

  it.each([
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: "5" }, "accepted", true, undefined],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: 5 }, "accepted", true, undefined],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: 0 }, "accepted", false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 } }, "accepted", false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: 9, log: "execution failed" }, height: "5" }, "accepted", true, "execution failed"],
    [{ check_tx: { code: 0 }, tx_result: { code: 0, log: "delivery" }, height: "0" }, "accepted", false, "delivery"],
    [{ check_tx: { code: 7, log: "admission failed" }, tx_result: { code: 0 }, height: "5" }, "rejected", true, undefined],
    [{ check_tx: { code: "0" }, tx_result: { code: 0 }, height: "5" }, "unknown", true, undefined],
    [{ check_tx: 7, tx_result: { code: 0 }, height: "5" }, "unknown", true, undefined],
    [{ tx_result: { code: 3, log: "execution failed" }, height: "5" }, "unknown", true, "execution failed"],
    [{ check_tx: { code: 7, log: "" } }, "rejected", false, ""],
    [{ check_tx: { code: 0 }, tx_result: { code: 7, log: "" }, height: "5" }, "accepted", true, ""],
    [{ check_tx: { code: 0 }, tx_result: { code: 0 }, height: "invalid" }, "accepted", false, "transaction was not finalized"],
    [{ check_tx: { code: 0 }, tx_result: { code: "0" }, height: "5" }, "accepted", false, "transaction was not finalized"],
    [{ check_tx: {}, tx_result: 7, height: "5" }, "unknown", false, "CheckTx outcome unavailable"],
    [{}, "unknown", false, "CheckTx outcome unavailable"]
  ])("preserves commit response outcome: %j", async (result, admission, finalized, message) => {
    const data = { result: { hash: localHash, ...result } };
    const { client } = clientFor(data);
    const wait = vi.spyOn(client, "waitForTx");
    const submission = await client.broadcastTx(tx, { mode: "commit", waitForTx: true });
    expect(submission).toMatchObject({ admission, finalized, message, response: data });
    if (finalized) {
      expect(submission.receipt).toMatchObject({ success: message === undefined, txHash: localHash, transaction: tx });
    } else {
      expect(submission.receipt).toBeUndefined();
    }
    expect(wait).not.toHaveBeenCalled();
  });

  it("decodes commit execution data into a receipt without a separate lookup", async () => {
    const signed = structuredClone(tx);
    const execution = { status: 1, result: "contract rejected" };
    const { client, fetchFn } = clientFor({ result: {
      check_tx: { code: 0 }, hash: localHash, height: "5",
      tx_result: { code: 1, data: Buffer.from(JSON.stringify(execution)).toString("base64") }
    } });

    const pending = client.broadcastTx(signed, { mode: "commit" });
    signed.payload.nonce = 99;
    signed.payload.kwargs.amount = "9";
    const submission = await pending;
    expect(submission).toMatchObject({ admission: "accepted", finalized: true, nonce: 7, message: "contract rejected", receipt: {
      success: false, execution, transaction: tx, message: "contract rejected"
    } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(["async", "checktx"] as const)("attaches a finalized failed receipt in %s mode", async (mode) => {
    const { client } = clientFor({ result: { hash: localHash, code: 0 } });
    const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(failedReceipt);
    const options = { mode, waitForTx: true, timeoutMs: 123, pollIntervalMs: 4 };
    const submission = await client.broadcastTx(tx, options);
    expect(submission.admission).toBe(mode === "async" ? "unknown" : "accepted");
    expect(submission.finalized).toBe(true);
    expect(submission.receipt).toBe(failedReceipt);
    expect(wait).toHaveBeenCalledWith(localHash, options);
  });

  it.each([
    ["checktx", true, localHash, 7],
    ["async", false, localHash, 0], ["checktx", false, localHash, 0]
  ] as const)("does not poll without eligible admission/hash/wait: %s %s %s %s", async (mode, waitForTx, hash, code) => {
    const { client } = clientFor({ result: { hash, code } });
    const wait = vi.spyOn(client, "waitForTx");
    const submission = await client.broadcastTx(tx, { mode, waitForTx });
    expect(submission.finalized).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([undefined, 123, ""])("polls by the local hash without a usable hash reply %s", async (hash) => {
    const { client } = clientFor({ result: { hash } });
    const receipt = { success: true, txHash: localHash, response: {} };
    const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(receipt);

    await expect(client.broadcastTx(tx, { waitForTx: true })).resolves.toMatchObject({
      submitted: true, admission: "unknown", finalized: true, txHash: localHash, receipt
    });
    expect(wait).toHaveBeenCalledWith(localHash, { waitForTx: true });
  });

  it("does not infer admission from an async response code", async () => {
    const { client } = clientFor({ result: { hash: localHash, code: 9, log: "ignored" } });
    expect(await client.broadcastTx(tx, { mode: "async" })).toMatchObject({
      submitted: true, admission: "unknown", finalized: false, message: undefined
    });
  });

  it.each([
    { timeoutMs: Number.NaN }, { timeoutMs: Infinity }, { timeoutMs: 0 }, { timeoutMs: -1 },
    { pollIntervalMs: Number.NaN }, { pollIntervalMs: Infinity }, { pollIntervalMs: -1 }
  ])("rejects invalid receipt timing before broadcasting (%#)", async (timing) => {
    const { client, fetchFn } = clientFor({ result: { hash: localHash, code: 0 } });
    vi.spyOn(client, "waitForTx").mockResolvedValue(failedReceipt);
    await expect(client.broadcastTx(tx, { waitForTx: true, ...timing })).rejects.toBeInstanceOf(TransactionError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("validates the timeout before signing or recording a prepared payment", async () => {
    const { client, fetchFn } = clientFor({ result: { hash: localHash, code: 0 } });
    const signMessage = vi.fn(() => tx.metadata.signature);
    const onPreparedTransaction = vi.fn();
    const sender = tx.payload.sender;
    await expect(client.sendTx({
      sender, signer: { getAddress: () => sender, signMessage }, chainId: "local", nonce: 7,
      contract: "currency", function: "transfer", kwargs: tx.payload.kwargs, chi: 100,
      onPreparedTransaction, waitForTx: true, timeoutMs: Number.NaN
    })).rejects.toBeInstanceOf(TransactionError);
    expect(signMessage).not.toHaveBeenCalled();
    expect(onPreparedTransaction).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("accepts a positive timeout and zero delay between polls", async () => {
    const { client } = clientFor({ result: { hash: localHash, code: 0 } });
    vi.spyOn(client, "waitForTx").mockResolvedValue(failedReceipt);
    const submission = await client.broadcastTx(tx, { waitForTx: true, timeoutMs: 1, pollIntervalMs: 0 });
    expect(submission.finalized).toBe(true);
  });

  it("rejects an invalid direct receipt deadline before polling", async () => {
    const { client, fetchFn } = clientFor({});
    await expect(client.waitForTx(localHash, { timeoutMs: Number.NaN })).rejects.toBeInstanceOf(TransactionError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("preserves finality error identity", async () => {
    const { client } = clientFor({ result: { hash: localHash, code: 0 } });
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

  it.each([{ result: 7 }, { result: 0 }])(
    "preserves malformed response errors: %j", async (data) => {
      const { client } = clientFor(data);
      await expect(client.broadcastTx(tx, { mode: "commit" })).rejects.toBeInstanceOf(TransportError);
    }
  );

  it("rejects an array in place of a single broadcast response", async () => {
    const client = new XianClient({
      rpcUrl: "http://node/",
      fetchFn: async () => Response.json([])
    });
    await expect(client.broadcastTx(tx)).rejects.toThrow(TransportError);
  });
  describe("duplicate transactions", () => {
    const duplicates = [
      ["checktx", { result: { code: 1, codespace: "mempool", log: "tx already exists in mempool" } }],
      ["commit", { result: { check_tx: { code: 1, codespace: "mempool", log: "tx already exists in mempool" }, height: "0" } }]
    ] as const;

    it.each(duplicates)("reports a %s duplicate as unresolved under the local hash: %j", async (mode, data) => {
      const { client } = clientFor(data);
      const wait = vi.spyOn(client, "waitForTx");
      const submission = await client.broadcastTx(tx, { mode });
      expect(submission).toMatchObject({
        submitted: true, admission: "unknown", finalized: false, txHash: localHash
      });
      expect(String(submission.message)).toBe("tx already exists in mempool");
      expect(wait).not.toHaveBeenCalled();
    });

    it.each(duplicates)("confirms a %s duplicate only by its receipt: %j", async (mode, data) => {
      const { client } = clientFor(data);
      const receipt: TransactionReceipt = { success: true, txHash: localHash, response: { result: {} } };
      const wait = vi.spyOn(client, "waitForTx").mockResolvedValue(receipt);
      const options = { mode, waitForTx: true, timeoutMs: 50, pollIntervalMs: 1 };
      await expect(client.broadcastTx(tx, options)).resolves.toMatchObject({
        submitted: true, admission: "unknown", finalized: true, txHash: localHash, receipt
      });
      expect(wait).toHaveBeenCalledWith(localHash, options);
    });
  });

  describe("a transaction that the network has although the answer says something else", () => {
    const nonceUsed = { result: { hash: localHash, code: 1, log: "Transaction nonce is invalid. Must be greater than 7, got 7" } };
    const committed = { result: { hash: localHash, height: "5", tx_result: { code: 0 } } };
    const unknownTx = { error: { code: -32603, message: "Internal error", data: `tx (${localHash}) not found` } };

    /** One reply per broadcast; receipt lookups get `receipt`. */
    function node(broadcast: () => Response, receipt: Record<string, unknown>) {
      const fetchFn = vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST" ? broadcast() : Response.json(receipt));
      return { client: new XianClient({ rpcUrl: "http://node", fetchFn: fetchFn as typeof fetch }), fetchFn };
    }
    const connectionLost = () => { throw new TypeError("socket closed"); };

    it("is not reported as rejected when the same bytes are sent again after it ran", async () => {
      const { client } = node(() => Response.json(nonceUsed), committed);
      const submission = await client.broadcastTx(tx);
      expect(submission).toMatchObject({
        submitted: true, admission: "unknown", finalized: true, txHash: localHash,
        receipt: { success: true, txHash: localHash }
      });
      expect(submission.message).toBeUndefined();
    });

    it("keeps the rejection of a transaction that never ran", async () => {
      const { client } = node(() => Response.json(nonceUsed), unknownTx);
      await expect(client.broadcastTx(tx)).resolves.toMatchObject({
        submitted: true, admission: "rejected", finalized: false, message: nonceUsed.result.log
      });
    });

    it("is found by its hash when the answer is lost and the caller waits", async () => {
      const { client } = node(connectionLost, committed);
      await expect(client.broadcastTx(tx, { waitForTx: true })).resolves.toMatchObject({
        submitted: true, admission: "unknown", finalized: true, txHash: localHash, nonce: 7, chiSupplied: 100,
        receipt: { success: true, txHash: localHash }
      });
    });

    it("is named by the error when its outcome stays unknown", async () => {
      const { client } = node(connectionLost, unknownTx);
      const lost = { name: "TransportError", txHash: localHash, nonce: 7 };
      await expect(client.broadcastTx(tx)).rejects.toMatchObject(lost);
      await expect(client.broadcastTx(tx, { waitForTx: true, timeoutMs: 20, pollIntervalMs: 5 }))
        .rejects.toMatchObject(lost);
    });

    it("is named by the error when the receipt does not come in time", async () => {
      const { client } = node(() => Response.json({ result: { hash: localHash, code: 0 } }), unknownTx);
      await expect(client.broadcastTx(tx, { waitForTx: true, timeoutMs: 20, pollIntervalMs: 5 }))
        .rejects.toMatchObject({ name: "TxTimeoutError", txHash: localHash, nonce: 7 });
    });
  });
});
