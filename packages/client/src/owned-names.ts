import { matchingEvents, type EventHistoryClient } from "./event-history.js";
import { NAME_AUCTIONS, NAME_OFFERS, NAME_REGISTRY, accountName, askRegistry, avatarImage, nameRecords, nftPicture, resolveName, xianName, type NameLookupClient, type NftPicture } from "./names.js";
import { fixed, fixedValueText } from "./numeric.js";
import type { XianIndexedEvent } from "./types.js";

const RECENT = 200;
const MAX_PICTURES = 24;
/** The registry's limit for the value of a record. */
const MAX_RECORD_LENGTH = 256;

/** What an owner's questions need from a client; `XianClient` has it. */
export interface NameOwnerClient extends NameLookupClient, EventHistoryClient {
  getRecentEvents(options?: { limit?: number }): Promise<{ items: XianIndexedEvent[] }>;
  listTxsBySender(sender: string, options?: { limit?: number }): Promise<{ contract: string | null }[]>;
}

/** A name as its owner sees it. */
export interface OwnedName {
  name: string;
  /** Whether the account is shown with this name. */
  primary: boolean;
  /**
   * "forever" for a name without an end. Null for a block or two after a
   * registration or renewal, until its start time is known. Send nothing for
   * the name before: its fee would be too low.
   */
  expires: Date | "forever" | null;
  /** The `avatar` record, also when its picture does not show. */
  avatar: string | null;
  /** A `data:` or `https:` URL, see `nameAvatar`. */
  image: string | null;
}

/**
 * The names of an account in alphabetical order. Only a node with an index
 * finds all of them; without one, `complete` is false and the list has the
 * primary name and those of `remembered` that the account still owns.
 */
export async function ownedNames(
  client: NameOwnerClient,
  account: string,
  remembered: string[] = []
): Promise<{ names: OwnedName[]; complete: boolean }> {
  const primary = await accountName(client, account);
  const found = await indexedNames(client, account);
  const candidates = new Set([...(primary ? [primary] : []), ...remembered, ...found.names]);
  const names: OwnedName[] = [];
  // One after the other: a node answers only a few such questions at a time.
  for (const name of [...candidates].sort()) {
    if ((await resolveName(client, name)) === account) names.push(await ownedName(client, name, account, name === primary));
  }
  return { names, complete: found.complete };
}

async function ownedName(client: NameLookupClient, name: string, account: string, primary: boolean): Promise<OwnedName> {
  const expires = await nameExpiry(client, name);
  const { avatar } = await nameRecords(client, name);
  return {
    name,
    primary,
    expires,
    avatar: typeof avatar === "string" ? avatar : null,
    image: await avatarImage(client, avatar, account).catch(() => null)
  };
}

/** When a name ends, see `OwnedName.expires`. The name has to belong to somebody. */
export async function nameExpiry(client: NameLookupClient, name: string): Promise<OwnedName["expires"]> {
  const expires = readTime(await askRegistry(client, "expiry_of", { name }), `${NAME_REGISTRY}.expiry_of`);
  if (expires !== null) return expires;
  return (await client.getState(NAME_REGISTRY, "permanent", [name])) === true ? "forever" : null;
}

async function indexedNames(client: NameOwnerClient, account: string): Promise<{ names: string[]; complete: boolean }> {
  try {
    const registered = await eventFields(client, NAME_REGISTRY, "NameRegistered", { owner: account }, "name");
    const received = await eventFields(client, NAME_REGISTRY, "NameTransferred", { to: account }, "name");
    return { names: [...registered.values, ...received.values], complete: registered.complete && received.complete };
  } catch {
    return { names: [], complete: false };
  }
}

/** One indexed text of every matching event, the oldest event first. */
async function eventFields(
  client: NameOwnerClient,
  contract: string,
  event: string,
  filters: Record<string, string>,
  field: string
): Promise<{ values: string[]; complete: boolean }> {
  const { events, complete } = await matchingEvents(client, contract, event, filters);
  return { values: events.map(({ dataIndexed }) => dataIndexed?.[field]).filter((value) => typeof value === "string"), complete };
}

