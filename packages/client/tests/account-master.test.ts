import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { AccountTransitionDraft, canonicalAccountJson, HybridAccountSigner, parseAccountBackup,
  verifyAccountAuthorization } from "../src/hybrid.js";
import { MasterAccountTransitionDraft, accountBackupFromMaster, createAccountMaster,
  importAccountMaster, readAccountCredential } from "../src/account-master.js";
import { AccountVault, type AccountVaultState } from "../src/account-vault.js";
import { Ed25519Signer } from "../src/ed25519.js";

const password = "long enough password";
const seed = "23".repeat(32), sender = new Ed25519Signer(seed).address;
const payload = (d: AccountTransitionDraft, operation = "enroll") => ({
  sender, chain_id: "local-test", nonce: 0, chi_supplied: 1000,
  contract: "_accounts", function: operation, kwargs: { record: d.active.record },
});
describe("one master account backup", { timeout: 60000 }, () => {
  it("reopens one backup, rejects role-only verification, and detects draft changes", async () => {
    const d = new MasterAccountTransitionDraft("local-test", sender, 0);
    expect(() => d.sign(payload(d), seed)).toThrow(/master/);
    for (const role of ["active", "recovery"] as const)
      await d.verifyBackup(role, await d.exportBackup(role, "long enough password"), "long enough password");
    expect(d.ready).toBe(false);
    await expect(d.exportMasterBackup("")).rejects.toThrow(/password/);
    const file = await d.exportMasterBackup(password);
    await d.verifyMasterBackup(file, password);
    const tx = d.sign(payload(d), seed);
    expect(verifyAccountAuthorization(d.active.record.active, 0, tx.payload, tx.metadata.auth!.active_proof!, "new_active")).toBe(true);
    const plaintext = canonicalAccountJson(await importAccountMaster(file, password));
    await expect(importAccountMaster(plaintext, password)).rejects.toThrow();
    await expect(readAccountCredential(plaintext, password, "recovery")).rejects.toThrow();
    await expect(readAccountCredential(canonicalAccountJson(d.recovery), password, "recovery")).rejects.toThrow();
    await expect(d.verifyMasterBackup(plaintext, password)).rejects.toThrow(/encrypted/);
    expect(d.ready).toBe(false);
    await d.verifyMasterBackup(file, password);
    d.active.sender = "ff".repeat(32);
    expect(d.ready).toBe(false);
  });
  it("binds derivation to chain, sender, epoch, role and algorithm", () => {
    const m = createAccountMaster("local-test", sender, 7, "01".repeat(32));
    const a = accountBackupFromMaster(m, "active"), r = accountBackupFromMaster(m, "recovery");
    expect(new Set([a.secret.ed25519_seed, a.secret.ml_dsa_65, r.secret.ed25519_seed, r.secret.ml_dsa_65]).size).toBe(4);
    for (const other of [createAccountMaster("other", sender, 7, m.master_seed),
      createAccountMaster("local-test", "aa".repeat(32), 7, m.master_seed),
      createAccountMaster("local-test", sender, 8, m.master_seed)])
      expect(other.record).not.toEqual(m.record);
    expect(createHash("sha256").update(canonicalAccountJson(m)).digest("hex")).toBe("81216d19902e3c8d451412a802b9d2e4504e8c0f74ee113b346d1dce36e4f284");
    expect(() => parseAccountBackup({ ...a, version: 1 })).toThrow();
  });
  it("imports encrypted master and role backups", async () => {
    const d = new MasterAccountTransitionDraft("local-test", sender, 0);
    const file = await d.exportMasterBackup("long enough password");
    await expect(importAccountMaster(file, "wrong")).rejects.toThrow();
    expect(await readAccountCredential(file, "long enough password", "active")).toEqual(d.active);
    expect(await readAccountCredential(file, "long enough password", "recovery")).toEqual(d.recovery);
    const old = new AccountTransitionDraft("local-test", sender, 0);
    const oldFile = await old.exportBackup("recovery", "long enough password");
    expect(await readAccountCredential(oldFile, "long enough password", "recovery")).toEqual(old.recovery);
    await expect(readAccountCredential(oldFile, "long enough password", "active")).rejects.toThrow(/role/);
    await expect(importAccountMaster(JSON.stringify({ ...JSON.parse(file), iterations: 1e9 }), password)).rejects.toThrow(/invalid/);
  });
  it.each(["rotate", "recover"] as const)("%s needs current recovery authority and stores only active children", async operation => {
    let state: AccountVaultState | null = null, record: unknown = null;
    const vault = new AccountVault({ load: async () => state, save: async s => { state = structuredClone(s); } }, {
      getChainId: async () => "local-test", getNonce: async () => 0,
      getState: async (_, variable) => variable === "policy" ? { version: 1, enrollment_open: true, transition_chi: 1000 } : record,
      broadcastTx: async tx => { record = tx.payload.kwargs.record; return { admission: "accepted" } as never; },
    });
    const old = await vault.begin(sender, "enroll"), file = await old.exportMasterBackup(password);
    await old.verifyMasterBackup(file, password); await vault.submit(old, "enroll", seed); await vault.reconcile(sender);
    expect(canonicalAccountJson(state)).not.toContain((await importAccountMaster(file, password)).master_seed);
    expect(canonicalAccountJson(state)).not.toContain(old.recovery.secret.ml_dsa_65);
    const next = await vault.begin(sender, operation), nextFile = await next.exportMasterBackup(password);
    await next.verifyMasterBackup(nextFile, password);
    const recovery = await readAccountCredential(file, password, "recovery");
    const tx = next.sign(payload(next, operation), recovery);
    expect(verifyAccountAuthorization(old.recovery.record.recovery, 0, tx.payload, tx.metadata.auth!.signature, "authority")).toBe(true);
    await expect(vault.submit(next, operation, old.active)).rejects.toThrow(/authority/);
    await vault.submit(next, operation, recovery); await vault.reconcile(sender);
    await expect(vault.importActive(await readAccountCredential(file, password, "active"))).rejects.toThrow(/committed/);
    await vault.importActive(await readAccountCredential(nextFile, password, "active"));
    const active = await vault.active(sender);
    expect(new HybridAccountSigner(active).getAddress()).toBe(sender);
    expect(BigInt(active.record.epoch)).toBe(1n);
    expect(canonicalAccountJson(state)).not.toContain((await importAccountMaster(nextFile, password)).master_seed);
  });
});

it("creates and restores a native account without a legacy authority", async () => {
  const draft = MasterAccountTransitionDraft.create("local-test");
  const file = await draft.exportMasterBackup(password);
  await draft.verifyMasterBackup(file, password);
  const master = await importAccountMaster(file, password);
  expect(master.version).toBe(2);
  expect(accountBackupFromMaster(master, "active")).toEqual(draft.active);
  const p = { chain_id: "local-test", sender: draft.active.sender, nonce: 0, chi_supplied: 1000,
    contract: "_accounts", function: "create", kwargs: { record: draft.active.record } };
  const auth = draft.sign(p).metadata.auth!;
  expect(Object.keys(auth).sort()).toEqual(["recovery_proof", "scheme", "signature"]);
  expect(auth.scheme).toBe("xian_account_create_v1");
  expect(verifyAccountAuthorization(master.record.active, 0, p, auth.signature, "new_active")).toBe(true);
  expect(verifyAccountAuthorization(master.record.recovery, 0, p, auth.recovery_proof!, "new_recovery")).toBe(true);
});
