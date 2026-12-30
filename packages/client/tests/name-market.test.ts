import { describe, expect, it, vi } from "vitest";
import { nameAuction, nameAuctions, nameCalls, nameHistory, nameStatistics, offersToBuy } from "../src/index.js";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);
const AUCTIONS = "con_name_auctions";
const OFFERS = "con_name_offers";
const NOW = new Date("2027-06-01T00:00:00Z");

type Fields = Record<string, unknown>;
interface Entry { contract: string; event: string; indexed: Fields; data: Fields; at: string }

const registry = (event: string, indexed: Fields, data: Fields = {}, at = "2027-01-01T00:00:00+00:00"): Entry =>
  ({ contract: "con_nameservice", event, indexed, data, at });
const auction = (event: string, indexed: Fields, data: Fields = {}, at = "2027-05-01T00:00:00+00:00"): Entry =>
  ({ contract: AUCTIONS, event, indexed, data, at });
const offer = (event: string, indexed: Fields, data: Fields = {}, at = "2027-05-01T00:00:00+00:00"): Entry =>
  ({ contract: OFFERS, event, indexed, data, at });
const registered = (name: string, owner: string, price?: unknown, days?: unknown, at?: string) =>
  registry("NameRegistered", { name, owner }, price === undefined ? {} : { price, days }, at);
const transferred = (name: string, from: string, to: string) => registry("NameTransferred", { name, from, to });

function node(entries: Entry[], { auctions = {}, full }: { auctions?: Record<string, unknown>; full?: string } = {}) {
  const items = entries.map(({ contract, event, indexed, data, at }, index) =>
    ({ id: index + 1, contract, event, dataIndexed: indexed, data, createdAt: at, txHash: `tx${index + 1}` }));
  return {
    getEventPage: vi.fn(async (contract: string, event: string, filters: Record<string, string>) => ({
      items: items.filter((item) => item.contract === contract && item.event === event
        && Object.entries(filters).every(([key, value]) => item.dataIndexed[key] === value)),
      scannedId: items.length,
      full: contract === full
    })),
    call: vi.fn(async ({ kwargs }: { kwargs: { name: string } }) => auctions[kwargs.name] ?? null)
  } as unknown as Parameters<typeof nameAuctions>[0] & { call: ReturnType<typeof vi.fn> };
}