/** What a name is to an account; `contract`: names of contracts cannot be registered. */
export type NameStanding = "free" | "own" | "taken" | "contract" | "invalid";

export async function nameStanding(client: NameLookupClient, text: string, account: string): Promise<NameStanding> {
  const name = xianName(text);
  if (name === null) return "invalid";
  const owner = await resolveName(client, name);
  if (owner !== null) return owner === account ? "own" : "taken";
  return (await client.getContractMethods(name)).length > 0 ? "contract" : "free";
}

/** How long to buy a name for: one more period, or without an end. */
export type NameTerm = "period" | "forever";

/** What a registration or a renewal costs. */
export interface NameOffer {
  /** Whether new names can be registered; a renewal is always possible. */
  open: boolean;
  /** In XIAN, for a period. */
  price: string;
  days: number;
  /** In XIAN, or null where the registry sells names for a period only. */
  foreverPrice: string | null;
  /** How much XIAN the registry may already take from the account. */
  approved: string;
}

/** The registry's terms, or null on a network without a registry that sells names. */
export async function nameOffer(client: NameLookupClient, account: string): Promise<NameOffer | null> {
  const [open, price, days, forever, approved] = await Promise.all([
    client.getState(NAME_REGISTRY, "enabled"),
    client.getState(NAME_REGISTRY, "mint_price"),
    client.getState(NAME_REGISTRY, "registration_period"),
    client.getState(NAME_REGISTRY, "forever_price"),
    client.getState("currency", "approvals", [account, NAME_REGISTRY])
  ]);
  if (price == null) return null;
  if (![price, days, forever ?? 0].every(isCount)) throw new TypeError(`${NAME_REGISTRY} has terms this version cannot read.`);
  return {
    open: open === true,
    price: String(price),
    days: Number(days),
    foreverPrice: forever == null ? null : String(forever),
    approved: fixedValueText(approved) ?? String(approved ?? 0)
  };
}

/** What a name costs for the chosen time, in XIAN. */
export function namePrice(offer: NameOffer, term: NameTerm): string {
  if (term === "period") return offer.price;
  if (offer.foreverPrice === null) throw new TypeError("This network sells no names forever.");
  return offer.foreverPrice;
}

/**
 * The NFT of the account that `text` names, as `collection/token`, or null if
 * the account does not own it. Only pictures stored on the chain count: wallets
 * do not load a picture from the web for somebody else.
 */
export async function ownedPicture(client: NameLookupClient, account: string, text: string): Promise<NftPicture | null> {
  const avatar = `xsc005:${text.trim().replace(/^xsc005:/, "")}`;
  if (avatar.length > MAX_RECORD_LENGTH) return null;
  const picture = await nftPicture(client, avatar, account).catch(() => null);
  return picture?.image.startsWith("data:") ? picture : null;
}

/**
 * NFTs of the account that can be the picture of a name, the newest first and
 * at most 24. Finding them takes a node with an index, and there is no list of
 * all collections, so some may be missing: `ownedPicture` looks at one of them.
 */
export async function ownedPictures(client: NameOwnerClient, account: string): Promise<NftPicture[]> {
  const pictures: NftPicture[] = [];
  for (const contract of await likelyCollections(client, account)) {
    const received = await eventFields(client, contract, "Transfer", { to: account }, "token_id").catch(() => null);
    for (const tokenId of new Set(received?.values.reverse())) {
      const picture = await ownedPicture(client, account, `${contract}/${tokenId}`);
      if (picture) pictures.push(picture);
      if (pictures.length === MAX_PICTURES) return pictures;
    }
  }
  return pictures;
}

/** Collections that were busy lately or that the account used itself. */
async function likelyCollections(client: NameOwnerClient, account: string): Promise<string[]> {
  const recent = await client.getRecentEvents({ limit: RECENT }).then(({ items }) => items, () => []);
  const sent = await client.listTxsBySender(account, { limit: RECENT }).catch(() => []);
  const collections: string[] = [];
  for (const contract of new Set([...sent, ...recent].map((entry) => entry.contract))) {
    const methods = contract ? await client.getContractMethods(contract).catch(() => []) : [];
    if (contract && methods.some(({ name }) => name === "token_metadata")) collections.push(contract);
  }
  return collections;
}

