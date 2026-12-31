# xian-js

[![CI](https://github.com/xian-technology/xian-js/actions/workflows/validate.yml/badge.svg)](https://github.com/xian-technology/xian-js/actions/workflows/validate.yml)
[![npm](https://img.shields.io/npm/v/@xian-tech/client.svg)](https://www.npmjs.com/package/@xian-tech/client)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

`xian-js` is the JavaScript and TypeScript SDK for Xian. Use it to read state,
send transactions, connect browser wallets and plan DEX swaps from web apps,
wallets and Node.js programs.

The packages are published on npm under
[`@xian-tech`](https://www.npmjs.com/org/xian-tech). The
[SDK guide](docs/GUIDE.md) covers every task in depth, and the
[documentation site](https://docs.xian.technology/tools/xian-js) puts it in
context. For Python, use [`xian-py`](https://github.com/xian-technology/xian-py).

## Overview

```mermaid
flowchart LR
  Dapp["Dapp"] --> Provider["@xian-tech/provider"]
  Dapp --> Dex["@xian-tech/dex planner"]
  Dapp --> Client["@xian-tech/client"]
  Provider --> Wallet["Browser wallet"]
  Wallet --> Client
  Client --> RPC["Xian RPC and dashboard websockets"]
```

| Package | Use it for |
| --- | --- |
| [`@xian-tech/client`](packages/client/README.md) | RPC reads, simulation, signing, transactions, names and subscriptions |
| [`@xian-tech/provider`](packages/provider/README.md) | finding and talking to an injected browser wallet, or being one |
| [`@xian-tech/web-kit`](packages/web-kit/README.md) | wallet connection (extension or WalletConnect), formatting, toasts and React helpers for web apps |
| [`@xian-tech/dex`](packages/dex/README.md) | route quotes, price impact and ready-to-sign swap plans |
| [`@xian-tech/types`](packages/types/README.md) | shared TypeScript types |

The packages install independently and are released together with one version. The
browser wallet itself is a separate product,
[`xian-wallet-browser`](https://github.com/xian-technology/xian-wallet-browser),
built on these packages.

## Quick Start

You need Node.js and the RPC URL of a node. To get a local one, follow
[`xian-cli`](https://github.com/xian-technology/xian-cli#local-networks).

```bash
npm install @xian-tech/client
```

Put the private key of a funded account in `XIAN_PRIVATE_KEY` and a recipient
address in `XIAN_RECIPIENT`:

```ts
import { Ed25519Signer, XianClient } from "@xian-tech/client";

const signer = new Ed25519Signer(process.env.XIAN_PRIVATE_KEY!);
const client = new XianClient({ rpcUrl: "http://127.0.0.1:26657" });

console.log(await client.token().balanceOf(signer.address));

const submission = await client.token("currency").transfer({
  signer,
  to: process.env.XIAN_RECIPIENT!,
  amount: 5,
  mode: "checktx",
  waitForTx: true,
});
console.log(submission.txHash, submission.receipt?.success);
```

The client estimates the chi, signs, sends and waits for the receipt.

## Common Tasks

### Connect a browser wallet

A dapp never sees the private key. The wallet prepares, signs and sends:

```ts
import { InjectedXianWallet } from "@xian-tech/provider";

const wallet = await InjectedXianWallet.waitForInjected({ timeoutMs: 1_000 });
if (!wallet) throw new Error("No Xian wallet detected");

const [account] = await wallet.connect();
const submission = await wallet.sendCall(
  {
    chainId: await wallet.getChainId(),
    contract: "currency",
    function: "transfer",
    kwargs: { to: recipientAddress, amount: 5 },
  },
  { mode: "checktx", waitForTx: true },
);
```

For a web app, `@xian-tech/web-kit` adds the connect dialog and WalletConnect. The
[browser dapp example](examples/browser-dapp/README.md) runs all of these flows.

### Follow events

```ts
const payments = client.watch.events(
  { contract: "currency", event: "Transfer", filters: { to: signer.address } },
  (message) => console.log(message.data?.amount),
  { onError: console.error },
);
// later
await payments.unsubscribe();
```

Live subscriptions reconnect automatically but do not replay missed events.
If a native notification repeats a matching event index or lists matches
out of order, the client calls `onError` and skips that notification.
If opening a replacement socket or sending the subscription fails, the
client calls `onError` and retries after 500 ms. Calling `unsubscribe()`
stops retries.

### Plan a swap

```ts
import {
  deadlineFromNow,
  planXianDexV2ExactInExecution,
  selectBestXianDexV2ExactInRoute,
} from "@xian-tech/dex";

const quote = selectBestXianDexV2ExactInRoute({
  pairs,
  fromToken: "currency",
  toToken: "con_usdc",
  amountIn: "10",
});
if (!quote) throw new Error("No route");

const plan = planXianDexV2ExactInExecution({
  quote,
  recipient: account,
  allowance,
  slippageBps: 50,
  deadline: deadlineFromNow(15),
});
```

### Compile offline

Deployment sends source, and nodes compile it. To compile locally with
`compileContractArtifacts`, also install the optional WASM compiler:

```bash
npm install @xian-tech/compiler
```

### Know what happened to a transaction

- `submission.admission` is the node's first answer: `"accepted"`, `"rejected"`
  or `"unknown"`.
- `submission.finalized` means the transaction is in a committed block. It can
  have failed there.
- `submission.receipt.success` is the result of the execution.

When a signer supplies `getAddress()`, its address must match the sender
both before and after network selection. A broadcast error carries the
nonce and hash of the submitted transaction even if you reuse the input object.

Use one client instance per key. The guide explains
[nonces and uncertain outcomes](docs/GUIDE.md#nonces-and-uncertain-outcomes).

### More

The [SDK guide](docs/GUIDE.md) also covers [chi
estimates](docs/GUIDE.md#chi-estimates), [names and
pictures](docs/GUIDE.md#names-and-pictures), [message signing](docs/GUIDE.md#injected-wallets),
[registering a wallet](docs/GUIDE.md#register-a-wallet), [exact
numbers](docs/GUIDE.md#exact-numbers-and-vm-profiles) and [private
XIAN](docs/GUIDE.md#private-xian).

## Principles

- **Browser and wallet integration first.** The packages are shaped for dapps,
  browser wallets and TypeScript code on Node.js.
- **The official JS/TS surface for Xian.** The client, the wallet provider
  contract and the wallet discovery shape are defined here.
- **Aligned with `xian-py`.** Signing, broadcast modes, chi margins and wire
  formats match the Python SDK.
- **No backend convenience here.** SQLite projections and daemon helpers belong in
  `xian-py`.
- **The wallet product is separate.** Its UX, custody and approvals live in
  `xian-wallet-browser`.

## Key Directories

- `packages/client/` — typed RPC client, transaction builder, signers,
  subscriptions and the private XIAN engine
- `packages/provider/` — wallet provider contract, an in-memory reference
  implementation and wallet discovery
- `packages/web-kit/` — shared helpers for browser apps
- `packages/dex/` — deterministic route quotes and swap plans
- `packages/types/` — shared TypeScript types
- `examples/browser-dapp/` — a runnable dapp for reads, wallet calls and
  subscriptions
- `scripts/` — package smoke tests and release helpers
- `docs/` — SDK guide, architecture, backlog and releases

## Validation

```bash
npm ci
npm run test:compiler
npm run typecheck
npm run build
npm run test
```

These work with just this checkout. For the full suite, check out
`../xian-contracting` at the revision in `release-manifest.json`, which has the
wire fixtures and the source for the MatRiCT asset comparison:

```bash
npm run validate
```

CI and releases run both, and `npm audit --include=dev --audit-level=info`.

## Related Docs

- [docs/GUIDE.md](docs/GUIDE.md) — the task by task SDK guide
- [AGENTS.md](AGENTS.md) — guidance for AI agents and contributors
- [docs/README.md](docs/README.md) — index of internal docs
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — components and dependency direction
- [docs/BACKLOG.md](docs/BACKLOG.md) — open work and follow-ups
- [docs/RELEASING.md](docs/RELEASING.md) — versioning and npm release process

## License

MIT, see [LICENSE](LICENSE).
