// Generate disposable, public test records only. Never accepts wallet credentials.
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
  COMPACT_AUTH_BYTES,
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
  emptyCache,
  freshRecipient,
  invoice,
} from "../../packages/client/dist/matrict/crypto.js";
import {
  createMatRiCTProver,
  verifySponsorablePayment,
} from "../../packages/client/dist/matrict/index.js";
import { pack } from "./pack.mjs";

const dir = process.argv[2];
const deposits = Number(process.argv[3] ?? 50);
if (![50, 500].includes(deposits)) throw Error("Use 50 or 500 deposits");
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

const samples = [];
function save(call) {
  const raw = Buffer.from(call.kwargs.record, "base64"),
    wire = sign(call);
  const start = 5 + COMPACT_AUTH_BYTES;
  assert(wire.subarray(start, start + raw.length).equals(raw));
  const encode = () =>
    Buffer.concat([
      wire.subarray(0, start),
      pack(raw, wasm),
      wire.subarray(start + raw.length),
    ]);
  const packed = encode();
  // The unmodified SDK must never accept a research frame as a transaction.
  assert.throws(() => decodeSubmittedTransaction(packed, "xian_vm_v2"));
  if (call.function === "pay")
    verifySponsorablePayment(call.kwargs.record, network, history, wasm);
  if (call.function === "withdraw") {
    const changed = Buffer.from(raw);
    changed[517 + 3584] ^= 1;
    assert.throws(() => pack(changed, wasm), /opening/);
  }
  const timings = [];
  for (let i = 0; i < 6; i++) {
    const t = performance.now();
    const actual = encode();
    const elapsed = performance.now() - t;
    assert(actual.equals(packed));
    if (i) timings.push(elapsed);
  }
  for (const [suffix, bytes] of [
    ["p2", wire],
    ["xpr", packed],
  ])
    writeFileSync(join(dir, nonce + "." + suffix), bytes, {
      mode: 0o600,
      flag: "wx",
    });
  samples.push({
    nonce,
    action: call.function,
    before: wire.length,
    after: packed.length,
    pack_ms: timings,
  });
  apply(raw);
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
function spend(i) {
  const withdraw = i % 2 === 1;
  const amount = i % 4 < 2 ? "101" : "201";
  const receiver = masters[deposits - 1 - i];
  const recipient = withdraw
    ? "cd".repeat(32)
    : invoice(scope, [
        freshRecipient(receiver, scope, wasm),
        freshRecipient(receiver, scope, wasm),
      ]);
  const master = masters[i];
  save(
    scan(master, (found) =>
      prepare(
        { op: withdraw ? "withdraw" : "transfer", recipient, amount },
        scope,
        master,
        found,
        wasm,
      ),
    ),
  );
  const balance = (master) =>
    scan(master, (found) => BigInt(found.cache.balance));
  assert.equal(balance(master), 201n - BigInt(amount));
  if (!withdraw) assert.equal(balance(receiver), 201n + BigInt(amount));
}
try {
  for (const master of masters)
    save(
      prepare(
        { op: "deposit", amount: "201" },
        scope,
        master,
        { publicKeys: new Set() },
        wasm,
      ),
    );
  for (let i = 0; i < 16; i++) spend(i);
  console.log(JSON.stringify(samples));
} finally {
  for (const key of masters) key.fill(0);
}
