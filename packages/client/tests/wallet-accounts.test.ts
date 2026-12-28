import { beforeEach, describe, expect, it } from "vitest";
import { mnemonicToSeedSync } from "@scure/bip39";
import { ACCOUNT_TEXT } from "../src/account-choice.js";
import { XianAccount, accountBackupFromMaster, createAccountMaster } from "../src/account-master.js";
import type { AccountVaultState } from "../src/account-vault.js";
import { publicKeyFromPrivateKey } from "../src/ed25519.js";
import { oldPhraseKeys } from "../src/old-accounts.js";
import {
  accountWith, askNetwork, missingAddressText, missingNewAccounts, nextAccount, parseKnownChains, parseLastChains, shownAccounts, uncheckedAddressText, withNetworkFacts, withNewAccounts, withShownAddress, withUsableAddress,
  type WalletAccounts
} from "../src/wallet-accounts.js";

const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const SEED = mnemonicToSeedSync(PHRASE);
const RAW = "56".repeat(32);
const NEW = (number: number) => XianAccount.fromPhrase(PHRASE, number).address;
const OLD = (number: number, scheme = 0) => publicKeyFromPrivateKey(oldPhraseKeys(SEED, number)[scheme]!);
const encrypt = async (secret: string) => `locked:${secret}`;
const NODES = [{ id: "one", rpcUrl: "http://one" }, { id: "two", rpcUrl: "http://two", chainId: "chain-two" }];

/** Networks by the address of their node. */
class World {
  /** Version 1 lets old accounts spend, so it is not a strict network. */
  version = 2;
  strict: Record<string, boolean> = { "http://one": true, "http://two": false };
  chains: Record<string, string> = { "http://one": "chain-one", "http://two": "chain-two" };
  listed: string[] = [];
  records: string[] = [];
  balances: Record<string, string> = {};
  down = false;
  reads = 0;
  wallet!: WalletAccounts;
  vault: AccountVaultState | null = null;
  phrase = true;

  get node() { return this.wallet.networkPresets.find(({ id }) => id === this.wallet.activeNetworkId)!.rpcUrl; }
  async getState(_: string, variable: string, [key = ""]: string[] = []) {
    this.reads++;
    if (this.down) throw new Error("offline");
    if (variable === "policy") return this.strict[this.node] ? { version: this.version, transition_chi: 1, enrollment_open: true } : null;
    if (variable === "legacy") return this.listed.includes(key) || null;
    if (variable === "records") return this.records.includes(key) ? {} : null;
    return key in this.balances ? { __fixed__: this.balances[key] } : null;
  }
  async look(): Promise<boolean> {
    const facts = await askNetwork({
      client: this, chainId: this.chains[this.node]!, wallet: this.wallet, encrypt, vault: this.vault,
      phraseSeed: async () => this.phrase ? SEED : null
    });
    this.wallet = withNetworkFacts(this.wallet, facts);
    return facts.contradiction;
  }
  async use(id: string): Promise<void> {
    this.wallet = withShownAddress({ ...this.wallet, activeNetworkId: id });
    await this.look();
  }
  async add(): Promise<void> {
    const account = await nextAccount(this.wallet.accounts!, SEED, encrypt);
    this.wallet = withShownAddress({ ...this.wallet, accounts: [...this.wallet.accounts!, account] }, { index: account.index });
  }
  list() { return shownAccounts(this.wallet).map(({ name, publicKey }) => [name, publicKey]); }
}
const empty: WalletAccounts = { publicKey: "", encryptedPrivateKey: "", accounts: [], activeNetworkId: "one", networkPresets: NODES };
let world: World;
beforeEach(async () => {
  world = new World();
  world.wallet = withShownAddress({ ...empty, accounts: [await nextAccount([], SEED, encrypt)] });
});

/** What a wallet with only a private key has stored. */
const rawWallet = (): WalletAccounts => ({
  ...empty, accounts: [{ index: 0, name: "Account 1", publicKey: publicKeyFromPrivateKey(RAW), encryptedPrivateKey: `locked:${RAW}` }]
});

