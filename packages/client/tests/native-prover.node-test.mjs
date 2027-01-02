import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMatRiCTProver } from "../dist/matrict/index.js";
import { withNativeSpend } from "../bin/native-prover.mjs";

const wasm = await createMatRiCTProver(
  readFileSync(new URL("../assets/xian_matrict_n50.wasm", import.meta.url)),
);

test("portable by default, rejects incomplete pins and untrusted binaries", () => {
  assert.equal(withNativeSpend(wasm, {}), wasm);
  assert.throws(() =>
    withNativeSpend(wasm, { XIAN_MATRICT_NATIVE: process.execPath }),
  );
  assert.throws(() =>
    withNativeSpend(wasm, { XIAN_MATRICT_NATIVE_SHA256: "a".repeat(64) }),
  );
  assert.throws(() =>
    withNativeSpend(wasm, {
      XIAN_MATRICT_NATIVE: process.execPath,
      XIAN_MATRICT_NATIVE_SHA256: "0".repeat(64),
    }),
  );
});

test(
  "native spend matches the portable wallet and rejects invalid requests",
  {
    skip: !process.env.XIAN_MATRICT_TEST_SPEND,
  },
  () => {
    const local = withNativeSpend(wasm, process.env);
    assert.notEqual(local, wasm);
    const spend = readFileSync(process.env.XIAN_MATRICT_TEST_SPEND);
    assert.deepEqual(local.call(4, spend), wasm.call(4, spend));
    assert.deepEqual(
      local.call(1, spend.subarray(0, 64)),
      wasm.call(1, spend.subarray(0, 64)),
    );
    assert.throws(() => local.call(4, spend.subarray(1)));
    assert.throws(() => local.call(4, new Uint8Array(spend.length)));
  },
);

test(
  "native spend must pass both portable opening checks and proof verification",
  {
    skip: !process.env.XIAN_MATRICT_TEST_SPEND,
  },
  () => {
    const spend = readFileSync(process.env.XIAN_MATRICT_TEST_SPEND);
    for (const failAt of [1, 2, 3]) {
      const calls = [];
      const checked = withNativeSpend(
        {
          call(op, data) {
            calls.push(op);
            if (calls.length === failAt) {
              if (op === 3) return new Uint8Array(4480);
              throw Error("Rejected proof");
            }
            return wasm.call(op, data);
          },
        },
        process.env,
      );
      assert.throws(
        () => checked.call(4, spend),
        failAt === 3 ? /Rejected proof/ : /Native output mismatch/,
      );
      assert.deepEqual(calls, [3, 3, 5].slice(0, failAt));
    }
  },
);


test("native single-proof payments are independently verified with their fee", {
  skip: !process.env.XIAN_MATRICT_TEST_SINGLE,
}, () => {
  const calls = [];
  const checked = withNativeSpend({
    call(op, bytes) {
      calls.push(op);
      return wasm.call(op, bytes);
    },
  }, process.env);
  const spend = readFileSync(process.env.XIAN_MATRICT_TEST_SINGLE);
  assert.deepEqual(checked.call(7, spend), wasm.call(7, spend));
  assert.deepEqual(calls, [3, 3, 8]);
  spend[0] ^= 1;
  assert.throws(() => checked.call(7, spend), /rejected spend/);
});
