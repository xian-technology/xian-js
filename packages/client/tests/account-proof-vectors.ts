import { readFileSync } from "node:fs";
import { HybridAccountSigner, generateHybridKeys, type HybridPublicKeys } from "../src/hybrid.js";

/** Shared hybrid account proof vectors, signed by the Python reference signer (xian_accounts). */
export const VECTORS = JSON.parse(
  readFileSync(
    new URL("../../../../xian-contracting/tests/fixtures/account_proofs.json", import.meta.url),
    "utf8"
  )
);

/** The case's frame with its change applied. */
export function frame(c: { frame: string; flip?: number }): string {
  const bytes = Buffer.from(VECTORS.frames[c.frame], "hex");
  if (c.flip !== undefined) bytes[c.flip < 0 ? bytes.length + c.flip : c.flip] ^= 1;
  return bytes.toString("hex");
}

/** A fresh active signer for `sender` at `epoch` on chain `local-test`. */
export function activeSigner(sender: string, epoch: number): { keys: HybridPublicKeys; signer: HybridAccountSigner } {
  const { public: keys, secret } = generateHybridKeys();
  const signer = new HybridAccountSigner(
    {
      version: 1,
      kind: "xian-account-backup",
      policy_version: 2,
      chain_id: "local-test",
      sender,
      record: { version: 1, epoch, active: keys, recovery: generateHybridKeys().public },
      role: "active",
      secret
    },
    2
  );
  return { keys, signer };
}