describe("nameStatistics", () => {
  it("says who holds which names and what everybody paid", async () => {
    const { names, accounts, income, complete } = await nameStatistics(node([
      registered("alice", ALICE, 10000, 0),
      registered("shop", ALICE, 500, 365),
      registered("bob", BOB, 500, 365),
      registry("NameRenewed", { name: "bob", owner: BOB }, { price: 500, days: 365 }, "2027-02-01T00:00:00+00:00"),
      transferred("shop", ALICE, CAROL)
    ]), NOW);
    expect(complete).toBe(true);
    expect(income).toBe(11500n);
    expect(accounts).toEqual([
      { account: ALICE, names: ["alice"], paid: 10500n },
      { account: BOB, names: ["bob"], paid: 1000n },
      { account: CAROL, names: ["shop"], paid: 0n }
    ]);
    expect(names.map(({ name, expires }) => [name, expires])).toEqual([
      ["alice", "forever"],
      ["bob", new Date("2028-12-31T00:00:00Z")],
      ["shop", new Date("2028-01-01T00:00:00Z")]
    ]);
  });

  it("leaves out names that ended, but not what was paid for them", async () => {
    const { names, accounts, income } = await nameStatistics(node([
      registered("old", ALICE, 500, 30),
      registered("again", ALICE, 500, 30),
      registered("again", BOB, 500, 365, "2027-04-01T00:00:00+00:00"),
      registered("kept", ALICE, 500, 30),
      registry("NameRenewed", { name: "kept", owner: ALICE }, { price: 10000, days: 0 }, "2027-01-02T00:00:00+00:00")
    ]), NOW);
    expect(names.map(({ name, holder, expires }) => [name, holder, expires])).toEqual([
      ["again", BOB, new Date("2028-03-31T00:00:00Z")], ["kept", ALICE, "forever"]
    ]);
    expect(accounts.map(({ account, paid }) => [account, paid])).toEqual([[ALICE, 11500n], [BOB, 500n]]);
    expect(income).toBe(12000n);
  });

  it("counts a renewal that came after a halt from its own time", async () => {
    const { names } = await nameStatistics(node([
      registered("late", ALICE, 500, 30),
      registry("NameRenewed", { name: "late", owner: ALICE }, { price: 500, days: 100 }, "2027-05-01T00:00:00+00:00")
    ]), NOW);
    expect(names[0]!.expires).toEqual(new Date("2027-08-09T00:00:00Z"));
  });

  it("keeps a name with its seller during an auction and counts the winning bid", async () => {
    const running = [registered("gold", ALICE, 500, 0), transferred("gold", ALICE, AUCTIONS)];
    const before = await nameStatistics(node(running), NOW);
    expect(before.accounts).toEqual([{ account: ALICE, names: ["gold"], paid: 500n }]);

    const after = await nameStatistics(node([
      ...running,
      transferred("gold", AUCTIONS, BOB),
      auction("NameSold", { name: "gold", seller: ALICE, buyer: BOB }, { price: 700 })
    ]), NOW);
    expect(after.accounts).toEqual([
      { account: BOB, names: ["gold"], paid: 700n }, { account: ALICE, names: [], paid: 500n }
    ]);
    expect(after.income).toBe(500n);
    expect(after.sales).toEqual([{ name: "gold", seller: ALICE, buyer: BOB, price: 700n, at: new Date("2027-05-01T00:00:00Z") }]);
  });

  it("counts an offer that the owner took as a sale", async () => {
    const { accounts, sales, income } = await nameStatistics(node([
      registered("gold", ALICE, 500, 0),
      transferred("gold", ALICE, OFFERS),
      transferred("gold", OFFERS, BOB),
      offer("NameSold", { name: "gold", seller: ALICE, buyer: BOB }, { price: 700 })
    ]), NOW);
    expect(accounts).toEqual([{ account: BOB, names: ["gold"], paid: 700n }, { account: ALICE, names: [], paid: 500n }]);
    expect(sales.map(({ name, price }) => [name, price])).toEqual([["gold", 700n]]);
    expect(income).toBe(500n);
  });

  it("lists every purchase in its order, so that a page can draw them over time", async () => {
    const { purchases } = await nameStatistics(node([
      registered("old", ALICE, 500, 30),
      registered("mine", BOB, 10000, 0, "2027-02-01T00:00:00+00:00"),
      registry("NameRenewed", { name: "old", owner: ALICE }, { price: 500, days: 365 }, "2027-03-01T00:00:00+00:00"),
      transferred("mine", BOB, ALICE),
      registered("bare", CAROL)
    ]), NOW);
    expect(purchases).toEqual([
      { name: "old", account: ALICE, price: 500n, days: 30, renewal: false, at: new Date("2027-01-01T00:00:00Z") },
      { name: "mine", account: BOB, price: 10000n, days: 0, renewal: false, at: new Date("2027-02-01T00:00:00Z") },
      { name: "old", account: ALICE, price: 500n, days: 365, renewal: true, at: new Date("2027-03-01T00:00:00Z") },
      { name: "bare", account: CAROL, price: null, days: null, renewal: false, at: new Date("2027-01-01T00:00:00Z") }
    ]);
  });

  it("does not guess payments of a registry that does not tell them", async () => {
    const { accounts, names, income } = await nameStatistics(node([registered("alice", ALICE)]), NOW);
    expect(income).toBeNull();
    expect(accounts).toEqual([{ account: ALICE, names: ["alice"], paid: null }]);
    expect(names[0]!.expires).toBeNull();
  });

  it.each(["con_nameservice", AUCTIONS, OFFERS])("says when %s has more events than it reads", async (full) => {
    expect((await nameStatistics(node([registered("alice", ALICE, 1, 0)], { full }), NOW)).complete).toBe(false);
  });

  it("puts those with more names first, then those who paid more, and the newest sale first", async () => {
    const sale = (name: string) => auction("NameSold", { name, seller: ALICE, buyer: BOB }, { price: 1 });
    const { accounts, sales } = await nameStatistics(node([
      registered("rich", ALICE, 900, 0), registered("one", BOB, 1, 0), registered("two", BOB, 1, 0),
      registered("mid", CAROL, 950, 0), sale("one"), sale("two")
    ]), NOW);
    expect(accounts.map(({ account }) => account)).toEqual([BOB, CAROL, ALICE]);
    expect(sales.map(({ name }) => name)).toEqual(["two", "one"]);
  });
});

