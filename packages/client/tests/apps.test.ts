import { describe, expect, it } from "vitest";
import { APPS_TEXT, XIAN_APPS, XIAN_APP_ADDRESSES, activeChain, appRuleText, appsOverview, type AppAddresses, type AppConnection } from "../src/index.js";

const chain = "test-chain";
const addresses: AppAddresses = { [chain]: { snakx: "https://dex.example", dao: "https://dao.example/", ide: "https://ide.example" } };
const overview = (connections: AppConnection[] = [], chainId: string | undefined = chain) => appsOverview({ chainId, connections, addresses });
const names = (list: Array<{ name: string }>) => list.map(({ name }) => name);

describe("the apps of a network", () => {
  it("are those with an address there, with the ones for developers apart", () => {
    const { apps, developers, empty } = overview();
    expect(apps).toMatchObject([
      { name: "SnakX", about: "Trade tokens", url: "https://dex.example" },
      { name: "Xian DAO", url: "https://dao.example/" }
    ]);
    expect(names(developers)).toEqual(["Xian IDE"]);
    expect(empty).toBeNull();
  });

  it("are none on another network, and the page says so", () => {
    expect(overview([], "other-chain")).toEqual({ connected: [], apps: [], developers: [], empty: APPS_TEXT.noApps });
  });

  it("are unknown until the wallet knows the chain", () => {
    expect(appsOverview({ chainId: undefined, connections: [], addresses }).empty).toBe(APPS_TEXT.unknownNetwork);
  });

  it("are all on the Xian mainnet, each at its own address", () => {
    const { apps, developers } = appsOverview({ chainId: "xian-mainnet-1", connections: [] });
    expect([...apps, ...developers].map(({ name, url }) => [name, url])).toEqual([
      ["SnakX", "https://dex.xian.technology"],
      ["Xian DAO", "https://dao.xian.technology"],
      ["Xian Names", "https://names.xian.technology"],
      ["PixelSnek", "https://nft.xian.technology"],
      ["Xian Bridge", "https://bridge.xian.technology"],
      ["Governance", "https://gov.xian.technology"],
      ["Xian IDE", "https://ide.xian.technology"],
      ["Playground", "https://playground.xian.technology"],
      ["Xian Hub", "https://hub.xian.technology"]
    ]);
  });

  it("lead nowhere on any other network", () => {
    expect(Object.keys(XIAN_APP_ADDRESSES)).toEqual(["xian-mainnet-1"]);
  });

  it("have a picture that needs no network", () => {
    for (const { icon } of XIAN_APPS) expect(decodeURIComponent(icon)).toMatch(/^data:image\/svg\+xml,<svg [^>]*>.*<\/svg>$/);
  });
});

describe("connected apps", () => {
  it("leave the list of apps and keep their name and picture, whatever the site calls itself", () => {
    const connection = { id: "1", url: "https://dex.example/swap?a=1", name: "SnakX — Xian DEX", icon: "https://dex.example/icon.png" };
    const { connected, apps } = overview([connection]);
    expect(connected).toEqual([{ connection, name: "SnakX", host: "dex.example", url: "https://dex.example", icon: XIAN_APPS[0]!.icon, letter: "S" }]);
    expect(names(apps)).toEqual(["Xian DAO"]);
  });

  it("are other sites too, by what they say about themselves", () => {
    const { connected } = overview([
      { id: "1", url: "https://lab.example:8443/x", name: " lab ", icon: "https://lab.example/i.png" },
      { id: "2", url: "https://bare.example" }
    ]);
    expect(connected).toMatchObject([
      { name: "lab", host: "lab.example:8443", url: "https://lab.example:8443", icon: "https://lab.example/i.png", letter: "L" },
      { name: "bare.example", host: "bare.example", letter: "B" }
    ]);
    expect(connected[1]!.icon).toBeUndefined();
  });

  it("are not taken for an app of the list because of a similar address", () => {
    const { connected } = overview([{ id: "1", url: "https://dex.example.evil.example", name: "SnakX" }, { id: "2", url: "http://dex.example" }]);
    expect(connected.map(({ icon }) => icon)).toEqual([undefined, undefined]);
  });

  it("can be opened only at a web address", () => {
    const { connected } = overview([{ id: "1", url: "tel:123", name: "Caller" }, { id: "2", url: "nonsense", name: "Odd" }, { id: "3" }]);
    expect(connected).toMatchObject([
      { name: "Caller", host: "tel:123" }, { name: "Odd", host: "nonsense" }, { name: APPS_TEXT.unnamed, host: "" }
    ]);
    expect(connected.map(({ url }) => url)).toEqual([undefined, undefined, undefined]);
  });

  it("are enough to fill the page on a network without apps", () => {
    expect(overview([{ id: "1", url: "https://lab.example" }], "other-chain").empty).toBeNull();
  });

  it("do not count against the apps that are offered", () => {
    const one = { [chain]: { snakx: "https://dex.example" } };
    expect(appsOverview({ chainId: chain, connections: [{ id: "1", url: "https://lab.example" }], addresses: one }).empty).toBeNull();
  });
});

describe("what an app may do without asking", () => {
  const date = (time: number) => String(time);
  it("names the call, the arguments and the time", () => {
    const rule = { chainId: chain, methods: ["xian_sendCall"], contract: "con_dex", function: "swap", argumentScope: "any" as const, expiresAt: 5, lastUsedAt: 3 };
    expect(appRuleText(rule, date)).toEqual({ title: "Runs con_dex.swap without asking", note: "Any arguments · On test-chain · Until 5 · Last used 3", broad: true });
  });

  it("names the fee limit, and the account where there are several", () => {
    const rule = { chainId: chain, methods: ["xian_sendCall"], contract: "con_dex", function: "swap", account: "a1", maxChi: 252 };
    const first = { name: "Savings", publicKey: "a1" }, second = { name: "Daily", publicKey: "a2" };
    expect(appRuleText(rule, date, [first, second]).note).toBe("These exact arguments · Up to 252 chi · With Savings · On test-chain · No end date");
    expect(appRuleText(rule, date, [first]).note).not.toContain("Savings");
    expect(appRuleText({ ...rule, account: "gone" }, date, [first, second]).note).toContain("With another account");
  });

  it("falls back to the label or the kind of request", () => {
    const rule = { chainId: chain, methods: ["xian_signMessage", "xian_sendCall"] };
    expect(appRuleText({ ...rule, label: "Transfers" }, date).title).toBe("Runs Transfers without asking");
    expect(appRuleText(rule, date)).toEqual({ title: "Runs signMessage, sendCall without asking", note: "These exact arguments · On test-chain · No end date", broad: false });
  });
});

describe("the chain of the network in use", () => {
  const preset = { id: "local", rpcUrl: "http://node.example" };
  const wallet = { publicKey: "", encryptedPrivateKey: "", activeNetworkId: "local", networkPresets: [preset] };
  it("is the configured one, else the last one seen at this address", () => {
    expect(activeChain({ ...wallet, networkPresets: [{ ...preset, chainId: "fixed" }] })).toBe("fixed");
    expect(activeChain({ ...wallet, lastChains: { local: { rpcUrl: preset.rpcUrl, chainId: "seen" } } })).toBe("seen");
    expect(activeChain({ ...wallet, lastChains: { local: { rpcUrl: "http://old.example", chainId: "seen" } } })).toBeUndefined();
  });
});
