import { sha3_384 } from "@noble/hashes/sha3.js";
import {
  amount,
  b64,
  binary,
  fixedHex,
  hex,
  join,
  MAX,
  PAY_BODY,
  OUTPUT,
  RECORD_SIZES,
  POOL,
  random,
  read64,
  same,
  u32,
  u64,
  utf8,
} from "./bytes.js";
import {
  attest,
  decodeInvoice,
  freshRecipient,
  noteKeys,
  seal,
  wipe,
  type Recipient,
  type NoteKeys,
} from "./crypto.js";
import { alreadyEnrolled, type Owned, type Scan } from "./history.js";
import type {
  MatRiCTProver,
  MatRiCTRequest,
  MatRiCTTransaction,
} from "./types.js";

import { selectRing } from "./ring.js";

const HEADER = utf8("XMP1");
const header = (op: number) => join(HEADER, Uint8Array.of(op));
const tx = (
  fn: MatRiCTTransaction["function"],
  bytes: Uint8Array,
): MatRiCTTransaction => ({
  contract: POOL,
  function: fn,
  kwargs: { record: b64(bytes) },
});

export function inspect(record: unknown) {
  if (typeof record !== "string" || record.length < 8)
    throw Error("missing private XIAN record");
  const prefix = Uint8Array.from(atob(record.slice(0, 8)), (c) =>
      c.charCodeAt(0),
    ),
    op = prefix[4]!;
  if (!same(prefix.subarray(0, 4), HEADER) || op < 1 || op > 3)
    throw Error("unsupported private XIAN record");
  const wire = binary(record, RECORD_SIZES[op]!);
  const base = { record_hash: hex(sha3_384(wire)) };
  if (op === 1) {
    const a = read64(wire, 5 + 2 * OUTPUT),
      b = read64(wire, 5 + 2 * OUTPUT + 469);
    if (a + b > MAX) throw Error("invalid public deposit amount");
    return {
      ...base,
      operation: "deposit" as const,
      amount: (a + b).toString(),
    };
  }
  if (op === 3) {
    const v = read64(wire, PAY_BODY + 32);
    if (v === 0n || v > MAX) throw Error("invalid public withdrawal amount");
    return {
      ...base,
      operation: "withdraw" as const,
      recipient: hex(wire.subarray(PAY_BODY, PAY_BODY + 32)),
      amount: v.toString(),
    };
  }
  return { ...base, operation: "pay" as const };
}

const total = (notes: Owned[]) => notes.reduce((sum, n) => sum + n.amount, 0n);

/** The most one payment can move: it spends exactly two notes, so a single note moves nothing. */
export function spendable(notes: Owned[]): bigint {
  if (notes.length < 2) return 0n;
  const largest = [...notes].sort((a, b) => (a.amount > b.amount ? -1 : 1));
  return total(largest.slice(0, 2));
}

function whyNotCovered(notes: Owned[], target: bigint): string {
  if (total(notes) < target) return "private balance does not cover this amount";
  if (notes.length < 2) return "a second private note is required";
  return "no two private notes cover this amount";
}

export function inputs(notes: Owned[], target: bigint): [Owned, Owned] {
  const sorted = [...notes].sort((a, b) =>
    a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : a.index - b.index,
  );
  let l = 0,
    r = sorted.length - 1,
    best: [Owned, Owned] | undefined,
    bestSum: bigint | undefined;
  while (l < r) {
    const a = sorted[l]!,
      b = sorted[r]!,
      v = a.amount + b.amount;
    if (v < target) {
      l++;
      continue;
    }
    if (v <= MAX && (bestSum === undefined || v < bestSum)) {
      best = [a, b];
      bestSum = v;
    }
    r--;
  }
  if (!best) throw Error(whyNotCovered(notes, target));
  return best;
}
function enrollable(invoice: Recipient[], scan: Scan) {
  if (invoice.some((r) => alreadyEnrolled(scan, r.pk)))
    throw Error("one-time invoice has already been used");
}
function freshPair(
  master: Uint8Array,
  scope: Uint8Array,
  native: MatRiCTProver,
) {
  return [
    freshRecipient(master, scope, native),
    freshRecipient(master, scope, native),
  ];
}
export function prepare(
  req: MatRiCTRequest,
  scope: Uint8Array,
  master: Uint8Array,
  scan: Scan,
  native: MatRiCTProver,
): MatRiCTTransaction {
  const value = amount(req.amount);
  if (req.op === "deposit") {
    const recipients =
      req.recipient !== undefined
        ? decodeInvoice(req.recipient, scope, native)
        : freshPair(master, scope, native);
    enrollable(recipients, scan);
    const amounts = [value / 2n, value - value / 2n],
      outputs: Uint8Array[] = [],
      disclosures: Uint8Array[] = [];
    for (const [slot, r] of recipients.entries()) {
      const a = u64(amounts[slot]!),
        mint = native.call(2, join(a, random(32)));
      const coin = mint.subarray(0, 4480),
        opening = mint.subarray(4480);
      outputs.push(join(r.pk, coin, seal(r, scope, slot, coin, opening, a)));
      disclosures.push(join(a, opening));
    }
    return tx("deposit", join(header(1), ...outputs, ...disclosures));
  }
  if (req.op !== "transfer" && req.op !== "withdraw")
    throw Error("unsupported payment operation");
  if (value === 0n) throw Error("private spend amount must be positive");
  const wire = spend(req, scope, master, scan, native, value, inputs(scan.owned, value),
    (body, keys) => signedBody(body, keys, scope));
  return tx(req.op === "withdraw" ? "withdraw" : "pay", wire);
}

