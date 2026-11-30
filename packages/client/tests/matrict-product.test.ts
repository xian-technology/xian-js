import { describe, expect, it, vi } from "vitest";
import {
  PrivatePaymentSession,
  formatPrivateXianAmount,
  parsePrivateXianAmount,
  privateXianInvoiceFingerprint,
  readPrivateXianInvoice,
} from "../src/matrict-product.js";

const scope = {
  chain_id: "test-local",
  pool: "con_native_shielded_pool" as const,
  pool_id: "a".repeat(64),
};
// Public-only frames with empty proof fields exercise the wallet review parser.
function publicRecord(
  op: "deposit" | "pay" | "withdraw",
  amount = 0n,
  recipient = "0".repeat(64),
) {
  const output = 3584 + 4480 + 1605;
  const payBody = 5 + 48 + 400 + 64 + 2 * output + 66864;
  const attestations = 2 * (1952 + 3309);
  const bytes = Buffer.alloc(
    op === "deposit"
      ? 5 + 2 * output + 2 * 469
      : payBody + attestations + (op === "withdraw" ? 32 + 469 : 0),
  );
  bytes.write("XMP1");
  bytes[4] = { deposit: 1, pay: 2, withdraw: 3 }[op];
  if (op === "deposit") bytes.writeBigUInt64LE(amount, 5 + 2 * output);
  if (op === "withdraw") {
    Buffer.from(recipient, "hex").copy(bytes, payBody);
    bytes.writeBigUInt64LE(amount, payBody + 32);
  }
  return bytes.toString("base64");
}
function setup() {
  let backup: string | null = null;
  let unlocked = true;
  const order: string[] = [];
  const tx = {
    contract: scope.pool,
    function: "pay",
    kwargs: { record: publicRecord("pay") },
  };
  const session = new PrivatePaymentSession({
    scope,
    sender: "b".repeat(64),
    current: async () => {
      if (!unlocked) throw Error("locked");
    },
    read: async () => backup,
    save: async (prev, next) => {
      if (backup !== prev) throw Error("wallet changed");
      backup = next;
      order.push("save");
    },
    history: async () => ({
      height: "18",
      history: { height: 18, block_hash: "c".repeat(64), notes: [], spent: [] },
    }),
    execute: async (req) => {
      order.push(req.op);
      if (req.op === "create" || req.op === "restore")
        return { ok: true, backup: { ciphertext: "box1" } };
      if (req.op === "sync")
        return { ok: true, backup: { ciphertext: "synced" }, balance: "240" };
      if (req.op === "invoice")
        return {
          ok: true,
          backup: { ciphertext: "box2" },
          invoice: "new-invoice",
        };
      return { ok: true, backup: { ciphertext: "prepared" }, transaction: tx };
    },
    send: vi.fn(async () => {
      order.push("send");
      return { hash: "tx1", finalized: true };
    }),
  });
  return {
    session,
    order,
    lock: () => {
      unlocked = false;
    },
    backup: () => backup,
  };
}
describe("private wallet product session", () => {
  it("persists the new private wallet and invoice before exposing either", async () => {
    const { session, order, backup } = setup();
    await session.create("password");
    await expect(session.invoice("password")).resolves.toBe("new-invoice");
    expect(order).toEqual(["create", "save", "invoice", "save"]);
    expect(JSON.parse(backup()!)).toEqual({ ciphertext: "box2" });
    await expect(session.create("password")).rejects.toThrow(/already/);
  });
  it("requires authenticated fresh sync, saves change, and only sends after review", async () => {
    const { session, order } = setup();
    await session.create("password");
    const review = await session.prepare("password", {
      op: "transfer",
      amount: "13",
      recipient: "inv",
      chi: 100,
    });
    expect(review).toMatchObject({
      amount: "13",
      recipient: "inv",
      sender: "b".repeat(64),
      chi: 100,
    });
    expect(order).toEqual(["create", "save", "transfer", "save"]);
    await expect(session.approve(review.id)).resolves.toEqual({
      hash: "tx1",
      finalized: true,
    });
    await expect(session.approve(review.id)).rejects.toThrow(/review/i);
    expect(order.at(-1)).toBe("send");
  });
  it("refuses a transaction approved after the wallet locks", async () => {
    const { session, lock, order } = setup();
    await session.create("password");
    const review = await session.prepare("password", {
      op: "transfer",
      amount: "13",
      recipient: "inv",
      chi: 100,
    });
    lock();
    await expect(session.approve(review.id)).rejects.toThrow("locked");
    expect(order).not.toContain("send");
  });
  it("converts exact native decimal XIAN without float or truncation", () => {
    expect(parsePrivateXianAmount("12.00000001")).toBe("1200000001");
    for (const raw of ["0", "1e2", "1.000000001", "-2", "0xFF"])
      expect(() => parsePrivateXianAmount(raw)).toThrow();
  });
  it("shows exact XIAN for change, whole deposits, and aggregate balances", () => {
    for (const [atoms, xian] of [
      ["0", "0"], ["1", "0.00000001"], ["25000000", "0.25"],
      ["100000000", "1"], ["18446744073709551614", "184467440737.09551614"],
    ] as const) {
      expect(formatPrivateXianAmount(atoms)).toBe(xian);
    }
    for (const input of ["", "01", "-1", "1.2", "1e2"])
      expect(() => formatPrivateXianAmount(input)).toThrow();
  });
  it("reads a bounded single invoice from a CLI text file or the clipboard", () => {
    const text = "xmi1:" + Buffer.alloc(9648).toString("base64");
    for (const end of ["", "\n", "\r\n"]) expect(readPrivateXianInvoice(text + end)).toBe(text);
    for (const bad of [text.slice(0, -4), text + " ", text + "\n" + text,
      text.replace("A", "_"), JSON.stringify({ invoice: text }), text + "\n".repeat(32768)]) {
      expect(() => readPrivateXianInvoice(bad)).toThrow();
    }
  });
  it("compares the whole destination independently of the invoice file's line ending", () => {
    const text = "xmi1:" + Buffer.alloc(9648).toString("base64");
    const expected = "e5e483fe8df8666a0bf7a19f69275fc1e93b433432c7d9f796d6cfe8834d0692";
    expect(privateXianInvoiceFingerprint(text + "\r\n")).toBe(expected);
    expect(privateXianInvoiceFingerprint(text.replace("A", "B"))).not.toBe(expected);
    expect(() => privateXianInvoiceFingerprint(text.slice(5))).toThrow();
  });
});