describe("the address of an account", { timeout: 60_000 }, () => {
  it("is the new one before any contact, and stays when a strict network answers", async () => {
    world.down = true;
    const [address, secret] = [NEW(0), `locked:${XianAccount.fromPhrase(PHRASE).masterSeed}`];
    expect([world.wallet.publicKey, world.wallet.encryptedPrivateKey]).toEqual([address, secret]);
    expect(missingAddressText(world.wallet)).toBeNull();
    expect(uncheckedAddressText(world.wallet)).toBe(ACCOUNT_TEXT.unmet);
    await world.add();
    expect(world.list()).toEqual([["Account 1", NEW(0)], ["Account 2", NEW(1)]]);
    await expect(world.look()).rejects.toThrow("offline");
    world.down = false;
    world.balances = { [NEW(1)]: "5" };
    const before = world.list();
    await world.look();
    expect(world.wallet.publicKey).toBe(NEW(1));
    expect(world.list()).toEqual(before);
    expect(uncheckedAddressText(world.wallet)).toBeNull();
  });

  it("is found without a network in a wallet of an earlier version", async () => {
    const { newAccount: _new, ...stored } = world.wallet.accounts![0]!;
    const earlier = withShownAddress({ ...empty, accounts: [stored] });
    expect(missingAddressText(earlier)).toBe(ACCOUNT_TEXT.waiting);
    const wallet = withNewAccounts(earlier, await missingNewAccounts({ wallet: earlier, phraseSeed: async () => SEED, encrypt }));
    expect(wallet).toEqual(world.wallet);
    // The phrase is not opened again.
    expect(await missingNewAccounts({ wallet, phraseSeed: async () => { throw new Error("not needed"); }, encrypt })).toEqual({});
  });

  it("waits for the first contact if the account is only a private key", async () => {
    const raw = withShownAddress(rawWallet());
    const wallet = withNewAccounts(raw, await missingNewAccounts({ wallet: raw, phraseSeed: async () => null, encrypt }));
    expect([wallet.publicKey, missingAddressText(wallet)]).toEqual(["", ACCOUNT_TEXT.waiting]);
    expect(shownAccounts(wallet)).toEqual([{ index: 0, name: "Account 1" }]);
  });

  it("follows the network and needs no node for a network that is known", async () => {
    await world.use("one"); await world.use("two");
    expect([world.wallet.publicKey, world.wallet.encryptedPrivateKey]).toEqual([OLD(0), `locked:${oldPhraseKeys(SEED, 0)[0]}`]);
    world.down = true;
    for (const [id, address] of [["one", NEW(0)], ["two", OLD(0)]] as const) {
      world.wallet = withShownAddress({ ...world.wallet, activeNetworkId: id });
      expect(world.wallet.publicKey).toBe(address);
    }
  });

  it("goes with the chain when another one answers at the same address", async () => {
    await world.look();
    world.chains["http://one"] = "chain-three"; world.strict["http://one"] = false;
    await world.look();
    expect(world.wallet.publicKey).toBe(OLD(0));
    // Another node for this network says nothing about the chain until it answered.
    const moved = NODES.map((preset) => preset.id === "one" ? { ...preset, rpcUrl: "http://other" } : preset);
    expect(withShownAddress({ ...world.wallet, networkPresets: moved }).publicKey).toBe(NEW(0));
  });

  it("stays on a chain that was strict once, whatever a node says later", async () => {
    world.listed = [OLD(0)];
    await world.add(); await world.look();
    const before = world.list();
    world.strict["http://one"] = false; world.listed = [OLD(1)]; // nothing of such an answer counts
    expect(await world.look()).toBe(true);
    expect(world.list()).toEqual(before);
    expect(world.wallet.knownChains!["chain-one"]!.strict).toBe(true);
  });

  it("is the new one when a chain becomes strict, with the old one still in the list", async () => {
    await world.use("two"); await world.add();
    world.strict["http://two"] = true; world.listed = [OLD(1)];
    await world.look();
    expect(world.wallet.publicKey).toBe(OLD(1));
    expect(withShownAddress(world.wallet, { index: 0 }).publicKey).toBe(NEW(0));
    expect(world.list()).toEqual([["Account 1", OLD(0)], ["Account 1 (new)", NEW(0)], ["Account 2", OLD(1)], ["Account 2 (new)", NEW(1)]]);
  });

  it.each(["listed", "records"] as const)("is the old one if the chain knows it (%s), with the new one next to it", async (where) => {
    world[where] = [OLD(0)];
    await world.look();
    expect(world.wallet.publicKey).toBe(OLD(0));
    expect(world.list()).toEqual([["Account 1", OLD(0)], ["Account 1 (new)", NEW(0)]]);
    world.wallet = withShownAddress(world.wallet, { index: 0, address: NEW(0) });
    await world.use("two"); await world.use("one");
    expect(world.wallet.publicKey).toBe(NEW(0));
  });

  it("is the old one on a network that lets old accounts spend", async () => {
    world.version = 1;
    await world.look();
    expect(world.list()).toEqual([["Account 1", OLD(0)]]);
  });

  it("belongs to the account that the holder chose, also after the next look", async () => {
    world.listed = [OLD(0)];
    await world.look(); await world.add();
    await world.look();
    expect(world.wallet.publicKey).toBe(NEW(1));
  });

  it("does not change when the old one gets listed later", async () => {
    await world.look();
    world.listed = [OLD(0)];
    await world.look();
    expect(world.wallet.publicKey).toBe(NEW(0));
    expect(world.list()).toEqual([["Account 1", OLD(0)], ["Account 1 (new)", NEW(0)]]);
  });

  it("stays the new one if a node denies what the entry of the network says", async () => {
    world.wallet = { ...world.wallet, networkPresets: [{ ...NODES[1]!, id: "one", strictAccounts: true }] };
    expect(await world.look()).toBe(true);
    expect([world.wallet.publicKey, missingAddressText(world.wallet)]).toEqual([NEW(0), null]);
  });
});

