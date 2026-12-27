import { describe, expect, it, vi } from "vitest";

import {
  assertSendCallSucceeded,
  connectWallet,
  failureNotice,
  getInjectedWallet,
  OUT_OF_CHI_MESSAGE,
  sendCall,
  sendCallFailureMessage,
  UnconfirmedError,
  txFailureText,
  type SendCallResult
} from "../src/index";
import {
  registerInjectedXianProvider,
  type XianInjectionTarget,
  type XianProvider
} from "@xian-tech/provider";

class FakeTarget extends EventTarget implements XianInjectionTarget {
  xian?: XianInjectionTarget["xian"];
  xianProviders?: XianInjectionTarget["xianProviders"];
}

function createRegisteredTarget(provider: XianProvider): FakeTarget {
  const target = new FakeTarget();
  registerInjectedXianProvider({
    target,
    provider,
    metadata: {
      id: "test-xian-wallet",
      name: "Test Xian Wallet"
    }
  });
  return target;
}

describe("@xian-tech/web-kit wallet helpers", () => {
  it("wraps a registered provider injection", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "xian_requestAccounts") {
        return ["a".repeat(64)];
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const provider: XianProvider = {
      request,
      on: vi.fn(),
      removeListener: vi.fn()
    };
    const target = createRegisteredTarget(provider);

    expect(getInjectedWallet({ target })?.metadata?.id).toBe(
      "test-xian-wallet"
    );
    await expect(connectWallet({ target })).resolves.toEqual(["a".repeat(64)]);
  });

  it("ignores an unregistered xian.provider fallback", () => {
    const provider: XianProvider = {
      request: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn()
    };
    const target = new FakeTarget();
    target.xian = { provider, providers: [] };

    expect(getInjectedWallet({ target })).toBeUndefined();
  });

  it("sends provider-backed calls with default wait settings", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "xian_sendCall") {
        return {
          submitted: true,
          admission: "accepted",
          finalized: true,
          txHash: "ABC123"
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const provider: XianProvider = {
      request,
      on: vi.fn(),
      removeListener: vi.fn()
    };
    const target = createRegisteredTarget(provider);

    await expect(
      sendCall(
        {
          contract: "currency",
          function: "transfer",
          kwargs: { to: "bob", amount: 5 }
        },
        { target }
      )
    ).resolves.toMatchObject({ txHash: "ABC123" });

    expect(request).toHaveBeenCalledWith({
      method: "xian_sendCall",
      params: [
        {
          intent: {
            contract: "currency",
            function: "transfer",
            kwargs: { to: "bob", amount: 5 }
          },
          mode: undefined,
          waitForTx: true,
          timeoutMs: 30_000,
          pollIntervalMs: undefined
        }
      ]
    });
  });

  it("normalizes failed sendCall results into user-facing errors", () => {
    const failedReceipt: SendCallResult = {
      submitted: true,
      admission: "accepted",
      finalized: true,
      receipt: { success: false, message: "contract assertion failed" }
    };

    expect(sendCallFailureMessage(failedReceipt)).toBe(
      "contract assertion failed"
    );
    expect(() => assertSendCallSucceeded(failedReceipt)).toThrow(
      "contract assertion failed"
    );
  });

  it("reports each unsettled outcome with the node message or a default", () => {
    const cases: [SendCallResult, string | null][] = [
      [{ submitted: true, admission: "rejected", finalized: false, message: "bad nonce" }, "bad nonce"],
      [{ submitted: true, admission: "rejected", finalized: false }, "Transaction was rejected by the node"],
      [{ submitted: false, admission: "unknown", finalized: false, message: "offline" }, "offline"],
      [{ submitted: false, admission: "unknown", finalized: false }, "Transaction was not submitted"],
      [{ submitted: true, admission: "accepted", finalized: false, message: "pending" }, "pending"],
      [
        { submitted: true, admission: "accepted", finalized: false },
        "Transaction was not finalized before the timeout"
      ],
      [{ submitted: true, admission: "accepted", finalized: true }, "Transaction execution receipt was unavailable"],
      [{ submitted: true, admission: "accepted", finalized: true, receipt: { success: true } }, null],
      [{ submitted: true, admission: "unknown", finalized: true, receipt: { success: true } }, null],
      [{ submitted: true, admission: "rejected", finalized: true, receipt: { success: true } }, null],
      [{ submitted: true, admission: "accepted", finalized: false, receipt: { success: true } }, "Transaction was not finalized before the timeout"],
      [{ submitted: true, admission: "accepted", finalized: false, receipt: { success: false } }, "Transaction was not finalized before the timeout"],
      [{ submitted: true, admission: "unknown", finalized: true, receipt: { success: false, message: "" } }, "Transaction failed"],
      [{ submitted: true, admission: "accepted", finalized: true, receipt: { success: false } }, "Transaction failed"]
    ];
    for (const [result, message] of cases) {
      expect(sendCallFailureMessage(result)).toBe(message);
    }
  });

  function walletThatFailsWith(message: string, code?: number) {
    const request = vi.fn(async () => { throw Object.assign(new Error(message), { code }); });
    return createRegisteredTarget({ request, on: vi.fn(), removeListener: vi.fn() });
  }
  const send = (target: FakeTarget) => sendCall({ contract: "currency", function: "transfer", kwargs: {} }, { target });

  it.each([
    ["Failed to fetch", undefined],
    ["WalletConnect session is disconnected", 4900],
    ["Internal error", -32000],
    ["a transaction with this sender and nonce is already pending", undefined]
  ])("does not call a transaction failed when the wallet gave no clear answer: %s", async (message, code) => {
    const sent = send(walletThatFailsWith(message, code));
    await expect(sent).rejects.toBeInstanceOf(UnconfirmedError);
    await expect(sent).rejects.toThrow(`may have been sent. Check before you send it again. The wallet reported: ${message}`);
  });

  it.each([
    ["user rejected the request", 4001, "You declined this in your wallet."],
    ["User rejected the request", undefined, "You declined this in your wallet."],
    ["approval dismissed", undefined, "The wallet window was closed before you answered."],
    ["a connect request from this site is already pending", undefined, "Your wallet is still waiting for an answer. Look for its open window."],
    ["too many requests from this site are already pending", undefined, "Your wallet is still waiting for an answer. Look for its open window."],
    ["wallet account or network changed after this request was reviewed", -32000, "The account or network in your wallet changed in the meantime. Try again."],
    ["Transaction sender's balance cannot cover the chi_supplied fee reservation", undefined, "The account has too little XIAN to pay the transaction fee."],
    ["wallet is locked", 4100, "Your wallet is locked. Unlock it and try again."],
    ["This transaction would fail: Too late.", undefined, "This transaction would fail: Too late."],
    ["AssertionError('The price has changed.')", undefined, "AssertionError('The price has changed.')"],
    ["WalletConnect cannot carry this call unchanged", undefined, "WalletConnect cannot carry this call unchanged"],
    ["Wallet account does not match the expected sender.", -32000, "Wallet account does not match the expected sender."],
    ["Connect a wallet first.", 4900, "Connect a wallet first."],
    ["site is not connected to this wallet", 4100, "site is not connected to this wallet"],
    ["provider is connected to a different chain", 4901, "Your wallet is on another network than this site. Switch it there and try again."]
  ])("knows that nothing was sent: %s (%s)", async (message, code, shown) => {
    const failure = await send(walletThatFailsWith(message, code)).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(UnconfirmedError);
    expect(failure).toHaveProperty("message", shown);
  });

  it("tells a transaction that no block has yet from one that failed", () => {
    const sent = { submitted: true, admission: "accepted", finalized: false } as const;
    expect(() => assertSendCallSucceeded(sent)).toThrow(UnconfirmedError);
    expect(() => assertSendCallSucceeded(sent)).toThrow("It was sent, but no block has confirmed it yet. Check before you send it again.");
    expect(() => assertSendCallSucceeded({ ...sent, admission: "unknown", message: "answer lost" })).toThrow(UnconfirmedError);
    for (const known of [
      { ...sent, admission: "rejected" },
      { ...sent, submitted: false, admission: "unknown" },
      { ...sent, finalized: true, receipt: { success: false } }
    ] as const) {
      expect(() => assertSendCallSucceeded(known)).toThrow();
      expect(() => assertSendCallSucceeded(known)).not.toThrow(UnconfirmedError);
    }
  });

  it("announces an open outcome as a question and a failure with the title of the site", () => {
    expect(failureNotice(new UnconfirmedError("It may have been sent."), "Purchase failed")).toEqual({
      kind: "warning", title: "Not confirmed yet", message: "It may have been sent.", autoDismissMs: 30_000
    });
    expect(failureNotice(new Error("user rejected the request"), "Purchase failed")).toEqual({
      kind: "error", title: "Purchase failed", message: "You declined this in your wallet."
    });
  });

  it("explains an out-of-chi failure as a state change since the estimate", () => {
    const outOfChi: SendCallResult = {
      submitted: true,
      admission: "accepted",
      finalized: true,
      receipt: { success: false, message: "VmExecutionError('Out of chi.')" }
    };

    expect(sendCallFailureMessage(outOfChi)).toBe(OUT_OF_CHI_MESSAGE);
    expect(() => assertSendCallSucceeded(outOfChi)).toThrow(OUT_OF_CHI_MESSAGE);
    expect(OUT_OF_CHI_MESSAGE).toMatch(/state changed since the estimate/);
    expect(txFailureText("Out of chi.")).toBe(OUT_OF_CHI_MESSAGE);
    expect(txFailureText("contract assertion failed")).toBe("contract assertion failed");
  });

  it("displays the execution reason from a wallet with structured receipt messages", () => {
    expect(sendCallFailureMessage({
      submitted: true,
      admission: "accepted",
      finalized: true,
      receipt: { success: false, message: { status: 1, result: "Out of chi.", chi_used: 500 } }
    })).toBe(OUT_OF_CHI_MESSAGE);
  });
});
