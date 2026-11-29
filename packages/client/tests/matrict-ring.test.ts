import { describe, expect, it } from "vitest";
import { noteOrigins, selectRing } from "../src/matrict/ring.js";

describe("candidate-pair selection", () => {
  const ordinals = [
    1,
    1,
    ...Array.from({ length: 55 }, () => [0, 1]).flat(),
    1,
  ];
  const groups = noteOrigins(ordinals);
  it.each([
    [2, 3, true],
    [1, 2, false],
    [0, 1, false],
  ])("matches provenance in every disjoint row", (a, b, siblings) => {
    for (let i = 0; i < 8; i++) {
      const { refs, row } = selectRing(groups, [a as number, b as number]);
      expect(new Set(refs).size).toBe(100);
      expect(new Set(refs.slice(2 * row, 2 * row + 2))).toEqual(
        new Set([a, b]),
      );
      for (let j = 0; j < 100; j += 2)
        expect(groups[refs[j]!] === groups[refs[j + 1]!]).toBe(siblings);
    }
  });
  it("requires 49 genuine co-created decoy pairs for a co-created true pair", () => {
    expect(() =>
      selectRing(noteOrigins([0, 1, ...Array(101).fill(1)]), [0, 1]),
    ).toThrow(/co-created/);
  });
  it.each([[0], [0, 0, 1], [2]])(
    "rejects incomplete or impossible finalized output ordinals",
    (...ordinals) => {
      expect(() => noteOrigins(ordinals)).toThrow();
    },
  );
});

it("spends with exactly fifty co-created pairs and rejects a 99-note population",()=>{
  const origins=noteOrigins(Array.from({length:50},()=>[0,1]).flat());
  const selected=selectRing(origins,[0,1]);
  expect(new Set(selected.refs).size).toBe(100);
  expect(()=>selectRing(origins.slice(0,99),[0,1])).toThrow(/100 distinct/);
});
