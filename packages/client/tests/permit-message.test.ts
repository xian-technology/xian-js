import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { XIAN_PERMIT_MESSAGE_TAG, constructPermitMessage, verifyContractProof, type PermitTerms } from "../src/index.js";
import { activeSigner } from "./account-proof-vectors.js";

// Built by xian-py (tests/unit/test_permit_vectors.py); this is a byte-identical copy.
const FIXTURE = new URL("./fixtures/permit-messages.json", import.meta.url);
const SOURCE = new URL("../../../../xian-py/tests/fixtures/permit_messages.json", import.meta.url);
const VECTORS = JSON.parse(readFileSync(FIXTURE, "utf8"));

type Wire = Record<string, string | { integer: string } | { iso: string }>;
function terms(t: Wire): PermitTerms {
  const value = t.value as string | { integer: string };
  const deadline = t.deadline as string | { iso: string };
  return {
    chainId: t.chain_id as string,
    tokenContract: t.token_contract as string,
    owner: t.owner as string,
    spender: t.spender as string,
    value: typeof value === "string" ? value : BigInt(value.integer),
    deadline: typeof deadline === "string" ? deadline : new Date(deadline.iso),
    nonce: BigInt(t.nonce as string),
    context: t.context as string
  };
}

describe("XSC-002 permit messages", () => {
  it("match every message xian-py builds", () => {
    expect(XIAN_PERMIT_MESSAGE_TAG).toBe(VECTORS.tag);
    expect(VECTORS.accepted.length).toBeGreaterThan(10);
    for (const c of VECTORS.accepted) expect(constructPermitMessage(terms(c.terms)), c.name).toBe(c.message);
  });

  it("refuse every input xian-py refuses", () => {
    for (const c of VECTORS.rejected) expect(() => constructPermitMessage(terms(c.terms)), c.name).toThrow();
  });

  it("take plain decimals, small integer nonces and no other types", () => {
    const base = terms(VECTORS.accepted[0].terms);
    expect(constructPermitMessage({ ...base, nonce: 0 })).toBe(VECTORS.accepted[0].message);
    expect(constructPermitMessage({ ...base, value: { __fixed__: "2.50" } })).toBe(VECTORS.accepted[0].message);
    expect(constructPermitMessage({ ...base, context: undefined })).toBe(VECTORS.accepted[0].message);
    for (const bad of [
      { value: 2.5 },
      { value: true },
      { nonce: 1.5 },
      { nonce: -1 },
      { nonce: "1" },
      { deadline: new Date(Number.NaN) },
      { spender: 7 }
    ])
      expect(() => constructPermitMessage({ ...base, ...bad } as unknown as PermitTerms)).toThrow();
  });

  it.skipIf(!existsSync(SOURCE))("keep the copy identical to the xian-py fixture", () => {
    expect(readFileSync(FIXTURE, "utf8")).toBe(readFileSync(SOURCE, "utf8"));
  });

  it("sign permits as contract proofs for the token, on the signer's chain and account", () => {
    const owner = "cd".repeat(32);
    const { keys, signer } = activeSigner(owner, 4);
    const permit = { tokenContract: "con_token", spender: "con_dex", value: "1E+6", deadline: "2099-01-01 00:00:00", nonce: 2 };
    const signature = signer.signPermit(permit);
    const message = constructPermitMessage({ ...permit, chainId: "local-test", owner });
    expect(verifyContractProof(keys, 4, "con_token", owner, message, signature)).toBe(true);
    expect(verifyContractProof(keys, 4, "con_other", owner, message, signature)).toBe(false);
    const other = constructPermitMessage({ ...permit, chainId: "other-chain", owner });
    expect(verifyContractProof(keys, 4, "con_token", owner, other, signature)).toBe(false);
    expect(() => signer.signPermit({ ...permit, spender: "" })).toThrow(/token and spender/);
    if (!process.env.XIAN_ACCOUNT_PYTHON) return;
    // The token verifies what xian-py would build from the same terms.
    const code = `import sys,json
from datetime import datetime
from xian_accounts import hybrid
from xian_vm_core import verify_account_proof
from xian_py.permits import construct_permit_message
t=json.load(sys.stdin);k=t['keys'];s=bytes.fromhex(t['signature'])
m=construct_permit_message(chain_id='local-test',token_contract='con_token',owner=t['owner'],spender='con_dex',value='1E+6',deadline='2099-01-01 00:00:00',nonce=2)
assert verify_account_proof(bytes.fromhex(k['ed25519']),bytes.fromhex(k['ml_dsa_65']),4,'contract_proof',hybrid.contract_proof_payload('con_token',t['owner'],m),s)
print('ok')`;
    expect(
      execFileSync(process.env.XIAN_ACCOUNT_PYTHON, ["-c", code], {
        input: JSON.stringify({ keys, owner, signature }),
        encoding: "utf8"
      }).trim()
    ).toBe("ok");
  });
});
