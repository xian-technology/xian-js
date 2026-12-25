import { expect, it } from "vitest";
import type { Owned } from "../src/matrict/history.js";
import { inputs, spendable } from "../src/matrict/records.js";

const notes = (...amounts: bigint[]): Owned[] =>
  amounts.map((amount, index) => ({ index, amount, opening: new Uint8Array(), tag: new Uint8Array(), serial: String(index) }));

it("tells the two largest notes together, and nothing for a single one", () => {
  expect(spendable(notes(5n, 20n, 7n))).toBe(27n);
  expect(spendable(notes(0n, 22n))).toBe(22n);
  expect(spendable(notes(22n))).toBe(0n);
  expect(spendable([])).toBe(0n);
});

it("takes the smallest pair that covers the amount", () => {
  expect(inputs(notes(5n, 20n, 7n), 12n).map((n) => n.amount)).toEqual([5n, 7n]);
  expect(inputs(notes(0n, 22n), 1n).map((n) => n.amount)).toEqual([0n, 22n]);
});

it("tells why the notes cannot pay an amount", () => {
  const reason = (amounts: bigint[], target: bigint) => () => inputs(notes(...amounts), target);
  expect(reason([5n, 6n], 12n)).toThrow("private balance does not cover this amount");
  expect(reason([], 1n)).toThrow("private balance does not cover this amount");
  expect(reason([22n], 23n)).toThrow("private balance does not cover this amount");
  expect(reason([22n], 22n)).toThrow("a second private note is required");
  expect(reason([5n, 6n, 7n], 14n)).toThrow("no two private notes cover this amount");
});
