// Generate disposable, public test records only. Never accepts wallet credentials.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { XianAccount } from "../../packages/client/dist/account-master.js";
import {
  HybridAccountSigner,
  verifyAccountAuthorization,
} from "../../packages/client/dist/hybrid.js";
import {
  decodeSubmittedTransaction,
  prepareSubmission,
} from "../../packages/client/dist/transaction.js";
import {
  scopeBytes,
  OUTPUT,
} from "../../packages/client/dist/matrict/bytes.js";
import { scanHistory } from "../../packages/client/dist/matrict/history.js";
import { prepare } from "../../packages/client/dist/matrict/records.js";
import {
  lock,
  emptyCache,
  freshRecipient,
  invoice,
} from "../../packages/client/dist/matrict/crypto.js";
import {
  createMatRiCTProver,
  privateFeeQuote,
} from "../../packages/client/dist/matrict/index.js";
import { privateFrame } from "../../packages/client/dist/matrict/private-fees.js";

const dir = process.argv[2];
const deposits = Number(process.argv[3] ?? 120);
if (![120, 500].includes(deposits)) throw Error("Use 120 or 500 deposits");
if (!dir) throw Error("Supply a new directory for the disposable test corpus");
mkdirSync(dir, { mode: 0o700 });
const wasm = await createMatRiCTProver(
  readFileSync(
    new URL(
      "../../packages/client/assets/xian_matrict_n50.wasm",
      import.meta.url,
    ),
  ),
);
const network = {
  chain_id: "wire-lab",
  pool: "con_native_shielded_pool",
  pool_id: "a1".repeat(32),
};
const scope = scopeBytes(network);
const history = {
  height: 1,
  block_hash: "11".repeat(32),
  notes: [],
  spent: [],
};
const masters = Array.from({ length: deposits }, () => randomBytes(32));
const { backup } = XianAccount.generate().onChain(network.chain_id);
const signer = new HybridAccountSigner(backup).forRecord(backup.record);
const costs = { deposit: 5600, pay: 43800, withdraw: 43800 };
let nonce = 0;
function sign(call) {
  const tx = signer.signTransaction({
    payload: {
      ...call,
      sender: backup.sender,
      chain_id: network.chain_id,
      nonce: ++nonce,
      chi_supplied: costs[call.function],
    },
  });
  const wire = Buffer.from(prepareSubmission(tx, "xian_vm_v2").binaryBody);
  assert.equal(wire[4], 1);
  return wire;
}
function verify(wire) {
  const decoded = decodeSubmittedTransaction(wire, "xian_vm_v2");
  assert(
    verifyAccountAuthorization(
      backup.record.active,
      0,
      decoded.payload,
      decoded.metadata.auth.signature,
    ),
  );
  return wire;
}

function apply(raw) {
  const deposit = raw[4] === 1;
  if (!deposit)
    for (const offset of [453, 485]) {
      const serial = raw.subarray(offset, offset + 32).toString("hex");
      assert(!history.spent.includes(serial));
      history.spent.push(serial);
    }
  for (const slot of raw[4] === 3 ? [1] : [0, 1]) {
    const start = (deposit ? 5 : 517) + slot * OUTPUT;
    history.notes.push({
      note: raw.subarray(start, start + 8064).toString("base64"),
      delivery: {
        output_index: slot,
        packet: raw.subarray(start + 8064, start + OUTPUT).toString("base64"),
      },
    });
  }
  history.height++;
  history.block_hash = history.height.toString(16).padStart(64, "0");
}

function scan(master, fn) {
  const found = scanHistory(
    history,
    scope,
    master,
    { cache: emptyCache },
    wasm,
  );
  try {
    return fn(found);
  } finally {
    for (const n of found.owned) n.opening.fill(0);
  }
}
const policy = { txFeeMode: "paid_metered", chiRate: 500n, maxTxChi: 200000 };
const save = (name, data) =>
  writeFileSync(join(dir, name), data, { mode: 0o600, flag: "wx" });
