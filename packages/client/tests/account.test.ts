import { createHash, createPrivateKey, createPublicKey, createHmac, pbkdf2Sync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  XianAccount, accountBackupFromMaster, createAccountMaster, exportAccountMaster, importAccountMaster,
  parseAccountMaster, phraseMasterSeed, readAccountCredential
} from "../src/account-master.js";
import { XianClient } from "../src/client.js";
import { AccountError } from "../src/errors.js";
import { HybridAccountSigner, OPENING_SCHEME, SCHEME, accountAddress, verifyAccountAuthorization } from "../src/hybrid.js";
import { isHybridSpend, decodeSubmittedTransaction, prepareTransaction } from "../src/transaction.js";

/** Written by xian-py: `python tests/unit/test_account.py`. Both SDKs keep the same file. */
const FIXTURE = new URL("./fixtures/account.json", import.meta.url);
const SOURCE = new URL("../../../../xian-py/tests/fixtures/account.json", import.meta.url);
const vector = JSON.parse(readFileSync(FIXTURE, "utf8"));
const PHRASE: string = vector.phrase;
const CHAIN = "strict-test";
const password = "a long test password";

/** RFC 5869 for one block, from HMAC alone. */
function hkdf(ikm: Uint8Array, salt: string, info: string): Buffer {
  const key = createHmac("sha512", Buffer.from(salt, "latin1")).update(ikm).digest();
  return createHmac("sha512", key).update(info).update("\x01").digest().subarray(0, 32);
}
/** The account of a phrase as the rules say it, computed without any code of the SDK. */
function byTheRules(phrase: string, index: number) {
  const bip39 = pbkdf2Sync(phrase, "mnemonic", 2048, 64, "sha512");
  const seed = hkdf(bip39, "XIAN-ACCOUNT-MASTER-MNEMONIC\0v1", `[${index}]`);
  const publicKey = (name: "ed25519" | "ml-dsa-65", role: string) => {
    const secret = hkdf(seed, "XIAN-ACCOUNT-MASTER\0v3", `[0,"${role}","${name}"]`);
    const header = { ed25519: "302e020100300506032b657004220420", "ml-dsa-65": "3034020100300b060960864801650304031204228020" }[name];
    const key = createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from(header, "hex"), secret]), format: "der", type: "pkcs8" }));
    return key.export({ format: "der", type: "spki" }).subarray(name === "ed25519" ? -32 : -1952);
  };
  const keys = (["active", "recovery"] as const).map((role) => ({ ed: publicKey("ed25519", role), pq: publicKey("ml-dsa-65", role) }));
  const address = createHash("sha3-256").update("XIAN_ACCOUNT_ADDRESS_V1\0");
  for (const { ed, pq } of keys) address.update(ed).update(pq);
  const [active, recovery] = keys.map(({ ed, pq }) => ({ ed25519: ed.toString("hex"), ml_dsa_65: pq.toString("hex") }));
  return { seed: seed.toString("hex"), address: address.digest("hex"), record: { version: 1, epoch: 0, active, recovery } };
}
const account = XianAccount.fromPhrase(PHRASE);
const transfer = (nonce = 0, sender = account.address) => ({
  chain_id: CHAIN, sender, contract: "currency", function: "transfer", nonce, chi_supplied: 500,
  kwargs: { amount: { __fixed__: "1.5" }, to: "ab".repeat(32) }
});
const POLICY = { version: 2, transition_chi: 4096 };
/** What a strict network answers about the account. */
function network(record: unknown = null, policy: unknown = POLICY) {
  const reads: string[] = [];
  return { reads, getState: async (_: string, variable: string) => { reads.push(variable); return variable === "policy" ? policy : record; } };
}

