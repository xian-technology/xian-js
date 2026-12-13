import { describe, expect, it, vi } from "vitest";

import { base64ToBytes } from "../src/encoding";
import { decodeSubmittedTransaction } from "../src/transaction";
import {
  NonceReservationError,
  TransportError,
  TransactionError,
  TxTimeoutError,
  XianClient
} from "../src/index";
import type {
  XianSignedTransaction,
  XianSigner
} from "../src/types";

function jsonResponse(value: Record<string, unknown>): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function nonceResponse(nonce: number): Response {
  return jsonResponse({
    result: {
      response: {
        code: 0,
        value: btoa(String(nonce))
      }
    }
  });
}

function acceptedResponse(): Response {
  return jsonResponse({ result: { code: 0 } });
}

function decodeBroadcast(init: RequestInit | undefined): XianSignedTransaction {
  const { params } = JSON.parse(String(init?.body));
  return decodeSubmittedTransaction(base64ToBytes(params.tx), "xian_vm_v2") as XianSignedTransaction;
}

function signer(address: string, signMessage?: XianSigner["signMessage"]): XianSigner {
  return {
    getAddress: () => address,
    signMessage: signMessage ?? (() => "b".repeat(128))
  };
}

function send(
  client: XianClient,
  sender: string,
  transactionSigner: XianSigner,
  options?: { chainId?: string; nonce?: number; to?: string }
) {
  return client.sendTx({
    sender,
    signer: transactionSigner,
    chainId: options?.chainId ?? "chain-a",
    nonce: options?.nonce,
    contract: "currency",
    function: "transfer",
    kwargs: { to: options?.to ?? "bob", amount: 1 },
    chi: 100,
    mode: "checktx"
  });
}

