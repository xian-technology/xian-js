import { SimulationError } from "./errors.js";
import { pixelGridImage } from "./pixelgrid.js";

/** The XSC-006 name registry of a network. */
export const NAME_REGISTRY = "con_nameservice";

/** The contract that holds a name and the highest bid during an auction. */
export const NAME_AUCTIONS = "con_name_auctions";

/** The contract that holds the money of offers to buy a name. */
export const NAME_OFFERS = "con_name_offers";

const READER = "0".repeat(64);
const MAX_PARTS = 10;
const DETAIL_TIMEOUT_MS = 3_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** What the lookups need from a client; `XianClient` has it. */
export interface NameLookupClient {
  call(request: {
    sender: string;
    contract: string;
    function: string;
    kwargs: Record<string, unknown>;
  }): Promise<unknown>;
  getContractMethods(contract: string): Promise<{ name: string }[]>;
  getState(contract: string, variable: string, keys?: string[]): Promise<unknown>;
}

/** The stored spelling of a text that can be a name, or null. */
export function xianName(text: string): string | null {
  const name = text.trim();
  // Checked before lowercasing: other alphabets have letters that become ASCII ones.
  return /^[A-Za-z0-9]{3,32}$/.test(name) ? name.toLowerCase() : null;
}

/**
 * The account a name stands for, or null if it stands for none. A question the
 * node could not answer throws, so that it is never mistaken for a free name.
 */
export async function resolveName(client: NameLookupClient, text: string): Promise<string | null> {
  const name = xianName(text);
  return name === null ? null : askRegistry(client, "resolve", { name });
}

/** The name an account chose to be shown as, or null. */
export async function accountName(client: NameLookupClient, account: string): Promise<string | null> {
  return askRegistry(client, "primary_name", { address: account });
}

/**
 * The picture of a name that stands for `account`: a `data:` URL for one stored
 * on the chain, an `https:` URL for one on the web, or null. An NFT counts only
 * while the account owns it. Loading a web picture shows its server who looks.
 */
export async function nameAvatar(client: NameLookupClient, name: string, account: string): Promise<string | null> {
  try {
    return await avatarImage(client, (await nameRecords(client, name)).avatar, account);
  } catch {
    return null;
  }
}

/** The public records of a name. */
export async function nameRecords(client: NameLookupClient, name: string): Promise<Record<string, unknown>> {
  return asRecord(await read(client, NAME_REGISTRY, "get_records", { name }));
}

/** The picture an `avatar` record stands for while its name belongs to `account`. */
export async function avatarImage(client: NameLookupClient, avatar: unknown, account: string): Promise<string | null> {
  if (typeof avatar !== "string") return null;
  return parseNft(avatar) ? (await nftPicture(client, avatar, account))?.image ?? null : webAddress(avatar);
}

function parseNft(avatar: string): { contract: string; tokenId: string } | null {
  const [, contract, tokenId] = /^xsc005:([a-z0-9_]+)\/(.+)$/s.exec(avatar) ?? [];
  return contract && tokenId ? { contract, tokenId } : null;
}

/** An NFT as the picture of a name. */
export interface NftPicture {
  /** What the `avatar` record of the name says. */
  avatar: string;
  title: string;
  image: string;
}

/** The NFT an `avatar` record names, or null while `account` does not own it or it cannot be drawn. */
export async function nftPicture(client: NameLookupClient, avatar: string, account: string): Promise<NftPicture | null> {
  const nft = parseNft(avatar);
  if (!nft) return null;
  const { contract, tokenId } = nft;
  const token = asRecord(await read(client, contract, "token_metadata", { token_id: tokenId }));
  const image = token.owner === account ? await tokenImage(client, contract, tokenId, token) : null;
  return image === null ? null : { avatar, title: String(token.name || tokenId), image };
}

/** An account as people know it. */
export interface NamedAccount {
  account: string;
  name: string | null;
  /** A `data:` or `https:` URL, see `nameAvatar`. */
  image: string | null;
}

/**
 * Finds an account by its name or its address, or returns null for a name that
 * stands for none. Only the account behind a name is essential: other details
 * the node does not deliver in time are left out.
 */
export async function lookupAccount(client: NameLookupClient, text: string): Promise<NamedAccount | null> {
  const typedName = xianName(text);
  const account = typedName === null ? text : await resolveName(client, typedName);
  if (account === null) return null;
  const name = typedName ?? (await detail(accountName(client, account)));
  return { account, name, image: name === null ? null : await detail(nameAvatar(client, name, account)) };
}

async function detail(answer: Promise<string | null>): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DETAIL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([answer, timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function tokenImage(
  client: NameLookupClient,
  contract: string,
  tokenId: string,
  token: Record<string, unknown>
): Promise<string | null> {
  const content = await tokenContent(client, contract, tokenId, token);
  const type = String(token.mime_type);
  if (type === "application/x.xian.pixelgrid") return pixelGridImage(token, content);
  if (!/^image\/[a-z0-9.+-]+$/.test(type)) return null;
  if (!content) return webAddress(token.uri);
  if (token.encoding === "base64") return BASE64.test(content) ? `data:${type};base64,${content}` : null;
  return token.encoding === "utf8" && type === "image/svg+xml" ? `data:${type},${encodeURIComponent(content)}` : null;
}

async function tokenContent(
  client: NameLookupClient,
  contract: string,
  tokenId: string,
  token: Record<string, unknown>
): Promise<string> {
  const count = Number(token.chunk_count);
  if (count === 1) return String(token.content);
  if (!token.content_locked || !(count <= MAX_PARTS)) throw new TypeError("The file of this token is incomplete.");
  const parts = await Promise.all(
    Array.from({ length: count }, (_, index) => client.getState(contract, "content_chunks", [tokenId, String(index)]))
  );
  if (!parts.every((part) => typeof part === "string" && part)) throw new TypeError("A part of the file is missing.");
  return parts.join("");
}

/** Asks the registry for a text. Without a registry on the network there is none. */
export async function askRegistry(client: NameLookupClient, method: string, kwargs: Record<string, unknown>): Promise<string | null> {
  let answer: unknown;
  try {
    answer = await read(client, NAME_REGISTRY, method, kwargs);
  } catch (error) {
    if (error instanceof SimulationError && (await client.getContractMethods(NAME_REGISTRY)).length === 0) return null;
    throw error;
  }
  if (answer == null) return null;
  if (typeof answer !== "string") throw new TypeError(`${NAME_REGISTRY}.${method} did not return text.`);
  return answer;
}

function read(client: NameLookupClient, contract: string, method: string, kwargs: Record<string, unknown>): Promise<unknown> {
  return client.call({ sender: READER, contract, function: method, kwargs });
}

function webAddress(value: unknown): string | null {
  return typeof value === "string" && /^https:\/\/\S+$/.test(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
