import { sha3_384 } from "@noble/hashes/sha3.js";
import {
  binary,
  hex,
  join,
  OUTPUT,
  PAY_BODY,
  PAY_BYTES,
  same,
  scopeBytes,
} from "./bytes.js";
import { checkAttestation } from "./crypto.js";
import { inspect } from "./records.js";
import type { MatRiCTHistory, MatRiCTProver, MatRiCTScope } from "./types.js";

const keySize = 3584,
  noteSize = 8064,
  ringSize = 100;
const references = 5 + 48,
  serials = references + ringSize * 4;
const first = serials + 64,
  second = first + OUTPUT;

function resolveRing(record: Uint8Array, history: MatRiCTHistory) {
  const view = new DataView(record.buffer, record.byteOffset);
  const indices = Array.from({ length: ringSize }, (_, i) =>
    view.getUint32(references + 4 * i, true),
  );
  if (new Set(indices).size !== ringSize)
    throw Error("Duplicate payment reference");
  const ring = join(
    ...indices.map((i) => {
      const row = history.notes[i];
      if (!row) throw Error("Missing payment reference");
      return binary(row.note, noteSize);
    }),
  );
  if (!same(sha3_384(ring), record.subarray(5, references)))
    throw Error("Payment ring does not match the ledger");
  return ring;
}

function checkOutputs(
  record: Uint8Array,
  history: MatRiCTHistory,
  prover: MatRiCTProver,
) {
  const keys = [first, second].map((start) => {
    if (!record.subarray(start + noteSize, start + OUTPUT).some(Boolean))
      throw Error("Missing payment delivery");
    const pk = record.subarray(start, start + keySize);
    prover.call(6, pk);
    return pk;
  });
  const [a, b] = [keys[0]!, keys[1]!];
  if (same(a, b)) throw Error("Duplicate payment key");
  for (const row of history.notes) {
    const key = binary(row.note, noteSize).subarray(0, keySize);
    if (same(a, key) || same(b, key))
      throw Error("Payment key already enrolled");
  }
  return join(a, b);
}

/** Sponsor-side preflight. Pass a complete, verified public snapshot.
 * This never needs spending keys or a simulation. Final execution is authoritative. */
export function verifySponsorablePayment(
  record: string,
  scope: MatRiCTScope,
  history: MatRiCTHistory,
  prover: MatRiCTProver,
) {
  const info = inspect(record);
  if (info.operation !== "pay")
    throw Error("Sponsorship requires a private payment");
  const data = binary(record, PAY_BYTES),
    network = scopeBytes(scope);
  if (
    same(
      data.subarray(serials, serials + 32),
      data.subarray(serials + 32, first),
    )
  )
    throw Error("Duplicate payment serial");
  const body = data.subarray(0, PAY_BODY);
  for (let slot = 0; slot < 2; slot++) {
    const start = serials + 32 * slot;
    const serial = data.subarray(start, start + 32);
    if (history.spent.includes(hex(serial)))
      throw Error("Payment already spent");
    const offset = PAY_BODY + slot * 5261;
    checkAttestation(
      network,
      slot,
      body,
      serial,
      data.subarray(offset, offset + 5261),
    );
  }
  const ring = resolveRing(data, history);
  const keys = checkOutputs(data, history, prover);
  prover.call(
    5,
    join(
      ring,
      keys,
      data.subarray(first + keySize, first + noteSize),
      data.subarray(second + keySize, second + noteSize),
      data.subarray(serials, first),
      data.subarray(second + OUTPUT, PAY_BODY),
    ),
  );
  return info;
}
