import { gcm } from "@noble/ciphers/aes.js";
import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { assertUnicode } from "./runtime-wire.js";
import { sha256 } from "@noble/hashes/sha2.js";

export function requireBackupPassword(password: string): void {
  if (typeof password !== "string" || Array.from(password).length < 12)
    throw new Error("use a backup password of at least 12 characters");
}

const ITERATIONS = 600000;

/** PBKDF2-HMAC-SHA256 with a key of 32 bytes. */
export type BackupKeyDerivation = (password: Uint8Array, salt: Uint8Array, iterations: number) => Promise<Uint8Array>;
let ownDerivation: BackupKeyDerivation | null = null;

/**
 * For a runtime without WebCrypto but with a fast crypto of its own, such as
 * React Native: without it a backup key takes such a device up to a minute.
 */
export function setBackupKeyDerivation(derivation: BackupKeyDerivation | null): void {
  ownDerivation = derivation;
}

/** The clear text of a backup file. Its key follows from the password, so a wrong one shows here. */
export function openBackup(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  try {
    return gcm(key, iv, aad).decrypt(ciphertext);
  } catch {
    throw new Error("That password is not right.");
  }
}

/** Portable backup formats use the same fixed PBKDF2 parameters. */
export async function deriveBackupKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  assertUnicode(password);
  const input = new TextEncoder().encode(password);
  try {
    if (ownDerivation) return await ownDerivation(input, salt, ITERATIONS);
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return await pbkdf2Async(sha256, input, salt, { c: ITERATIONS, dkLen: 32 });
    const material = await subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    const bits = await subtle.deriveBits({
      name: "PBKDF2", hash: "SHA-256", iterations: ITERATIONS, salt: Uint8Array.from(salt),
    }, material, 256);
    return new Uint8Array(bits);
  } finally {
    input.fill(0);
  }
}
