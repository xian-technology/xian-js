#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import {
  createMatRiCTProver,
  executeMatRiCTWallet,
  loadMatRiCTHistory,
} from "../dist/matrict/index.js";

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (request.op === "history") {
    if (
      request.version !== 1 ||
      request.password !== undefined ||
      request.backup !== undefined
    )
      throw Error("invalid public history request");
    const history = await loadMatRiCTHistory({
      rpcUrl: request.rpc_url,
      scope: request.scope,
      trust: request.trust,
    });
    process.stdout.write(JSON.stringify({ ok: true, history }) + "\n");
  } else {
    let prover;
    if (!["create", "restore", "balance", "inspect"].includes(request.op)) {
      const file =
        process.env.XIAN_MATRICT_WASM ||
        new URL("../assets/xian_matrict_n50.wasm", import.meta.url);
      prover = await createMatRiCTProver(await readFile(file));
    }
    const response = await executeMatRiCTWallet(request, { prover });
    process.stdout.write(JSON.stringify(response) + "\n");
    if (!response.ok) process.exitCode = 1;
  }
} catch {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: "invalid private wallet request or unavailable local prover",
    }) + "\n",
  );
  process.exitCode = 1;
}
