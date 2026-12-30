import { matchingEvents, type EventHistoryClient } from "./event-history.js";
import { NAME_AUCTIONS, NAME_OFFERS, NAME_REGISTRY, type NameLookupClient } from "./names.js";
import { readTime } from "./owned-names.js";
import type { XianIndexedEvent } from "./types.js";

const READER = "0".repeat(64);
const DAY_MS = 86_400_000;
/** The events that start or end an auction. */
const AUCTION_CHANGES = ["AuctionStarted", "NameSold", "AuctionEnded"];
/** Contracts that get a name only to pass it on. */
const MARKETS: unknown[] = [NAME_AUCTIONS, NAME_OFFERS];

/** A name that somebody holds now. */
export interface HeldName {
  name: string;
  /** During an auction still the seller. */
  holder: string;
  since: Date | null;
  /** From the times of the purchases; null if the registry does not say what was bought. */
  expires: Date | "forever" | null;
}

export interface NameAccount {
  account: string;
  names: string[];
  /** Whole XIAN paid for registrations, renewals and names of others; null if unknown. */
  paid: bigint | null;
}

export interface NameSale {
  name: string;
  seller: string;
  buyer: string;
  price: bigint;
  at: Date | null;
}

/** A name bought or renewed from the registry. */
export interface NamePurchase {
  name: string;
  account: string;
  /** Whole XIAN, or null if the registry does not say it. */
  price: bigint | null;
  /** The days bought, 0 for a name without an end; null if unknown. */
  days: number | null;
  renewal: boolean;
  at: Date | null;
}

export interface NameStatistics {
  /** In alphabetical order. */
  names: HeldName[];
  /** Everybody who holds a name or paid for one, those with the most names first. */
  accounts: NameAccount[];
  /** Whole XIAN paid to the registry so far, or null if its events do not say it. */
  income: bigint | null;
  /** Everything bought from the registry, the oldest first, also names that ended since. */
  purchases: NamePurchase[];
  /** Names sold in auctions and for offers, the newest first. */
  sales: NameSale[];
  /** False if there are too many events to read them all. */
  complete: boolean;
}

/**
 * Who holds names and what was paid for them, worked out from the events of the
 * registry, of the auctions and of the offers. This takes a node with an index.
 */
export async function nameStatistics(client: EventHistoryClient, now = new Date()): Promise<NameStatistics> {
  const { events, complete } = await history(client, AUCTION_CHANGES, {});
  const names = new Map<string, HeldName>();
  const paid = new Map<string, bigint | null>();
  const purchases: NamePurchase[] = [];
  const sales: NameSale[] = [];
  let income: bigint | null = 0n;
  const pay = (account: string, price: bigint | null) => paid.set(account, sum(paid.get(account) ?? 0n, price));

  for (const event of events) {
    const { name, owner, to, buyer, seller } = texts(event);
    const price = whole(event.data?.price);
    const at = eventTime(event);
    const held = names.get(name!);
    switch (event.event) {
      case "NameRegistered":
        names.set(name!, { name: name!, holder: owner!, since: at, expires: extended(null, at, event) });
        break;
      case "NameRenewed":
        if (held) held.expires = extended(held.expires, at, event);
        break;
      case "NameTransferred":
        if (held && !MARKETS.includes(to)) held.holder = to!;
        break;
      case "NameSold":
        sales.push({ name: name!, seller: seller!, buyer: buyer!, price: price!, at });
        pay(buyer!, price);
        break;
    }
    if (owner) {
      purchases.push({ name: name!, account: owner, price, days: dayCount(event), renewal: event.event === "NameRenewed", at });
      income = sum(income, price);
      pay(owner, price);
    }
  }
  const current = [...names.values()]
    .filter(({ expires }) => !(expires instanceof Date) || expires > now)
    .sort((one, other) => (one.name < other.name ? -1 : 1));
  return { names: current, accounts: accountsOf(current, paid), income, purchases, sales: sales.reverse(), complete };
}

