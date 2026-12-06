import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { assertUnicode } from "./runtime-wire.js";
import { sha256 } from "@noble/hashes/sha2.js";

export function requireBackupPassword(password: string): void {
  if (typeof password !== "string" || Array.from(password).length < 12)
    throw new Error("use a backup password of at least 12 characters");
}

/** Portable backup formats use the same fixed PBKDF2 parameters. */
export async function deriveBackupKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  assertUnicode(password);
  const input = new TextEncoder().encode(password);
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return await pbkdf2Async(sha256, input, salt, { c: 600000, dkLen: 32 });
    const material = await subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    const bits = await subtle.deriveBits({
      name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt: Uint8Array.from(salt),
    }, material, 256);
    return new Uint8Array(bits);
  } finally {
    input.fill(0);
  }
}
