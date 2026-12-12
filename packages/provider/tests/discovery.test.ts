import { describe, expect, it, vi } from "vitest";

import {
  InMemoryXianProvider,
  InjectedXianWallet,
  XIAN_INITIALIZED_EVENT,
  getInjectedXianProvider,
  listInjectedXianProviders,
  registerInjectedXianProvider,
  waitForInjectedXianProvider,
  type XianInjectionTarget,
  type XianProviderClient
} from "../src/index";

const signer = {
  getAddress: () => "f".repeat(64),
  signMessage: vi.fn(async (message: string) => `sig:${message}`)
};

function createClient(): XianProviderClient {
  return {
    getChainId: vi.fn(async () => "xian-local"),
    buildTx: vi.fn(async (request) => ({
      payload: {
        chain_id: request.chainId ?? "xian-local",
        contract: request.contract,
        function: request.function,
        kwargs: request.kwargs,
        nonce: 1,
        sender: request.sender,
        chi_supplied: request.chiSupplied ?? request.chi ?? 50_000
      }
    })),
    signTx: vi.fn(async (tx) => ({
      payload: tx.payload,
      metadata: { signature: "a".repeat(128) }
    })),
    broadcastTx: vi.fn(async () => ({
      submitted: true,
      admission: "accepted",
      finalized: false,
      txHash: "ABC123",
      mode: "checktx",
      nonce: 1,
      chiSupplied: 50_000,
      response: {}
    }))
  };
}

class FakeInjectionTarget extends EventTarget implements XianInjectionTarget {
  xian?: unknown;
  xianProviders?: unknown[];
}

