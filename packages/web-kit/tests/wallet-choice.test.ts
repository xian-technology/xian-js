// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const site = {
  name: "Test",
  network: () => ({ getChainId: async () => "xian-local", waitForTx: vi.fn() })
};

let kit: typeof import("../src/wallet");

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  kit = await import("../src/wallet");
});

describe("a site that offers WalletConnect", () => {
  beforeEach(() => kit.enableWalletConnect({ ...site, projectId: "project" }));

  it("always has a wallet to connect, without an extension", async () => {
    expect(kit.isWalletAvailable()).toBe(true);
    await expect(kit.waitForInjectedWallet({ target: undefined, timeoutMs: 0 })).resolves.toBe(kit.getInjectedWallet());
    await expect(kit.getAccounts()).resolves.toEqual([]);
    await expect(kit.getWalletInfo()).resolves.toMatchObject({ accounts: [], connected: false });
  });

  it("still finds only the extension of a page that is named", () => {
    expect(kit.getInjectedWallet({ target: {} as never })).toBeUndefined();
  });
});

it("offers only the extension without a project ID", async () => {
  kit.enableWalletConnect({ ...site, projectId: "" });

  expect(kit.isWalletAvailable()).toBe(false);
});