describe("the accounts of a phrase", { timeout: 60_000 }, () => {
  it("come back: listed ones of every old kind first, and those that were used", async () => {
    world.listed = [OLD(1, 2)]; world.records = [NEW(3)]; world.balances = { [NEW(5)]: "0.5" };
    await world.look();
    expect(world.wallet.publicKey).toBe(OLD(1, 2));
    expect(world.list().map(([, address]) => address)).toEqual([NEW(0), OLD(1, 2), ...[1, 2, 3, 4, 5].map(NEW)]);
    expect(new Set(world.list().map(([name]) => name)).size).toBe(7);
    expect(new Set(world.wallet.accounts!.map(({ index }) => index)).size).toBe(7);
    await world.look();
    const reads = world.reads;
    await world.look();
    expect(world.reads - reads).toBeLessThan(20);
    await world.add();
    expect(world.wallet.publicKey).toBe(NEW(6));
  });

  it("come back behind the ones that the wallet has", async () => {
    for (let number = 1; number < 6; number++) await world.add();
    world.records = [NEW(6)];
    await world.look();
    expect(accountWith(world.wallet.accounts!, NEW(6))).toBeDefined();
  });

  it("come back in a wallet that also has the key of another one", async () => {
    const [own] = world.wallet.accounts!, [other] = rawWallet().accounts!;
    world.wallet = { ...world.wallet, accounts: [{ ...own!, newAccount: undefined }, { ...other!, index: 1 }] };
    world.records = [NEW(1)];
    await world.look();
    expect(accountWith(world.wallet.accounts!, NEW(1))).toBeDefined();
  });

  it("end somewhere, also for a node that says everybody has XIAN", async () => {
    world.balances = new Proxy({}, { has: () => true, get: () => "1" });
    await world.look();
    expect(world.wallet.accounts!.length).toBeLessThanOrEqual(25);
    expect(world.wallet.publicKey).toBe(NEW(0));
  });

  it("are not looked for when the phrase was just made", async () => {
    world.wallet = { ...world.wallet, phraseIsNew: true };
    await world.look();
    expect(world.wallet.publicKey).toBe(NEW(0));
    expect(world.reads).toBe(3);
  });

  it("have the same numbers on every kind of network", async () => {
    await world.use("two"); await world.add();
    expect(world.wallet.publicKey).toBe(OLD(1));
    await world.use("one");
    expect(world.wallet.publicKey).toBe(NEW(1));
    expect(accountWith(world.wallet.accounts!, NEW(1))).toBe(accountWith(world.wallet.accounts!, OLD(1)));
  });

  it("get their new address in a wallet that was made before", async () => {
    const stored = world.wallet.accounts!.map(({ newAccount: _, ...account }) => account);
    world.wallet = { ...world.wallet, accounts: [...stored, { ...stored[0]!, index: 1, name: "Key", publicKey: publicKeyFromPrivateKey(RAW) }] };
    await world.look();
    expect(world.list()).toEqual([["Account 1", NEW(0)], ["Key", undefined]]);
    expect(world.wallet.accounts!.map(({ newAccount }) => newAccount?.number)).toEqual([0, undefined]);
    await world.add();
    expect([world.wallet.publicKey, world.wallet.activeAccountIndex]).toEqual([NEW(1), 2]);
  });
});