describe("XianClient automatic nonce reservations", () => {
  it("preserves the client error type when the network supplies an invalid nonce", async () => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node" });
    vi.spyOn(client, "getNonce").mockResolvedValue(-1);
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(TransactionError);
    await expect(send(client, sender, signer(sender))).rejects.toThrow(
      "network nonce must be a non-negative safe integer"
    );
  });

  it("keeps the nonce unresolved after a rejection for a different transaction", async () => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: async (input) =>
      String(input).includes("abci_query")
        ? nonceResponse(7)
        : jsonResponse({ result: { hash: "C".repeat(64), code: 7 } })
    });
    await expect(send(client, sender, signer(sender))).rejects.toMatchObject({ name: "RpcError" });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
  });

  it("waits for admission evidence after an async broadcast", async () => {
    const sender = "a".repeat(64);
    let networkNonce = 7;
    const observed: Array<number | bigint> = [];
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("abci_query")) return nonceResponse(networkNonce);
      observed.push(decodeBroadcast(init).payload.nonce);
      return acceptedResponse();
    }) as typeof fetch });

    await expect(client.sendTx({ sender, signer: signer(sender), chainId: "chain-a",
      contract: "currency", function: "transfer", kwargs: {}, chi: 100, mode: "async"
    })).resolves.toMatchObject({ admission: "unknown", finalized: false, nonce: 7 });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
    expect(observed).toEqual([7]);

    networkNonce = 8;
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 8 });
    expect(observed).toEqual([7, 8]);
  });

  it("quarantines the automatic nonce after a duplicate-transaction response", async () => {
    const sender = "a".repeat(64);
    let networkNonce = 7;
    const observed: Array<number | bigint> = [];
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("abci_query")) return nonceResponse(networkNonce);
      observed.push(decodeBroadcast(init).payload.nonce);
      return observed.length === 1
        ? jsonResponse({ error: { message: "Internal error", data: "tx already exists in cache" } })
        : acceptedResponse();
    }) as typeof fetch });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: true, admission: "unknown", finalized: false, nonce: 7
    });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);

    networkNonce = 8;
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 8 });
    expect(observed).toEqual([7, 8]);
  });

  it.each([0, 1])("advances after an async transaction finalizes with code %s", async (code) => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/abci_query") return nonceResponse(7);
      if (url.pathname === "/tx") {
        return jsonResponse({ result: { hash: url.searchParams.get("hash")?.slice(2), height: "17", tx_result: { code } } });
      }
      observed.push(decodeBroadcast(init).payload.nonce);
      return acceptedResponse();
    }) as typeof fetch });

    await expect(client.sendTx({ sender, signer: signer(sender), chainId: "chain-a",
      contract: "currency", function: "transfer", kwargs: {}, chi: 100,
      mode: "async", waitForTx: true
    })).resolves.toMatchObject({ admission: "unknown", finalized: true, receipt: { success: code === 0 } });
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 8 });
    expect(observed).toEqual([7, 8]);
  });

  it("reserves distinct nonces for concurrent sends", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let nonceReads = 0;
    let signAttempts = 0;
    let releaseFirstSignature!: () => void;
    let markFirstSigning!: () => void;
    const firstSignatureGate = new Promise<void>((resolve) => {
      releaseFirstSignature = resolve;
    });
    const firstSigningStarted = new Promise<void>((resolve) => {
      markFirstSigning = resolve;
    });
    const transactionSigner = signer(sender, async () => {
      signAttempts += 1;
      if (signAttempts === 1) {
        markFirstSigning();
        await firstSignatureGate;
      }
      return "b".repeat(128);
    });
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        nonceReads += 1;
        await Promise.resolve();
        return nonceResponse(7);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        return acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    const sends = Promise.all([
      send(client, sender, transactionSigner, { to: "bob" }),
      send(client, sender, transactionSigner, { to: "carol" })
    ]);
    await firstSigningStarted;
    await Promise.resolve();

    expect(signAttempts).toBe(1);
    expect(observed).toEqual([]);
    releaseFirstSignature();
    await sends;

    expect(observed).toEqual([7, 8]);
    expect(nonceReads).toBe(1);
  });

  it("reuses a nonce after explicit CheckTx rejection", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let nonceReads = 0;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        nonceReads += 1;
        return nonceResponse(7);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        return observed.length === 1
          ? jsonResponse({ result: { code: 7, log: "bad nonce" } })
          : acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: true,
      admission: "rejected",
      nonce: 7
    });
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      admission: "accepted",
      nonce: 7
    });

    expect(observed).toEqual([7, 7]);
    expect(nonceReads).toBe(2);
  });

  it("refreshes and reuses a nonce after a structured RPC rejection", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let nonceReads = 0;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        nonceReads += 1;
        return nonceResponse(8);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        return observed.length === 1
          ? jsonResponse({ error: { code: -32603, message: "not submitted" } })
          : acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: false,
      nonce: 8
    });
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      admission: "accepted",
      nonce: 8
    });

    expect(observed).toEqual([8, 8]);
    expect(nonceReads).toBe(2);
  });

  it("releases a nonce when transaction building fails", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let nonceReads = 0;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        nonceReads += 1;
        return nonceResponse(9);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        return acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    const results = await Promise.allSettled([
      client.sendTx({
        sender,
        signer: signer(sender),
        chainId: "chain-a",
        contract: "not-valid",
        function: "transfer",
        kwargs: { to: "bob", amount: 1 },
        chi: 100
      }),
      send(client, sender, signer(sender))
    ]);

    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { message: "contract must be a valid identifier" }
    });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { nonce: 9 } });
    expect(observed).toEqual([9]);
    expect(nonceReads).toBe(1);
  });

  it("releases a nonce after signing fails before broadcast", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let nonceReads = 0;
    let signAttempts = 0;
    const transactionSigner = signer(sender, () => {
      signAttempts += 1;
      if (signAttempts === 1) {
        throw new Error("signing denied");
      }
      return "b".repeat(128);
    });
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        nonceReads += 1;
        return nonceResponse(9);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        return acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    const results = await Promise.allSettled([
      send(client, sender, transactionSigner, { to: "bob" }),
      send(client, sender, transactionSigner, { to: "carol" })
    ]);

    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: { message: "signing denied" }
    });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { nonce: 9 } });
    expect(observed).toEqual([9]);
    expect(nonceReads).toBe(1);
  });

  it("quarantines ambiguous broadcasts until the network nonce advances", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let networkNonce = 12;
    let broadcasts = 0;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        return nonceResponse(networkNonce);
      }
      if (url.pathname === "/") {
        broadcasts += 1;
        observed.push(decodeBroadcast(init).payload.nonce);
        if (broadcasts === 1) {
          throw new Error("connection reset");
        }
        return acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(TransportError);
    await expect(send(client, sender, signer(sender))).rejects.toMatchObject({
      name: "NonceReservationError",
      nonce: 12
    });
    expect(broadcasts).toBe(1);

    networkNonce = 13;
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 13 });
    expect(observed).toEqual([12, 13]);
  });

  it("quarantines a nonce when finalization waiting times out", async () => {
    const sender = "a".repeat(64);
    const fetchFn = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        return nonceResponse(16);
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });
    vi.spyOn(client, "broadcastTx").mockRejectedValue(
      new TxTimeoutError("timed out waiting for transaction")
    );

    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(TxTimeoutError);
    await expect(send(client, sender, signer(sender))).rejects.toMatchObject({
      name: "NonceReservationError",
      nonce: 16
    });
  });

  it("allows explicit nonces to bypass quarantine and supports deliberate reset", async () => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    let failBroadcast = true;
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        return nonceResponse(21);
      }
      if (url.pathname === "/") {
        observed.push(decodeBroadcast(init).payload.nonce);
        if (failBroadcast) {
          failBroadcast = false;
          throw new Error("timed out");
        }
        return acceptedResponse();
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(TransportError);
    await expect(
      send(client, sender, signer(sender), { nonce: 44 })
    ).resolves.toMatchObject({ nonce: 44 });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(
      NonceReservationError
    );

    await client.resetNonceReservation(sender, "chain-a");
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 21 });
    expect(observed).toEqual([21, 44, 21]);
  });

  it("preserves an explicit reset made by a preparation observer that then fails", async () => {
    const sender = "a".repeat(64);
    const observed: XianSignedTransaction["payload"]["nonce"][] = [];
    let networkNonce = 7;
    const client = new XianClient({
      rpcUrl: "http://node",
      fetchFn: (async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes("abci_query")) return nonceResponse(networkNonce);
        observed.push(decodeBroadcast(init).payload.nonce);
        return acceptedResponse();
      }) as typeof fetch
    });
    const failure = new Error("persistence failed");
    await expect(client.sendTx({
      chainId: "chain-a", sender, signer: signer(sender), contract: "currency",
      function: "transfer", kwargs: {}, chi: 100,
      onPreparedTransaction: async () => {
        await client.resetNonceReservation(sender, "chain-a");
        networkNonce = 20;
        throw failure;
      }
    })).rejects.toBe(failure);
    expect(observed).toEqual([]);
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ nonce: 20 });
    expect(observed).toEqual([20]);
  });

  it("isolates reservations by sender, chain, and client instance", async () => {
    const senderA = "a".repeat(64);
    const senderB = "b".repeat(64);
    const firstObserved: Array<[string, string, number | bigint]> = [];
    const secondObserved: Array<number | bigint> = [];
    let firstReads = 0;
    let secondReads = 0;
    const firstFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        firstReads += 1;
        return nonceResponse(String(input).includes(senderB) ? 30 : 5);
      }
      const tx = decodeBroadcast(init);
      firstObserved.push([tx.payload.sender, tx.payload.chain_id, tx.payload.nonce]);
      return acceptedResponse();
    }) as typeof fetch;
    const secondFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        secondReads += 1;
        return nonceResponse(5);
      }
      secondObserved.push(decodeBroadcast(init).payload.nonce);
      return acceptedResponse();
    }) as typeof fetch;
    const first = new XianClient({ rpcUrl: "http://node", fetchFn: firstFetch });
    const second = new XianClient({ rpcUrl: "http://node", fetchFn: secondFetch });

    await send(first, senderA, signer(senderA), { chainId: "chain-a" });
    await send(first, senderA, signer(senderA), { chainId: "chain-b" });
    await send(first, senderB, signer(senderB), { chainId: "chain-a" });
    await send(second, senderA, signer(senderA), { chainId: "chain-a" });

    expect(firstObserved).toEqual([
      [senderA, "chain-a", 5],
      [senderA, "chain-b", 5],
      [senderB, "chain-a", 30]
    ]);
    expect(secondObserved).toEqual([5]);
    expect(firstReads).toBe(3);
    expect(secondReads).toBe(1);
  });

  it("keeps different sender and chain lifecycles concurrent", async () => {
    const senderA = "a".repeat(64);
    const senderB = "b".repeat(64);
    const observed: string[] = [];
    let senderASignAttempts = 0;
    let releaseFirstSignature!: () => void;
    let markFirstSigning!: () => void;
    const firstSignatureGate = new Promise<void>((resolve) => {
      releaseFirstSignature = resolve;
    });
    const firstSigningStarted = new Promise<void>((resolve) => {
      markFirstSigning = resolve;
    });
    const signerA = signer(senderA, async () => {
      senderASignAttempts += 1;
      if (senderASignAttempts === 1) {
        markFirstSigning();
        await firstSignatureGate;
      }
      return "c".repeat(128);
    });
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/abci_query")) {
        return nonceResponse(String(input).includes(senderB) ? 30 : 5);
      }
      const tx = decodeBroadcast(init);
      observed.push(`${tx.payload.sender}:${tx.payload.chain_id}`);
      return acceptedResponse();
    }) as typeof fetch;
    const client = new XianClient({ rpcUrl: "http://node", fetchFn });

    const blocked = send(client, senderA, signerA, { chainId: "chain-a" });
    await firstSigningStarted;
    await Promise.all([
      send(client, senderB, signer(senderB), { chainId: "chain-a" }),
      send(client, senderA, signerA, { chainId: "chain-b" })
    ]);

    expect(observed.sort()).toEqual([
      `${senderA}:chain-b`,
      `${senderB}:chain-a`
    ].sort());
    releaseFirstSignature();
    await blocked;
    expect(observed).toContain(`${senderA}:chain-a`);
  });
});

