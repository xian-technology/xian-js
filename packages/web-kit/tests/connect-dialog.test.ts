// @vitest-environment jsdom
import { WalletConnectXianProvider } from "@xian-tech/provider";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { askForWallet } from "../src/connect-dialog";
import type { PendingSession } from "../src/wallet-connection";

const URI = "wc:topic@2?symKey=1&relay-protocol=irn";
const session = new WalletConnectXianProvider({ client: { request: vi.fn() }, topic: "t", chainId: "xian-local" });

beforeAll(() => {
  // jsdom has the element but not its modal behaviour.
  HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  HTMLDialogElement.prototype.close = function close() { this.open = false; this.dispatchEvent(new Event("close")); };
});
beforeEach(() => {
  const stored = new Map<string, string>();
  // Node puts its own, unusable localStorage in front of jsdom's.
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); }
  });
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

function pendingSession() {
  let settle!: { resolve(value: WalletConnectXianProvider): void; reject(error: Error): void };
  const approved = new Promise<WalletConnectXianProvider>((resolve, reject) => { settle = { resolve, reject }; });
  approved.catch(() => {});
  return { uri: URI, code: [[true, false], [false, true]], approved, cancel: vi.fn(), settle } satisfies PendingSession & { settle: unknown };
}

function open(options: { hasExtension?: boolean; pair?: () => Promise<PendingSession>; walletUrl?: string } = {}) {
  const pending = pendingSession();
  const answer = askForWallet(
    { hasExtension: options.hasExtension ?? false, pair: options.pair ?? (async () => pending) },
    { walletUrl: options.walletUrl }
  );
  answer.catch(() => {});
  const root = document.body.lastElementChild!.shadowRoot!;
  const button = (name: string) => [...root.querySelectorAll("button")].find((entry) => entry.textContent!.includes(name) || entry.ariaLabel === name)!;
  const says = (text: string) => vi.waitFor(() => expect(root.textContent).toContain(text));
  return { pending, answer, root, button, says };
}

describe("askForWallet", () => {
  it("goes straight to the code when there is no extension", async () => {
    const { pending, answer, root, button, says } = open();

    await says("Waiting for your wallet");
    expect(button("Back").hidden).toBe(true);
    expect(root.querySelector("svg path")!.getAttribute("d")).toBe("M0 0h1v1h-1zM1 1h1v1h-1z");
    pending.settle.resolve(session);

    await expect(answer).resolves.toBe(session);
    expect(document.body.childElementCount).toBe(0);
  });

  it("offers the extension and the phone when both are possible", async () => {
    const pair = vi.fn(async () => pendingSession());
    const { answer, button } = open({ hasExtension: true, pair });

    expect(pair).not.toHaveBeenCalled();
    button("Browser extension").click();

    await expect(answer).resolves.toBe("extension");
  });

  it("shows the code after picking the phone, and goes back to the choice", async () => {
    const { button, says, pending } = open({ hasExtension: true });

    expect(button("Back").hidden).toBe(true);
    button("phone").click();
    await says("Waiting for your wallet");
    expect(button("Back").hidden).toBe(false);
    button("Back").click();

    expect(pending.cancel).toHaveBeenCalledTimes(1);
    expect(button("Browser extension")).toBeDefined();
  });

  it("opens the wallet on the same device and lets it be opened again for requests", async () => {
    const { root, says } = open();
    await says("Waiting for your wallet");
    const link = root.querySelector<HTMLAnchorElement>("a.open")!;

    expect(link.href).toBe(`xianwallet://wc?uri=${encodeURIComponent(URI)}`);
    link.addEventListener("click", (event) => event.preventDefault());
    link.click();

    expect(JSON.parse(localStorage.getItem("WALLETCONNECT_DEEPLINK_CHOICE")!)).toMatchObject({ href: "xianwallet://" });
  });

  it("forgets the wallet on this device when a new code is made", async () => {
    localStorage.setItem("WALLETCONNECT_DEEPLINK_CHOICE", "{}");
    const { says } = open();
    await says("Waiting for your wallet");

    expect(localStorage.getItem("WALLETCONNECT_DEEPLINK_CHOICE")).toBeNull();
  });

  it("copies the link", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { button, says } = open();
    await says("Waiting for your wallet");

    button("Copy link").click();

    await says("Copied");
    expect(writeText).toHaveBeenCalledWith(URI);
  });

  it("says why it failed and makes a new code on request", async () => {
    const first = pendingSession();
    const second = pendingSession();
    const pair = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const { answer, button, says } = open({ pair });
    await says("Waiting for your wallet");

    first.settle.reject(new Error("The code has expired."));
    await says("The code has expired.");
    button("Try again").click();
    await says("Waiting for your wallet");
    second.settle.resolve(session);

    await expect(answer).resolves.toBe(session);
  });

  it("says why there is no code", async () => {
    const { says, button } = open({ pair: async () => { throw new Error("The network does not answer."); } });

    await says("The network does not answer.");
    expect(button("Try again")).toBeDefined();
  });

  it.each(["Close", "Escape"])("ends without a wallet on %s", async (how) => {
    const { pending, answer, root, button, says } = open();
    await says("Waiting for your wallet");

    if (how === "Close") button("Close").click();
    else root.querySelector("dialog")!.close();

    await expect(answer).rejects.toMatchObject({ code: 4001, message: "You closed the wallet connection." });
    expect(pending.cancel).toHaveBeenCalledTimes(1);
    expect(document.body.childElementCount).toBe(0);
  });

  it("shows where the code will be while it is made", async () => {
    const pending = pendingSession();
    let deliver!: (session: PendingSession) => void;
    const { root, button, says } = open({ pair: () => new Promise((resolve) => { deliver = resolve; }) });

    expect(root.textContent).toContain("Making a code");
    expect(root.textContent).toContain("scan this code");
    expect(button("Copy link").disabled).toBe(true);
    expect(root.querySelector("a.open")!.hasAttribute("href")).toBe(false);
    deliver(pending);

    await says("Waiting for your wallet");
    expect(button("Copy link").disabled).toBe(false);
  });

  it("names the owner of the WalletConnect client, and its licenses, where the client is used", () => {
    const { root, button } = open({ hasExtension: true });
    const notice = root.querySelector<HTMLAnchorElement>("a.notice")!;

    expect(notice.closest("footer")!.hidden).toBe(true);
    button("phone").click();

    expect(notice.closest("footer")!.hidden).toBe(false);
    expect(notice.textContent).toBe("Portions © 2025 Reown, Inc. All Rights Reserved");
    expect(notice.href).toMatch(/\/walletconnect-client\.LICENSES\.txt$/);
  });

  it("withdraws a code that arrives after closing", async () => {
    const late = pendingSession();
    let deliver!: (session: PendingSession) => void;
    const { root } = open({ pair: () => new Promise((resolve) => { deliver = resolve; }) });

    root.querySelector("dialog")!.close();
    deliver(late);

    await vi.waitFor(() => expect(late.cancel).toHaveBeenCalled());
  });

  it("links to the wallet for people who have none", () => {
    expect(open({ walletUrl: "https://example.org/wallet" }).root.querySelector<HTMLAnchorElement>("a.get")!.href)
      .toBe("https://example.org/wallet");
    document.body.replaceChildren();
    expect(open().root.querySelector("a.get")).toBeNull();
  });
});
