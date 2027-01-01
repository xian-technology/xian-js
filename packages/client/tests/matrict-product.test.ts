import { describe, expect, it, vi } from "vitest";
import {
  PRIVATE_PAYMENT_CHI,
  PrivatePaymentSession,
  estimatePrivatePaymentChi,
  type PrivatePaymentHost,
  formatPrivateXianAmount,
  parsePrivateXianAmount,
  privateXianInvoiceFingerprint,
  readPrivateXianInvoice,
  readPublicXian,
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
function setup(overrides: Partial<PrivatePaymentHost> = {}) {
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
    feeCap: async () => 200_000,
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
    ...overrides,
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
it("rejects an excessive budget before making a spend record and checks the cap again before signing", async () => {
  const feeCap = vi.fn(async () => 101);
  const send = vi.fn();
  const { session, order } = setup({ feeCap, send });
  await session.create("test");
  const intent = { op: "transfer", amount: "1", recipient: "recipient", chi: 102 } as const;
  await expect(session.prepare("test", intent)).rejects.toThrow(/101 chi/);
  expect(order).not.toContain("transfer");
  feeCap.mockRejectedValueOnce(Error("Fee policy unavailable"));
  await expect(session.prepare("test", { ...intent, chi: 101 })).rejects.toThrow("Fee policy unavailable");
  expect(order).not.toContain("transfer");
  const reviewed = await session.prepare("test", { ...intent, chi: 101 });
  feeCap.mockResolvedValue(100);
  await expect(session.approve(reviewed.id)).rejects.toThrow(/100 chi/);
  expect(send).not.toHaveBeenCalled();
  await expect(session.approve(reviewed.id)).rejects.toThrow(/review/i);
  feeCap.mockResolvedValue(350000);
  const higher = await session.prepare("test", { ...intent, chi: 350000 });
  await session.approve(higher.id);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ function: "pay" }), 350000);
});