import {
  PrivateWalletProduct,
  type PrivateWalletPlatform,
  type StoredPrivateProfile,
} from "../src/matrict-product.js";
describe("private product network profile and offline restoration", () => {
  const pin = {
    version: 1,
    trust: "validating-node",
    rpc_url: "http://127.0.0.1:26657/",
    chain_id: scope.chain_id,
    pool_id: scope.pool_id,
    first_block_hash: "c".repeat(64),
  };
  function app() {
    let saved: StoredPrivateProfile | null = null;
    const user = {
      network: "local",
      rpcUrl: pin.rpc_url,
      expectedChain: pin.chain_id,
      sender: "0".repeat(64),
      lease: "1",
    };
    const history = vi.fn<PrivateWalletPlatform["history"]>(async () => {
      throw Error("offline");
    });
    const instance = new PrivateWalletProduct({
      identity: async () => ({ ...user }),
      read: async () => saved,
      save: async (_, prev, next) => {
        expect(prev).toEqual(saved);
        saved = next;
      },
      history,
      execute: async (req) =>
        req.op === "restore" && req.password === "pw"
          ? { ok: true, backup: req.backup }
          : { ok: false, error: "bad password" },
      recover: async () => {
        throw Error("no pending transaction");
      },
      send: async () => {
        throw Error("never send");
      },
    });
    return { instance, history, user, saved: () => saved };
  }
  it("restores and re-exports an authenticated encrypted backup offline; requires live validation before receiving", async () => {
    const { instance, history } = app();
    const box = JSON.stringify({ ciphertext: "encrypted" });
    await expect(
      instance.run({
        action: "restoreOffline",
        file: box,
        profile: JSON.stringify(pin),
        password: "bad",
      }),
    ).rejects.toThrow("bad password");
    expect(await instance.run({ action: "status" })).toEqual({
      configured: false,
      exists: false,
    });
    await instance.run({
      action: "restoreOffline",
      file: box,
      profile: JSON.stringify(pin),
      password: "pw",
    });
    expect(await instance.run({ action: "export" })).toEqual({ backup: box });
    expect(history).not.toHaveBeenCalled();
    await expect(
      instance.run({ action: "invoice", password: "pw" }),
    ).rejects.toThrow("offline");
  });
  it("never accepts an RPC or pool profile read from the wrong network", async () => {
    const { instance, history } = app();
    await expect(
      instance.run({
        action: "configure",
        file: JSON.stringify({
          ...pin,
          rpc_url: "https://unexpected.invalid/",
        }),
      }),
    ).rejects.toThrow(/selected/);
    await expect(
      instance.run({
        action: "configure",
        file: JSON.stringify({ ...pin, first_block_hash: "bad" }),
      }),
    ).rejects.toThrow(/profile/);
    expect(history).not.toHaveBeenCalled();
  });
});

