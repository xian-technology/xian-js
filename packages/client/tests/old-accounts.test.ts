import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { listedAccounts, oldPhraseKeys, oldPrivateKey, withOldAccount } from "../src/old-accounts.js";
import { publicKeyFromPrivateKey } from "../src/ed25519.js";
import { hexToBytes } from "../src/encoding.js";

// A BIP39 test phrase, "legal winner thank year … thank yellow". The keys come from
// `old_wallets` of xian-tech-py, which a person's phrase must agree with.
const seed = hexToBytes("878386efb78845b3355bd15ea4d39ef97d179cb712b77d5c12b6be415fffeffe5f377ba02bf3f8544ab800b955e51fbff09828f682052a20faa6addbbddfb096");
const FIRST = [
  "d78a31d93d4d5c5253181f36a2c066a0bf5f1f7538a6ef201118eb95d7232158",
  "bc8ffc0945cc3242aaee6cd318e8710bf91fa874beb839f1198e2937abc48a6d",
  "3169d245c8909dbae3177ab00fc3ed076c94e969bc865e8bc0c838a51eb06b92",
  "032ca8005198bf0994b9e05aa64347a18c686cdf65af219238823bcd8643d694"
];
const all = Array.from({ length: 20 }, (_, account) => oldPhraseKeys(seed, account)).flat();

describe("keys of released wallets", () => {
  it("derives the same 80 keys from a phrase as xian-tech-py", () => {
    expect(all.slice(0, 4)).toEqual(FIRST);
    expect(all[7]).toBe("67d32bf7148fde3d953b8847084d4fb1fd8870a5cd742865a94f8a974d1dce21");
    expect(createHash("sha256").update(all.join("\n")).digest("hex")).toBe("58738e424933c568aa84e8df3d8010c50f8acc2942cb5d8a886133d9eec55e7e");
  });

  it("reads every form in which a private key was exported, and nothing else", () => {
    const key = FIRST[0], address = publicKeyFromPrivateKey(key);
    for (const text of [key, `0x${key}`, `0X${key.toUpperCase()}`, ` ${key}\n`, key + address, `0x${key}${address}`.toUpperCase()])
      expect(oldPrivateKey(text)).toBe(key);
    for (const text of ["", key.slice(1), `${key}0`, key + key, `${key} ${address}`, `g${key.slice(1)}`, `${key}${address}${key}`])
      expect(oldPrivateKey(text)).toBeNull();
  });

  it("finds every listed address of a phrase, today's derivation first", async () => {
    const listed = new Set([1, 4, 79].map((index) => publicKeyFromPrivateKey(all[index])));
    const asked: string[] = [];
    let open = 0, most = 0;
    const client = { getState: async (contract: string, variable: string, keys: string[] = []) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve));
      open--;
      asked.push(`${contract}.${variable}`);
      return listed.has(keys[0]) ? true : null;
    } };
    expect(await listedAccounts(client, seed)).toEqual([4, 1, 79].map((index) => ({
      address: publicKeyFromPrivateKey(all[index]), privateKey: all[index], account: Math.floor(index / 4), current: index === 4
    })));
    expect(asked).toEqual(Array(80).fill("_accounts.legacy"));
    expect(most).toBe(8);
  });

  it("adds a found account once, under its number today or a new one, with a free name", () => {
    const wallet = (index: number, name: string, publicKey: string) => ({ index, name, publicKey, encryptedPrivateKey: publicKey });
    const found = (address: string, account: number, current: boolean) => ({ address, account, current, privateKey: "", encryptedPrivateKey: address });
    const first = [wallet(0, "Account 1", "a")];
    expect(withOldAccount(first, found("a", 0, false))).toBe(first);
    expect(withOldAccount(first, found("b", 7, true)).at(-1)).toEqual(wallet(7, "Account 2", "b"));
    expect(withOldAccount(first, found("b", 7, false)).at(-1)).toEqual(wallet(1, "Account 2", "b"));
    const taken = [...first, wallet(4, "Account 3", "c")];
    expect(withOldAccount(taken, found("b", 4, true)).at(-1)).toEqual(wallet(5, "Account 4", "b"));
  });

  it("does not take an unanswered question for an address that is not listed", async () => {
    await expect(listedAccounts({ getState: async () => { throw new Error("node is down"); } }, seed)).rejects.toThrow("node is down");
  });
});