describe("private wallet product session", () => {
  it("tells how much of the balance one payment can use", async () => {
    const { session } = setup({
      execute: async (req) => req.op === "create"
        ? { ok: true, backup: { ciphertext: "box1" } }
        : { ok: true, backup: { ciphertext: "synced" }, balance: "240", spendable: "0" },
    });
    await session.create("test");
    expect(await session.balance("test")).toEqual({ height: "18", balance: "240", spendable: "0" });
  });
  it("prepares a single note for spending with an empty deposit to oneself", async () => {
    const { session } = setup({
      execute: async (req) => req.op === "create"
        ? { ok: true, backup: { ciphertext: "box1" } }
        : { ok: true, backup: { ciphertext: "next" }, transaction: { contract: scope.pool, function: "deposit", kwargs: { record: publicRecord("deposit") } } },
    });
    await session.create("test");
    expect(await session.prepare("test", { op: "deposit", amount: "0", recipient: "", chi: 5600 })).toMatchObject({ op: "deposit", amount: "0" });
    for (const op of ["transfer", "withdraw"] as const)
      await expect(session.prepare("test", { op, amount: "0", recipient: "a".repeat(64), chi: 1 })).rejects.toThrow(/amount/);
    await expect(session.prepare("test", { op: "deposit", amount: "0", recipient: "inv", chi: 1 })).rejects.toThrow(/amount/);
  });
  it("does not show a review that was cancelled while the rate was read", async () => {
    const { session } = setup({ chiRate: async () => { session.cancel(); return 500; } });
    await session.create("test");
    await expect(session.prepare("test", { op: "transfer", amount: "1", recipient: "inv", chi: 100 })).rejects.toThrow(/cancelled/);
  });
  it.each([
    [async () => 500, 500],
    [async () => { throw Error("node busy"); }, null],
    [undefined, null],
  ])("shows what the fee costs where the node tells the rate (%#)", async (chiRate, expected) => {
    const { session } = setup(chiRate ? { chiRate } : {});
    await session.create("test");
    const review = await session.prepare("test", { op: "transfer", amount: "1", recipient: "inv", chi: 100 });
    expect(review.chiRate).toBe(expected);
  });
  describe("public XIAN for the fee", () => {
    const xian = (n: number) => String(BigInt(n) * 100_000_000n);
    const priced = (balance: string, fields: Partial<PrivatePaymentHost> = {}) =>
      setup({ chiRate: async () => 500, funds: async () => ({ balance, allowance: "0" }), ...fields });
    it("keeps a large committed rate exact and the private review JSON-safe", async () => {
      const rate = 10n ** 60n;
      const { session } = priced(xian(1), { chiRate: async () => rate });
      await session.create("test");
      const review = await session.prepare("test", { op: "allowance", amount: "0", recipient: "", chi: 300 });
      expect(JSON.parse(JSON.stringify(review)).chiRate).toBe(String(rate));
    });
    it("says what is missing before it builds a payment", async () => {
      const { session, order } = priced(xian(87));
      await session.create("test");
      await expect(session.prepare("test", { op: "transfer", amount: "1", recipient: "inv", chi: 44_000 }))
        .rejects.toThrow("Your public account has 87 XIAN. The network fee can be up to 88 XIAN.");
      expect(order).not.toContain("transfer");
      const enough = priced(xian(88));
      await enough.session.create("test");
      await expect(enough.session.prepare("test", { op: "transfer", amount: "1", recipient: "inv", chi: 44_000 })).resolves.toBeTruthy();
    });
    it("checks an allowance against the whole deposit, so nobody pays for half of it", async () => {
      const { session } = priced(xian(41));
      await session.create("test");
      const intent = { op: "allowance", amount: xian(30), recipient: "", chi: 300 } as const;
      await expect(session.prepare("test", intent))
        .rejects.toThrow("Your public account has 41 XIAN. You need 30 XIAN, plus up to 11.8 XIAN for network fees.");
      await expect(session.prepare("test", { ...intent, amount: xian(29) })).resolves.toBeTruthy();
      await expect(session.prepare("test", { ...intent, amount: "0" })).resolves.toBeTruthy();
    });
    it("checks a deposit against its own fee only", async () => {
      const intent = { op: "deposit", amount: "12", recipient: "", chi: 5_600 } as const;
      const enough = priced("1120000012", {
        execute: async (req) => req.op === "create"
          ? { ok: true, backup: { ciphertext: "box1" } }
          : { ok: true, backup: { ciphertext: "next" }, transaction: { contract: scope.pool, function: "deposit", kwargs: { record: publicRecord("deposit", 12n) } } },
      });
      await enough.session.create("test");
      await expect(enough.session.prepare("test", intent)).resolves.toBeTruthy();
      const short = priced("1120000011");
      await short.session.create("test");
      await expect(short.session.prepare("test", intent)).rejects.toThrow("You need 0.00000012 XIAN, plus up to 11.2 XIAN");
    });
    it("leaves the decision to the node when the balance or the rate is unknown", async () => {
      for (const fields of [{ chiRate: async () => null }, { funds: async () => { throw Error("busy"); } }]) {
        const { session } = priced("0", fields);
        await session.create("test");
        await expect(session.prepare("test", { op: "transfer", amount: "1", recipient: "inv", chi: 44_000 })).resolves.toBeTruthy();
      }
    });
    it.each([
      [{ __fixed__: "1.5" }, "150000000"],
      [null, "0"],
      [0, "0"],
      [3, "300000000"],
      ["0.00000002", "2"],
      // Rewards and swaps leave balances with up to 30 decimals; the pool only moves 8.
      [{ __fixed__: "12.123456789012345678901234567891" }, "1212345678"],
      [{ __fixed__: "0.000000009" }, "0"],
      // An unlimited allowance is above what one private note can hold.
      ["1000000000000", "100000000000000000000"],
    ])("reads %j from the currency contract", async (value, atoms) => {
      const keys: unknown[] = [];
      const read = async (...key: unknown[]) => { keys.push(key); return value; };
      expect(await readPublicXian(read, "payer")).toEqual({ balance: atoms, allowance: atoms });
      expect(keys).toEqual([
        ["currency", "balances", ["payer"]],
        ["currency", "approvals", ["payer", "con_native_shielded_pool"]],
      ]);
    });
  });
  it("persists the new private wallet and invoice before exposing either", async () => {
    const history = vi.fn(), checkpoint = vi.fn(async () => "18");
    const { session, order, backup } = setup({ history, checkpoint });
    await session.create("password");
    await expect(session.invoice("password")).resolves.toBe("new-invoice");
    expect(order).toEqual(["create", "save", "invoice", "save"]);
    expect(checkpoint).not.toHaveBeenCalled();
    await session.prepare("password", {op:"allowance", amount:"100", chi:100});
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(history).not.toHaveBeenCalled();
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
  it("asks for a point when an amount has a comma", () => {
    expect(parsePrivateXianAmount(" 1.5 ")).toBe("150000000");
    for (const raw of ["1,5", "0,125", "1,000", "1,000.5", ","])
      expect(() => parsePrivateXianAmount(raw)).toThrow("Use a point for decimals, like 1.5, and no commas.");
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
  it("distinguishes an oversized invoice file from an invalid frame within the file limit", () => {
    expect(() => readPrivateXianInvoice("x".repeat(32769))).toThrow("at most 32 KiB");
    expect(() => readPrivateXianInvoice("x".repeat(32768))).toThrow("one complete");
    expect(() => readPrivateXianInvoice(null as unknown as string)).toThrow("at most 32 KiB");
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
  describePrivatePayment,
  engineError,
  type PrivatePaymentOperation,
  parsePrivateNodePin,
  PrivateWalletProduct,
  type PrivateWalletPlatform,
  type StoredPrivateProfile,
} from "../src/matrict-product.js";
it.each([
  ["private balance does not cover this amount", "Not enough private XIAN for this amount."],
  ["a second private note is required", "Your private XIAN is in one piece, and a payment needs two. Prepare it for spending first."],
  ["no two private notes cover this amount", "Your balance covers this amount, but one payment cannot. Send a smaller amount."],
  ["use a backup password of at least 12 characters", "Use a password of at least 12 characters."],
  ["invalid encrypted wallet", "This is not a backup of a private wallet."],
  ["finalized note history changed", "The private payment history changed. Refresh your balance before trying again."],
  ["arbitrary node or engine output", "Private payment failed"],
  [undefined, "Private payment failed"],
])("explains the engine's %j", (error, text) => {
  expect(engineError(error, "Private payment failed").message).toBe(text);
});
it("words an empty deposit and a revoked allowance differently from moving XIAN", () => {
  const title = (op: PrivatePaymentOperation, amount: string) => describePrivatePayment({ op, amount }).title;
  expect(title("deposit", "5")).toBe("Step 2 of 2: add XIAN");
  expect(title("deposit", "0")).toBe("Prepare for spending");
  expect(title("allowance", "5")).toBe("Step 1 of 2: give permission");
  expect(title("allowance", "0")).toBe("Remove the permission");
  expect(describePrivatePayment({ op: "transfer", amount: "5" }).note).toContain("stay private");
  expect(describePrivatePayment({ op: "withdraw", amount: "5" }).note).toContain("are public");
});
it.each(["", '{"version":1', "[]", '{"version":1}'])("says that %j is not a node profile", (raw) => {
  expect(() => parsePrivateNodePin(raw)).toThrow("This is not a validating node profile");
});
describe("private product network profile and offline restoration", () => {
  const pin = {
    version: 1,
    trust: "validating-node",
    rpc_url: "http://127.0.0.1:26657/",
    chain_id: scope.chain_id,
    pool_id: scope.pool_id,
    first_block_hash: "c".repeat(64),
  };
  function app(overrides: Partial<PrivateWalletPlatform> = {}) {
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
      feeCap: async () => 200_000,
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
      ...overrides,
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
    ).rejects.toThrow("Private backup failed authentication");
    expect(await instance.run({ action: "status" })).toEqual({
      node: pin.rpc_url,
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
  it("estimates only against the pinned profile and discards a quote if another transaction becomes pending", async () => {
    const estimateChi = vi.fn<NonNullable<PrivateWalletPlatform["estimateChi"]>>();
    const { instance, history, saved, user } = app({ estimateChi });
    await instance.run({
      action: "restoreOffline", password: "pw",
      profile: JSON.stringify(pin), file: JSON.stringify({ciphertext: "test"}),
    });
    history.mockResolvedValue({
      height: "18", history: {height: 18, block_hash: "c".repeat(64), notes: [], spent: []},
    });
    const prepare = {
      action: "prepare", password: "pw",
      intent: {op: "allowance", amount: "0", recipient: "", chi: "estimate"},
    } as const;
    estimateChi.mockResolvedValueOnce(14);
    expect((await instance.run(prepare)).review?.chi).toBe(14);
    expect(estimateChi).toHaveBeenLastCalledWith(user.sender, {
      contract: "currency", function: "approve",
      kwargs: { to: scope.pool, amount: { __fixed__: "0" } },
    }, pin, expect.any(Function), 200000);
    estimateChi.mockImplementationOnce(async (_payer, _call, _pin, current) => {
      await current();
      saved()!.pending = {hash: "A".repeat(64), wire: "AA=="};
      return 14;
    });
    await expect(instance.run(prepare)).rejects.toThrow(/previously approved/);
  });
  it("cancels a queued allowance estimate before the host discloses any call", async () => {
    const estimateChi = vi.fn(async () => 402);
    const { instance, history } = app({ estimateChi });
    await instance.run({
      action: "restoreOffline", password: "pw",
      profile: JSON.stringify(pin), file: JSON.stringify({ciphertext: "test"}),
    });
    history.mockResolvedValue({
      height: "18", history: {height: 18, block_hash: "c".repeat(64), notes: [], spent: []},
    });
    const preparing = instance.run({
      action: "prepare", password: "pw",
      intent: {op: "allowance", amount: "12", recipient: "", chi: "estimate"},
    });
    const cancelling = instance.run({action: "cancel"});
    await expect(preparing).rejects.toThrow(/cancel/i);
    await cancelling;
    expect(estimateChi).not.toHaveBeenCalled();
  });
  it("enables the pool of the selected node without a profile file", async () => {
    const found = { chain_id: pin.chain_id, pool_id: pin.pool_id, first_block_hash: pin.first_block_hash };
    const discover = vi.fn(async () => found);
    const { instance, history, saved, user } = app({ discover });
    history.mockResolvedValue({ height: "18", history: { height: 18, block_hash: "c".repeat(64), notes: [], spent: [] } });
    expect(await instance.run({ action: "configure" })).toEqual({ configured: true, exists: false });
    expect(discover).toHaveBeenCalledWith(user.rpcUrl);
    expect(saved()?.pin).toEqual(pin);
    discover.mockResolvedValue({ ...found, chain_id: "another" });
    await expect(instance.run({ action: "configure" })).rejects.toThrow(/selected/);
    expect(saved()?.pin).toEqual(pin);
    await expect(app().instance.run({ action: "configure" })).rejects.toThrow(/profile/);
  });
  it("asks to turn private XIAN on again after the node changed, and keeps the wallet and a pending payment", async () => {
    const { instance, history, saved, user } = app();
    history.mockResolvedValue({ height: "18", history: { height: 18, block_hash: "c".repeat(64), notes: [], spent: [] } });
    await instance.run({ action: "restoreOffline", file: "{}", profile: JSON.stringify(pin), password: "pw" });
    const pending = { hash: "A".repeat(64), wire: "wire" };
    Object.assign(saved()!, { pending });
    user.rpcUrl = "http://127.0.0.1:37000/";
    expect(await instance.run({ action: "status" })).toMatchObject({ configured: false, exists: true, node: user.rpcUrl });
    await expect(instance.run({ action: "invoice", password: "pw" })).rejects.toThrow("Turn it on again");
    const moved = { ...pin, rpc_url: user.rpcUrl };
    await expect(instance.run({ action: "configure", file: JSON.stringify({ ...moved, pool_id: "d".repeat(64) }) })).rejects.toThrow(/different pool/);
    expect(await instance.run({ action: "configure", file: JSON.stringify(moved) })).toEqual({ configured: true, exists: true });
    expect(saved()).toMatchObject({ pending, backup: "{}", pin: moved });
    expect(await instance.run({ action: "status" })).toMatchObject({ configured: true, pendingHash: pending.hash });
    delete saved()!.pending;
    await expect(instance.run({ action: "configure", file: JSON.stringify({ ...moved, pool_id: "d".repeat(64) }) })).rejects.toThrow(/different pool/);
  });
  it("stays with the pool of a pending payment also before there is a private wallet", async () => {
    const pending = { hash: "A".repeat(64), wire: "wire" };
    const { instance, history } = app({ read: async () => ({ network: "local", pin, backup: null, pending }) as StoredPrivateProfile });
    await expect(instance.run({ action: "configure", file: JSON.stringify({ ...pin, pool_id: "d".repeat(64) }) })).rejects.toThrow(/different pool/);
    expect(history).not.toHaveBeenCalled();
  });
  it("reads the pool allowance of the current payer from the verified node only", async () => {
    const funds = vi.fn(async () => ({ balance: "5", allowance: "3" }));
    const feeCap = vi.fn(async () => 200_000);
    const { instance, history, user } = app({ funds, feeCap });
    await expect(instance.run({ action: "allowance" })).rejects.toThrow(/disabled/);
    history.mockResolvedValue({ height: "18", history: { height: 18, block_hash: "c".repeat(64), notes: [], spent: [] } });
    await instance.run({ action: "configure", file: JSON.stringify(pin) });
    expect(await instance.run({ action: "allowance" })).toEqual({ allowance: "3" });
    expect(funds).toHaveBeenCalledExactlyOnceWith(user.sender);
    feeCap.mockRejectedValueOnce(Error("mismatch"));
    await expect(instance.run({ action: "allowance" })).rejects.toThrow("mismatch");
    funds.mockImplementationOnce(async () => { user.lease = "2"; return { balance: "5", allowance: "3" }; });
    await expect(instance.run({ action: "allowance" })).rejects.toThrow(/changed/);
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
  privatePaymentReceipt,
  recoverPrivatePayment,
  type PrivateNodePin,
  type PrivatePaymentReceipt,
} from "../src/matrict-product.js";
import type { TransactionReceipt, TransactionSubmission } from "../src/types.js";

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
    admission: "accepted",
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
    feeCap: async () => 200_000,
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
  ).rejects.toMatchObject({ name: "PrivatePaymentUnknown", hash: prepared.txHash });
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

describe("a private payment that the node refuses", () => {
  const sender = "b".repeat(64);
  const intent = { op: "deposit" as const, amount: "13", recipient: "", chi: 300 };
  const pin: PrivateNodePin = {
    version: 1,
    trust: "validating-node",
    rpc_url: "http://127.0.0.1:26657/",
    chain_id: scope.chain_id,
    pool_id: scope.pool_id,
    first_block_hash: "c".repeat(64),
  };
  const call = {
    contract: scope.pool,
    function: "deposit",
    kwargs: { record: publicRecord("deposit", 13n) },
  };
  const prepared = prepareTransaction({
    metadata: { signature: "c".repeat(128) },
    payload: { chain_id: scope.chain_id, sender, ...call, nonce: 18, chi_supplied: 300 },
  });
  const refused = {
    submitted: true,
    admission: "rejected" as const,
    finalized: false,
    mode: "checktx" as const,
    txHash: prepared.txHash,
    nonce: 18,
    chiSupplied: 300,
    message: "TransactionException: nonce is too low",
    response: {},
  };

  it.each(["lookup", "broadcast"])("hides %s errors during direct recovery", async (step) => {
    const raw = "private node reply";
    const pending = { hash: prepared.txHash, wire: prepared.rpcBase64 };
    const lookup = async () => {
      if (step === "lookup") throw Error(raw);
      throw new TxNotFoundError("missing");
    };
    const broadcast = async () => { throw Error(raw); };
    await expect(recoverPrivatePayment(pending, pin, sender, async () => {}, lookup, broadcast))
      .rejects.toMatchObject({ name: "PrivatePaymentUnknown", hash: prepared.txHash });
  });

  /** A wallet whose first broadcast ends as `send` does and whose node then answers as given. */
  function wallet(
    send: () => PrivatePaymentReceipt,
    answer: { beforeSave?: () => void; lookup?: () => Promise<TransactionReceipt>; submission?: TransactionSubmission } = {},
  ) {
    let stored: StoredPrivateProfile = { network: "local", pin, backup: "{}" };
    const missing = async () => {
      throw new TxNotFoundError("not found");
    };
    const product = new PrivateWalletProduct({
      identity: async () => ({ network: "local", rpcUrl: pin.rpc_url, sender, lease: "1" }),
      read: async () => stored,
      save: async (_, __, next) => {
        stored = next;
      },
      history: async () => ({
        height: "18",
        history: { height: 18, block_hash: "a".repeat(64), notes: [], spent: [] },
      }),
      feeCap: async () => 200_000,
      execute: async () => ({ ok: true, transaction: call }),
      send: async (_call, _chi, _guard, saveSigned) => {
        answer.beforeSave?.();
        await saveSigned(prepared);
        return send();
      },
      recover: (pending, profile, payer, guard) =>
        recoverPrivatePayment(
          pending,
          profile,
          payer,
          guard,
          answer.lookup ?? missing,
          async () => answer.submission ?? refused,
        ),
    });
    const pay = async () => {
      const { review } = await product.run({ action: "prepare", password: "pw", intent });
      return product.run({ action: "approve", id: review!.id });
    };
    return { product, pay, pendingHash: async () => (await product.run({ action: "status" })).pendingHash };
  }
  const lost = () => {
    throw Error("connection lost before reply");
  };

  it("does not wait for it, so that the next payment is possible", async () => {
    const { pay, pendingHash } = wallet(() => privatePaymentReceipt(refused));
    await expect(pay()).rejects.toThrow(/transaction number/);
    expect(await pendingHash()).toBeUndefined();
    await expect(pay()).rejects.toThrow(/transaction number/);
  });

  it("keeps local errors before signing distinct from previous broadcasts", async () => {
    let count = 0;
    const { pay, pendingHash } = wallet(() => privatePaymentReceipt(refused), {
      beforeSave() { if (count++) throw Error("Wallet locked before signing"); },
    });
    await expect(pay()).rejects.toThrow(/transaction number/);
    await expect(pay()).rejects.toThrow(/Wallet locked before signing/);
    expect(await pendingHash()).toBeUndefined();
  });

  it("stops waiting when another transaction took its place, and asks to check the balance", async () => {
    const { product, pay, pendingHash } = wallet(lost);
    await expect(pay()).rejects.toMatchObject({ name: "PrivatePaymentUnknown", hash: prepared.txHash });
    expect(await pendingHash()).toBe(prepared.txHash);
    await expect(product.run({ action: "resume" })).rejects.toThrow(/transaction number.*balance before you pay again/);
    expect(await pendingHash()).toBeUndefined();
  });

  it("finds the receipt when it was confirmed just before the node saw it again", async () => {
    const lookup = vi
      .fn<() => Promise<TransactionReceipt>>()
      .mockRejectedValueOnce(new TxNotFoundError("not found"))
      .mockResolvedValueOnce({ success: true, txHash: prepared.txHash, response: {} });
    const { product, pay, pendingHash } = wallet(lost, { lookup });
    await expect(pay()).rejects.toMatchObject({ name: "PrivatePaymentUnknown", hash: prepared.txHash });
    expect((await product.run({ action: "resume" })).receipt).toEqual({ hash: prepared.txHash, finalized: true });
    expect(await pendingHash()).toBeUndefined();
  });

  it.each([
    ["the node could not look it up again", {
      lookup: vi.fn().mockRejectedValueOnce(new TxNotFoundError("not found")).mockRejectedValue(Error("offline")),
    }],
    ["only the pool of the node had no room", {
      submission: { ...refused, submitted: false, admission: "unknown" as const, message: "transaction pool is full" },
    }],
  ])("keeps waiting when %s", async (_, answer) => {
    const { product, pay, pendingHash } = wallet(lost, answer);
    await expect(pay()).rejects.toMatchObject({ name: "PrivatePaymentUnknown", hash: prepared.txHash });
    await expect(product.run({ action: "resume" })).rejects.toThrow(/check.*status.*before/i);
    expect(await pendingHash()).toBe(prepared.txHash);
  });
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
    feeCap: async () => 200_000,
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
    feeCap: async () => 200_000,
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

it("withdraws to the wallet's own account when no other one is given", async () => {
  const session = new PrivatePaymentSession({
    sender: "b".repeat(64),
    scope,
    read: async () => "{}",
    save: async () => {},
    current: async () => {},
    feeCap: async () => 200_000,
    history: async () => ({
      height: "1",
      history: { height: 1, block_hash: "a".repeat(64), notes: [], spent: [] },
    }),
    send: async () => {
      throw Error("never");
    },
    execute: async ({ recipient }) => ({
      ok: true,
      transaction: {
        contract: scope.pool,
        function: "withdraw",
        kwargs: { record: publicRecord("withdraw", 7n, recipient!) },
      },
    }),
  });
  const own = await session.prepare("pw", { op: "withdraw", amount: "7", recipient: "", chi: 1 });
  expect(own.recipient).toBe(own.sender);
  await expect(
    session.prepare("pw", { op: "withdraw", amount: "7", recipient: "alice", chi: 1 }),
  ).rejects.toThrow("This is not the address of a XIAN account.");
  await expect(
    session.prepare("pw", { op: "transfer", amount: "7", recipient: "", chi: 1 }),
  ).rejects.toThrow("Enter the invoice of the receiver.");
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
    feeCap: async () => 200_000,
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

describe("opt-in private pool allowance fee estimation", () => {
  const payer = "b".repeat(64);
  const draft = { op: "allowance", amount: "12", recipient: "", chi: "estimate" } as const;
  const call = {
    contract: "currency", function: "approve",
    kwargs: { to: scope.pool, amount: { __fixed__: "0.00000012" } },
  };

  it("only sends the public allowance and payer, reviews a numeric budget and never signs during estimation", async () => {
    const estimateChi = vi.fn(async () => 402);
    const send = vi.fn(async () => ({ hash: "approved", finalized: true }));
    const { session, order } = setup({ estimateChi, send });
    await session.create("device secret");
    const review = await session.prepare("device secret", draft);
    expect(estimateChi.mock.calls).toEqual([[payer, call, 200000]]);
    expect(review.chi).toBe(402);
    expect(order).toEqual(["create", "save"]);
    expect(send).not.toHaveBeenCalled();
    await session.approve(review.id);
    expect(send).toHaveBeenCalledWith(call, 402);
    await session.prepare("device secret", { ...draft, chi: 200 });
    expect(estimateChi).toHaveBeenCalledTimes(1);
  });

  it.each(["deposit", "transfer", "withdraw"] as const)("refuses %s estimation before history, prover or RPC", async (op) => {
    const estimateChi = vi.fn(), history = vi.fn(), execute = vi.fn(), send = vi.fn();
    const { session } = setup({ estimateChi, history, execute, send });
    await expect(session.prepare("secret", { ...draft, op })).rejects.toThrow(/allowance/i);
    for (const fn of [estimateChi, history, execute, send]) expect(fn).not.toHaveBeenCalled();
  });

  it("binds the reviewed allowance to the original amount even if an adapter edits its request", async () => {
    const estimateChi: NonNullable<PrivatePaymentHost["estimateChi"]> = async (_, estimatedCall) => {
      estimatedCall.kwargs.amount = { __fixed__: "1000" };
      return 402;
    };
    const send = vi.fn(async () => ({ hash: "approved", finalized: true }));
    const { session } = setup({ estimateChi, send });
    await session.create("device secret");
    const review = await session.prepare("device secret", draft);
    await session.approve(review.id);
    expect(send).toHaveBeenCalledWith(call, 402);
  });

  it("refuses a stale estimate after another wallet session replaces the encrypted backup", async () => {
    let box = "{}";
    const { session } = setup({
      read: async () => box,
      estimateChi: async () => { box = '{"ciphertext":"other wallet revision"}'; return 402; },
    });
    await expect(session.prepare("device secret", draft)).rejects.toThrow(/changed/i);
  });

  it("honors cancellation while the validator is preparing an estimate", async () => {
    let finish!: (chi: number) => void;
    const estimateChi = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
    const { session } = setup({ estimateChi });
    await session.create("device secret");
    const preparing = session.prepare("device secret", draft);
    await vi.waitFor(() => expect(estimateChi).toHaveBeenCalledOnce());
    session.cancel();
    finish(402);
    await expect(preparing).rejects.toThrow(/cancel/i);
  });

  it("fails closed on unavailable, failed or impossible estimates", async () => {
    await expect(setup().session.prepare("pw", draft)).rejects.toThrow(/estimat/i);
    const estimateChi = vi.fn<NonNullable<PrivatePaymentHost["estimateChi"]>>();
    const { session } = setup({ estimateChi });
    await session.create("pw");
    const old = await session.prepare("pw", { ...draft, chi: 100 });
    estimateChi.mockRejectedValueOnce(Error("offline"));
    await expect(session.prepare("pw", draft)).rejects.toThrow("offline");
    await expect(session.approve(old.id)).rejects.toThrow(/review/i);
    for (const invalid of [0, -1, NaN, Infinity, 4.5, 200001, "402", true]) {
      estimateChi.mockResolvedValueOnce(invalid as number);
      await expect(session.prepare("pw", draft)).rejects.toThrow(/chi/i);
    }
  });

  it("checks freshness immediately before disclosing the call and after the network responds", async () => {
    let current = true;
    const history = vi.fn(async () => {
      current = false;
      return { height: "18", history: {height: 18, block_hash: "c".repeat(64), notes: [], spent: []} };
    });
    const check = async () => { if (!current) throw Error("changed session"); };
    const estimateChi = vi.fn(async () => { current = false; return 402; });
    const { session } = setup({ current: check, history, estimateChi });
    await session.create("pw");
    await expect(session.prepare("pw", draft)).rejects.toThrow("changed session");
    expect(estimateChi).not.toHaveBeenCalled();
    current = true;
    history.mockResolvedValueOnce({ height: "18", history: {height: 18, block_hash: "c".repeat(64), notes: [], spent: []} });
    await expect(session.prepare("pw", draft)).rejects.toThrow("changed session");
    expect(estimateChi).toHaveBeenCalledOnce();
  });

  it("simulates a reconstructed canonical public allowance and uses the SDK's capped two-chi margin", async () => {
    const estimateChi = vi.fn(async () => ({ estimated: 400, simulation: {status: 0, chi_used: 400} }));
    const client = { estimateChi };
    expect(await estimatePrivatePaymentChi(client, payer, call, 200000)).toBe(402);
    expect(estimateChi.mock.calls).toEqual([[{sender: payer, ...call}]]);
    for (const decimal of ["0", "1", "1.2"]) {
      const kwargs = { ...call.kwargs, amount: { __fixed__: decimal } };
      expect(await estimatePrivatePaymentChi(client, payer, { ...call, kwargs }, 200000)).toBe(402);
      expect(estimateChi).toHaveBeenLastCalledWith({sender: payer, ...call, kwargs});
    }
    expect(await estimatePrivatePaymentChi(client, payer, call, 401)).toBe(401);
    await expect(estimatePrivatePaymentChi(client, payer, call, 399)).rejects.toThrow(/399 chi/);
    for (const raw of [199999, 200000]) {
      estimateChi.mockResolvedValueOnce({ estimated: raw, simulation: { status: 0, chi_used: raw } });
      expect(await estimatePrivatePaymentChi(client, payer, call, 200000)).toBe(200000);
    }
    for (const response of [
      { estimated: 400, simulation: {status: 1, chi_used: 400} },
      { estimated: 400, simulation: {chi_used: 400} },
      { estimated: 400, simulation: {status: 0, chi_used: [400]} },
      ...[0, 0.5, 200001, Infinity].map(n => ({ estimated: n, simulation: {status: 0, chi_used: n} })),
    ]) {
      estimateChi.mockResolvedValueOnce(response as Awaited<ReturnType<typeof estimateChi>>);
      await expect(estimatePrivatePaymentChi(client, payer, call, 200000)).rejects.toThrow();
    }
  });

  it("never sends a malformed allowance, extra kwargs or a MatRiCT record to the validator", async () => {
    const estimateChi = vi.fn();
    for (const bad of [
      {...call, function: "deposit"},
      {...call, contract: "con_native_shielded_pool"},
      {...call, kwargs: {...call.kwargs, record: "secret"}},
      {...call, kwargs: {...call.kwargs, to: "other"}},
      {...call, kwargs: {...call.kwargs, amount: {__fixed__: "0.00000012", other: "secret"}}},
      {...call, kwargs: {...call.kwargs, amount: {__fixed__: "1.2000"}}},
    ]) {
      await expect(estimatePrivatePaymentChi({estimateChi}, payer, bad, 200000)).rejects.toThrow();
    }
    expect(estimateChi).not.toHaveBeenCalled();
  });
});

it("explains the limits of a small pool without claiming a count of owners", () => {
  const view = {op: "transfer" as const, amount: "20", poolActivity: {outputs: 100, pairs: 50}};
  expect(describePrivatePayment(view).note).toContain("50");
  expect(describePrivatePayment(view).note).toContain("owners");
  expect(describePrivatePayment(view).note).toContain("invoice");
  expect(describePrivatePayment({...view, op:"withdraw"}).note).toContain("public");
  expect(describePrivatePayment({op:"deposit", amount:"100"}).note).toContain("timing");
});

it("budgets the same headroom for both fixed-size spend operations", () => {
  expect(PRIVATE_PAYMENT_CHI).toEqual({deposit: 5600, transfer: 43800, withdraw: 43800});
});
