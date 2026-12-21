import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { HybridAccountSigner, generateHybridKeys, verifyContractProof } from "../src/hybrid.js";

// Signed by the Python reference signer (xian_accounts); the VM verifies the same file.
const VECTORS = JSON.parse(
  readFileSync(
    new URL("../../../../xian-contracting/tests/fixtures/account_proofs.json", import.meta.url),
    "utf8"
  )
);
const proof = VECTORS.contract_proof as { contract: string; owner: string; message: string };

function frame(c: { frame: string; flip?: number }): string {
  const bytes = Buffer.from(VECTORS.frames[c.frame], "hex");
  if (c.flip !== undefined) bytes[c.flip < 0 ? bytes.length + c.flip : c.flip] ^= 1;
  return bytes.toString("hex");
}

describe("contract proofs", () => {
  it("verify exactly the shared contract proof vectors", () => {
    const cases = VECTORS.cases.filter(
      (c: { role: string; contract?: string }) => c.role === "contract_proof" && c.contract
    );
    expect(cases.length).toBe(6);
    for (const c of cases)
      expect(
        verifyContractProof(VECTORS.keys, BigInt(c.epoch), c.contract, proof.owner, proof.message, frame(c)),
        c.name
      ).toBe(c.valid);
  });

  it("bind the verifying contract, the role and the epoch", () => {
    const { public: keys, secret } = generateHybridKeys();
    const owner = "cd".repeat(32);
    const signer = new HybridAccountSigner(
      {
        version: 1,
        kind: "xian-account-backup",
        policy_version: 2,
        chain_id: "local-test",
        sender: owner,
        record: { version: 1, epoch: 4, active: keys, recovery: generateHybridKeys().public },
        role: "active",
        secret
      },
      2
    );
    const signature = signer.signContractProof("con_token", "permit:1");
    expect(verifyContractProof(keys, 4, "con_token", owner, "permit:1", signature)).toBe(true);
    expect(verifyContractProof(keys, 4, "con_other", owner, "permit:1", signature)).toBe(false);
    expect(verifyContractProof(keys, 5, "con_token", owner, "permit:1", signature)).toBe(false);
    expect(verifyContractProof(keys, 4, "con_token", owner, "permit:2", signature)).toBe(false);
    expect(() => signer.signContractProof("", "permit:1")).toThrow(/contract/);
  });

  it.skipIf(!process.env.XIAN_ACCOUNT_PYTHON)("verify in the VM verifier only for their contract and role", () => {
    const { public: keys, secret } = generateHybridKeys();
    const owner = "ef".repeat(32);
    const signer = new HybridAccountSigner(
      {
        version: 1,
        kind: "xian-account-backup",
        policy_version: 2,
        chain_id: "local-test",
        sender: owner,
        record: { version: 1, epoch: 9, active: keys, recovery: generateHybridKeys().public },
        role: "active",
        secret
      },
      2
    );
    const signature = signer.signContractProof("con_token", "permit:é");
    const code = `import sys,json
from xian_accounts import hybrid
from xian_vm_core import verify_account_proof
t=json.load(sys.stdin);k=t['keys'];s=bytes.fromhex(t['signature'])
ed,pq=bytes.fromhex(k['ed25519']),bytes.fromhex(k['ml_dsa_65'])
def ok(contract,role,epoch=9): return verify_account_proof(ed,pq,epoch,role,hybrid.contract_proof_payload(contract,t['owner'],t['message']),s)
assert ok('con_token','contract_proof')
assert not ok('con_other','contract_proof')
assert not ok('con_token','transaction')
assert not ok('con_token','contract_proof',10)
assert hybrid.verify(hybrid.PublicKeys(ed,pq),9,hybrid.contract_proof_payload('con_token',t['owner'],t['message']),s,role='contract_proof')
print('ok')`;
    expect(
      execFileSync(process.env.XIAN_ACCOUNT_PYTHON!, ["-c", code], {
        input: JSON.stringify({ keys, owner, message: "permit:é", signature }),
        encoding: "utf8"
      }).trim()
    ).toBe("ok");
  });
});
