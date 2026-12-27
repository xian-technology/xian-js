import { describe, expect, it } from "vitest";

import { displayName, maybeDate, shortAddress, toNumber } from "../src/index";

describe("@xian-tech/web-kit format helpers", () => {
  it("normalizes numeric values from runtime shapes", () => {
    expect(toNumber(null)).toBe(0);
    expect(toNumber(true)).toBe(1);
    expect(toNumber("12.5")).toBe(12.5);
    expect(toNumber("not-a-number")).toBe(0);
  });

  it("shows a name from a stranger without hidden characters and never too long", () => {
    expect(displayName("XIAN\u200b\u202egnp.\u0000")).toBe("XIANgnp.");
    expect(displayName(" Two\n\n words ")).toBe("Two words");
    expect(displayName("\u200b\u2066 ")).toBe("");
    expect(displayName("\u{1f40d}".repeat(50), 4)).toBe("\u{1f40d}\u{1f40d}\u{1f40d}\u2026");
    expect(displayName("L".repeat(40))).toHaveLength(40);
    expect(displayName("L".repeat(41))).toHaveLength(40);
  });

  it("shortens addresses with configurable head and tail lengths", () => {
    expect(shortAddress("abcdef1234567890", 4, 3)).toBe("abcd…890");
    expect(shortAddress(null)).toBe("—");
  });

  it("decodes Xian runtime datetime objects", () => {
    expect(
      maybeDate({ __time__: [2026, 5, 29, 12, 30, 15, 123000] })?.toISOString()
    ).toBe("2026-05-29T12:30:15.123Z");
  });

  it("interprets offset-free contract timestamps as UTC and preserves explicit offsets", () => {
    expect(maybeDate("2026-09-11 01:50:05.688833")?.toISOString()).toBe("2026-09-11T01:50:05.688Z");
    expect(maybeDate("2026-09-11T01:50:05")?.toISOString()).toBe("2026-09-11T01:50:05.000Z");
    expect(maybeDate("2026-09-11T03:50:05+02:00")?.toISOString()).toBe("2026-09-11T01:50:05.000Z");
    expect(maybeDate("2026-09-11T01:50:05Z")?.toISOString()).toBe("2026-09-11T01:50:05.000Z");
    expect(maybeDate("not a timestamp")).toBeNull();
  });
});
