import { describe, expect, it } from "vitest";
import { archivedShieldedSyncHint, sameArchivedShieldedOwner, shieldedSyncHintFromViewingPrivateKey } from "../src/shielded.js";

const pq = {
  delivery_version: 3,
  chain_id: "local",
  owner_secret: "0x" + "00".repeat(31) + "01",
  ml_kem_768_seed: "11".repeat(64)
};

describe("historical shielded backups", () => {
  it("keeps full-scan receipts separate from indexed receipts", () => {
    expect(archivedShieldedSyncHint(pq)).toBeNull();
    const classic = { viewing_private_key: "22".repeat(32) };
    expect(archivedShieldedSyncHint(classic)).toBe(shieldedSyncHintFromViewingPrivateKey(classic.viewing_private_key));
  });

  it("keeps snapshots for different owners or chains separate when labels match", () => {
    const same = (changes: Record<string, unknown>) => sameArchivedShieldedOwner(
      JSON.stringify(pq), JSON.stringify({ ...pq, ...changes })
    );
    expect(same({ notes: [1] })).toBe(true);
    expect(same({ chain_id: "elsewhere" })).toBe(false);
    expect(same({ ml_kem_768_seed: "33".repeat(64) })).toBe(false);
  });

  it.each([
    { ...pq, viewing_private_key: "22".repeat(32) }, { ...pq, delivery_version: 4 },
    { ...pq, chain_id: "" }, { ...pq, ml_kem_768_seed: "" },
    { ...pq, owner_secret: "0x" + "00".repeat(32) },
    { suite: "other", viewing_private_key: "22".repeat(32) }
  ])("rejects incompatible archives", fields => {
    expect(() => archivedShieldedSyncHint(fields)).toThrow();
  });
});
