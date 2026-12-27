import { ed25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";

import { publicKeyFromPrivateKey } from "./ed25519.js";
import { bytesToHex as hex, hexToBytes, utf8ToBytes as utf8 } from "./encoding.js";

/** Accounts of a phrase that are looked at, as in `xian-tech-py`. */
const ACCOUNTS = 20;
/** Reads at the same time: a node answers many of these at once, a phone does not wait for 80 in a row. */
const READS = 8;

/** An old address that the network lists, and the key that belongs to it. */
export interface OldAccount {
  address: string;
  privateKey: string;
  /** Its number in the phrase, from 0. */
  account: number;
  /** Whether wallets derive this key today, so that adding account `account` gives the same one. */
  current: boolean;
}

/**
 * The private key in the text that a wallet once exported: 64 hex characters, with
 * or without `0x`, or the 128 of a key followed by its address. Null for all else.
 */
export function oldPrivateKey(text: string): string | null {
  const digits = text.trim().toLowerCase().replace(/^0x/, "");
  if (!/^(?:[0-9a-f]{64}){1,2}$/.test(digits)) return null;
  const key = digits.slice(0, 64), address = digits.slice(64);
  return address === "" || address === hex(ed25519.getPublicKey(hexToBytes(key))) ? key : null;
}

function number(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function slip10(seed: Uint8Array, path: number[]): string {
  let digest = hmac(sha512, utf8("ed25519 seed"), seed);
  for (const index of path) {
    digest = hmac(sha512, digest.slice(32), concatBytes(new Uint8Array(1), digest.slice(0, 32), number(index + 0x80000000)));
  }
  return hex(digest.slice(0, 32));
}

/**
 * The private keys that released wallets derived for one account of a phrase, today's
 * first. `seed` is the 64-byte BIP39 seed without a passphrase.
 */
export function oldPhraseKeys(seed: Uint8Array, account: number): string[] {
  const first = [seed, utf8("xian-wallet-seed-v1")];
  return [
    // Browser and mobile wallet, since June 2026 and before.
    hex(sha256(concatBytes(seed, utf8("xian-wallet-seed-v2"), number(account)))),
    hex(sha256(concatBytes(...first, ...(account ? [number(account)] : [])))),
    // `HDWallet` of the Python SDK before October 2026, with the paths of its documentation.
    slip10(seed, [44, 0, 0, 0, account]),
    slip10(seed, [44, 734, 0, 0, account])
  ];
}

/** An account as the wallets store it. */
export interface StoredWalletAccount {
  index: number;
  name: string;
  publicKey: string;
  encryptedPrivateKey: string;
  /** The same account on strict networks: its number in the phrase. Null for a key without a phrase, absent until it was derived. */
  newAccount?: { number: number; address: string; encryptedSeed: string } | null;
}

/** An index and a name that no other account has, `wanted` if it is free. */
export function freePlace(accounts: StoredWalletAccount[], wanted?: number): { index: number; name: string } {
  const free = accounts.every(({ index }) => index !== wanted);
  let number = accounts.length + 1;
  while (accounts.some(({ name }) => name === `Account ${number}`)) number++;
  return {
    index: free && wanted !== undefined ? wanted : Math.max(-1, ...accounts.map(({ index }) => index)) + 1,
    name: `Account ${number}`
  };
}

/** Adds an account that a network lists to those of a wallet, unless it is there. */
export function withOldAccount(accounts: StoredWalletAccount[], found: OldAccount & { encryptedPrivateKey: string }): StoredWalletAccount[] {
  if (accounts.some(({ publicKey }) => publicKey === found.address)) return accounts;
  // Today's derivation keeps its number, so that "Add account" never makes the same one again.
  const place = freePlace(accounts, found.current ? found.account : undefined);
  return [...accounts, { ...place, publicKey: found.address, encryptedPrivateKey: found.encryptedPrivateKey }];
}

/** Whether the network lists this address of an old network for new keys. */
export async function isListedAccount(client: OldAccountClient, address: string): Promise<boolean> {
  return await client.getState("_accounts", "legacy", [address]) === true;
}
export interface OldAccountClient {
  getState(contract: string, variable: string, keys?: string[]): Promise<unknown>;
}

/** The listed addresses of a phrase, those that wallets derive today first. */
export async function listedAccounts(client: OldAccountClient, seed: Uint8Array): Promise<OldAccount[]> {
  const known: OldAccount[] = [];
  for (let account = 0; account < ACCOUNTS; account++) {
    oldPhraseKeys(seed, account).forEach((privateKey, scheme) =>
      known.push({ address: publicKeyFromPrivateKey(privateKey), privateKey, account, current: scheme === 0 }));
  }
  const listed: OldAccount[] = [];
  for (let start = 0; start < known.length; start += READS) {
    const some = known.slice(start, start + READS);
    const answers = await Promise.all(some.map(({ address }) => isListedAccount(client, address)));
    listed.push(...some.filter((_, index) => answers[index]));
  }
  return listed.sort((a, b) => Number(b.current) - Number(a.current));
}
