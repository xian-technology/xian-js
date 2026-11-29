import { afterEach, expect, it } from "vitest";
import { b64, binary } from "../src/matrict/bytes.js";
const originalDecode = Object.getOwnPropertyDescriptor(
  Uint8Array,
  "fromBase64",
);
const originalEncode = Object.getOwnPropertyDescriptor(
  Uint8Array.prototype,
  "toBase64",
);
afterEach(() => {
  if (originalDecode)
    Object.defineProperty(Uint8Array, "fromBase64", originalDecode);
  if (originalEncode)
    Object.defineProperty(Uint8Array.prototype, "toBase64", originalEncode);
});

it.each(["native", "portable"])(
  "preserves exact canonical base64 rules with the %s codec",
  (mode) => {
    if (mode === "portable") {
      if (originalDecode)
        Object.defineProperty(Uint8Array, "fromBase64", {
          ...originalDecode,
          value: undefined,
        });
      if (originalEncode)
        Object.defineProperty(Uint8Array.prototype, "toBase64", {
          ...originalEncode,
          value: undefined,
        });
    }
    for (const [s, n] of [
      ["YQ  ", 1],
      ["YR==", 1],
      ["YXJ=", 2],
      ["YQ=\n", 1],
      ["-w==", 1],
      ["__==", 1],
      ["YWI", 2],
      ["Y=I=", 2],
    ] as const)
      expect(() => binary(s, n)).toThrow();
    for (const size of [0, 1, 2, 3, 31, 1605, 8064, 97241]) {
      const data = Uint8Array.from({ length: size }, (_, i) => i % 251);
      const encoded = Buffer.from(data).toString("base64");
      expect(b64(data)).toBe(encoded);
      expect(Buffer.from(binary(encoded, size)).equals(Buffer.from(data))).toBe(
        true,
      );
    }
  },
);
