import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { XianClient } from "../src/client.js";
import {
  createMatRiCTProver,
  verifySponsorablePayment,
  executeMatRiCTWallet,
  type MatRiCTHistory,
  type MatRiCTRequest,
} from "../src/matrict/index.js";
import { b64, hex, random, scopeBytes } from "../src/matrict/bytes.js";
import { prepare } from "../src/matrict/records.js";
import { readPrivateXianInvoice } from "../src/matrict-product.js";
import { emptyCache } from "../src/matrict/crypto.js";

const manifest = new URL("../assets/xian_matrict_n50.wasm", import.meta.url);
const scope = {
  chain_id: "wallet-fixture",
  pool: "con_native_shielded_pool",
  pool_id: "a1".repeat(32),
};
const publicDir = process.env.XIAN_MATRICT_PUBLIC_VECTOR;
const password = "fixture secret, never persisted";
const proofTest = it.runIf(process.env.XIAN_MATRICT_PROOF_TEST === "1" || Boolean(publicDir));

async function fundedWallet(amount: string) {
  const prover = await createMatRiCTProver(
    await readFile(fileURLToPath(manifest)),
  );
  const api = async (
    req: Omit<MatRiCTRequest, "scope" | "password" | "version">,
  ) => {
    const reply = await executeMatRiCTWallet(
      { version: 1, ...req, scope, password },
      { prover },
    );
    if (!reply.ok) throw Error(req.op + ": " + reply.error);
    return reply;
  };
  const history: MatRiCTHistory = {
    height: 1,
    block_hash: "11".repeat(32),
    notes: [],
    spent: [],
  };
  const record = (raw: string) => new Uint8Array(Buffer.from(raw, "base64"));
  const commit = (wire: Uint8Array) => {
    const operation = wire[4],
      offset = operation === 1 ? 5 : 517;
    if (operation !== 1)
      history.spent.push(
        hex(wire.subarray(453, 485)),
        hex(wire.subarray(485, 517)),
      );
    for (const i of operation === 3 ? [1] : [0, 1]) {
      const start = offset + 9669 * i;
      history.notes.push({
        note: b64(wire.subarray(start, start + 8064)),
        delivery: {
          output_index: i,
          packet: b64(wire.subarray(start + 8064, start + 9669)),
        },
      });
    }
    history.height++;
    history.block_hash = history.height.toString(16).padStart(64, "0");
  };
  const from = (await api({ op: "create" })).backup!,
    to = (await api({ op: "create" })).backup!;
  // Every one of the 100 members is the public output of a real mint with an explicit opening.
  const empty: MatRiCTHistory = { ...history, notes: [], spent: [] };
  const deposit = await api({
    op: "deposit",
    backup: from,
    amount,
    history: empty,
  });
  commit(record(deposit.transaction!.kwargs.record));
  // Each cover deposit uses the production deposit builder, a distinct random
  // wallet master and two real openings. Encrypting a backup for each throwaway
  // owner does not participate in the proof or the candidate selection.
  const emptyScan = {
    owned: [],
    notes: [],
    publicKeys: new Set<string>(),
    origins: [],
    cache: emptyCache,
  };
  for (let i = 0; i < 49; i++) {
    const master = random(32);
    try {
      const minted = prepare(
        { version: 1, op: "deposit", scope, amount },
        scopeBytes(scope),
        master,
        emptyScan,
        prover,
      );
      commit(record(minted.kwargs.record));
    } finally {
      master.fill(0);
    }
  }
  return { api, from, to, history, prover, commit, record, deposit };
}

proofTest("preserves the signed XPF2 bytes and budget for exact payments and payments with change", async () => {
  const { api, from, to, history } = await fundedWallet("50000000000");
  const policy = {
    txFeeMode: "paid_metered" as const,
    chiRate: 500n,
    maxTxChi: 45_000,
  };
  // Two alternative spends of the same snapshot. Neither leaves the fixture.
  for (const amount of ["41000000000", "20000000000"]) {
    const recipient = (await api({ op: "invoice", backup: to })).invoice!;
    const reply = await api({
      op: "private-fee-single",
      backup: from,
      history,
      amount,
      recipient,
      privateFee: { policy, approvedAtoms: "9000000000" },
    });
    expect(reply.transaction).toBeUndefined();
    const frame = reply.privateFrame!;
    const signed = Buffer.from(frame);
    expect(signed.length).toBe(97_253);
    expect(signed.toString("latin1", 0, 4)).toBe("XPF2");
    expect(signed.readBigUInt64LE(4)).toBe(9_000_000_000n);
    expect(signed.toString("latin1", 12, 17)).toBe("XMP1\x02");
    const hash = createHash("sha256").update(signed).digest("hex").toUpperCase();
    expect(reply.privateFrameHash).toBe(hash);

    const requests: Request[] = [];
    const client = new XianClient({
      rpcUrl: "https://local.invalid",
      vmProfile: "xian_vm_v2",
      fetchFn: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json({ result: { code: 0, hash } });
      },
    });
    const submission = await client.broadcastPrivateFee(frame, hash);
    expect(submission).toMatchObject({
      txHash: hash,
      chiSupplied: 45_000,
      admission: "accepted",
    });
    expect(requests).toHaveLength(1);
    const sent = Buffer.from(await requests[0]!.arrayBuffer());
    expect(sent.equals(signed)).toBe(true);
  }
}, 900_000);

