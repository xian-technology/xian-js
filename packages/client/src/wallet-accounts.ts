/**
 * Which addresses the accounts of a wallet have on the network in use.
 *
 * An account has a number and a name, and up to two addresses: the Ed25519 one of all networks
 * so far, and the new one that a strict network needs. What a wallet learned about a network
 * stays, so that no later answer makes it show an address there that nobody could use.
 */
import { ACCOUNT_TEXT } from "./account-choice.js";
import { XianAccount, phraseMasterSeed } from "./account-master.js";
import { matches, type AccountVaultState } from "./account-vault.js";
import { publicKeyFromPrivateKey } from "./ed25519.js";
import { isNativeAccount, parseAccountPolicy } from "./hybrid.js";
import { fixedValueText } from "./numeric.js";
import { freePlace, isListedAccount, listedAccounts, oldPhraseKeys, withOldAccount, type OldAccount, type OldAccountClient, type StoredWalletAccount } from "./old-accounts.js";

/** What a wallet knows about one chain. */
export interface KnownChain {
  /** Never turns back: XIAN sent to an old address there can't be moved. */
  strict: boolean;
  /** Old addresses of this wallet that a strict chain accepts, or that were shown there. */
  old: string[];
  /** The address that was shown last for an account, by its index. */
  shown: Record<string, string>;
  /** Whether the accounts of the recovery phrase were looked for. */
  searched: boolean;
}

/** The part of a wallet that decides about addresses. */
export interface WalletAccounts {
  accounts?: StoredWalletAccount[];
  activeAccountIndex?: number;
  /** The address in use on the active network, or "" while there is none. */
  publicKey: string;
  /** The secret of that address: a private key, or the seed of a new account. */
  encryptedPrivateKey: string;
  activeNetworkId: string;
  networkPresets: Array<{ id: string; rpcUrl: string; chainId?: string; strictAccounts?: boolean }>;
  /** By chain ID. */
  knownChains?: Record<string, KnownChain>;
  /** The chain that a network without a fixed chain ID had last. */
  lastChains?: Record<string, { rpcUrl: string; chainId: string }>;
  /** The phrase was made by this wallet, so no network can know an account of it yet. */
  phraseIsNew?: boolean;
}

export interface ShownWalletAccount {
  index: number;
  name: string;
  /** Absent where this account has none. */
  publicKey?: string;
}

const activePreset = (wallet: Pick<WalletAccounts, "activeNetworkId" | "networkPresets">) =>
  wallet.networkPresets.find(({ id }) => id === wallet.activeNetworkId) ?? wallet.networkPresets[0];

/** The chain of the active network, as far as it is known. */
export function activeChain(wallet: Pick<WalletAccounts, "activeNetworkId" | "networkPresets" | "lastChains">): string | undefined {
  const preset = activePreset(wallet);
  const last = preset && wallet.lastChains?.[preset.id];
  return preset?.chainId ?? (last?.rpcUrl === preset?.rpcUrl ? last?.chainId : undefined);
}

const knownChain = (wallet: WalletAccounts): KnownChain | undefined => wallet.knownChains?.[activeChain(wallet) ?? ""];

interface Address { address: string; secret: string }

/** The addresses of an account on a chain, the one to show first. */
function addressesOn(chain: KnownChain | undefined, account: StoredWalletAccount): Address[] {
  const own = account.newAccount;
  const fresh = own ? [{ address: own.address, secret: own.encryptedSeed }] : [];
  // Before the first contact: the new address needs nobody's leave, an old one might be of no use.
  if (!chain) return fresh;
  const old = { address: account.publicKey, secret: account.encryptedPrivateKey };
  if (!chain.strict) return [old];
  const usable = [...(chain.old.includes(old.address) ? [old] : []), ...fresh];
  const shown = chain.shown[account.index];
  return usable.sort((a, b) => Number(b.address === shown) - Number(a.address === shown));
}