function accountsOf(names: HeldName[], paid: Map<string, bigint | null>): NameAccount[] {
  const accounts = new Map([...paid].map(([account, amount]) => [account, { account, names: [] as string[], paid: amount }]));
  for (const { name, holder } of names) {
    const entry = accounts.get(holder) ?? { account: holder, names: [], paid: 0n };
    entry.names.push(name);
    accounts.set(holder, entry);
  }
  return [...accounts.values()].sort((one, other) =>
    other.names.length - one.names.length || Number((other.paid ?? 0n) - (one.paid ?? 0n)));
}

/** Like the registry: a period follows the paid time that is left, or starts now. */
function extended(expires: HeldName["expires"], at: Date | null, { data }: XianIndexedEvent): HeldName["expires"] {
  const days = whole(data?.days);
  if (days === 0n) return "forever";
  if (days === null || at === null) return null;
  const start = expires instanceof Date && expires > at ? expires : at;
  return new Date(start.getTime() + Number(days) * DAY_MS);
}

/** One thing that happened to a name. */
export interface NameEvent {
  kind: "registered" | "renewed" | "given" | "offered" | "bid" | "sold" | "unsold";
  /** Who did it. For a sale the seller. */
  account: string;
  /** Who has the name since then, if that changed. */
  to: string | null;
  /** Whole XIAN paid or bid, or the lowest bid of an auction. */
  price: bigint | null;
  /** The days bought, 0 for a name without an end, or the days of an auction. */
  days: number | null;
  at: Date | null;
  txHash: string | null;
}

const KINDS: Record<string, NameEvent["kind"]> = {
  NameRegistered: "registered",
  NameRenewed: "renewed",
  NameTransferred: "given",
  AuctionStarted: "offered",
  BidPlaced: "bid",
  NameSold: "sold",
  AuctionEnded: "unsold"
};

/** What happened to a name, the newest first. This takes a node with an index. */
export async function nameHistory(client: EventHistoryClient, name: string): Promise<NameEvent[]> {
  const { events } = await history(client, [...AUCTION_CHANGES, "BidPlaced"], { name });
  return events
    // A sale moves the name twice and has events of its own for it.
    .filter((event) => !MARKETS.includes(texts(event).from) && !MARKETS.includes(texts(event).to))
    .map((event) => {
      const { owner, from, seller, bidder, to, buyer } = texts(event);
      return {
        kind: KINDS[event.event!]!,
        account: owner ?? from ?? seller ?? bidder ?? "",
        to: to ?? buyer ?? null,
        price: whole(event.data?.price ?? event.data?.amount),
        days: dayCount(event),
        at: eventTime(event),
        txHash: event.txHash
      };
    })
    .reverse();
}

export interface NameAuction {
  name: string;
  seller: string;
  bidder: string | null;
  /** The highest bid, or the lowest allowed one while there is none. */
  price: bigint;
  minimumBid: bigint;
  /** Null for a block or two after the start and after each bid. */
  endsAt: Date | null;
  /** True until somebody finishes it. */
  ended: boolean;
}

/** The open auction of a name, or null. */
export async function nameAuction(client: Pick<NameLookupClient, "call">, name: string): Promise<NameAuction | null> {
  const answer = await client.call({ sender: READER, contract: NAME_AUCTIONS, function: "get_auction", kwargs: { name } });
  if (answer === null) return null;
  const { seller, price, bidder, amount, minimum_bid, ends_at, ended } = answer as Record<string, unknown>;
  const highest = whole(bidder === null ? price : amount);
  const minimumBid = whole(minimum_bid);
  if (typeof seller !== "string" || highest === null || minimumBid === null) {
    throw new TypeError(`${NAME_AUCTIONS} has an auction this version cannot read.`);
  }
  return {
    name,
    seller,
    bidder: typeof bidder === "string" ? bidder : null,
    price: highest,
    minimumBid,
    endsAt: readTime(typeof ends_at === "string" ? ends_at : null, `${NAME_AUCTIONS}.get_auction`),
    ended: ended === true
  };
}

