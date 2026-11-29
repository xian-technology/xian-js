import { sha3_256 } from "@noble/hashes/sha3.js";

import { bytesToHex, hexToBytes, utf8ToBytes } from "./encoding.js";
import { publicKeyFromPrivateKey } from "./ed25519.js";

const SYNC_HINT_PREFIX = utf8ToBytes("xian-zk-note-sync-v1");
const SYNC_HINT_BYTES = 12;

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

export function shieldedSyncHintFromViewingPublicKey(
  viewingPublicKey: string
): string {
  const digest = sha3_256(
    concatBytes(SYNC_HINT_PREFIX, hexToBytes(viewingPublicKey))
  );
  return `0x${bytesToHex(digest.slice(0, SYNC_HINT_BYTES))}`;
}

export function shieldedSyncHintFromViewingPrivateKey(
  viewingPrivateKey: string
): string {
  return shieldedSyncHintFromViewingPublicKey(
    publicKeyFromPrivateKey(viewingPrivateKey)
  );
}

const OWNER_FIELD_MODULUS =
  21888242871839275222246405745257275088548364400416034343698204186575808495617n;

function isArchivedOwnerSecret(value: unknown): boolean {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/u.test(value)) return false;
  const owner = BigInt(value);
  return owner > 0n && owner < OWNER_FIELD_MODULUS;
}

/** A null hint means this archived Groth16 wallet requires a full output scan. */
export function archivedShieldedSyncHint(snapshot: Record<string, unknown>): string | null {
  if ("suite" in snapshot) {
    throw new Error("unrecognized shielded wallet suite");
  }
  if ("delivery_version" in snapshot || "ml_kem_768_seed" in snapshot) {
    const { chain_id, owner_secret, ml_kem_768_seed } = snapshot;
    if (
      snapshot.delivery_version !== 3 ||
      "viewing_private_key" in snapshot ||
      typeof chain_id !== "string" ||
      !chain_id.length ||
      utf8ToBytes(chain_id).length > 255 ||
      !isArchivedOwnerSecret(owner_secret) ||
      typeof ml_kem_768_seed !== "string" ||
      !/^[0-9a-f]{128}$/u.test(ml_kem_768_seed)
    ) {
      throw new Error("invalid version 3 shielded wallet snapshot");
    }
    return null;
  }
  if (typeof snapshot.viewing_private_key !== "string" || !snapshot.viewing_private_key) {
    throw new Error("shielded wallet snapshot must contain viewing_private_key");
  }
  return shieldedSyncHintFromViewingPrivateKey(snapshot.viewing_private_key);
}

/** Compare the custody fields of two previously validated, decrypted snapshots. */
export function sameArchivedShieldedOwner(left: string, right: string): boolean {
  const a = JSON.parse(left);
  const b = JSON.parse(right);
  return (
    typeof a?.owner_secret === "string" &&
    a.owner_secret === b?.owner_secret &&
    a.asset_id === b.asset_id &&
    a.delivery_version === b.delivery_version &&
    a.chain_id === b.chain_id &&
    a.ml_kem_768_seed === b.ml_kem_768_seed &&
    a.viewing_private_key === b.viewing_private_key
  );
}
