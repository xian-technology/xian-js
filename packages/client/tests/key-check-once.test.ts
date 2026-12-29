import { expect, it, vi } from "vitest";
import { accountBackupFromMaster, createAccountMaster, exportAccountMaster, parseAccountMaster } from "../src/account-master.js";
import { parseAccountBackup } from "../src/hybrid.js";
import { CHAIN, World } from "./strict-world.js";

const work = vi.hoisted(() => ({ keygen: 0, sign: 0 }));
vi.mock("@noble/post-quantum/ml-dsa.js", async (load) => {
  const real = await load<typeof import("@noble/post-quantum/ml-dsa.js")>();
  const { keygen, sign } = real.ml_dsa65;
  return { ...real, ml_dsa65: { ...real.ml_dsa65,
    keygen: (...args: Parameters<typeof keygen>) => { work.keygen++; return keygen(...args); },
    sign: (...args: Parameters<typeof sign>) => { work.sign++; return sign(...args); } } };
});

it("checks stored keys once, not at every look: a phone needs a third of a second for each", async () => {
  const world = new World(), account = createAccountMaster(CHAIN, undefined, 0, undefined, 2);
  Object.assign(world, { record: account.record, listed: null });
  await world.vault.importActive(accountBackupFromMaster(account, "active"));
  await world.vault.confirmKeyChange(account.sender, await exportAccountMaster(await world.vault.prepareKeyChange(account.sender), "password of the file"), "password of the file");
  Object.assign(work, { keygen: 0, sign: 0 });
  for (let look = 0; look < 3; look++)
    expect(await world.vault.keyChangeStatus(account.sender)).toMatchObject({ state: "from_file", again: { keys: "saved" } });
  expect(work).toEqual({ keygen: 0, sign: 0 });
});

it("refuses changed keys, also those of an account whose keys were right before", () => {
  const master = createAccountMaster(CHAIN, "ab".repeat(32), 1, undefined, 2), other = createAccountMaster(CHAIN, "ab".repeat(32), 1, undefined, 2);
  const backup = accountBackupFromMaster(master, "active"), wrong = accountBackupFromMaster(other, "active");
  expect(parseAccountMaster(master)).toEqual(master);
  expect(parseAccountBackup(backup)).toEqual(backup);
  for (let time = 0; time < 2; time++) {
    expect(() => parseAccountMaster({ ...master, master_seed: other.master_seed })).toThrow("master does not match account keys");
    expect(() => parseAccountMaster({ ...master, record: other.record })).toThrow("master does not match account keys");
    expect(() => parseAccountMaster({ ...master, sender: "cd".repeat(32) })).toThrow("master does not match account keys");
    expect(() => parseAccountBackup({ ...backup, secret: wrong.secret })).toThrow();
    expect(() => parseAccountBackup({ ...backup, secret: { ...backup.secret, ml_dsa_65: wrong.secret.ml_dsa_65 } })).toThrow();
    expect(() => parseAccountBackup({ ...backup, role: "recovery" })).toThrow();
  }
});