describe("a key without a phrase", { timeout: 60_000 }, () => {
  beforeEach(() => { world.wallet = rawWallet(); world.phrase = false; });

  it("has no address where it is of no use, and gets a new account beside it", async () => {
    await world.look();
    expect([world.wallet.publicKey, world.wallet.encryptedPrivateKey, missingAddressText(world.wallet)]).toEqual(["", "", ACCOUNT_TEXT.none]);
    world.phrase = true;
    await world.add();
    expect([world.wallet.publicKey, world.wallet.activeAccountIndex]).toEqual([NEW(0), 1]);
    await world.use("two");
    expect(world.list()).toEqual([["Account 1", publicKeyFromPrivateKey(RAW)], ["Account 2", OLD(0)]]);
  });

  it("shows its address where it is listed or its keys are in the vault", async () => {
    world.listed = [publicKeyFromPrivateKey(RAW)];
    await world.look();
    expect(world.wallet.publicKey).toBe(publicKeyFromPrivateKey(RAW));

    const master = createAccountMaster("chain-one", undefined, 0, "02".repeat(32), 2, 2);
    world.listed = [];
    for (const kept of ["active", "retained"] as const) {
      const wallet = rawWallet();
      world.wallet = { ...wallet, accounts: [{ ...wallet.accounts![0]!, publicKey: master.sender }] };
      world.vault = { version: 1, active: [], pending: [], [kept]: [accountBackupFromMaster(master, "active")] };
      await world.look();
      expect(world.wallet.publicKey).toBe(master.sender);
    }
  });

  it("is in use at once where the wallet restored its keys", async () => {
    await world.look();
    const address = world.wallet.accounts![0]!.publicKey;
    expect(withShownAddress(withUsableAddress(world.wallet, "chain-one", address)).publicKey).toBe(address);
    expect(withUsableAddress(world.wallet, "elsewhere", address)).toBe(world.wallet);
  });
});

describe("what a wallet stored about chains", () => {
  it("is read again, without what makes no sense", async () => {
    world.listed = [OLD(0)];
    await world.look();
    const { knownChains, lastChains } = JSON.parse(JSON.stringify(world.wallet));
    expect([parseKnownChains(knownChains), parseLastChains(lastChains)]).toEqual([world.wallet.knownChains, world.wallet.lastChains]);
    expect(parseKnownChains({ a: null, b: { old: [] }, c: { strict: true, old: [1, "x"], shown: { 0: 5, 1: "y" } } }))
      .toEqual({ c: { strict: true, old: ["x"], shown: { 1: "y" }, searched: false } });
    expect(parseLastChains({ a: { rpcUrl: "u" }, b: { rpcUrl: "u", chainId: "c" } })).toEqual({ b: { rpcUrl: "u", chainId: "c" } });
    expect([parseKnownChains(undefined), parseLastChains("x")]).toEqual([{}, {}]);
  });
});
