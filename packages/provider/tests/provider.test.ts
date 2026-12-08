import { describe, expect, it, vi } from "vitest";

import type {
  XianProviderClient,
  XianTransactionIntent,
  XianUnsignedTransaction
} from "../src/provider";
import { InMemoryXianProvider } from "../src/provider";
import {
  ProviderChainMismatchError,
  ProviderDisconnectedError
} from "../src/errors";

const signer = {
  getAddress: () => "a".repeat(64),
  signMessage: vi.fn((message: string) => `sig:${message}`)
};

describe("@xian-tech/provider", () => {
  it.each(["xian_prepareTransaction", "xian_sendCall"])(
    "%s refuses to substitute a different sender",
    async (method) => {
      const client: XianProviderClient = {
        getChainId: vi.fn(async () => "xian-local"),
        buildTx: vi.fn(() => { throw new Error("must not build a transaction"); }),
        signTx: vi.fn(),
        broadcastTx: vi.fn()
      };
      const provider = new InMemoryXianProvider({ signer, client });
      await provider.request({ method: "xian_connect" });

      await expect(provider.request({
        method,
        params: [{ intent: { contract: "currency", function: "transfer", kwargs: {}, expectedSender: "b".repeat(64) } }]
      })).rejects.toMatchObject({ code: 4100, message: expect.stringContaining("expected sender") });
      expect(client.buildTx).not.toHaveBeenCalled();
      expect(client.signTx).not.toHaveBeenCalled();
      expect(client.broadcastTx).not.toHaveBeenCalled();
    }
  );

  it.each([null, ""])("rejects an invalid sender binding (%j)", async (expectedSender) => {
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(), signTx: vi.fn(), broadcastTx: vi.fn()
    };
    const provider = new InMemoryXianProvider({ signer, client });
    await provider.request({ method: "xian_connect" });

    await expect(provider.request({
      method: "xian_sendCall",
      params: [{ intent: { contract: "currency", function: "transfer", kwargs: {}, expectedSender } }]
    })).rejects.toThrow("expectedSender must be a non-empty account string");
    expect(client.buildTx).not.toHaveBeenCalled();
  });

  it("rejects a sender change while a call is being built", async () => {
    const expectedSender = signer.getAddress();
    let activeSender = expectedSender;
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(async ({ sender, contract, function: method, kwargs }) => {
        activeSender = "b".repeat(64);
        return { payload: { sender, chain_id: "xian-local", contract, function: method, kwargs, nonce: 1, chi_supplied: 500 } };
      }),
      signTx: vi.fn(),
      broadcastTx: vi.fn()
    };
    const provider = new InMemoryXianProvider({ signer: { ...signer, getAddress: () => activeSender }, client });
    await provider.request({ method: "xian_connect" });

    await expect(provider.request({
      method: "xian_sendCall",
      params: [{ intent: { contract: "currency", function: "transfer", kwargs: {}, expectedSender } }]
    })).rejects.toMatchObject({ code: 4100 });
    expect(client.buildTx).toHaveBeenCalledWith(expect.objectContaining({ sender: expectedSender }));
    expect(client.signTx).not.toHaveBeenCalled();
    expect(client.broadcastTx).not.toHaveBeenCalled();
  });

  it("connects, emits events, and returns accounts", async () => {
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(),
      signTx: vi.fn(),
      broadcastTx: vi.fn()
    };

    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    const onConnect = vi.fn();
    const onAccounts = vi.fn();
    provider.on("connect", onConnect);
    provider.on("accountsChanged", onAccounts);

    await expect(provider.request({ method: "xian_requestAccounts" })).resolves.toEqual([
      "a".repeat(64)
    ]);
    await expect(provider.request({ method: "xian_accounts" })).resolves.toEqual([
      "a".repeat(64)
    ]);

    expect(onConnect).toHaveBeenCalledWith({ chainId: "xian-local" });
    expect(onAccounts).toHaveBeenCalledWith(["a".repeat(64)]);
  });

  it("signs and sends transactions through the backing client", async () => {
    const tx: XianUnsignedTransaction = {
      payload: {
        chain_id: "xian-local",
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: "5" },
        nonce: 1,
        sender: "a".repeat(64),
        chi_supplied: 50_000
      }
    };

    const signedTx = {
      metadata: { signature: "b".repeat(128) },
      payload: tx.payload
    };

    const submission = {
      submitted: true,
      admission: "accepted",
      finalized: false,
      txHash: "ABC123",
      mode: "checktx" as const,
      nonce: 1,
      chiSupplied: 50_000,
      response: {}
    };

    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(),
      signTx: vi.fn(async () => signedTx),
      broadcastTx: vi.fn(async () => submission)
    };

    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    await provider.request({ method: "xian_connect" });

    await expect(
      provider.request({
        method: "xian_signTransaction",
        params: [{ tx }]
      })
    ).resolves.toEqual(signedTx);

    await expect(
      provider.request({
        method: "xian_sendTransaction",
        params: [{ tx, mode: "checktx" }]
      })
    ).resolves.toEqual(submission);

    expect(client.signTx).toHaveBeenCalledTimes(2);
    expect(client.broadcastTx).toHaveBeenCalledWith(signedTx, {
      mode: "checktx",
      pollIntervalMs: undefined,
      timeoutMs: undefined,
      waitForTx: undefined
    });
  });

  it("switches chains, emits chainChanged, and rejects signing while disconnected", async () => {
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(),
      signTx: vi.fn(),
      broadcastTx: vi.fn()
    };

    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    const onChainChanged = vi.fn();
    provider.on("chainChanged", onChainChanged);

    await provider.request({ method: "xian_connect" });
    await provider.request({
      method: "xian_switchChain",
      params: [{ chainId: "xian-testnet" }]
    });
    await expect(provider.request({ method: "xian_chainId" })).resolves.toBe(
      "xian-testnet"
    );
    await expect(
      provider.request({
        method: "xian_signMessage",
        params: [{ message: "hello" }]
      })
    ).resolves.toContain("Xian Signed Message");
    expect(signer.signMessage).toHaveBeenLastCalledWith(
      `\u0019Xian Signed Message:\n1\nchain-id:12:xian-testnet\naccount:64:${"a".repeat(
        64
      )}\nmessage:5:hello`
    );

    await provider.request({ method: "xian_disconnect" });
    await expect(
      provider.request({
        method: "xian_signMessage",
        params: [{ message: "hello" }]
      })
    ).rejects.toBeInstanceOf(ProviderDisconnectedError);

    expect(onChainChanged).toHaveBeenCalledWith("xian-local");
    expect(onChainChanged).toHaveBeenCalledWith("xian-testnet");
  });

  it("returns wallet info, prepares intent-based transactions, sends calls, and watches assets", async () => {
    const intent: XianTransactionIntent = {
      expectedSender: signer.getAddress(),
      contract: "currency",
      function: "transfer",
      kwargs: { to: "bob", amount: "5" }
    };
    const preparedTx: XianUnsignedTransaction = {
      payload: {
        chain_id: "xian-local",
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: "5" },
        nonce: 7,
        sender: "a".repeat(64),
        chi_supplied: 55_000
      }
    };
    const submission = {
      submitted: true,
      admission: "accepted",
      finalized: false,
      txHash: "PREPARED123",
      mode: "checktx" as const,
      nonce: 7,
      chiSupplied: 55_000,
      response: {}
    };
    const onWatchAsset = vi.fn(async () => true);

    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(async () => preparedTx),
      signTx: vi.fn(async (tx) => ({
        payload: tx.payload,
        metadata: { signature: "c".repeat(128) }
      })),
      broadcastTx: vi.fn(async () => submission)
    };

    const provider = new InMemoryXianProvider({
      signer,
      client,
      onWatchAsset
    });

    await expect(provider.request({ method: "xian_getWalletInfo" })).resolves.toMatchObject({
      accounts: [],
      chainId: "xian-local",
      connected: false,
      locked: false,
      capabilities: {
        getWalletInfo: true,
        prepareTransaction: true,
        watchAsset: true
      }
    });

    await provider.request({ method: "xian_connect" });

    await expect(
      provider.request({
        method: "xian_prepareTransaction",
        params: [{ intent }]
      })
    ).resolves.toEqual(preparedTx);

    await expect(
      provider.request({
        method: "xian_sendCall",
        params: [{ intent, mode: "checktx" }]
      })
    ).resolves.toEqual(submission);

    await expect(
      provider.request({
        method: "xian_watchAsset",
        params: [{ type: "token", options: { contract: "currency", symbol: "XIAN" } }]
      })
    ).resolves.toBe(true);

    expect(client.buildTx).toHaveBeenCalledWith({
      sender: "a".repeat(64),
      contract: "currency",
      function: "transfer",
      kwargs: { to: "bob", amount: "5" },
      chainId: "xian-local",
      chi: undefined,
      chiSupplied: undefined
    });
    expect(client.broadcastTx).toHaveBeenCalled();
    expect(onWatchAsset).toHaveBeenCalledWith({
      contract: "currency",
      symbol: "XIAN",
      name: undefined,
      icon: undefined,
      decimals: undefined
    });
    expect(provider.listWatchedAssets()).toEqual([
      {
        contract: "currency",
        symbol: "XIAN",
        name: undefined,
        icon: undefined,
        decimals: undefined
      }
    ]);
  });

  it("rejects intent preparation when the requested chain does not match the active wallet chain", async () => {
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(),
      signTx: vi.fn(),
      broadcastTx: vi.fn()
    };
    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    await provider.request({ method: "xian_connect" });

    await expect(
      provider.request({
        method: "xian_prepareTransaction",
        params: [
          {
            intent: {
              contract: "currency",
              function: "transfer",
              kwargs: { to: "bob", amount: "5" },
              chainId: "xian-testnet"
            }
          }
        ]
      })
    ).rejects.toBeInstanceOf(ProviderChainMismatchError);
  });

  it("rejects raw transaction signing when the tx chain does not match the active wallet chain", async () => {
    const tx: XianUnsignedTransaction = {
      payload: {
        chain_id: "xian-testnet",
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: "5" },
        nonce: 1,
        sender: "a".repeat(64),
        chi_supplied: 50_000
      }
    };
    const client: XianProviderClient = {
      getChainId: vi.fn(async () => "xian-local"),
      buildTx: vi.fn(),
      signTx: vi.fn(),
      broadcastTx: vi.fn()
    };
    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    await provider.request({ method: "xian_connect" });

    await expect(
      provider.request({
        method: "xian_signTransaction",
        params: [{ tx }]
      })
    ).rejects.toBeInstanceOf(ProviderChainMismatchError);
    await expect(
      provider.request({
        method: "xian_sendTransaction",
        params: [{ tx }]
      })
    ).rejects.toBeInstanceOf(ProviderChainMismatchError);

    expect(client.signTx).not.toHaveBeenCalled();
    expect(client.broadcastTx).not.toHaveBeenCalled();
  });
});