export function signedBody(body: Uint8Array, keys: NoteKeys[], context: Uint8Array) {
  return join(body, ...keys.map((k, i) => attest(k, context, i, body)));
}

export function spend(
  req: MatRiCTRequest, scope: Uint8Array, master: Uint8Array, scan: Scan, native: MatRiCTProver,
  value: bigint, chosen: [Owned, Owned],
  finish: (body: Uint8Array, keys: NoteKeys[], refs: number[]) => Uint8Array,
  exclude: number[] = [],
  fee = 0n,
) {
  const r = selectRing(scan.origins, [chosen[0].index, chosen[1].index], exclude);
  const priv =
    r.refs[2 * r.row] === chosen[0].index ? chosen : [chosen[1], chosen[0]];
  const sum = chosen[0].amount + chosen[1].amount,
    withdraw = req.op === "withdraw";
  const ringBytes = join(...r.refs.map((idx) => scan.notes[idx]!));
  const dest = withdraw ? fixedHex(req.recipient!, 32) : new Uint8Array();
  const recipient = withdraw
    ? freshPair(master, scope, native)
    : decodeInvoice(req.recipient!, scope, native);
  enrollable(recipient, scan);
  if (sum < value + fee || (withdraw && fee !== 0n))
    throw Error("selected pair cannot settle payment and fee");
  const exact = !withdraw && sum === value + fee;
  const outs = [
    recipient[0]!,
    withdraw || exact ? recipient[1]! : freshRecipient(master, scope, native),
  ];
  const amounts = exact
    ? [value / 2n, value - value / 2n]
    : [value, sum - value - fee];
  // Keep the recipient and sender change from occupying predictable slots.
  // Assign slots before proving and authenticating the encrypted deliveries.
  if (fee && (random(1)[0]! & 1)) {
    outs.reverse();
    amounts.reverse();
  }
  const keys = priv.map((n) => noteKeys(master, scope, n.tag));
  const ownerInputs = priv.map((n, i) =>
    join(keys[i]!.lattice, keys[i]!.serial, n.opening, u64(n.amount)),
  );
  const secret = join(
    fee ? u64(fee) : new Uint8Array(),
    ringBytes,
    u32(r.row),
    ...ownerInputs,
    ...outs.map((x) => x.pk),
    ...amounts.map(u64),
    random(32),
  );
  let result: Uint8Array | undefined;
  try {
    result = native.call(fee ? 7 : 4, secret);
    const serials = result.subarray(9882, 9946),
      proof = result.subarray(9946);
    if (!same(serials, join(...keys.map((k) => k.serial))))
      throw Error("native prover returned different input serials");
    const coins = [result.subarray(0, 4480), result.subarray(4480, 8960)];
    const openings = [result.subarray(8960, 9421), result.subarray(9421, 9882)];
    const publicOut = outs.map((o, i) =>
      join(
        o.pk,
        coins[i]!,
        withdraw && i === 0
          ? new Uint8Array(1605)
          : seal(o, scope, i, coins[i]!, openings[i]!, u64(amounts[i]!)),
      ),
    );
    const body = join(
      header(withdraw ? 3 : 2),
      sha3_384(ringBytes),
      ...r.refs.map(u32),
      serials,
      ...publicOut,
      proof,
      ...(withdraw ? [dest, u64(value), openings[0]!] : []),
    );
    return finish(body, keys, r.refs);
  } finally {
    secret.fill(0);
    for (const b of ownerInputs) b.fill(0);
    for (const k of keys) wipe(k);
    result?.fill(0);
  }
}