describe("nameHistory", () => {
  it("tells what happened to one name, the newest first", async () => {
    const history = await nameHistory(node([
      registered("gold", ALICE, 500, 365),
      registered("other", BOB, 500, 365),
      transferred("gold", ALICE, AUCTIONS),
      auction("AuctionStarted", { name: "gold", seller: ALICE }, { price: 100, days: 3 }),
      auction("BidPlaced", { name: "gold", bidder: BOB }, { amount: 700 }),
      transferred("gold", AUCTIONS, BOB),
      auction("NameSold", { name: "gold", seller: ALICE, buyer: BOB }, { price: 700 }),
      transferred("gold", BOB, CAROL)
    ]), "gold");
    expect(history.map(({ kind, account, to, price }) => [kind, account, to, price])).toEqual([
      ["given", BOB, CAROL, null],
      ["sold", ALICE, BOB, 700n],
      ["bid", BOB, null, 700n],
      ["offered", ALICE, null, 100n],
      ["registered", ALICE, null, 500n]
    ]);
    expect(history.at(-1)).toMatchObject({ days: 365, at: new Date("2027-01-01T00:00:00Z"), txHash: "tx1" });
  });
});

it("tells a sale by offer once, and leaves out offers that nobody took", async () => {
  const history = await nameHistory(node([
    offer("OfferMade", { name: "gold", buyer: CAROL }, { amount: 5 }),
    transferred("gold", ALICE, OFFERS),
    transferred("gold", OFFERS, BOB),
    offer("NameSold", { name: "gold", seller: ALICE, buyer: BOB }, { price: 700 })
  ]), "gold");
  expect(history.map(({ kind, account, to, price }) => [kind, account, to, price])).toEqual([["sold", ALICE, BOB, 700n]]);
});

describe("offers to buy a name", () => {
  const made = (name: string, buyer: string, amount: number, at?: string) => offer("OfferMade", { name, buyer }, { amount }, at);
  const chain = (full?: string) => node([
    made("gold", BOB, 100), made("gold", CAROL, 200), made("shop", BOB, 5),
    made("gold", BOB, 150, "2027-05-02T00:00:00+00:00"),
    made("shop", CAROL, 9), offer("OfferWithdrawn", { name: "shop", buyer: CAROL }),
    made("mine", CAROL, 7), offer("NameSold", { name: "mine", seller: ALICE, buyer: CAROL }, { price: 7 })
  ], { full });

  it("lists the open ones with their latest amount, the newest first", async () => {
    const { offers, complete } = await offersToBuy(chain());
    expect(offers).toEqual([
      { name: "gold", buyer: BOB, amount: 150n, at: new Date("2027-05-02T00:00:00Z") },
      { name: "shop", buyer: BOB, amount: 5n, at: new Date("2027-05-01T00:00:00Z") },
      { name: "gold", buyer: CAROL, amount: 200n, at: new Date("2027-05-01T00:00:00Z") }
    ]);
    expect(complete).toBe(true);
    expect((await offersToBuy(chain(OFFERS))).complete).toBe(false);
  });

  it("asks only for one name", async () => {
    const { offers } = await offersToBuy(chain(), "gold");
    expect(offers.map(({ buyer }) => buyer)).toEqual([BOB, CAROL]);
  });

  it("builds the calls", () => {
    expect(nameCalls.approveOffer("150")).toEqual({ contract: "currency", function: "approve", kwargs: { amount: { __fixed__: "150" }, to: OFFERS } });
    expect(nameCalls.makeOffer("gold", "150")).toEqual({ contract: OFFERS, function: "make_offer", kwargs: { name: "gold", amount: 150n } });
    expect(nameCalls.withdrawOffer("gold")).toEqual({ contract: OFFERS, function: "withdraw", kwargs: { name: "gold" } });
    expect(nameCalls.allowSale("gold")).toEqual({ contract: "con_nameservice", function: "approve", kwargs: { name: "gold", to: OFFERS } });
    expect(nameCalls.acceptOffer("gold", BOB, "150")).toEqual({ contract: OFFERS, function: "accept", kwargs: { name: "gold", buyer: BOB, amount: 150n } });
  });
});