/** The accounts as the active network has them. One with two addresses there is listed twice. */
export function shownAccounts(wallet: WalletAccounts): ShownWalletAccount[] {
  const chain = knownChain(wallet);
  return (wallet.accounts ?? []).flatMap((account) => {
    const { index, name } = account, addresses = addressesOn(chain, account);
    if (addresses.length === 0) return [{ index, name }];
    return addresses
      .map(({ address }) => address)
      .sort((a, b) => Number(b === account.publicKey) - Number(a === account.publicKey))
      .map((publicKey, place) => ({ index, name: place === 0 ? name : `${name} (new)`, publicKey }));
  });
}

/** Why the account in use has no address on the active network, or null if it has one. */
export function missingAddressText(wallet: WalletAccounts): string | null {
  if (wallet.publicKey) return null;
  return knownChain(wallet) ? ACCOUNT_TEXT.none : ACCOUNT_TEXT.waiting;
}

/**
 * Why sites and signatures can't use the address yet, or null. The holder sees it earlier: until the
 * wallet has met the network, `publicKey` is the new address, and an old network would use another one.
 */
export const uncheckedAddressText = (wallet: WalletAccounts): string | null =>
  knownChain(wallet) ? missingAddressText(wallet) : ACCOUNT_TEXT.unmet;

function accountToUse({ accounts = [], activeAccountIndex = 0 }: WalletAccounts, index = activeAccountIndex): StoredWalletAccount {
  const account = accounts.find((entry) => entry.index === index) ?? accounts[0];
  if (!account) throw new Error("wallet state has no accounts");
  return account;
}

/**
 * Puts the address of the account in use on the active network in place. Call it after every
 * change of the network, the accounts or what is known. `choice`: another account, or one of its addresses.
 */
export function withShownAddress<W extends WalletAccounts>(wallet: W, choice: { index?: number; address?: string } = {}): W {
  const account = accountToUse(wallet, choice.index);
  const chain = knownChain(wallet), chainId = activeChain(wallet);
  const addresses = addressesOn(chain, account);
  const { address, secret } = addresses.find((entry) => entry.address === choice.address) ?? addresses[0] ?? { address: "", secret: "" };
  const next = { ...wallet, activeAccountIndex: account.index, publicKey: address, encryptedPrivateKey: secret };
  if (!address || !chain?.strict || !chainId) return next;
  return { ...next, knownChains: { ...wallet.knownChains, [chainId]: { ...chain, shown: { ...chain.shown, [account.index]: address } } } };
}

const isText = (value: unknown): value is string => typeof value === "string";
const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter(isText) : [];
const entries = (value: unknown): Array<[string, Record<string, unknown>]> =>
  Object.entries(value ?? {}).filter((entry): entry is [string, Record<string, unknown>] => typeof entry[1] === "object" && entry[1] !== null);

/** Reads what a wallet stored about chains. What makes no sense is left out, and learned again. */
export function parseKnownChains(value: unknown): Record<string, KnownChain> {
  return Object.fromEntries(entries(value).filter(([, chain]) => typeof chain.strict === "boolean").map(([chainId, chain]) => [chainId, {
    strict: chain.strict === true,
    old: texts(chain.old),
    shown: Object.fromEntries(Object.entries(chain.shown ?? {}).filter((entry): entry is [string, string] => isText(entry[1]))),
    searched: chain.searched === true
  }]));
}

export function parseLastChains(value: unknown): NonNullable<WalletAccounts["lastChains"]> {
  return Object.fromEntries(entries(value).flatMap(([id, { rpcUrl, chainId }]) => isText(rpcUrl) && isText(chainId) ? [[id, { rpcUrl, chainId }]] : []));
}

/** The account that has this address on some network. */
export const accountWith = (accounts: StoredWalletAccount[], address: string): StoredWalletAccount | undefined =>
  accounts.find(({ publicKey, newAccount }) => publicKey === address || newAccount?.address === address);

