import { createHash, pbkdf2Sync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

import { deriveBackupKey } from "../src/backup-key.js";
import { setBackupKeyDerivation } from "../src/index.js";

const PASSWORD = "käse und brot 🧀";
const SALT = new Uint8Array(16).fill(3);
const expected = new Uint8Array(pbkdf2Sync(PASSWORD, SALT, 600_000, 32, "sha256"));

afterEach(() => {
  setBackupKeyDerivation(null);
  vi.unstubAllGlobals();
});

it("derives the same key with WebCrypto and without", async () => {
  await expect(deriveBackupKey(PASSWORD, SALT)).resolves.toEqual(expected);
  vi.stubGlobal("crypto", {});
  await expect(deriveBackupKey(PASSWORD, SALT)).resolves.toEqual(expected);
}, 30_000);

it("hands the work to the runtime's own crypto when it was told of one", async () => {
  const seen: string[] = [];
  setBackupKeyDerivation(async (password, salt, iterations) => {
    seen.push(new TextDecoder().decode(password), String(iterations));
    return new Uint8Array(createHash("sha256").update(salt).digest());
  });
  await expect(deriveBackupKey(PASSWORD, SALT)).resolves.toEqual(new Uint8Array(createHash("sha256").update(SALT).digest()));
  expect(seen).toEqual([PASSWORD, "600000"]);
});
