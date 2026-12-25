import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import { walletConnectClient } from "../src/walletconnect-client";

const ACCOUNT = "a".repeat(64);
const URI = `wc:${"b".repeat(64)}@2?relay-protocol=irn&symKey=${"c".repeat(64)}`;
const NOW = Math.floor(Date.now() / 1000);

function approvedSession(overrides: Record<string, unknown> = {}) {
  return {
    topic: "topic-1",
    expiry: NOW + 3600,
    peer: { metadata: { name: "Xian Wallet", description: "", url: "https://xian.org", icons: [] } },
    namespaces: { xian: { chains: ["xian:xian-local"], accounts: [`xian:xian-local:${ACCOUNT}`], methods: ["xian_sendCall"], events: [] } },
    ...overrides
  };
}

function fakeSignClient(sessions: ReturnType<typeof approvedSession>[] = []) {
  let settle!: { resolve(value: unknown): void; reject(error: unknown): void };
  const approval = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  return Object.assign(new EventEmitter(), {
    settle,
    session: { getAll: () => sessions },
    core: { pairing: { disconnect: vi.fn(async () => {}) } },
    connect: vi.fn(async () => ({ uri: URI, approval: () => approval })),
    request: vi.fn(async () => ({ submitted: true })),
    disconnect: vi.fn(async () => {})
  });
}

function setup(sessions?: ReturnType<typeof approvedSession>[]) {
  const sign = fakeSignClient(sessions);
  return { sign, client: walletConnectClient(sign as never) };
}

describe("walletConnectClient", () => {
  it("asks for contract calls on the site's network only and connects what the wallet approves", async () => {
    const { sign, client } = setup();

    const pending = await client.pair("xian-local");
    expect(pending.uri).toBe(URI);
    expect(pending.code.length).toBeGreaterThan(20);
    sign.settle.resolve(approvedSession());
    const provider = await pending.approved;

    expect(sign.connect).toHaveBeenCalledWith({
      optionalNamespaces: {
        xian: { chains: ["xian:xian-local"], methods: ["xian_sendCall"], events: ["accountsChanged", "chainChanged"] }
      }
    });
    await expect(provider.request({ method: "xian_requestAccounts" })).resolves.toEqual([ACCOUNT]);
    await expect(provider.request({ method: "xian_chainId" })).resolves.toBe("xian-local");
    await expect(provider.request({ method: "xian_getWalletInfo" })).resolves.toMatchObject({ wallet: { name: "Xian Wallet" } });
  });

  it("turns away a wallet that approves a code the user withdrew", async () => {
    const { sign, client } = setup();
    const pending = await client.pair("xian-local");

    pending.cancel();
    expect(sign.core.pairing.disconnect).toHaveBeenCalledWith({ topic: "b".repeat(64) });
    sign.settle.resolve(approvedSession());

    await vi.waitFor(() => expect(sign.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: "topic-1" })));
  });

  it.each([
    [{ code: 5000, message: "User rejected." }, "Your wallet declined the connection. If you did not decline it, check that the wallet uses the network xian-local."],
    [{ code: 5100, message: "Unsupported chains." }, "Your wallet uses another network. Switch it to xian-local and try again."],
    [new Error("Proposal expired"), "The code has expired."],
    [new Error("socket hang up"), "socket hang up"]
  ])("says why a wallet did not connect: %o", async (error, message) => {
    const { sign, client } = setup();
    const pending = await client.pair("xian-local");

    sign.settle.reject(error);

    await expect(pending.approved).rejects.toThrow(message);
  });

  it("refuses a session without an account on the site's network", async () => {
    const { sign, client } = setup();
    const pending = await client.pair("xian-other");
    sign.settle.resolve(approvedSession());

    await expect(pending.approved).rejects.toThrow("shared no account");
    expect(sign.disconnect).toHaveBeenCalled();
  });

  it("restores the newest session that is still valid", async () => {
    const { client } = setup([
      approvedSession({ topic: "old", expiry: NOW + 10 }),
      approvedSession({ topic: "new", expiry: NOW + 900 }),
      approvedSession({ topic: "expired", expiry: NOW - 10 })
    ]);

    await expect(client.restore()!.request({ method: "xian_accounts" })).resolves.toEqual([ACCOUNT]);
    expect(setup([approvedSession({ expiry: NOW - 10 })]).client.restore()).toBeUndefined();
    expect(setup([approvedSession({ namespaces: {} })]).client.restore()).toBeUndefined();
    expect(setup().client.restore()).toBeUndefined();
  });

  it("sends requests to the restored session's topic", async () => {
    const { sign, client } = setup([approvedSession({ expiry: NOW + 10, topic: "old" }), approvedSession({ topic: "new" })]);
    const request = { method: "xian_sendCall", params: [{ intent: { kwargs: { to: "bob", amount: { __fixed__: "1.5" }, big: 5n } } }] };

    await expect(client.restore()!.request(request)).resolves.toEqual({ submitted: true });

    expect(sign.request).toHaveBeenCalledWith({ topic: "new", chainId: "xian:xian-local", request });
  });

  it.each([
    ["a long number in source code", "LIMITS = [100000000000000000000, 5]"],
    ["text that reads like a big number", "5n"]
  ])("refuses to send %s, which WalletConnect would change on the way", async (_name, code) => {
    const { sign, client } = setup([approvedSession()]);

    await expect(client.restore()!.request({ method: "xian_sendCall", params: [{ intent: { kwargs: { code } } }] }))
      .rejects.toThrow("WalletConnect cannot carry");
    expect(sign.request).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: -32000, message: "User rejected." }, 4100, "user rejected the request"],
    [{ code: -32000, message: "wallet is locked" }, -32000, "wallet is locked"],
    [{}, -32000, "The wallet did not carry out the request."],
    // The phone may have sent the transaction and lost the connection before it could answer.
    [new Error("Request expired. Please try again."), -32000, "Your wallet did not answer. Look into its activity before you try again: it may have sent the transaction."]
  ])("reports a refused request as an error sites understand: %o", async (answer, code, message) => {
    const { sign, client } = setup([approvedSession()]);
    sign.request.mockRejectedValue(answer);

    const failure = client.restore()!.request({ method: "xian_sendCall", params: [{ intent: {} }] });

    await expect(failure).rejects.toBeInstanceOf(Error);
    await expect(failure).rejects.toMatchObject({ code, message });
  });

  it.each(["session_delete", "session_expire"])("disconnects on %s for its own session only", async (event) => {
    const { sign, client } = setup([approvedSession()]);
    const provider = client.restore()!;
    const seen = vi.fn();
    provider.on("disconnect", seen);

    sign.emit(event, { topic: "another" });
    expect(seen).not.toHaveBeenCalled();
    sign.emit(event, { topic: "topic-1" });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("follows accounts the wallet moves the session to", async () => {
    const { sign, client } = setup([approvedSession()]);
    const provider = client.restore()!;
    const other = "d".repeat(64);

    sign.emit("session_update", { topic: "topic-1", params: { namespaces: { xian: { accounts: [`xian:xian-local:${other}`] } } } });
    await expect(provider.request({ method: "xian_accounts" })).resolves.toEqual([other]);
  });

  it("ends a session here even when the wallet cannot be told", async () => {
    const { sign, client } = setup([approvedSession()]);
    const provider = client.restore()!;
    sign.disconnect.mockRejectedValue(new Error("offline"));

    await client.end(provider);

    expect(sign.disconnect).toHaveBeenCalledWith(expect.objectContaining({ topic: "topic-1" }));
    await expect(provider.request({ method: "xian_accounts" })).resolves.toEqual([]);
  });
});