describe("durable prepared transaction observer", () => {
  it.each([undefined, 7])("awaits persistence before broadcast (nonce %s)", async (nonce) => {
    const sender = "a".repeat(64);
    let persisted = false;
    let preparedBase64 = "";
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("abci_query")) return nonceResponse(7);
      expect(persisted).toBe(true);
      expect(JSON.parse(String(init?.body)).params.tx).toBe(preparedBase64);
      return acceptedResponse();
    }) as typeof fetch });
    await client.sendTx({ sender, signer: signer(sender), chainId: "chain-a", nonce,
      contract: "currency", function: "transfer", kwargs: { to: "bob", amount: 1 }, chi: 100,
      onPreparedTransaction: async (prepared) => {
        expect(Object.isFrozen(prepared)).toBe(true);
        expect(prepared.txHash).toMatch(/^[A-F0-9]{64}$/);
        preparedBase64 = prepared.rpcBase64;
        await Promise.resolve();
        persisted = true;
      }
    });
    expect(persisted).toBe(true);
  });

  it("does not broadcast or consume a nonce when persistence fails", async () => {
    const sender = "a".repeat(64);
    const nonces: unknown[] = [];
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("abci_query")) return nonceResponse(7);
      nonces.push(decodeBroadcast(init).payload.nonce);
      return acceptedResponse();
    }) as typeof fetch });
    await expect(client.sendTx({ sender, signer: signer(sender), chainId: "chain-a",
      contract: "currency", function: "transfer", kwargs: { to: "bob", amount: 1 }, chi: 100,
      onPreparedTransaction: async () => { throw new Error("storage unavailable"); }
    })).rejects.toThrow("storage unavailable");
    expect(nonces).toEqual([]);
    await send(client, sender, signer(sender));
    expect(nonces).toEqual([7]);
  });

  // CometBFT answers a broadcast its mempool refused with HTTP 500 and a
  // JSON-RPC error body (rpc/jsonrpc/server/http_uri_handler.go).
  function rpcRefusal(data: string): Response {
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: -1, error: { code: -32603, message: "Internal error", data } }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }

  it.each([
    "endpoint is closed while node is catching up",
    "mempool is full: number of txs 5000 (max: 5000), total txs bytes 1 (max: 1073741824)"
  ])("releases the automatic nonce after a node refusal: %s", async (refusal) => {
    const sender = "a".repeat(64);
    const observed: Array<number | bigint> = [];
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("abci_query")) return nonceResponse(7);
      observed.push(decodeBroadcast(init).payload.nonce);
      return observed.length === 1 ? rpcRefusal(refusal) : acceptedResponse();
    }) as typeof fetch });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: false, admission: "unknown", finalized: false, nonce: 7, message: refusal
    });
    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({ admission: "accepted", nonce: 7 });
    expect(observed).toEqual([7, 7]);
  });

  it("reports a duplicate refused with HTTP 500 as unresolved", async () => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL) =>
      String(input).includes("abci_query") ? nonceResponse(7) : rpcRefusal("tx already exists in cache")
    ) as typeof fetch });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: true, admission: "unknown", finalized: false, nonce: 7
    });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
  });

  it("still treats a non-JSON-RPC HTTP failure as a lost response", async () => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL) =>
      String(input).includes("abci_query") ? nonceResponse(7) : new Response("bad gateway", { status: 502 })
    ) as typeof fetch });

    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(TransportError);
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
  });

  it.each([200, 500])("keeps a commit-mode RPC error over HTTP %s unresolved", async (status) => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL) =>
      String(input).includes("abci_query")
        ? nonceResponse(7)
        : new Response(await rpcRefusal("timed out waiting for tx to be included in a block").text(), { status })
    ) as typeof fetch });

    await expect(client.sendTx({ sender, signer: signer(sender), chainId: "chain-a",
      contract: "currency", function: "transfer", kwargs: {}, chi: 100, mode: "commit"
    })).rejects.toBeInstanceOf(TransportError);
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
  });

  it("keeps a nonce unresolved when a CheckTx response contains no valid status", async () => {
    const sender = "a".repeat(64);
    const client = new XianClient({ rpcUrl: "http://node", fetchFn: (async (input: string | URL) =>
      String(input).includes("abci_query") ? nonceResponse(7) : jsonResponse({ result: {} })
    ) as typeof fetch });

    await expect(send(client, sender, signer(sender))).resolves.toMatchObject({
      submitted: true, admission: "unknown", finalized: false, nonce: 7
    });
    await expect(send(client, sender, signer(sender))).rejects.toBeInstanceOf(NonceReservationError);
  });
});