describe("an account from a recovery phrase", { timeout: 60_000 }, () => {
  it.each([0, 1, 2 ** 31 - 1])("follows from the phrase and the number %i alone", (index) => {
    const expected = byTheRules(PHRASE, index), made = XianAccount.fromPhrase(PHRASE, index);
    expect({ seed: made.masterSeed, address: made.address, record: made.record }).toEqual(expected);
    expect(made.getAddress()).toBe(expected.address);
    expect(vector.accounts.find((entry: { index: number }) => entry.index === index))
      .toEqual({ index, master_seed: expected.seed, record: expected.record, address: expected.address });
  });

  it("reads a phrase as people type it, and refuses a mistyped one", () => {
    expect(XianAccount.fromPhrase(`  ${PHRASE.toUpperCase().replaceAll(" ", " \n ")} `).address).toBe(account.address);
    for (const wrong of ["", "legal winner", PHRASE.replace("yellow", "year"), `${PHRASE} legal`])
      expect(() => XianAccount.fromPhrase(wrong)).toThrow(/recovery phrase/);
    for (const index of [-1, 1.5, 2 ** 31, NaN, "0" as never]) expect(() => XianAccount.fromPhrase(PHRASE, index)).toThrow(/number/);
    expect(() => phraseMasterSeed(new Uint8Array(32), 0)).toThrow(/64 bytes/);
    expect(new Set([account.address, XianAccount.generate().address, XianAccount.generate().address]).size).toBe(3);
  });

  it("has the same address and keys on every network, in a backup that names one", async () => {
    const here = account.master(CHAIN), there = account.master("another");
    expect(here).toMatchObject({ version: 3, policy_version: 2, chain_id: CHAIN, sender: account.address, record: account.record });
    expect({ ...there, chain_id: CHAIN }).toEqual(here);
    expect(createAccountMaster(CHAIN, undefined, 0, account.masterSeed, 2, 3)).toEqual(here);
    const file = await exportAccountMaster(here, password);
    expect(await importAccountMaster(file, password)).toEqual(here);
    const { policy_version: _, ...unmarked } = here;
    expect(accountBackupFromMaster(unmarked, "active").policy_version).toBe(2);
    const active = await readAccountCredential(file, password, "active");
    expect(active).toEqual(account.onChain(CHAIN).backup);
    expect(await readAccountCredential(file, password, "recovery")).toEqual(accountBackupFromMaster(here, "recovery"));
    for (const changed of [{ version: 2 }, { version: 1 }, { sender: "ab".repeat(32) }, { master_seed: "01".repeat(32) }])
      expect(() => parseAccountMaster({ ...here, ...changed })).toThrow();
  });

  it("keeps what older masters derive, and asks which rule a bare seed belongs to", () => {
    const seed = "01".repeat(32);
    const old = createAccountMaster("local-test", undefined, 0, seed, undefined, 2);
    expect(old.sender).toBe("c07bc54f6357ec4f87da53a52688b53d5931cae329d9ebd5f4d7015088df8f9d");
    expect(parseAccountMaster(old)).toEqual(old);
    expect(() => createAccountMaster("local-test", undefined, 0, seed)).toThrow(/version/);
    expect(() => createAccountMaster("local-test", undefined, 1, seed, undefined, 3)).toThrow(/epoch zero/);
    expect(createAccountMaster("local-test").version).toBe(3);
  });
});

