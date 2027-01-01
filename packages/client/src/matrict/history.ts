import { historyHash } from "./history-hash.js";
import { binary, fixedHex, hex, join, read64, same, MAX } from "./bytes.js";
import {
  noteKeys,
  noteMac,
  open,
  wipe,
  type Cache,
  type State,
} from "./crypto.js";
import type { MatRiCTHistory, MatRiCTProver } from "./types.js";

import { noteOrigins } from "./ring.js";

export interface Owned {
  index: number;
  amount: bigint;
  opening: Uint8Array;
  tag: Uint8Array;
  serial: string;
}
export interface Scan {
  origins: number[];
  owned: Owned[];
  notes: Uint8Array[];
  publicKeys: Set<string>;
  cache: Cache;
}
const keyId = (pk: Uint8Array) => hex(historyHash().update(pk).digest());
export function alreadyEnrolled(scan: Scan, pk: Uint8Array) {
  return scan.publicKeys.has(keyId(pk));
}

function recoverOwnedNote(
  master: Uint8Array,
  scope: Uint8Array,
  pk: Uint8Array,
  coin: Uint8Array,
  packet: Uint8Array,
  index: number,
  slot: number,
  spent: Set<string>,
  native: MatRiCTProver,
): Owned | undefined {
  const tag = packet.subarray(0, 32);
  if (!same(tag.subarray(16), noteMac(master, scope, tag.subarray(0, 16))))
    return;
  const k = noteKeys(master, scope, tag),
    serial = hex(k.serial);
  let plain: Uint8Array | undefined;
  try {
    if (spent.has(serial)) return;
    const descriptorSeed = join(k.lattice, k.serial);
    try {
      if (!same(pk, native.call(1, descriptorSeed))) return;
    } finally {
      descriptorSeed.fill(0);
    }
    // An arbitrary sender may post an unreadable delivery. Such an output cannot be credited.
    try {
      plain = open(k, scope, slot, pk, coin, packet);
    } catch {
      return;
    }
    const amount = read64(plain, 461);
    if (amount > MAX) return;
    const opening = plain.subarray(0, 461),
      arg = join(plain.subarray(461), opening);
    let valid = false;
    try {
      valid = same(coin, native.call(3, arg));
    } catch {
      return;
    } finally {
      arg.fill(0);
    }
    if (valid)
      return {
        index,
        amount,
        opening: opening.slice(),
        tag: tag.slice(),
        serial,
      };
  } finally {
    wipe(k);
    plain?.fill(0);
  }
}

export function scanHistory(
  history: MatRiCTHistory | undefined,
  scope: Uint8Array,
  master: Uint8Array,
  state: State,
  native: MatRiCTProver,
): Scan {
  const old = state.cache;
  if (
    !history ||
    !Number.isSafeInteger(history.height) ||
    history.height < 1 ||
    !Array.isArray(history.notes) ||
    !Array.isArray(history.spent) ||
    history.notes.length > 0xffffffff
  )
    throw Error("complete finalized pool history required");
  const origins = noteOrigins(
    history.notes.map((n) => n.delivery?.output_index),
  );
  fixedHex(history.block_hash, 32);
  if (
    history.height < old.height ||
    history.notes.length < old.note_total ||
    history.spent.length < old.spent_total ||
    (history.height === old.height && history.block_hash !== old.block_hash)
  )
    throw Error("finalized wallet history rolled back");
  const spent = new Set<string>(),
    spentHash = historyHash(),
    notesHash = historyHash();
  for (const [i, serial] of history.spent.entries()) {
    const serialBytes = fixedHex(serial, 32);
    if (spent.has(serial)) throw Error("duplicate finalized serial");
    spent.add(serial);
    spentHash.update(serialBytes);
    if (
      i + 1 === old.spent_total &&
      hex(spentHash.clone().digest()) !== old.spent_hash
    )
      throw Error("finalized serial history changed");
  }
  const owned: Owned[] = [],
    notes: Uint8Array[] = [],
    publicKeys = new Set<string>();
  for (const [i, record] of history.notes.entries()) {
    if (
      !record ||
      (record.delivery?.output_index !== 0 &&
        record.delivery?.output_index !== 1)
    )
      throw Error("invalid committed output ordinal");
    const data = binary(record.note, 8064),
      packet = binary(record.delivery.packet, 1605),
      pk = data.subarray(0, 3584),
      coin = data.subarray(3584);
    const pkHash = keyId(pk);
    if (publicKeys.has(pkHash)) throw Error("duplicate finalized note key");
    publicKeys.add(pkHash);
    notes.push(data);
    notesHash
      .update(data)
      .update(Uint8Array.of(record.delivery.output_index))
      .update(packet);
    if (
      i + 1 === old.note_total &&
      hex(notesHash.clone().digest()) !== old.notes_hash
    )
      throw Error("finalized note history changed");
    const note = recoverOwnedNote(
      master,
      scope,
      pk,
      coin,
      packet,
      i,
      record.delivery.output_index,
      spent,
      native,
    );
    if (note) owned.push(note);
  }
  const cache: Cache = {
    height: history.height,
    block_hash: history.block_hash,
    balance: owned.reduce((a, n) => a + n.amount, 0n).toString(),
    note_count: owned.length,
    note_total: notes.length,
    spent_total: spent.size,
    notes_hash: hex(notesHash.digest()),
    spent_hash: hex(spentHash.digest()),
  };
  if (
    old.height === cache.height &&
    (cache.note_total !== old.note_total ||
      cache.spent_total !== old.spent_total)
  )
    throw Error("finalized state changed at the same block");
  return { origins, owned, notes, publicKeys, cache };
}