/** The account in use if a private key belongs to its address. New accounts have keys that no other wallet reads as one. */
export function privateKeyAccount({ accounts, activeAccountIndex, publicKey }: WalletAccounts): StoredWalletAccount | null {
  const account = accounts?.find(({ index }) => index === activeAccountIndex);
  return account && account.newAccount?.address !== publicKey ? account : null;
}

/** Takes note that this wallet can use an old address on a chain that it knows. */
export function withUsableAddress<W extends WalletAccounts>(wallet: W, chainId: string, address: string): W {
  const chain = wallet.knownChains?.[chainId];
  return !chain || chain.old.includes(address) ? wallet
    : { ...wallet, knownChains: { ...wallet.knownChains, [chainId]: { ...chain, old: [...chain.old, address] } } };
}

type Encrypt = (secret: string) => Promise<string>;
type NewAccount = NonNullable<StoredWalletAccount["newAccount"]>;

/** The account of strict networks that belongs to a number of a phrase. */
export async function newAccountOf(phraseSeed: Uint8Array, number: number, encrypt: Encrypt): Promise<NewAccount> {
  const { address, masterSeed } = new XianAccount(phraseMasterSeed(phraseSeed, number));
  return { number, address, encryptedSeed: await encrypt(masterSeed) };
}

/** Account `number` of a phrase, with its addresses for all networks. */
async function phraseAccount(phraseSeed: Uint8Array, number: number, encrypt: Encrypt, place: { index: number; name: string }): Promise<StoredWalletAccount> {
  const privateKey = oldPhraseKeys(phraseSeed, number)[0]!;
  return {
    ...place, publicKey: publicKeyFromPrivateKey(privateKey), encryptedPrivateKey: await encrypt(privateKey),
    newAccount: await newAccountOf(phraseSeed, number, encrypt)
  };
}

/** The number of the next account of the phrase. Keys from elsewhere have none. */
const nextNumber = (accounts: StoredWalletAccount[]): number =>
  Math.max(-1, ...accounts.map(({ index, newAccount }) => newAccount === undefined ? index : newAccount?.number ?? -1)) + 1;

/** Makes the next account of the phrase, the first one for a wallet without accounts. */
export function nextAccount(accounts: StoredWalletAccount[], phraseSeed: Uint8Array, encrypt: Encrypt): Promise<StoredWalletAccount> {
  const number = nextNumber(accounts);
  return phraseAccount(phraseSeed, number, encrypt, freePlace(accounts, number));
}

/** What one look at a network found out. */
export interface NetworkFacts {
  chainId: string;
  strict: boolean;
  /** A chain that is known to be strict was said not to be. Nothing of this answer counts. */
  contradiction: boolean;
  old: string[];
  listed: Array<OldAccount & { encryptedPrivateKey: string }>;
  /** Accounts of the phrase that somebody already used here. */
  used: StoredWalletAccount[];
  /** New accounts that older versions of the wallet did not store, by index. */
  derived: Record<string, NewAccount | null>;
  searched: boolean;
}

export interface NetworkQuestion {
  client: OldAccountClient;
  /** What the node says now, checked against the network's own entry by the caller. */
  chainId: string;
  wallet: WalletAccounts;
  /** The 64 bytes of the recovery phrase, or null for a wallet without one. It must throw if the phrase can't be read now. */
  phraseSeed(): Promise<Uint8Array | null>;
  encrypt: Encrypt;
  vault: AccountVaultState | null;
}

/** How many unused accounts of a phrase end the search for used ones. */
const AHEAD = 5;
/** The most accounts that one search brings back: a node could say that all of them have XIAN. */
const MOST = 20;

async function usedAccounts(client: OldAccountClient, seed: Uint8Array, first: number, encrypt: Encrypt): Promise<StoredWalletAccount[]> {
  const found: StoredWalletAccount[] = [];
  for (let start = first; found.length < MOST;) {
    const some = await Promise.all(Array.from({ length: AHEAD }, (_, place) =>
      phraseAccount(seed, start + place, encrypt, { index: start + place, name: "" })));
    const used = await Promise.all(some.map(async ({ newAccount }) =>
      await client.getState("_accounts", "records", [newAccount!.address]) !== null ||
      Number(fixedValueText(await client.getState("currency", "balances", [newAccount!.address])) ?? 0) > 0));
    const last = used.lastIndexOf(true);
    if (last < 0) return found;
    found.push(...some.slice(0, last + 1));
    start += last + 1;
  }
  return found;
}