const base = { version: 1, scope: network };
const deposit = { ...base, op: "deposit", amount: "50000000000" };
const empty = {
  owned: [],
  notes: [],
  publicKeys: new Set(),
  origins: [],
  cache: emptyCache,
};
for (let i = 0; i < deposits; i++) {
  const owner = i < 40 ? masters[Math.floor(i / 2)] : masters[i];
  const minted = prepare(deposit, scope, owner, empty, wasm);
  save(i + ".deposit", minted.kwargs.record);
  apply(Buffer.from(minted.kwargs.record, "base64"));
}
save("history.json", JSON.stringify(history));
save(
  "account.json",
  JSON.stringify({ sender: backup.sender, record: backup.record }),
);
const samples = [];
for (let i = 0; i < 20; i++) {
  const master = masters[i],
    receiver = randomBytes(32),
    exit = i % 2 === 1;
  const op = exit ? "withdraw" : "transfer",
    value = i % 4 < 2 ? "20000000000" : "41000000000";
  const recipient = exit
    ? "cd".repeat(32)
    : invoice(scope, [
        freshRecipient(receiver, scope, wasm),
        freshRecipient(receiver, scope, wasm),
      ]);
  const req = { ...base, op, amount: value, recipient };
  scan(master, (found) => {
    const cases = exit ? ["public", "private"] : ["public", "private", "single"];
    if (i % 4 >= 2) cases.reverse();
    for (const kind of cases) {
      const mode = kind === "single" ? "single" : op;
      const approvedAtoms = privateFeeQuote(mode, policy).atoms;
      const local = {
        ...req,
        op: "private-fee-" + mode,
        privateFee: { policy, approvedAtoms },
      };
      const t = performance.now();
      const wire =
        kind === "public"
          ? sign(prepare(req, scope, master, found, wasm))
          : Buffer.from(privateFrame(local, scope, master, found, wasm));
      const ms = performance.now() - t;
      if (kind === "public") verify(wire);
      else {
        assert.equal(wire.length, exit ? 97754 : kind === "single" ? 97253 : 194995);
        assert(!wire.includes(Buffer.from(backup.sender, "hex")));
        assert(!wire.includes(Buffer.from(backup.sender)));
        const start = history.notes.length,
          spent = history.spent.length;
        if (!exit) apply(wire.subarray(12, 97253));
        if (kind !== "single") apply(wire.subarray(exit ? 12 : 97253));
        const remaining = 100000000000n - BigInt(value) - BigInt(approvedAtoms);
        scan(master, (s) =>
          assert.equal(
            s.owned.reduce((v, n) => v + n.amount, 0n),
            remaining,
          ),
        );
        if (!exit)
          scan(receiver, (s) => {
            if (kind === "single") {
              assert.equal(s.owned.length, value === "41000000000" ? 2 : 1);
              assert.equal(history.spent.length - spent, 2);
              assert.equal(history.notes.length - start, 2);
            }
            assert.equal(
              s.owned.reduce((v, n) => v + n.amount, 0n),
              BigInt(value),
            );
          });
        history.notes.splice(start);
        history.spent.splice(spent);
      }
      save(i + "." + kind, wire);
      samples.push({ i, kind, op, size: wire.length, ms });
    }
  });
}
// Exercise the real wallet-engine JSON boundary without persisting keys.
const password = randomBytes(32).toString("hex");
const secret = { master: masters[0].toString("hex"), cache: emptyCache };
const owner = await lock(secret, password, scope);
const tool = fileURLToPath(
  new URL("../../packages/client/bin/xian-matrict-wallet.mjs", import.meta.url),
);
for (const op of ["withdraw", "transfer", "single"]) {
  const recipient =
    op === "withdraw"
      ? "cd".repeat(32)
      : invoice(scope, [
          freshRecipient(masters[1], scope, wasm),
          freshRecipient(masters[1], scope, wasm),
        ]);
  const approvedAtoms = privateFeeQuote(op, policy).atoms;
  const auth = { policy: { ...policy, chiRate: "500" }, approvedAtoms };
  const request = {
    ...base,
    op: "private-fee-" + op,
    history,
    backup: owner,
    password,
    recipient,
    amount: "20000000000",
    privateFee: auth,
  };
  const run = spawnSync(process.execPath, [tool], {
    input: JSON.stringify(request),
    timeout: 120000,
  });
  const result = JSON.parse(run.stdout.toString());
  assert.equal(result.ok, true);
  const bytes = Buffer.from(result.privateFrame, "base64");
  assert.equal(bytes.length, op === "withdraw" ? 97754 : op === "single" ? 97253 : 194995);
  assert(!result.transaction);
  save("engine-" + op, bytes);
}
for (const m of masters) m.fill(0);
console.log(JSON.stringify(samples));
