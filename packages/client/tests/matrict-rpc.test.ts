import { expect, it } from "vitest";
import paths from "./pool-paths.json";
import { createMatRiCTHistoryLoader, loadMatRiCTCheckpoint, discoverMatRiCTPool, loadMatRiCTHistory, loadPrivatePaymentFeeCap } from "../src/matrict/rpc.js";
const scope = {
  chain_id: "local",
  pool: "con_native_shielded_pool",
  pool_id: "22".repeat(32),
};
const first_block_hash = "11".repeat(32),
  app_hash = paths.app_hash;
const status = {
  suite: "xian-matrict-n50-v1",
  pool_id: scope.pool_id,
  chain_id: scope.chain_id,
  enabled: true,
  height: 4,
  app_hash,
  note_count: 2,
  serial_count: 1,
};
function validator(
  change: Record<string, unknown> = {},
  pageChange: Record<string, unknown> = {},
  successor = app_hash,
  policy: unknown = {tx_fee_mode: "paid_metered", max_tx_chi: 320000, max_block_chi: 640000},
  policyHeight = 4,
  policyMetadata: Record<string, unknown> = {},
): typeof fetch {
  return async (url, o) => {
    const { method, params } = JSON.parse(String(o?.body));
    expect(o?.method).toBe("POST");
    expect(String(url)).toBe("http://127.0.0.1:26657/");
    let result;
    if (method === "commit") {
      const id = params.height === "1" ? first_block_hash : "aa".repeat(32);
      result = { signed_header: {
        commit: { height: params.height, block_id: { hash: id } },
        header: { height: params.height, chain_id: scope.chain_id,
          last_block_id: { hash: "aa".repeat(32) }, app_hash: successor },
      }};
    } else {
      const s = { ...status, proofs: paths.status, ...change };
      let data;
      if (params.path === "/get/__fee_policy") data = policy;
      else if (["/matrict/status", "/matrict/status/proof=1"].includes(params.path)) data = s;
      else if (params.path === "/matrict/notes/start=0/limit=2/proof=1")
        data = {
          ...s,
          start: 0,
          next: 2,
          notes: [0, 1].map((index) => ({
            index,
            output_index: index,
            note: "a",
            delivery: "b",
          })),
          proofs: paths.notes,
          ...pageChange,
        };
      else if (params.path === "/matrict/serials/start=0/limit=1/proof=1")
        data = { ...s, start: 0, next: 1, serials: ["ab".repeat(32)], proofs: paths.serials };
      else if (params.path === "/matrict/serials/start=1/limit=1/proof=1")
        data = { ...s, start: 1, next: 2, serials: ["ff".repeat(32)], proofs: paths.extended.serials.slice(1) };
      else throw Error("unexpected request");
      result = {
        response: {
          code: 0,
          info: "dict",
          key: Buffer.from(params.path.slice(5)).toString("base64"),
          height: String(params.path === "/get/__fee_policy" ? policyHeight : s.height),
          value: Buffer.from(JSON.stringify(data)).toString("base64"),
          ...(params.path === "/get/__fee_policy" ? policyMetadata : {}),
        },
      };
    }
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  };
}
const opts = {
  rpcUrl: "http://127.0.0.1:26657",
  scope,
  trust: {
    mode: "pinned_app_hash" as const,
    first_block_hash,
    height: 4,
    app_hash,
  },
};
it("checks operator pins and paginates only public chain indices", async () => {
  const h = await loadMatRiCTHistory({ ...opts, fetch: validator() });
  expect(h.notes.length).toBe(2);
  expect(h.spent).toEqual(["ab".repeat(32)]);
  expect(h.height).toBe(4);
});
it("finds the pool of a node, and says when the network has none", async () => {
  const found = (fetch: typeof globalThis.fetch) => discoverMatRiCTPool({ rpcUrl: opts.rpcUrl, fetch });
  expect(await found(validator())).toEqual({ chain_id: scope.chain_id, pool_id: scope.pool_id, first_block_hash });
  await expect(found(validator({ enabled: false }))).rejects.toThrow("This network has no private XIAN.");
  await expect(found(validator({ suite: "other" }))).rejects.toThrow("This network has no private XIAN.");
  await expect(found(validator({ chain_id: "other" }))).rejects.toThrow();
  await expect(found(validator({ pool_id: "short" }))).rejects.toThrow();
});
it("fails on wrong genesis, suite, capability, app hash, successor and malformed pages", async () => {
  await expect(
    loadMatRiCTHistory({
      ...opts,
      trust: { ...opts.trust, first_block_hash: "ab".repeat(32) },
      fetch: validator(),
    }),
  ).rejects.toThrow();
  for (const fetch of [
    validator({ enabled: false }),
    validator({ suite: "other" }),
    validator({ app_hash: "88".repeat(32) }),
    validator({}, {}, "55".repeat(32)),
    validator({}, { next: 1 }),
  ])
    await expect(loadMatRiCTHistory({ ...opts, fetch })).rejects.toThrow();
});
it("rejects remote cleartext and embedded RPC credentials", async () => {
  for (const rpcUrl of [
    "http://example.invalid",
    "https://name:pw@example.invalid",
  ])
    await expect(
      loadMatRiCTHistory({ ...opts, rpcUrl, fetch: validator() }),
    ).rejects.toThrow();
});