proofTest("uses true funded MatRiCT rows, restores pre-invoice backup, spends change and verifies the proof", async () => {
  const { api, from, to, history, prover, commit, record, deposit } = await fundedWallet("201");
  const issued = (await api({ op: "invoice", backup: to })).invoice!;
  const recipient = readPrivateXianInvoice(issued + "\n");
  const pay = (
    await api({
      op: "transfer",
      amount: "201",
      recipient,
      backup: from,
      history,
    })
  ).transaction!;
  const bytes = record(pay.kwargs.record),
    v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const refs = Array.from({ length: 100 }, (_, i) =>
    v.getUint32(53 + i * 4, true),
  );
  expect(new Set(refs).size).toBe(100);
  const ledger = Buffer.concat(
    refs.map((i) => Buffer.from(history.notes[i]!.note, "base64")),
  );
  const statement = Buffer.concat([
    ledger,
    bytes.subarray(517, 4101),
    bytes.subarray(10186, 13770),
    bytes.subarray(4101, 8581),
    bytes.subarray(13770, 18250),
    bytes.subarray(453, 517),
    bytes.subarray(19855, 86719),
  ]);
  expect(prover.call(5, statement)).toHaveLength(0);
  if (publicDir) {
    await mkdir(publicDir, { recursive: true });
    await writeFile(publicDir + "/pay.bin", bytes);
    await writeFile(publicDir + "/ring.bin", ledger);
    await writeFile(publicDir + "/scope.json", JSON.stringify(scope));
  }
  const check = (record = pay.kwargs.record, pool = scope, ledger = history) =>
    verifySponsorablePayment(record, pool, ledger, prover);
  expect(check()).toMatchObject({operation: "pay"});
  expect(() => check(deposit.transaction!.kwargs.record)).toThrow();
  expect(() => check(undefined, {...scope, chain_id: "other"})).toThrow();
  expect(() => check(undefined, {...scope, pool_id: "ab".repeat(32)})).toThrow();
  expect(() => check(undefined, scope, {...history, notes: history.notes.slice(1)})).toThrow();
  const repeated = Uint8Array.from(bytes);
  repeated.copyWithin(485, 453, 485);
  expect(() => check(b64(repeated))).toThrow(/Duplicate payment serial/);
  const tampered = bytes.slice();
  tampered[tampered.length - 1]! ^= 1;
  expect(() => check(b64(tampered))).toThrow();
  expect(() => check(undefined, scope, {...history, spent: [hex(bytes.slice(453,485))]})).toThrow(/spent/);
  const added = history.notes.length;
  commit(bytes);
  expect(() => check()).toThrow(/spent/);
  expect(() => check(undefined, scope, {...history, spent: []})).toThrow(/enrolled/);
  expect(history.notes.length).toBe(added + 2);
  const restored = await api({ op: "sync", backup: to, history });
  expect(restored.balance).toBe("201");
  expect(restored.spendable).toBe("201");
  expect(restored.note_count).toBe(2);
  const payout = "cd".repeat(32);
  const withdrawal = await api({
    op: "withdraw",
    amount: "131",
    recipient: payout,
    backup: restored.backup,
    history,
  });
  const burn = record(withdrawal.transaction!.kwargs.record);
  expect((await api({ op: "inspect", record: b64(burn) })).amount).toBe("131");
  if (publicDir) {
    await writeFile(publicDir + "/withdraw.bin", burn);
    const view = new DataView(burn.buffer, burn.byteOffset);
    await writeFile(
      publicDir + "/withdraw-ring.bin",
      Buffer.concat(
        Array.from({ length: 100 }, (_, i) =>
          Buffer.from(
            history.notes[view.getUint32(53 + i * 4, true)]!.note,
            "base64",
          ),
        ),
      ),
    );
  }
  commit(burn);
  expect((await api({ op: "sync", backup: to, history })).balance).toBe("70");
  expect((await api({ op: "sync", backup: from, history })).balance).toBe("0");
  const bad = { ...history, block_hash: "01".repeat(32) };
  const current = await api({ op: "sync", backup: to, history });
  expect(
    (
      await executeMatRiCTWallet(
        {
          version: 1,
          op: "sync",
          scope,
          password,
          backup: current.backup,
          history: bad,
        },
        { prover },
      )
    ).ok,
  ).toBe(false);
}, 900_000);