export interface NameCall {
  contract: string;
  function: string;
  kwargs: Record<string, unknown>;
}

/** The transactions of an owner. A registration and a renewal need `approve` for the price before. */
export const nameCalls = {
  approve: (price: string): NameCall => approval(price, NAME_REGISTRY),
  register: (name: string, term: NameTerm = "period"): NameCall => registryCall("mint_name", { name, ...choice(term) }),
  /** With "forever", the name of a period becomes one without an end. */
  renew: (name: string, term: NameTerm = "period"): NameCall => registryCall("renew_name", { name, ...choice(term) }),
  choose: (name: string): NameCall => registryCall("set_primary_name", { name }),
  /** `avatar` is that of an `NftPicture`; null removes the picture. */
  picture: (name: string, avatar: string | null): NameCall => nameCalls.records(name, { avatar: avatar ?? "" }),
  /** Changes the given records, such as `url` and `description`; an empty text removes one. */
  records: (name: string, records: Record<string, string>): NameCall => registryCall("set_records", { name, records }),
  /** Gives the name away. Its records and its place as a primary name end. */
  give: (name: string, to: string): NameCall => registryCall("transfer", { name, to }),
  /** Lets the auctions take the name; `auction` comes next. */
  offer: (name: string): NameCall => registryCall("approve", { name, to: NAME_AUCTIONS }),
  auction: (name: string, price: string, days: number): NameCall => auctionCall("start_auction", { name, price: BigInt(price), days }),
  /** Lets the auctions take the amount; `bid` comes next. */
  approveBid: (amount: string): NameCall => approval(amount, NAME_AUCTIONS),
  bid: (name: string, amount: string): NameCall => auctionCall("bid", { name, amount: BigInt(amount) }),
  /** Hands over the name and the money after the end; anybody can do it. */
  settle: (name: string): NameCall => auctionCall("settle", { name }),
  /** Stops an auction without bids. */
  cancel: (name: string): NameCall => auctionCall("cancel", { name }),
  /** Lets the offers take the amount; `makeOffer` comes next. */
  approveOffer: (amount: string): NameCall => approval(amount, NAME_OFFERS),
  /** Offers to buy the name of somebody else, in place of an earlier offer. */
  makeOffer: (name: string, amount: string): NameCall => offerCall("make_offer", { name, amount: BigInt(amount) }),
  withdrawOffer: (name: string): NameCall => offerCall("withdraw", { name }),
  /** Lets the offers take the name; `acceptOffer` comes next. */
  allowSale: (name: string): NameCall => registryCall("approve", { name, to: NAME_OFFERS }),
  acceptOffer: (name: string, buyer: string, amount: string): NameCall => offerCall("accept", { name, buyer, amount: BigInt(amount) })
};

/** Says nothing about a period, since older registries do not know the choice. */
function choice(term: NameTerm): Record<string, unknown> {
  return term === "forever" ? { forever: true } : {};
}

function approval(amount: string, to: string): NameCall {
  return { contract: "currency", function: "approve", kwargs: { amount: fixed(amount), to } };
}

function auctionCall(method: string, kwargs: Record<string, unknown>): NameCall {
  return { contract: NAME_AUCTIONS, function: method, kwargs };
}

function offerCall(method: string, kwargs: Record<string, unknown>): NameCall {
  return { contract: NAME_OFFERS, function: method, kwargs };
}

function registryCall(method: string, kwargs: Record<string, unknown>): NameCall {
  return { contract: NAME_REGISTRY, function: method, kwargs };
}

/** The contract language writes times as `2027-12-23 17:25:23.274418`, in UTC. */
export function readTime(text: string | null, source: string): Date | null {
  if (text === null) return null;
  const time = new Date(`${text.slice(0, 19).replace(" ", "T")}Z`);
  if (Number.isNaN(time.getTime())) throw new TypeError(`${source} did not return a time.`);
  return time;
}

function isCount(value: unknown): value is number | bigint {
  return typeof value === "bigint" || Number.isSafeInteger(value);
}