async function deriveMissing(accounts: StoredWalletAccount[], seed: Uint8Array | null, encrypt: Encrypt): Promise<NetworkFacts["derived"]> {
  const derived: NetworkFacts["derived"] = {};
  for (const { index, publicKey, newAccount } of accounts) {
    if (newAccount !== undefined) continue;
    const ofPhrase = seed !== null && publicKeyFromPrivateKey(oldPhraseKeys(seed, index)[0]!) === publicKey;
    derived[index] = ofPhrase ? await newAccountOf(seed, index, encrypt) : null;
  }
  return derived;
}

const holdsNewAccount = (vault: AccountVaultState | null, chainId: string, address: string): boolean =>
  [...vault?.active ?? [], ...vault?.retained ?? [], ...vault?.pending.map(({ candidate }) => candidate) ?? []]
    .some((backup) => matches(backup, chainId, address) && isNativeAccount(backup));

/** The addresses out of `unsure` that a strict network lets this wallet use. */
async function usableAddresses({ client, chainId, vault }: NetworkQuestion, unsure: string[]): Promise<string[]> {
  const usable = await Promise.all(unsure.map(async (address) => holdsNewAccount(vault, chainId, address) ||
    (await Promise.all([isListedAccount(client, address), client.getState("_accounts", "records", [address]).then((record) => record !== null)])).includes(true)));
  return unsure.filter((_, place) => usable[place]);
}

const withDerived = (accounts: StoredWalletAccount[], derived: NetworkFacts["derived"]): StoredWalletAccount[] =>
  accounts.map((account) => account.newAccount === undefined && account.index in derived ? { ...account, newAccount: derived[account.index] } : account);

/** The new accounts that earlier versions of the wallet did not store, for `withNewAccounts`. It needs no network. */
export async function missingNewAccounts({ wallet: { accounts = [] }, phraseSeed, encrypt }: Pick<NetworkQuestion, "wallet" | "phraseSeed" | "encrypt">): Promise<NetworkFacts["derived"]> {
  return accounts.some(({ newAccount }) => newAccount === undefined) ? deriveMissing(accounts, await phraseSeed(), encrypt) : {};
}

export const withNewAccounts = <W extends WalletAccounts>(wallet: W, derived: NetworkFacts["derived"]): W =>
  withShownAddress({ ...wallet, accounts: withDerived(wallet.accounts ?? [], derived) });

/** Looks for accounts of the phrase that the wallet doesn't have. */
async function searchPhrase({ client, encrypt }: NetworkQuestion, seed: Uint8Array, accounts: StoredWalletAccount[]): Promise<Pick<NetworkFacts, "listed" | "used" | "searched">> {
  const listed: NetworkFacts["listed"] = [];
  for (const account of await listedAccounts(client, seed)) listed.push({ ...account, encryptedPrivateKey: await encrypt(account.privateKey) });
  return { listed, used: await usedAccounts(client, seed, nextNumber(accounts), encrypt), searched: true };
}

const expectsStrict = (wallet: WalletAccounts, chainId: string): boolean =>
  wallet.knownChains?.[chainId]?.strict === true || activePreset(wallet)?.strictAccounts === true;

/** Looks at the network. It throws if the node does not answer everything: then nothing was learned. */
export async function askNetwork(question: NetworkQuestion): Promise<NetworkFacts> {
  const { client, chainId, wallet } = question;
  const says = parseAccountPolicy(await client.getState("_accounts", "policy"))?.version === 2;
  const strict = says || expectsStrict(wallet, chainId);
  const facts: NetworkFacts = { chainId, strict, contradiction: strict && !says, old: [], listed: [], used: [], derived: {}, searched: false };
  return says ? { ...facts, ...await askStrictNetwork(question) } : facts;
}

