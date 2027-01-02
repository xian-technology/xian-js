#!/usr/bin/env node
import { withNativeSpend } from "./native-prover.mjs";
import { readFile } from "node:fs/promises";
import {
  createMatRiCTProver,
  verifySponsorablePayment,
  executeMatRiCTWallet,
  loadMatRiCTHistory,
} from "../dist/matrict/index.js";

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (request.op === "history" || request.op === "verify-payment") {
    if (
      request.version !== 1 ||
      request.password !== undefined ||
      request.backup !== undefined
    )
      throw Error("invalid public wallet request");
  }
  if (request.op === "history") {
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
      const privateFee = ["private-fee-single","private-fee-transfer","private-fee-withdraw"].includes(request.op);
      if (privateFee) {
        const policy=request.privateFee.policy;
        if(typeof policy.chiRate !== "string" || !/^[1-9][0-9]{0,60}$/.test(policy.chiRate))
          throw Error("invalid private fee rate");
        policy.chiRate=BigInt(policy.chiRate);
      }
      if (privateFee || request.op === "transfer" || request.op === "withdraw")
        prover = withNativeSpend(prover, process.env);
    }
    const response =
      request.op === "verify-payment"
        ? {
            ok: true,
            ...verifySponsorablePayment(
              request.record,
              request.scope,
              request.history,
              prover,
            ),
          }
        : await executeMatRiCTWallet(request, { prover });
    if (response.ok && response.privateFrame)
      response.privateFrame=Buffer.from(response.privateFrame).toString("base64");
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
