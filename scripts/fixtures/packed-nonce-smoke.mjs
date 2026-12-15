import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { XianClient, NonceReservationError } from "@xian-tech/client";
import { InMemoryXianProvider, ProviderNonceReservationError } from "@xian-tech/provider";

// A packed wallet must include its pinned local prover and command-line entry point.
const { createMatRiCTProver } = await import("@xian-tech/client/matrict");
const wasm = readFileSync(fileURLToPath(import.meta.resolve("@xian-tech/client/matrict/prover.wasm")));
const prover = await createMatRiCTProver(wasm);
assert.equal(prover.call(1, new Uint8Array(64)).length, 3584);
assert.equal(typeof (await import("@xian-tech/client/matrict-product")).PrivatePaymentSession, "function");
const walletBin = realpathSync(fileURLToPath(new URL("./node_modules/.bin/xian-matrict-wallet", import.meta.url)));
assert.ok(walletBin.endsWith("/bin/xian-matrict-wallet.mjs"));
assert.equal(existsSync(new URL("../dist/relayer.js", new URL("file://" + walletBin))), false);

// Resolve from the standalone project, outside every workspace link/source alias.
const installedTypes = realpathSync(fileURLToPath(import.meta.resolve("@xian-tech/types/internal/nonce-reservation")));
assert.ok(installedTypes.startsWith(fileURLToPath(new URL("./node_modules/", import.meta.url))));

const sender = "a".repeat(64);
const signer = { getAddress: () => sender, signMessage: () => "b".repeat(128) };
const response = (data) => new Response(JSON.stringify(data), { status: 200 });
let clientNonce = 7;
const clientObserved = [];
const client = new XianClient({
  rpcUrl: "http://node",
  fetchFn: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/abci_query") {
      return response({ result: { response: {
        code: 0, value: Buffer.from(String(clientNonce)).toString("base64")
      } } });
    }
    const { params } = JSON.parse(init.body);
    const wire = Buffer.from(params.tx, "base64");
    const encoded = wire.toString("ascii");
    const tx = JSON.parse(Buffer.from(encoded, "hex").toString("utf8"));
    clientObserved.push(tx.payload.nonce);
    const hash = createHash("sha256").update(wire).digest("hex").toUpperCase();
    return response({ result: { hash, code: 0 } });
  }
});
const sendClient = (mode) => client.sendTx({
  chainId: "local", sender, signer, contract: "currency", function: "transfer",
  kwargs: {}, chi: 100, mode
});
assert.equal((await sendClient("async")).admission, "unknown");
await assert.rejects(sendClient("checktx"), NonceReservationError);
clientNonce = 8;
assert.equal((await sendClient("checktx")).nonce, 8);
assert.deepEqual(clientObserved, [7, 8]);

let providerNonce = 10;
const providerObserved = [];
const provider = new InMemoryXianProvider({
  signer,
  client: {
    getChainId: async () => "local",
    buildTx: async (request) => ({ payload: {
      chain_id: request.chainId, sender: request.sender,
      nonce: request.nonce ?? providerNonce, contract: request.contract,
      function: request.function, kwargs: request.kwargs ?? {}, chi_supplied: 100
    } }),
    signTx: async (tx) => ({ ...tx, metadata: { signature: "b".repeat(128) } }),
    broadcastTx: async (tx, options) => {
      providerObserved.push(tx.payload.nonce);
      return {
        submitted: true, admission: options.mode === "async" ? "unknown" : "accepted",
        finalized: false, txHash: "hash", mode: options.mode,
        nonce: tx.payload.nonce, chiSupplied: 100, response: {}
      };
    }
  }
});
await provider.request({ method: "xian_connect" });
const sendProvider = (mode) => provider.request({
  method: "xian_sendCall",
  params: [{ intent: { contract: "currency", function: "transfer", kwargs: {}, chi: 100 }, mode }]
});
assert.equal((await sendProvider("async")).admission, "unknown");
await assert.rejects(sendProvider("checktx"), ProviderNonceReservationError);
providerNonce = 11;
assert.equal((await sendProvider("checktx")).nonce, 11);
assert.deepEqual(providerObserved, [10, 11]);
console.log(JSON.stringify({ ok: true, clientObserved, providerObserved }));