describe("the first transaction", { timeout: 60_000 }, () => {
  it("carries the keys in the exact bytes of the protocol", () => {
    const signed = account.signTransaction({ payload: transfer() });
    const { record } = account, auth = signed.metadata.auth!;
    const raw = Buffer.concat([
      Buffer.from("5849414e02", "hex"), Buffer.from(auth.signature, "hex"),
      ...[record.active, record.recovery].flatMap((keys) => [Buffer.from(keys.ed25519, "hex"), Buffer.from(keys.ml_dsa_65, "hex")]),
      Buffer.from(`{"chain_id":"${CHAIN}","chi_supplied":500,"contract":"currency","function":"transfer",` +
        `"kwargs":{"amount":{"__fixed__":"1.5"},"to":"${"ab".repeat(32)}"},"nonce":0,"sender":"${account.address}"}`)
    ]);
    const wire = prepareTransaction(signed);
    expect(wire.rpcBase64).toBe(raw.toString("base64"));
    expect(wire.rpcHex).toBe(raw.toString("hex"));
    expect(wire.txHash).toBe(createHash("sha256").update(raw).digest("hex").toUpperCase());
    expect(decodeSubmittedTransaction(raw, "xian_vm_v2")).toEqual(signed);
    expect(verifyAccountAuthorization(record.active, 0, signed.payload, auth.signature, "opening")).toBe(true);
    // Keys can neither be added to nor taken from a signed transaction.
    expect(verifyAccountAuthorization(record.active, 0, signed.payload, auth.signature)).toBe(false);
  });

  it.each([["deposit", 1, 20281], ["pay", 2, 97241], ["withdraw", 3, 97742]] as const)(
    "carries a private %s as its binary record", (operation, tag, size) => {
    const record = Buffer.alloc(size);
    record.write("XMP1"); record[4] = tag;
    const payload = { ...transfer(), contract: "con_native_shielded_pool", function: operation, kwargs: { record: record.toString("base64") } };
    const signed = account.signTransaction({ payload });
    const raw = Buffer.from(prepareTransaction(signed).rpcBase64, "base64");
    expect(raw.subarray(0, 5).toString("hex")).toBe("5849414e02");
    expect(raw.subarray(5 + 3401 + 3968, 5 + 3401 + 3968 + size).equals(record)).toBe(true);
    expect(raw.subarray(5 + 3401 + 3968 + size).toString()).toContain('"kwargs":{"record":""}');
    expect(decodeSubmittedTransaction(raw, "xian_vm_v2")).toEqual(signed);
    raw[5 + 3401 + 3968 + 4] = tag === 1 ? 3 : 1;
    expect(() => decodeSubmittedTransaction(raw, "xian_vm_v2")).toThrow();
  });

  it.skipIf(!existsSync(SOURCE))("keeps the copy identical to the xian-py fixture", () => {
    expect(readFileSync(FIXTURE, "utf8")).toBe(readFileSync(SOURCE, "utf8"));
  });

  it("has the bytes of the vector that xian-py wrote", () => {
    const record = vector.accounts[0].record, pay = vector.openings.pay;
    const filled = Buffer.alloc(97241, 0x5a);
    filled.write("XMP1\x02");
    for (const { payload, signature, tx_hash, wire_bytes } of [
      vector.openings.transfer, { ...pay, payload: { ...pay.payload, kwargs: { record: filled.toString("base64") } } }
    ]) {
      const signed = { payload, metadata: { tx_format: "xian_account_v2" as const, auth: { scheme: OPENING_SCHEME, signature, record } } };
      const wire = prepareTransaction(signed), raw = Buffer.from(wire.rpcBase64, "base64");
      expect([wire.txHash, raw.length]).toEqual([tx_hash, wire_bytes]);
      expect(decodeSubmittedTransaction(raw, "xian_vm_v2")).toEqual(signed);
      expect(verifyAccountAuthorization(record.active, 0, payload, signature, "opening")).toBe(true);
      expect(verifyAccountAuthorization(record.active, 0, payload, signature)).toBe(false);
    }
  });

  it("is refused in any other shape", () => {
    const signed = account.signTransaction({ payload: transfer() });
    const raw = Buffer.from(prepareTransaction(signed).rpcBase64, "base64");
    const flip = (at: number) => { const bad = Buffer.from(raw); bad[at]! ^= 1; return bad; };
    // the frame's domain, its epoch, a key (the address no longer fits), a cut, extra bytes, no keys at all
    for (const bad of [flip(5), flip(5 + 27), flip(5 + 3401 + 40), raw.subarray(0, 5000), Buffer.concat([raw, Buffer.from(" ")]),
      Buffer.concat([raw.subarray(0, 5 + 3401), raw.subarray(5 + 3401 + 3968)])])
      expect(() => decodeSubmittedTransaction(bad, "xian_vm_v2")).toThrow();
    const auth = signed.metadata.auth!;
    for (const metadata of [
      { tx_format: "xian_account_v2", auth: { scheme: auth.scheme, signature: auth.signature } },
      { tx_format: "xian_account_v2", auth: { ...auth, scheme: SCHEME } },
      { tx_format: "xian_account_v2", auth: { ...auth, record: XianAccount.generate().record } },
      { tx_format: "xian_account_v2", auth: { ...auth, record: { ...account.record, epoch: 1 } } }
    ]) expect(() => prepareTransaction({ payload: signed.payload, metadata } as never)).toThrow();
    expect(isHybridSpend(signed)).toBe(true);
    expect(isHybridSpend({ ...signed, metadata: { tx_format: "xian_account_v1", auth } })).toBe(false);
  });
});