/** All open auctions, those that end first before the others. This takes a node with an index. */
export async function nameAuctions(
  client: EventHistoryClient & Pick<NameLookupClient, "call">
): Promise<{ auctions: NameAuction[]; complete: boolean }> {
  const { events, complete } = await eventsOf(client, NAME_AUCTIONS, AUCTION_CHANGES, {});
  const open = new Set<string>();
  for (const event of events) {
    const { name } = texts(event);
    if (event.event === "AuctionStarted") open.add(name!);
    else open.delete(name!);
  }
  const auctions: NameAuction[] = [];
  // One after the other: a node answers only a few such questions at a time.
  for (const name of open) {
    const auction = await nameAuction(client, name);
    if (auction) auctions.push(auction);
  }
  const end = ({ endsAt }: NameAuction) => endsAt?.getTime() ?? Infinity;
  return { auctions: auctions.sort((one, other) => (end(one) < end(other) ? -1 : 1)), complete };
}

/** What somebody would pay for the name of another account. */
export interface OfferToBuy {
  name: string;
  buyer: string;
  /** Whole XIAN, held by the contract until the owner takes them or the buyer takes them back. */
  amount: bigint;
  at: Date | null;
}

/** All open offers to buy a name, or those for one name, the newest first. This takes a node with an index. */
export async function offersToBuy(client: EventHistoryClient, name?: string): Promise<{ offers: OfferToBuy[]; complete: boolean }> {
  const { events, complete } = await eventsOf(client, NAME_OFFERS, ["OfferMade", "OfferWithdrawn", "NameSold"], name ? { name } : {});
  const open = new Map<string, OfferToBuy>();
  for (const event of events) {
    const { name: of, buyer } = texts(event);
    const key = `${of} ${buyer}`;
    open.delete(key); // A new offer replaces the one before and moves to the end.
    if (event.event === "OfferMade") open.set(key, { name: of!, buyer: buyer!, amount: whole(event.data?.amount)!, at: eventTime(event) });
  }
  return { offers: [...open.values()].reverse(), complete };
}

/** What happened to names, in that order. */
async function history(client: EventHistoryClient, auctionEvents: string[], filters: Record<string, string>) {
  const [registry, auctions, offers] = await Promise.all([
    eventsOf(client, NAME_REGISTRY, ["NameRegistered", "NameRenewed", "NameTransferred"], filters),
    eventsOf(client, NAME_AUCTIONS, auctionEvents, filters),
    eventsOf(client, NAME_OFFERS, ["NameSold"], filters)
  ]);
  return {
    events: inOrder([...registry.events, ...auctions.events, ...offers.events]),
    complete: registry.complete && auctions.complete && offers.complete
  };
}

async function eventsOf(client: EventHistoryClient, contract: string, names: string[], filters: Record<string, string>) {
  const found = await Promise.all(names.map((event) => matchingEvents(client, contract, event, filters)));
  return { events: inOrder(found.flatMap(({ events }) => events)), complete: found.every(({ complete }) => complete) };
}

const inOrder = (events: XianIndexedEvent[]) => events.sort((one, other) => (one.id ?? 0) - (other.id ?? 0));

/** The indexed texts of an event; which ones there are depends on the event. */
const texts = ({ dataIndexed }: XianIndexedEvent) => (dataIndexed ?? {}) as Record<string, string | undefined>;

const sum = (one: bigint | null, other: bigint | null) => (one === null || other === null ? null : one + other);

function whole(value: unknown): bigint | null {
  return typeof value === "bigint" || Number.isSafeInteger(value) ? BigInt(value as bigint | number) : null;
}

function dayCount({ data }: XianIndexedEvent): number | null {
  const days = whole(data?.days);
  return days === null ? null : Number(days);
}

function eventTime({ createdAt }: XianIndexedEvent): Date | null {
  const time = new Date(createdAt ?? "");
  return Number.isNaN(time.getTime()) ? null : time;
}
