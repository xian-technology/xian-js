import { hexToBytes } from "./encoding.js";

export function exactFields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new Error("unexpected account fields");
  }
}

export function accountBytes(value: unknown, size: number): Uint8Array {
  if (typeof value !== "string" || value.length !== size * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error("invalid account key encoding");
  }
  return hexToBytes(value);
}
