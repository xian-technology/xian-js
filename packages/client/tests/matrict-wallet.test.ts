import { describe, expect, it } from "vitest";
import { executeMatRiCTWallet } from "../src/matrict/index.js";

const scope = {
  chain_id: "private-development",
  pool: "con_native_shielded_pool",
  pool_id: "ac".repeat(32),
};
describe("private XIAN wallet backup", () => {
  it("requires twelve Unicode characters for a new backup", async () => {
    const request = { version: 1 as const, op: "create" as const, scope };
    const result = await executeMatRiCTWallet({ ...request, password: "🔑".repeat(11) });
    expect(result).toEqual({ ok: false, error: "use a backup password of at least 12 characters" });
    expect((await executeMatRiCTWallet({ ...request, password: "🔑".repeat(12) })).ok).toBe(true);
  });

  it("can restore a short-password v1 backup created by the previous SDK", async () => {
    const backup = {
      format: "xian-matrict-wallet-v1" as const,
      salt: "lWdcfNqLdVo/j/aiyULgQQ==",
      nonce: "qC+ux9OCaiOyRbJY",
      ciphertext: "hGvLcAbkEKUTCZpPE0naZx2tK9x2UHWNVmevcoC44HFyraAxWngFZoxOBx1yDwd8DQcnWfaRT9AUtvSt6zDWUSJ210tEtKCC0shI0ovg22QSxRoOWYCEjZYntK1bi/9y+jkcCObW464OsYY84NCSmHcuQZSwYCjp3DPgUx/5g9I9gRB+bDaW8JsCl0du0Pkhh/oT2MTp4a4u6zv8C1HWR0Wpgw8IRWcUpG/X0CFy2PX7tqKaEXcv8hA5+87IbZMmpE7mPUPhyf+izooc7Iz5oHMoCpJKhbZk7cGWoQT5",
    };
    const restored = await executeMatRiCTWallet({ version: 1, op: "restore", scope, password: "old", backup });
    expect(restored).toMatchObject({ ok: true, backup, balance: "0" });
  });

  it("recovers only within its original pool and rejects a wrong password", async () => {
    const request = {
      version: 1 as const,
      scope,
      password: "test-only password",
    };
    const created = await executeMatRiCTWallet(
      { ...request, op: "create" },
      {},
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const restore = {
      ...request,
      op: "restore" as const,
      backup: created.backup,
    };
    expect((await executeMatRiCTWallet(restore, {})).ok).toBe(true);
    expect(
      (await executeMatRiCTWallet({ ...restore, password: "wrong" }, {})).ok,
    ).toBe(false);
    expect(
      (
        await executeMatRiCTWallet(
          { ...restore, scope: { ...scope, pool_id: "ef".repeat(32) } },
          {},
        )
      ).ok,
    ).toBe(false);
  }, 60_000);
});

it("accepts only the verifier's nonzero pool IDs and bounded UTF-8 chain IDs", async () => {
  const base = {
    version: 1 as const,
    op: "create" as const,
    password: "scope test password",
    scope,
  };
  for (const invalid of [
    { ...scope, chain_id: "é".repeat(26) },
    { ...scope, pool_id: "00".repeat(32) },
  ])
    expect((await executeMatRiCTWallet({ ...base, scope: invalid })).ok).toBe(
      false,
    );
  expect(
    (
      await executeMatRiCTWallet({
        ...base,
        scope: { ...scope, chain_id: "é".repeat(25) },
      })
    ).ok,
  ).toBe(true);
});

it("requires the packaged local prover digest",async()=>{
  const {createMatRiCTProver}=await import("../src/matrict/prover.js");
  await expect(createMatRiCTProver(new Uint8Array(8))).rejects.toThrow("untrusted MatRiCT prover bytes");
});