async function askStrictNetwork(question: NetworkQuestion): Promise<Partial<NetworkFacts>> {
  const { chainId, wallet: { accounts = [], knownChains = {}, phraseIsNew }, phraseSeed, encrypt } = question;
  const known = knownChains[chainId];
  const missing = accounts.some(({ newAccount }) => newAccount === undefined);
  const search = !known?.searched && !phraseIsNew;
  const seed = missing || search ? await phraseSeed() : null;
  const derived = await deriveMissing(accounts, seed, encrypt);
  const old = await usableAddresses(question, accounts.map(({ publicKey }) => publicKey).filter((address) => !known?.old.includes(address)));
  return { derived, old, ...(search && seed ? await searchPhrase(question, seed, withDerived(accounts, derived)) : {}) };
}

function withUsedAccount(accounts: StoredWalletAccount[], found: StoredWalletAccount): StoredWalletAccount[] {
  const same = accounts.find(({ publicKey }) => publicKey === found.publicKey);
  if (same) return accounts.map((account) => account === same ? { ...account, newAccount: found.newAccount } : account);
  return [...accounts, { ...found, ...freePlace(accounts, found.index) }];
}

/** What is known about the chain after this look. `usable`: the old addresses that work there. */
function learnedChain(known: KnownChain | undefined, facts: NetworkFacts, accounts: StoredWalletAccount[], usable: string[]): KnownChain {
  const learned = { strict: facts.strict, old: usable, shown: known?.shown ?? {}, searched: known?.searched === true || facts.searched };
  if (known?.strict !== false || !facts.strict) return learned;
  // It became strict. The addresses that were in use before stay in sight, behind the new ones.
  const replaced = accounts.flatMap(({ index, publicKey, newAccount }) =>
    newAccount && !usable.includes(publicKey) ? [[index, newAccount.address]] : []);
  return { ...learned, old: [...new Set([...usable, ...accounts.map(({ publicKey }) => publicKey)])], shown: Object.fromEntries(replaced) };
}

/** The account to show at first sight of a strict chain: an old address that works there goes before an empty new one. */
function firstAccount(chain: KnownChain, accounts: StoredWalletAccount[], active: number | undefined, usable: string[]): StoredWalletAccount | undefined {
  const inOrder = [...accounts].sort((a, b) => Number(b.index === active) - Number(a.index === active));
  return inOrder.find(({ publicKey }) => usable.includes(publicKey)) ?? inOrder.find((account) => addressesOn(chain, account).length > 0);
}

function withLastChain(wallet: WalletAccounts, chainId: string): WalletAccounts["lastChains"] {
  const preset = activePreset(wallet);
  return preset ? { ...wallet.lastChains, [preset.id]: { rpcUrl: preset.rpcUrl, chainId } } : wallet.lastChains;
}

/** Takes over what a look at the network found out, into the wallet as it is by now. */
export function withNetworkFacts<W extends WalletAccounts>(wallet: W, facts: NetworkFacts): W {
  const { chainId } = facts, known = wallet.knownChains?.[chainId], lastChains = withLastChain(wallet, chainId);
  // The first answer about a chain must not contradict what the network's entry says.
  if (facts.contradiction && !known) return withShownAddress({ ...wallet, lastChains });
  const accounts = facts.used.reduce(withUsedAccount, facts.listed.reduce(withOldAccount, withDerived(wallet.accounts ?? [], facts.derived)));
  const usable = [...new Set([...known?.old ?? [], ...facts.old, ...facts.listed.map(({ address }) => address)])];
  const chain = learnedChain(known, facts, accounts, usable);
  const next = { ...wallet, accounts, lastChains, knownChains: { ...wallet.knownChains, [chainId]: chain } };
  if (known?.strict) return withShownAddress(next);
  return withShownAddress(next, { index: firstAccount(chain, accounts, wallet.activeAccountIndex, usable)?.index });
}