describe("choosing the form of a transaction", { timeout: 60_000 }, () => {
  const form = async (signer: { forNetwork(chain: string, network: object): Promise<HybridAccountSigner> }, net: object) =>
    (await signer.forNetwork(CHAIN, net)).signTransaction({ payload: transfer() }).metadata.auth!.scheme;

  it("carries the keys until the network has them, and asks no more afterwards", async () => {
    const mine = new XianAccount(account.masterSeed), empty = network(), known = network(account.record);
    expect(await form(mine, empty)).toBe(OPENING_SCHEME);
    expect(await form(mine, empty)).toBe(OPENING_SCHEME); // two sends before a block
    expect(await form(mine, known)).toBe(SCHEME);
    expect(await form(mine, known)).toBe(SCHEME);
    expect(known.reads).toEqual(["records"]);
    // What is known about one network says nothing about another one.
    expect((await mine.forNetwork("another", empty)).signTransaction({ payload: { ...transfer(), chain_id: "another" } }).metadata.auth!.scheme)
      .toBe(OPENING_SCHEME);
  });

  it("carries the keys if nobody asked the network: that is right in both cases", () => {
    expect(new XianAccount(account.masterSeed).signTransaction({ payload: transfer() }).metadata.auth!.scheme).toBe(OPENING_SCHEME);
  });

  it("does the same for the older native accounts, and never for enrolled or rotated ones", async () => {
    const old = accountBackupFromMaster(createAccountMaster(CHAIN, undefined, 0, "02".repeat(32), 2, 2), "active");
    const signer = new HybridAccountSigner(old);
    expect((await signer.forNetwork(CHAIN, network())).signTransaction({ payload: transfer(0, old.sender) }).metadata.auth!.scheme).toBe(OPENING_SCHEME);
    for (const master of [createAccountMaster(CHAIN, "cd".repeat(32), 0, undefined, 2), createAccountMaster(CHAIN, account.address, 1, undefined, 2)]) {
      const backup = accountBackupFromMaster(master, "active"), net = network();
      const tx = (await new HybridAccountSigner(backup).forNetwork(CHAIN, net)).signTransaction({ payload: transfer(0, master.sender) });
      expect(tx.metadata.auth!.scheme).toBe(SCHEME);
      expect(net.reads).toEqual([]);
    }
    // Under policy version 1 no transaction carries keys.
    const { policy_version: _, ...unmarked } = old;
    expect(new HybridAccountSigner(unmarked, 1).signTransaction({ payload: transfer(0, old.sender) }).metadata.auth!.scheme).toBe(SCHEME);
  });

  it("says that the phrase is not enough after the keys were replaced", async () => {
    const next = createAccountMaster(CHAIN, account.address, 1, undefined, 2);
    const failure = await account.forNetwork(CHAIN, network(next.record)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AccountError);
    expect(failure).toMatchObject({ code: "keys_replaced", message: expect.stringMatching(/recovery phrase.*backup file/) });
  });

  it.each([null, { version: 1, transition_chi: 4096, enrollment_open: true }])("signs nothing on a network without strict accounts", async (policy) => {
    await expect(new XianAccount(account.masterSeed).forNetwork(CHAIN, network(null, policy))).rejects.toMatchObject({ code: "not_here" });
  });

  it("does not take a failed question for an answer", async () => {
    const offline = { getState: async () => { throw new Error("offline"); } };
    await expect(new XianAccount(account.masterSeed).forNetwork(CHAIN, offline)).rejects.toThrow("offline");
    await expect(account.onChain(CHAIN).forNetwork("another", network())).rejects.toThrow(/chain/);
  });

  it("gives no contract proof before the first transaction, because no contract could check it", async () => {
    const mine = new XianAccount(account.masterSeed);
    const signer = await mine.forNetwork(CHAIN, network());
    const terms = { spender: "con_dex", tokenContract: "currency", value: "1", deadline: "2099-01-01 00:00:00", nonce: 0 };
    expect(() => signer.signPermit(terms)).toThrow(expect.objectContaining({ code: "first_transaction_needed" }));
    expect((await mine.forNetwork(CHAIN, network(account.record))).signPermit(terms)).toMatch(/^[0-9a-f]{6802}$/);
    expect(() => mine.signMessage()).toThrow(/message/);
  });
});

