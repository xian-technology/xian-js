import { WalletConnectXianProvider, type XianProvider } from "@xian-tech/provider";
import { describe, expect, it, vi } from "vitest";

import { WalletConnection, type SiteNetwork, type WalletConnectionPorts } from "../src/wallet-connection";

const PHONE = "a".repeat(64);
const EXTENSION = "b".repeat(64);
const CHAIN = "xian-local";

function phoneSession(chainId = CHAIN) {
  const client = { request: vi.fn(async () => ({ submitted: true })) };
  return Object.assign(
    new WalletConnectXianProvider({ client, topic: "t", chainId, accounts: [PHONE], methods: ["xian_sendCall"] }),
    { client }
  );
}

function extension(accounts: string[] = []) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let shared = accounts;
  return {
    emit: (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((listener) => listener(...args)),
    request: vi.fn(async ({ method }: { method: string }): Promise<unknown> => {
      if (method === "xian_requestAccounts") return (shared = [EXTENSION]);
      if (method === "xian_disconnect") return (shared = [], null);
      if (method === "xian_accounts") return shared;
      return method;
    }),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => { listeners.get(event)?.delete(listener); }
  };
}

const RECEIPT = { success: true, message: "None", txHash: "AB" };

function setup({ injected, picks, restored, choice, siteChain = CHAIN, waitForTx = vi.fn(async () => RECEIPT) }: {
  injected?: XianProvider;
  picks?: "extension" | WalletConnectXianProvider;
  restored?: WalletConnectXianProvider;
  choice?: string;
  siteChain?: string | null;
  waitForTx?: SiteNetwork["waitForTx"];
} = {}) {
  const stored = new Map<string, string>(choice ? [["xian-wallet", choice]] : []);
  const loadClient = vi.fn(async () => ({
    restore: () => restored,
    pair: vi.fn(),
    end: vi.fn(async (session: WalletConnectXianProvider) => { session.disconnect(); })
  }));
  const ask = vi.fn(async () => {
    if (!picks) throw new Error("Connection cancelled.");
    return picks;
  });
  const ports: WalletConnectionPorts = {
    extension: () => injected,
    ask,
    loadClient,
    network: () => ({
      getChainId: async () => siteChain ?? Promise.reject(new Error("offline")),
      waitForTx
    }),
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => { stored.set(key, value); }
    }
  };
  const connection = new WalletConnection(ports);
  return { connection, ask, loadClient, stored, accounts: () => connection.request({ method: "xian_accounts" }) };
}

const connect = (connection: WalletConnection) => connection.request({ method: "xian_requestAccounts" });