describe("@xian-tech/provider injected discovery", () => {
  it("registers providers on the injection target and lists them", () => {
    const target = new FakeInjectionTarget();
    const provider = new InMemoryXianProvider({
      signer,
      client: createClient()
    });

    const eventListener = vi.fn();
    target.addEventListener(XIAN_INITIALIZED_EVENT, eventListener);

    const record = registerInjectedXianProvider({
      target,
      provider,
      metadata: {
        id: "demo-wallet",
        name: "Demo Wallet"
      }
    });

    expect(record.metadata.name).toBe("Demo Wallet");
    expect(listInjectedXianProviders(target)).toHaveLength(1);
    expect(getInjectedXianProvider({ target })?.metadata.id).toBe(
      "demo-wallet"
    );
    expect((target.xian as { provider?: unknown } | undefined)?.provider).toBe(
      provider
    );
    expect(eventListener).toHaveBeenCalledTimes(1);
  });

  it("waits for a provider to be injected and resolves the matching record", async () => {
    const target = new FakeInjectionTarget();
    const provider = new InMemoryXianProvider({
      signer,
      client: createClient()
    });

    const waiting = waitForInjectedXianProvider({
      target,
      id: "async-wallet",
      timeoutMs: 100
    });

    setTimeout(() => {
      registerInjectedXianProvider({
        target,
        provider,
        metadata: {
          id: "async-wallet",
          name: "Async Wallet"
        }
      });
    }, 10);

    const record = await waiting;
    expect(record?.metadata.name).toBe("Async Wallet");
  });

  it("returns undefined when waiting for a provider times out", async () => {
    const target = new FakeInjectionTarget();

    await expect(
      waitForInjectedXianProvider({
        target,
        id: "missing-wallet",
        timeoutMs: 5
      })
    ).resolves.toBeUndefined();
  });

  it("wraps an injected provider with dapp-friendly wallet helpers", async () => {
    const target = new FakeInjectionTarget();
    const client = createClient();
    const provider = new InMemoryXianProvider({
      signer,
      client
    });

    registerInjectedXianProvider({
      target,
      provider,
      metadata: {
        id: "wrapped-wallet",
        name: "Wrapped Wallet"
      }
    });

    const wallet = InjectedXianWallet.getInjected({ target });
    expect(wallet?.metadata?.id).toBe("wrapped-wallet");

    await expect(wallet?.connect()).resolves.toEqual(["f".repeat(64)]);
    await expect(wallet?.getChainId()).resolves.toBe("xian-local");
    await expect(wallet?.getWalletInfo()).resolves.toMatchObject({
      accounts: ["f".repeat(64)],
      connected: true,
      wallet: {
        id: "wrapped-wallet",
        name: "Wrapped Wallet"
      }
    });
    await expect(wallet?.signMessage("hello")).resolves.toBe(
      `sig:\u0019Xian Signed Message:\n1\nchain-id:10:xian-local\naccount:64:${"f".repeat(
        64
      )}\nmessage:5:hello`
    );
    await expect(
      wallet?.watchAsset({
        type: "token",
        options: {
          contract: "currency",
          symbol: "XIAN"
        }
      })
    ).resolves.toBe(true);
    await expect(
      wallet?.prepareTransaction({
        contract: "currency",
        function: "transfer",
        expectedSender: "f".repeat(64),
        kwargs: { to: "bob", amount: "5" }
      })
    ).resolves.toEqual({
      payload: {
        chain_id: "xian-local",
        contract: "currency",
        function: "transfer",
        kwargs: { to: "bob", amount: "5" },
        nonce: 1,
        sender: "f".repeat(64),
        chi_supplied: 50_000
      }
    });
    await expect(
      wallet?.sendCall(
        {
          contract: "currency",
          function: "transfer",
          expectedSender: "f".repeat(64),
          kwargs: { to: "bob", amount: "5" }
        },
        { mode: "checktx" }
      )
    ).resolves.toMatchObject({
      txHash: "ABC123",
      admission: "accepted"
    });

    const providerSigner = wallet?.asSigner();
    await expect(providerSigner?.getAddress()).resolves.toBe("f".repeat(64));
    await expect(
      providerSigner?.signMessage(
        JSON.stringify({
          chain_id: "xian-local",
          chi_supplied: 50_000,
          contract: "currency",
          function: "transfer",
          kwargs: { amount: "5", to: "bob" },
          nonce: 1,
          sender: "f".repeat(64)
        })
      )
    ).resolves.toBe("a".repeat(128));
    await expect(providerSigner?.signMessage("world")).rejects.toThrow(
      "canonical transaction payloads"
    );
  });

  it("omits unset broadcast options from injected wallet requests", async () => {
    const request = vi.fn(async () => ({}));
    const wallet = new InjectedXianWallet({ request, on: vi.fn(), removeListener: vi.fn() });
    const intent = { contract: "currency", function: "transfer", kwargs: {} };
    const tx = { payload: {
      ...intent,
      chain_id: "xian-local",
      sender: "f".repeat(64),
      nonce: 1,
      chi_supplied: 50_000
    } };

    await wallet.sendCall(intent, { mode: "checktx", waitForTx: true });
    await wallet.sendTransaction(tx, { waitForTx: false, timeoutMs: 2000, pollIntervalMs: 500 });

    expect(request.mock.calls).toStrictEqual([
      [{ method: "xian_sendCall", params: [{ intent, mode: "checktx", waitForTx: true }] }],
      [{ method: "xian_sendTransaction", params: [{ tx, waitForTx: false, timeoutMs: 2000, pollIntervalMs: 500 }] }]
    ]);
  });

  it("refuses to forward bound intents when the wallet does not advertise support", async () => {
    const provider = {
      request: vi.fn(async () => ({ capabilities: { prepareTransaction: true, sendCall: true } })),
      on: vi.fn(),
      removeListener: vi.fn()
    };
    const wallet = new InjectedXianWallet(provider);
    const intent = { contract: "currency", function: "transfer", kwargs: {}, expectedSender: "f".repeat(64) };

    await expect(wallet.prepareTransaction(intent)).rejects.toMatchObject({ code: 4200 });
    await expect(wallet.sendCall(intent)).rejects.toMatchObject({ code: 4200 });
    expect(provider.request.mock.calls).toEqual([
      [{ method: "xian_getWalletInfo" }],
      [{ method: "xian_getWalletInfo" }]
    ]);
  });

  it("keeps the default provider aligned when a wallet is re-registered by id", () => {
    const target = new FakeInjectionTarget();
    const firstProvider = new InMemoryXianProvider({
      signer,
      client: createClient()
    });
    const replacementProvider = new InMemoryXianProvider({
      signer,
      client: createClient()
    });

    registerInjectedXianProvider({
      target,
      provider: firstProvider,
      metadata: {
        id: "demo-wallet",
        name: "Demo Wallet"
      }
    });
    registerInjectedXianProvider({
      target,
      provider: replacementProvider,
      metadata: {
        id: "demo-wallet",
        name: "Demo Wallet v2"
      }
    });

    expect(getInjectedXianProvider({ target })?.provider).toBe(replacementProvider);
    expect((target.xian as { provider?: unknown } | undefined)?.provider).toBe(
      replacementProvider
    );
  });
});

it("provider signers forward complete hybrid envelopes", async () => {
  const { ProviderBackedXianSigner } = await import("../src/discovery.js");
  const tx = { payload: { sender: "a".repeat(64), chain_id: "local", contract: "currency", function: "transfer", kwargs: {}, nonce: 0, chi_supplied: 1 } };
  const signed = { ...tx, metadata: { tx_format: "xian_account_v1", auth: { scheme: "ed25519_ml_dsa_65_v1", signature: "hybrid" } } };
  const wallet = { signTransaction: vi.fn(async () => signed) };
  const signer = new ProviderBackedXianSigner(wallet as unknown as import("../src/discovery.js").InjectedXianWallet);
  expect(await signer.signTransaction(tx)).toEqual(signed);
  await expect(signer.signMessage(JSON.stringify(tx.payload))).rejects.toThrow(/not a message signature/);
});