describe("sending with the client", { timeout: 60_000 }, () => {
  /** A node that keeps the keys of the first transaction once a block is made. */
  function node() {
    let record: unknown = null, next = 0;
    const sent: ReturnType<typeof decodeSubmittedTransaction>[] = [], simulated: unknown[] = [];
    let losing = false;
    const answer = (value: unknown) => Response.json({ result: { response: { code: 0, value: Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64") } } });
    const fetchFn = (async (url: string, options?: RequestInit) => {
      if (String(url).endsWith("/genesis")) return Response.json({ result: { genesis: { chain_id: CHAIN } } });
      if (String(url).endsWith("/status")) return Response.json({ result: { node_info: { network: CHAIN }, sync_info: { latest_block_height: "1" } } });
      const text = decodeURIComponent(String(url)) + String(options?.body ?? "");
      if (text.includes("get_next_nonce")) return answer(String(next));
      if (text.includes("_accounts.policy")) return answer(POLICY);
      if (text.includes("_accounts.records")) return record ? answer(record) : Response.json({ result: { response: { code: 0, value: "AA==" } } });
      if (text.includes("simulate_tx")) {
        simulated.push(JSON.parse(Buffer.from(/simulate_tx\/([0-9a-f]+)/.exec(text)![1]!, "hex").toString()));
        return answer({ status: 0, chi_used: 100, result: null });
      }
      const body = JSON.parse(options!.body as string), raw = Buffer.from(body.params.tx, "base64");
      sent.push(decodeSubmittedTransaction(raw, "xian_vm_v2"));
      if (losing) throw new Error("answer lost");
      return Response.json({ result: { code: 0, hash: createHash("sha256").update(raw).digest("hex").toUpperCase() } });
    }) as typeof fetch;
    return {
      client: () => new XianClient({ rpcUrl: "http://node", fetchFn, chainId: CHAIN }), sent, simulated,
      block() { record = account.record; next = sent.length; }, lose(on: boolean) { losing = on; }
    };
  }
  const send = (client: XianClient, signer: XianAccount) =>
    client.token().transfer({ signer, to: "ab".repeat(32), amount: "1.5", mode: "checktx" });
  const forms = (sent: unknown[]) => sent.map((tx) => (tx as { payload: { nonce: number }; metadata: { auth: { scheme: string } } }))
    .map((tx) => [tx.payload.nonce, tx.metadata.auth.scheme]);

  it("sends twice before a block and once after it, without any word about keys", async () => {
    const world = node(), client = world.client(), mine = XianAccount.fromPhrase(PHRASE);
    expect((await send(client, mine)).admission).toBe("accepted");
    expect((await send(client, mine)).admission).toBe("accepted");
    world.block();
    await send(client, mine);
    expect(forms(world.sent)).toEqual([[0, OPENING_SCHEME], [1, OPENING_SCHEME], [2, SCHEME]]);
    // The estimate asks for the same call each time: the keys are no part of the price.
    expect(new Set(world.simulated.map((call) => JSON.stringify({ ...(call as object), nonce: 0 }))).size).toBe(1);
  });

  it("does not send a second time by itself after a lost answer, and goes on after a restart", async () => {
    const world = node(), client = world.client(), mine = XianAccount.fromPhrase(PHRASE);
    world.lose(true);
    await expect(send(client, mine)).rejects.toThrow();
    await expect(send(client, mine)).rejects.toMatchObject({ name: "NonceReservationError" });
    expect(world.sent).toHaveLength(1);
    world.lose(false);
    world.block();
    await send(world.client(), XianAccount.fromPhrase(PHRASE));
    expect(forms(world.sent)).toEqual([[0, OPENING_SCHEME], [1, SCHEME]]);
  });
});
