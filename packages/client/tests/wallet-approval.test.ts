import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { verifyWalletApproval } from "../src/hybrid.js";
import { VECTORS, activeSigner, frame } from "./account-proof-vectors.js";

// Signed by the Python reference signer (xian_accounts); xian-py and the wallet CLI verify the same file.
describe("wallet approvals", () => {
  it("verify exactly the shared wallet approval vectors", () => {
    const cases = VECTORS.cases.filter(
      (c: { role: string; proposal_id?: string }) => c.role === "wallet_approval" && c.proposal_id
    );
    expect(cases.length).toBe(6);
    for (const c of cases)
      expect(verifyWalletApproval(VECTORS.keys, BigInt(c.epoch), c.proposal_id, frame(c)), c.name).toBe(c.valid);
  });

  it("bind the proposal, the role and the epoch", () => {
    const { keys, signer } = activeSigner("cd".repeat(32), 4);
    const proposal = "AB".repeat(32);
    const signature = signer.signWalletApproval(proposal);
    expect(verifyWalletApproval(keys, 4, proposal, signature)).toBe(true);
    expect(verifyWalletApproval(keys, 4, "AC".repeat(32), signature)).toBe(false);
    expect(verifyWalletApproval(keys, 5, proposal, signature)).toBe(false);
    // A contract proof over other bytes never reads as an approval either.
    expect(verifyWalletApproval(keys, 4, proposal, signer.signContractProof("con_token", "m"))).toBe(false);
    for (const bad of ["ab".repeat(32), "AB".repeat(31), "XY".repeat(32)])
      expect(() => signer.signWalletApproval(bad)).toThrow(/proposal ID/);
  });

  it.skipIf(!process.env.XIAN_ACCOUNT_PYTHON)("verify in the Python signer and the vm-core verifier only as approvals", () => {
    const { keys, signer } = activeSigner("ef".repeat(32), 9);
    const proposal = "0F".repeat(32);
    const signature = signer.signWalletApproval(proposal);
    const code = `import sys,json
from xian_accounts import hybrid
from xian_vm_core import verify_account_proof
t=json.load(sys.stdin);k=t['keys'];s=bytes.fromhex(t['signature'])
ed,pq=bytes.fromhex(k['ed25519']),bytes.fromhex(k['ml_dsa_65'])
def ok(proposal,role,epoch=9): return verify_account_proof(ed,pq,epoch,role,hybrid.wallet_approval_payload(proposal),s)
assert ok(t['proposal'],'wallet_approval')
assert not ok('F0'*32,'wallet_approval')
assert not ok(t['proposal'],'transaction')
assert not ok(t['proposal'],'wallet_approval',10)
assert hybrid.verify(hybrid.PublicKeys(ed,pq),9,hybrid.wallet_approval_payload(t['proposal']),s,role='wallet_approval')
print('ok')`;
    expect(
      execFileSync(process.env.XIAN_ACCOUNT_PYTHON!, ["-c", code], {
        input: JSON.stringify({ keys, proposal, signature }),
        encoding: "utf8"
      }).trim()
    ).toBe("ok");
  });
});