const OPEN = { seller: ALICE, price: 100, bidder: BOB, amount: 120, minimum_bid: 126, ends_at: "2027-06-02 10:00:00", ended: false };

describe("auctions", () => {
  it("reads one auction", async () => {
    expect(await nameAuction(node([], { auctions: { gold: OPEN } }), "gold")).toEqual({
      name: "gold", seller: ALICE, bidder: BOB, price: 120n, minimumBid: 126n, endsAt: new Date("2027-06-02T10:00:00Z"), ended: false
    });
    const fresh = { ...OPEN, bidder: null, amount: 0, minimum_bid: 100, ends_at: null };
    expect(await nameAuction(node([], { auctions: { gold: fresh } }), "gold")).toMatchObject({ bidder: null, price: 100n, endsAt: null });
    expect(await nameAuction(node([]), "gold")).toBeNull();
  });

  it("lists the open ones, those that end first before the others", async () => {
    const started = (name: string) => auction("AuctionStarted", { name, seller: ALICE }, { price: 100, days: 3 });
    const chain = node([
      started("done"), started("later"), started("soon"), started("again"),
      auction("NameSold", { name: "done", seller: ALICE, buyer: BOB }, { price: 1 }),
      auction("AuctionEnded", { name: "again", seller: ALICE }), started("again")
    ], { auctions: {
      later: { ...OPEN, ends_at: "2027-06-09 10:00:00" }, soon: OPEN, again: { ...OPEN, ends_at: null }
    } });
    const { auctions, complete } = await nameAuctions(chain);
    expect(auctions.map(({ name }) => name)).toEqual(["soon", "later", "again"]);
    expect(complete).toBe(true);
    expect(chain.call).toHaveBeenCalledTimes(3);
  });

  it("builds the calls", () => {
    expect(nameCalls.offer("gold")).toEqual({ contract: "con_nameservice", function: "approve", kwargs: { name: "gold", to: AUCTIONS } });
    expect(nameCalls.auction("gold", "100", 3)).toEqual({ contract: AUCTIONS, function: "start_auction", kwargs: { name: "gold", price: 100n, days: 3 } });
    expect(nameCalls.approveBid("126")).toEqual({ contract: "currency", function: "approve", kwargs: { amount: { __fixed__: "126" }, to: AUCTIONS } });
    expect(nameCalls.bid("gold", "126")).toEqual({ contract: AUCTIONS, function: "bid", kwargs: { name: "gold", amount: 126n } });
    expect(nameCalls.settle("gold")).toEqual({ contract: AUCTIONS, function: "settle", kwargs: { name: "gold" } });
    expect(nameCalls.cancel("gold")).toEqual({ contract: AUCTIONS, function: "cancel", kwargs: { name: "gold" } });
  });
});

it("builds the calls for the page of a name and to give it away", () => {
  expect(nameCalls.records("gold", { url: "https://a.b", description: "" }))
    .toEqual({ contract: "con_nameservice", function: "set_records", kwargs: { name: "gold", records: { url: "https://a.b", description: "" } } });
  expect(nameCalls.give("gold", BOB)).toEqual({ contract: "con_nameservice", function: "transfer", kwargs: { name: "gold", to: BOB } });
});