it("accepts an authenticated historical checkpoint after the chain has advanced", async () => {
  const h = await loadMatRiCTHistory({
    ...opts,
    trust: { ...opts.trust, height: 3 },
    fetch: validator(),
  });
  expect(h.height).toBe(4);
  await expect(
    loadMatRiCTHistory({
      ...opts,
      trust: { ...opts.trust, height: 9 },
      fetch: validator(),
    }),
  ).rejects.toThrow();
});

it("reads the live paid cap from the scoped validator and rejects invalid or stale policies", async () => {
  const cap = (fetch: typeof globalThis.fetch) => loadPrivatePaymentFeeCap({ ...opts, fetch });
  expect(await cap(validator())).toBe(320000);
  const paid = { tx_fee_mode: "paid_metered", max_tx_chi: 91, max_block_chi: 101 };
  for (const data of [null, {}, { ...paid, extra: 1 }, { ...paid, tx_fee_mode: "free_metered" },
    { ...paid, max_tx_chi: "91" }, { ...paid, max_tx_chi: 0 }, { ...paid, max_block_chi: 90 },
    { ...paid, max_tx_chi: 1_000_001, max_block_chi: 2_000_000 }, { ...paid, max_block_chi: 10_000_001 }]) {
    await expect(cap(validator({}, {}, app_hash, data))).rejects.toThrow();
  }
  for (const metadata of [{ height: null }, { height: [4] }, { height: "04" }, { info: "str" }, { key: "" }, { code: 1 }])
    await expect(cap(validator({}, {}, app_hash, paid, 4, metadata))).rejects.toThrow();
  for (const limit of [1, 1_000_000])
    expect(await cap(validator({}, {}, app_hash, { ...paid, max_tx_chi: limit, max_block_chi: limit }))).toBe(limit);
  await expect(cap(validator({}, {}, app_hash, paid, 3))).rejects.toThrow();
  await expect(cap(validator({ pool_id: "ff".repeat(32) }))).rejects.toThrow();
});

it("refuses an endless pool RPC body at the response limit", async () => {
  const { ResponseTooLargeError } = await import("../src/errors.js");
  let pulled = 0;
  const endless: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
        },
      }),
    );
  await expect(
    loadPrivatePaymentFeeCap({
      rpcUrl: "http://127.0.0.1:26657",
      scope,
      trust: { mode: "trusted_validating_node", first_block_hash },
      fetch: endless,
    }),
  ).rejects.toThrow(ResponseTooLargeError);
  expect(pulled).toBeLessThan(40);
});

it("requires ordered membership proofs even from the validating RPC", async () => {
  for (const fetch of [validator({ proofs: undefined }), validator({}, { proofs: [] }),
    validator({}, { proofs: [...paths.notes].reverse() }), validator({ note_count: 1 }),
    validator({}, { notes: [0, 1].map(index => ({ index, note: "altered", output_index: index, delivery: "b" })) }),
  ]) await expect(loadMatRiCTHistory({ ...opts, fetch })).rejects.toThrow(/proof/);
});

it("checks a checkpoint without downloading rows, then reads only the verified suffix", async () => {
  const pathsRead: string[] = [];
  let respond = validator();
  const fetch: typeof globalThis.fetch = (url, opts) => {
    const {method, params} = JSON.parse(String(opts?.body));
    if (method === "abci_query") pathsRead.push(params.path);
    return respond(url, opts);
  };
  const options = {...opts, fetch, trust: {mode:"trusted_validating_node" as const, first_block_hash}};
  expect((await loadMatRiCTCheckpoint(options)).height).toBe(4);
  expect(pathsRead.splice(0)).toEqual(["/matrict/status/proof=1"]);
  const load = createMatRiCTHistoryLoader();
  const first = await load(options);
  expect(pathsRead.splice(0)).toHaveLength(3);
  first.notes[0]!.delivery.packet = "local mutation";
  expect((await load(options)).notes[0]!.delivery.packet).toBe("b");
  expect(pathsRead.splice(0)).toEqual(["/matrict/status/proof=1"]);
  const next = {height: 5, serial_count: 2, app_hash: paths.extended.app_hash};
  respond = validator(next, {}, next.app_hash);
  await expect(load(options)).rejects.toThrow();
  pathsRead.length = 0;
  respond = validator({...next, proofs:paths.extended.status}, {}, next.app_hash);
  expect((await load(options)).spent).toEqual(["ab".repeat(32), "ff".repeat(32)]);
  expect(pathsRead).toEqual(["/matrict/status/proof=1", "/matrict/serials/start=1/limit=1/proof=1"]);
  respond = validator();
  await expect(load(options)).rejects.toThrow();
});

it("waits for the successor only while its commit is pending", async () => {
  const ordinary = validator();
  let attempts = 0;
  const fetch: typeof globalThis.fetch = async (url, opts) => {
    const { method, params } = JSON.parse(String(opts?.body));
    if (method === "commit" && params.height === "5" && !attempts++)
      return Response.json({jsonrpc:"2.0", id:1, error:{code:-32603, data:"commit (5) not found"}});
    if (method === "commit" && params.height === "4") return validator({}, {}, "ef".repeat(32))(url, opts);
    return ordinary(url, opts);
  };
  expect((await loadMatRiCTCheckpoint({ ...opts, fetch, trust: {mode:"trusted_validating_node", first_block_hash} })).height).toBe(4);
  expect(attempts).toBe(2);
});