describe("WalletConnection", () => {
  it("has no account and loads nothing before the user connects", async () => {
    const { connection, loadClient, accounts } = setup();

    await expect(accounts()).resolves.toEqual([]);
    await expect(connection.request({ method: "xian_getWalletInfo" })).resolves.toMatchObject({
      accounts: [], connected: false, locked: false
    });
    await expect(connection.request({ method: "xian_sendCall" })).rejects.toThrow("Connect a wallet first");
    expect(loadClient).not.toHaveBeenCalled();
  });

  it("connects the phone, tells listeners and sends later calls to it", async () => {
    const phone = phoneSession();
    const { connection, stored } = setup({ injected: extension(), picks: phone });
    const seen = vi.fn();
    connection.on("accountsChanged", seen);

    await expect(connect(connection)).resolves.toEqual([PHONE]);
    await connection.request({ method: "xian_sendCall", params: [{ intent: {} }] });

    expect(seen).toHaveBeenLastCalledWith([PHONE]);
    expect(phone.client.request).toHaveBeenCalledTimes(1);
    expect(stored.get("xian-wallet")).toBe("walletconnect");
  });

  it("connects the extension when that is picked", async () => {
    const injected = extension();
    const { connection, accounts } = setup({ injected, picks: "extension" });

    await expect(connect(connection)).resolves.toEqual([EXTENSION]);
    await expect(accounts()).resolves.toEqual([EXTENSION]);
  });

  it("keeps an extension that already shares an account, without asking", async () => {
    const { connection, ask, accounts } = setup({ injected: extension([EXTENSION]) });

    await expect(accounts()).resolves.toEqual([EXTENSION]);
    await expect(connect(connection)).resolves.toEqual([EXTENSION]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks once when two parts of a page connect at the same time", async () => {
    const { connection, ask } = setup({ picks: phoneSession() });

    await Promise.all([connect(connection), connect(connection)]);

    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("stays disconnected when the user cancels, and can try again", async () => {
    const { connection, ask, accounts } = setup();

    await expect(connect(connection)).rejects.toThrow("Connection cancelled.");
    await expect(connect(connection)).rejects.toThrow("Connection cancelled.");
    await expect(accounts()).resolves.toEqual([]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("brings the phone back after a reload", async () => {
    const { accounts } = setup({ choice: "walletconnect", restored: phoneSession(), injected: extension([EXTENSION]) });

    await expect(accounts()).resolves.toEqual([PHONE]);
  });

  it("is disconnected when the remembered session is gone", async () => {
    const { accounts, stored } = setup({ choice: "walletconnect", injected: extension([EXTENSION]) });

    await expect(accounts()).resolves.toEqual([]);
    expect(stored.get("xian-wallet")).toBe("none");
  });

  it("does not fall back to the extension when the phone ends the session", async () => {
    const phone = phoneSession();
    const { connection, accounts, stored } = setup({ injected: extension([EXTENSION]), choice: "none", picks: phone });
    await connect(connection);
    const seen = vi.fn();
    connection.on("accountsChanged", seen);

    phone.handleSessionEvent("disconnect", []);

    expect(seen).toHaveBeenLastCalledWith([]);
    await expect(accounts()).resolves.toEqual([]);
    expect(stored.get("xian-wallet")).toBe("none");
  });

  it("keeps the extension through a moment without its network", async () => {
    const injected = extension();
    const { connection, accounts, stored } = setup({ injected, picks: "extension" });
    await connect(connection);

    injected.emit("disconnect", { code: 4900 });

    expect(stored.get("xian-wallet")).toBe("extension");
    await expect(accounts()).resolves.toEqual([EXTENSION]);
  });

  it("disconnects from the site", async () => {
    const { connection, accounts, stored } = setup({ picks: phoneSession() });
    await connect(connection);

    await connection.request({ method: "xian_disconnect" });

    await expect(accounts()).resolves.toEqual([]);
    expect(stored.get("xian-wallet")).toBe("none");
  });

  it("disconnects the extension too", async () => {
    const injected = extension([EXTENSION]);
    const { connection, accounts } = setup({ injected });

    await connection.request({ method: "xian_disconnect" });

    expect(injected.request).toHaveBeenCalledWith({ method: "xian_disconnect" });
    await expect(accounts()).resolves.toEqual([]);
  });

  it("asks again when the phone was approved for another network than the site shows", async () => {
    const { connection, ask } = setup({
      choice: "walletconnect", restored: phoneSession("xian-old"), picks: phoneSession()
    });

    await expect(connect(connection)).resolves.toEqual([PHONE]);

    expect(ask).toHaveBeenCalledTimes(1);
    await expect(connection.request({ method: "xian_chainId" })).resolves.toBe(CHAIN);
  });

  it("keeps the phone while the site's network does not answer", async () => {
    const { connection, ask } = setup({ choice: "walletconnect", restored: phoneSession(), siteChain: null });

    await expect(connect(connection)).resolves.toEqual([PHONE]);

    expect(ask).not.toHaveBeenCalled();
  });

  it("follows the phone to another of its accounts", async () => {
    const phone = phoneSession();
    const { connection, accounts, stored } = setup({ picks: phone });
    await connect(connection);

    phone.setAccountsFromCaip10([`xian:${CHAIN}:${EXTENSION}`]);

    await expect(accounts()).resolves.toEqual([EXTENSION]);
    expect(stored.get("xian-wallet")).toBe("walletconnect");
  });

  it("leaves the extension alone after the user disconnected on an earlier visit", async () => {
    const { connection, accounts } = setup({ injected: extension([EXTENSION]), choice: "none" });

    await expect(accounts()).resolves.toEqual([]);
    await expect(connection.request({ method: "xian_disconnect" })).resolves.toBeNull();
  });

  it("passes on events of the wallet in use only", async () => {
    const injected = extension();
    const { connection, accounts } = setup({ injected, picks: phoneSession() });
    const seen = vi.fn();
    connection.on("accountsChanged", seen);
    await accounts();

    injected.emit("accountsChanged", [EXTENSION]);
    expect(seen).toHaveBeenLastCalledWith([EXTENSION]);
    await connect(connection);
    injected.emit("accountsChanged", []);
    expect(seen).toHaveBeenLastCalledWith([PHONE]);

    connection.removeListener("accountsChanged", seen);
    await connection.request({ method: "xian_disconnect" });
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("works when the browser refuses to remember anything", async () => {
    const connection = new WalletConnection({
      extension: () => undefined,
      ask: async () => phoneSession(),
      loadClient: vi.fn(),
      siteChainId: async () => CHAIN,
      storage: { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } }
    });

    await expect(connect(connection)).resolves.toEqual([PHONE]);
    await expect(connection.request({ method: "xian_accounts" })).resolves.toEqual([PHONE]);
  });
});

describe("a call sent through a phone", () => {
  const SENT = { submitted: true, admission: "accepted", finalized: false, txHash: "AB" };
  const send = (connection: WalletConnection, options: object) =>
    connection.request({ method: "xian_sendCall", params: [{ intent: { contract: "currency" }, ...options }] });

  async function phone(answer: object, waitForTx?: SiteNetwork["waitForTx"]) {
    const session = phoneSession();
    session.client.request.mockResolvedValue(answer as never);
    const site = setup({ picks: session, ...(waitForTx && { waitForTx }) });
    await connect(site.connection);
    return { ...site, session };
  }

  // The relay refuses large answers such as the receipt of a deployment, and a
  // phone suspends the wallet once the user returns to the browser.
  it("is confirmed by the site's own network instead of the wallet", async () => {
    const waitForTx = vi.fn(async () => RECEIPT);
    const { connection, session } = await phone(SENT, waitForTx);

    await expect(send(connection, { waitForTx: true, timeoutMs: 5, pollIntervalMs: 1 })).resolves.toEqual({
      ...SENT, status: "committed", finalized: true, receipt: RECEIPT
    });
    expect(session.client.request).toHaveBeenCalledWith(expect.objectContaining({
      request: { method: "xian_sendCall", params: [expect.objectContaining({ waitForTx: false })] }
    }));
    expect(waitForTx).toHaveBeenCalledWith("AB", { timeoutMs: 5, pollIntervalMs: 1 });
  });

  it("stays pending when the network does not confirm it in time", async () => {
    const { connection } = await phone(SENT, async () => { throw new Error("timed out"); });

    await expect(send(connection, { waitForTx: true })).resolves.toEqual({ ...SENT, status: "pending" });
  });

  it.each([
    ["the node refused it", { submitted: true, admission: "rejected", finalized: false, txHash: "AB" }, true],
    ["the wallet did not submit it", { submitted: false, admission: "unknown", finalized: false }, true],
    ["an older wallet waited anyway", { ...SENT, finalized: true, receipt: RECEIPT }, true],
    ["the site does not want to wait", SENT, false]
  ])("is not waited for when %s", async (_name, answer, waitForTx) => {
    const wait = vi.fn(async () => RECEIPT);
    const { connection } = await phone(answer, wait);

    await expect(send(connection, { waitForTx })).resolves.toEqual(answer);
    expect(wait).not.toHaveBeenCalled();
  });

  it("leaves the waiting to the extension when that is in use", async () => {
    const injected = extension([EXTENSION]);
    const wait = vi.fn(async () => RECEIPT);
    const { connection } = setup({ injected, waitForTx: wait });

    await send(connection, { waitForTx: true });

    expect(injected.request).toHaveBeenCalledWith(expect.objectContaining({ params: [expect.objectContaining({ waitForTx: true })] }));
    expect(wait).not.toHaveBeenCalled();
  });
});
