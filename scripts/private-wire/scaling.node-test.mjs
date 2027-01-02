import { test } from "node:test";
import assert from "node:assert/strict";
import { project } from "./scaling.mjs";

test("counts the signature, output data and set description separately from a hypothetical proof", () => {
  const rows = project(100856);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[2], {
    candidates: 32768,
    paperKB: 30,
    explicitShared: 195384,
    explicitSeparate: 326456,
    oneDescriptor: 64360,
  });
  assert.equal(rows[1].explicitShared, 65336);
  assert.equal(rows[2].oneDescriptor + 1, project(100857)[2].oneDescriptor);
});

test("requires a real enrolled-account payment size", () => {
  for (const size of [NaN, Infinity, -1, 97241, 100856.25])
    assert.throws(() => project(size));
});
