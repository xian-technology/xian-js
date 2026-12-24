// @vitest-environment jsdom
import { SignClient } from "@walletconnect/sign-client";
import { afterEach, expect, it, vi } from "vitest";

import { openWalletConnect } from "../src/walletconnect-client";

vi.mock("@walletconnect/sign-client", () => ({ SignClient: { init: vi.fn(async () => ({})) } }));

async function shownInTheWallet(head: string) {
  document.head.innerHTML = head;
  await openWalletConnect({ projectId: "project", name: "Xian DAO" });
  return vi.mocked(SignClient.init).mock.lastCall?.[0]?.metadata;
}

afterEach(() => { document.head.innerHTML = ""; });

it("gives the wallet the icon the browser shows, as an address that works outside the page", async () => {
  expect(await shownInTheWallet('<link rel="stylesheet" href="/app.css"><link rel="shortcut icon" href="/favicon.svg">'))
    .toMatchObject({ name: "Xian DAO", icons: [`${window.location.origin}/favicon.svg`] });
});

it("sends no icon if the page has none, or only one inside the page", async () => {
  expect((await shownInTheWallet(""))?.icons).toEqual([]);
  expect((await shownInTheWallet('<link rel="icon" href="data:image/svg+xml,<svg/>">'))?.icons).toEqual([]);
});