import { prepareTransaction } from "../src/transaction.js";
import { TxNotFoundError } from "../src/errors.js";
import {
  recoverPrivatePayment,
  type PrivateNodePin,
} from "../src/matrict-product.js";

it("resumes an interrupted deposit from the original signed bytes in a new wallet process", async () => {
  const sender = "b".repeat(64);
  const profile: PrivateNodePin = {
    version: 1,
    trust: "validating-node",
    rpc_url: "http://127.0.0.1:26657/",
    chain_id: scope.chain_id,
    pool_id: scope.pool_id,
    first_block_hash: "c".repeat(64),
  };
  let stored: StoredPrivateProfile = {
    network: "local",
    pin: profile,
    backup: JSON.stringify({ ciphertext: "box" }),
  };
  const call = {
    contract: scope.pool,
    function: "deposit",
    kwargs: { record: publicRecord("deposit", 13n) },
  };
  const signed = {
    metadata: { signature: "c".repeat(128) },
    payload: {
      chain_id: scope.chain_id,
      sender,
      ...call,
      nonce: 18,
      chi_supplied: 300,
    },
  };
  const prepared = prepareTransaction(signed);
  const submit = vi.fn(async () => ({
    submitted: true,
    accepted: true,
    finalized: false,
    mode: "checktx" as const,
    txHash: prepared.txHash,
    nonce: 18,
    chiSupplied: 300,
    response: {},
  }));
  const history = vi.fn(async () => ({
    height: "18",
    history: { height: 18, block_hash: "a".repeat(64), notes: [], spent: [] },
  }));
  const prove = vi.fn(async () => ({ ok: true, transaction: call }));
  let found = false;
  const platform: PrivateWalletPlatform = {
    identity: async () => ({
      network: "local",
      rpcUrl: profile.rpc_url,
      sender,
      lease: "1",
    }),
    read: async () => stored,
    save: async (_, previous, next) => {
      expect(previous).toEqual(stored);
      stored = next;
    },
    history,
    execute: prove,
    send: async (_call, _chi, _guard, saveSigned) => {
      await saveSigned(prepared);
      expect(stored.pending?.hash).toBe(prepared.txHash);
      throw Error("connection lost before reply");
    },
    recover: (pending, pin, payer, guard) =>
      recoverPrivatePayment(
        pending,
        pin,
        payer,
        guard,
        async () => {
          if (!found) throw new TxNotFoundError("not found");
          return { success: true, txHash: prepared.txHash, response: {} };
        },
        submit,
      ),
  };
  const first = new PrivateWalletProduct(platform);
  const intent = {
    op: "deposit" as const,
    amount: "13",
    recipient: "",
    chi: 300,
  };
  const review = await first.run({ action: "prepare", password: "pw", intent });
  await expect(
    first.run({ action: "approve", id: review.review!.id }),
  ).rejects.toThrow("connection lost");
  const resumed = new PrivateWalletProduct(platform);
  expect((await resumed.run({ action: "status" })).pendingHash).toBe(
    prepared.txHash,
  );
  await expect(
    resumed.run({ action: "prepare", password: "pw", intent }),
  ).rejects.toThrow(/previously approved/);
  expect((await resumed.run({ action: "resume" })).receipt?.finalized).toBe(
    false,
  );
  expect(submit).toHaveBeenCalledWith(signed);
  expect(stored.pending?.wire).toBe(prepared.rpcBase64);
  found = true;
  expect((await resumed.run({ action: "resume" })).receipt).toEqual({
    hash: prepared.txHash,
    finalized: true,
  });
  expect(stored.pending).toBeUndefined();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(prove).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledTimes(3);
});

it("reviews exact public currency allowances including a zero revocation separately from deposits", async () => {
  const send = vi.fn(async () => ({ hash: "approved", finalized: true }));
  const execute = vi.fn(async () => {
    throw Error("An allowance does not use wallet witnesses");
  });
  const session = new PrivatePaymentSession({
    sender: "b".repeat(64),
    scope,
    read: async () => "{}",
    save: async () => {},
    current: async () => {},
    history: async () => ({
      height: "1",
      history: { height: 1, block_hash: "a".repeat(64), notes: [], spent: [] },
    }),
    send,
    execute,
  });
  for (const [atoms, decimal] of [
    ["123000001", "1.23000001"],
    ["0", "0"],
  ]) {
    const review = await session.prepare("", {
      op: "allowance",
      amount: atoms!,
      recipient: "",
      chi: 300,
    });
    expect(review.recipient).toBe(scope.pool);
    expect(review.chi).toBe(300);
    await session.approve(review.id);
    expect(send).toHaveBeenLastCalledWith(
      {
        contract: "currency",
        function: "approve",
        kwargs: { to: scope.pool, amount: { __fixed__: decimal } },
      },
      300,
    );
  }
  expect(execute).not.toHaveBeenCalled();
  await expect(
    session.prepare("", {
      op: "allowance",
      amount: "1",
      recipient: "evil",
      chi: 1,
    }),
  ).rejects.toThrow(/destination/);
});
it("rejects a public withdrawal amount or destination different from the reviewed intent", async () => {
  const session = new PrivatePaymentSession({
    sender: "b".repeat(64),
    scope,
    read: async () => "{}",
    save: async () => {},
    current: async () => {},
    history: async () => ({
      height: "1",
      history: { height: 1, block_hash: "a".repeat(64), notes: [], spent: [] },
    }),
    send: async () => {
      throw Error("never");
    },
    execute: async () => ({
      ok: true,
      transaction: {
        contract: scope.pool,
        function: "withdraw",
        kwargs: { record: publicRecord("withdraw", 7n, "a".repeat(64)) },
      },
    }),
  });
  for (const [amount, recipient] of [
    ["8", "a".repeat(64)],
    ["7", "b".repeat(64)],
  ]) {
    await expect(
      session.prepare("pw", {
        op: "withdraw",
        amount: amount!,
        recipient: recipient!,
        chi: 1,
      }),
    ).rejects.toThrow(/reviewed/);
  }
});

it("invalidates an earlier review when another session prepares a deposit at the same checkpoint", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createMatRiCTProver, executeMatRiCTWallet } = await import(
    "../src/matrict/index.js"
  );
  const prover = await createMatRiCTProver(
    await readFile(new URL("../assets/xian_matrict_n50.wasm", import.meta.url)),
  );
  const password = "disposable test wallet";
  const created = await executeMatRiCTWallet({
    version: 1,
    op: "create",
    scope,
    password,
  });
  if (!created.ok) throw Error(created.error);
  let stored = JSON.stringify(created.backup);
  const send = vi.fn(async () => ({ hash: "test", finalized: true }));
  const host: import("../src/matrict-product.js").PrivatePaymentHost = {
    scope,
    sender: "e".repeat(64),
    current: async () => {},
    read: async () => stored,
    save: async (previous, next) => {
      if (previous !== stored) throw Error("stale write");
      stored = next;
    },
    history: async () => ({
      height: "1",
      history: { height: 1, block_hash: "1".repeat(64), notes: [], spent: [] },
    }),
    execute: (request) => executeMatRiCTWallet(request, { prover }),
    send,
  };
  const first = new PrivatePaymentSession(host),
    second = new PrivatePaymentSession(host);
  const intent = {
    op: "deposit" as const,
    amount: "23",
    recipient: "",
    chi: 100,
  };
  const a = await first.prepare(password, intent);
  const b = await second.prepare(password, intent);
  await expect(first.approve(a.id)).rejects.toThrow("changed after review");
  expect(send).not.toHaveBeenCalled();
  await second.approve(b.id);
  expect(send).toHaveBeenCalledTimes(1);
}, 60_000);
