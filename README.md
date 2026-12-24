# xian-js

`xian-js` is the JavaScript / TypeScript SDK workspace for integrating Xian
from browsers, wallets, dapps, and Node.js applications. It owns the typed
RPC client, the browser wallet provider contract, the injected-wallet
discovery layer, deterministic DEX planning helpers, and runnable integration
examples.

The repo is a TypeScript monorepo. Its focused packages are installed
independently under the `@xian-tech/*` scope and released together under the
repo-level version policy. Browser wallet *product* code lives in the sibling
[`xian-wallet-browser`](../xian-wallet-browser) repo; this repo provides the
SDK and provider primitives that wallet implementations depend on.

## Workspace Shape

```mermaid
flowchart LR
  Dapp["Dapp"] --> Provider["Injected wallet provider"]
  Dapp --> Dex["@xian-tech/dex planner"]
  Provider --> WalletProduct["Browser wallet product"]
  Dapp --> Client["@xian-tech/client"]
  WalletProduct --> Client
  Client --> RPC["Xian RPC and dashboard websockets"]
  Packages["@xian-tech packages"] --> Client
  Packages --> Provider
  Examples["Examples"] --> Provider
  Examples --> Client
```

## Quick Start

```bash
npm install @xian-tech/client
```

For local compilation with `compileContractArtifacts`, install the optional
WASM compiler alongside the client or pass your own compiler implementation.
Signing, RPC calls and source deployment work without the compiler.

```bash
npm install --save-exact @xian-tech/compiler@0.3.1
```

Use a funded local account in `XIAN_PRIVATE_KEY` and a recipient public key in
`XIAN_RECIPIENT`. This Node.js example estimates chi, signs and waits for execution:

```ts
import { Ed25519Signer, XianClient } from "@xian-tech/client";

const signer = new Ed25519Signer(process.env.XIAN_PRIVATE_KEY!);
const client = new XianClient({
  rpcUrl: "http://127.0.0.1:26657",
  dashboardUrl: "http://127.0.0.1:8080",
});

const tx = await client.buildTx({
  sender: signer.address,
  contract: "currency",
  function: "transfer",
  kwargs: { to: process.env.XIAN_RECIPIENT!, amount: 5 },
});

const signedTx = await client.signTx(tx, signer);
const submission = await client.broadcastTx(signedTx, { mode: "checktx", waitForTx: true });
console.log(submission.txHash, submission.receipt?.success);
```

New clients, standalone wire helpers, offline transaction preparation and the compiler bridge use `xian_vm_v2` by default. Pass large integers as `bigint` and decimal
amounts as `fixed("0.000000000000000000000000000001")` from
`@xian-tech/client`. Use exact decimal strings for token helpers.
The SDK checks limits before signing or simulation. V2 reads return decimals
as `{ __fixed__: "1.25" }`. Pass the value directly into another contract call,
or use `fixedValueText(value)` for display. For archived V1 fixtures, explicitly
select `vmProfile: "xian_vm_v1"` on the client or compiler bridge, or pass
`"xian_vm_v1"` as the second argument to a standalone wire helper.

For V2 swaps, `selectBestXianDexV2ExactInRoute` accepts reserve and input
amounts as strings. Supply each token's precision from metadata using
`precision0` and `precision1`. Omit them for tokens with no declared
precision. `planXianDexV2ExactInExecution` produces ready-to-sign approval
and swap calls with the same truncation as the router.

### DEX Planning

Plan an exact-input DEX swap without coupling route logic to an RPC or wallet:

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
  recipient: agentAddress,
  allowance,
  slippageBps: 50,
  deadline: deadlineFromNow(15),
});
```

### Wallet-Side Registration

Register a wallet provider so dapps can discover it:

```ts
import { registerInjectedXianProvider } from "@xian-tech/provider";

registerInjectedXianProvider({
  provider,
  metadata: {
    id: "xian-wallet",
    name: "Xian Wallet",
    rdns: "org.xian.wallet",
  },
  setAsDefault: true,
});
```

### Dapp-Side Discovery

```ts
import { InjectedXianWallet } from "@xian-tech/provider";

const wallet = await InjectedXianWallet.waitForInjected({ timeoutMs: 1_000 });
const accounts = wallet ? await wallet.connect() : [];
const [account] = accounts;
const info = await wallet?.getWalletInfo();
await wallet?.watchAsset({
  type: "token",
  options: { contract: "currency", symbol: "XIAN", name: "Xian" },
});
```

The provider package uses `window.xian` for the default provider namespace,
`window.xianProviders` for multi-wallet discovery, and dispatches the
`xian#initialized` event when a wallet registers itself.

For transaction flows, injected wallets can:

- sign or send a fully prepared unsigned tx
- prepare the tx inside the wallet with `prepareTransaction(...)`
- send an intent directly with `sendCall(...)`

## Integration Cookbook

Use the client directly when your code owns the signer, such as local
automation, tests, or server-side tooling:

```ts
import { Ed25519Signer, XianClient } from "@xian-tech/client";

const signer = new Ed25519Signer(process.env.XIAN_PRIVATE_KEY);
const client = new XianClient({
  rpcUrl: "http://127.0.0.1:26657",
  dashboardUrl: "http://127.0.0.1:8080",
});

const [chainId, status, balance] = await Promise.all([
  client.getChainId(),
  client.getStatus(),
  client.token().balanceOf(signer.address),
]);

console.log(chainId, status.result, balance);
```

Read contract state, metadata, and simulation results:

```ts
const reserve = await client.getState("con_pairs", "reserves", ["1"]);
const metadata = await client.token("currency").metadata();
const quote = await client.call({
  sender: signer.address,
  contract: "con_dex",
  function: "getAmountsOut",
  kwargs: { amountIn: 10, src: "currency", path: [1] },
});

console.log(reserve, metadata.symbol, quote);
```

Submit a direct transaction with automatic chi estimation:

```ts
const submission = await client.token("currency").transfer({
  signer,
  to: "bob",
  amount: 5,
  mode: "checktx",
  waitForTx: true,
});

console.log(submission.txHash, submission.admission, submission.finalized);
```

`admission` reports the observed CheckTx response as `"accepted"`,
`"rejected"`, or `"unknown"`. Async acknowledgments, duplicate notices,
and RPC refusals leave admission unknown. A refusal before CheckTx sets
`submitted: false`. A CheckTx rejection sets `admission: "rejected"`.

`finalized` indicates inclusion in a committed block, including failed execution.
Read `receipt.success` for the execution outcome. The client gets the receipt
from the `commit` response or by polling with `waitForTx: true`.

`normalizeXianRecipient(text)` trims a simple-send recipient and canonicalizes
64-hex public keys to lowercase. Named recipients retain their spelling.
Wallets apply it before review: account balance keys are case-sensitive and
transaction senders require canonical lowercase keys. Generic contract-call
kwargs are preserved exactly.

`resolveName(client, text)` returns the account that an XSC-006 name in the
registry `con_nameservice` stands for, or `null`. It throws when the node gives
no answer, so that a failed lookup never looks like an unknown name.
`accountName(client, account)` returns the name an account chose for itself.
`nameAvatar(client, name, account)` returns the picture of a name as a `data:`
URL when it is stored on the chain, an `https:` URL when it is on the web, or
`null`. An NFT counts only while the account owns it. Show a picture in an image
element, never as markup, and remember that a web picture shows its server who
is looking. `lookupAccount(client, nameOrAccount)` answers all of this at once.

For the owner of a name, `nameOffer` returns the price and period of a
registration, `nameStanding` whether a name is free, and `ownedNames` the names
of an account with expiry, picture and primary name. `ownedPictures` finds NFTs
that can be the picture of a name. The lists need a node with an index;
`ownedNames` says with `complete: false` when names may be missing. `nameCalls`
builds the transactions. A registration and a renewal need `nameCalls.approve`
for the price first. While `expires` is `null`, the start time of a registration
is not known yet: send nothing for the name until then, since an estimate would
be a few chi too low.

`estimateChi(...)` returns the simulated `estimated` chi with the full
`simulation`. `chiToSupply(estimated)` turns it into the chi to supply: the
estimate plus `CHI_ESTIMATE_MARGIN` (2 chi), never more than the chain's
per-transaction cap `MAX_TX_CHI` (200,000); an estimate above the cap throws
`TransactionError`. Automatic chi uses the same rule, and an explicit `chi`
always wins unchanged. The margin covers a transaction that lands between the
estimate and execution and grows a stored value by a byte, which costs one chi
more; a paid transaction pays half of the chi it leaves unused, so the margin
costs at most one chi. Withdrawals from a validator (`undelegate`, `unbond_self`)
get `WITHDRAWAL_CHI_MARGIN` (20 chi) and `claim_unbond` gets
`CLAIM_UNBOND_CHI_MARGIN` (120 chi), because other withdrawals can change the
queue; pass the call, as in
`chiToSupply(estimated, undefined, { contract, function })`. A generous explicit
`chi` pays half of its unused budget. If the state changes more than that (for
example a pool moved or a recipient was created), the transaction can still run out of chi and fails with
`Out of chi.`; estimate again and resubmit. Automatic chi simulates with the
nonce the transaction is signed with (`estimateChi({ ..., nonce })`; its
digits are bytes the transaction pays for) and throws `SimulationError`,
carrying the simulation's error text, instead of building a call whose
simulation failed, which would fail on chain and pay its fee. The Python SDK
uses the same rule.

If a broadcast reply names a different transaction, the SDK raises
`RpcError` and leaves the outcome unresolved. Check the original transaction
using the local hash in `error.details.txHash` before sending again.

Automatic sends reserve nonces per `XianClient`, chain, and sender. Concurrent
`sendTx(...)` calls (including contract and token convenience helpers) therefore
run their build, sign, and broadcast lifecycles in nonce order and use distinct
sequential nonces. Different senders and chains remain concurrent. Supplying
`nonce` explicitly bypasses this coordination, and `buildTx(...)` remains a
snapshot operation that does not hold a reservation.

Known pre-broadcast failures and structured RPC or CheckTx rejections release
the automatic reservation. A JSON-RPC refusal can arrive with a non-success
HTTP status, including when a node is catching up. A thrown transport error or finalization timeout
after broadcast is ambiguous, so the sender is quarantined from further
automatic sends until the committed nonce reaches or passes the unresolved
nonce. Read the original transaction's receipt to confirm its outcome.
An async broadcast acknowledgment also blocks further automatic sends until
admission or finalization is established, because it has no CheckTx result.
When the node reports `tx already exists in mempool` in the `mempool`
codespace, the client returns
`submitted: true, admission: "unknown"`. It uses the local transaction hash
when the RPC omits a usable hash. With `waitForTx`, a receipt for that hash
sets `finalized` and reports execution while admission stays unknown.
`NonceReservationError` identifies that state. After independently reconciling
the transaction, a caller can deliberately clear it with:

```ts
await client.resetNonceReservation(signer.address, chainId);
```

This reset can allow reuse of a transaction that the network may already have
accepted, so it should not be used as an automatic retry mechanism.

Submit contract source:

```ts
const submission = await client.submitContract({
  name: "con_counter",
  source,
  signer,
  mode: "checktx",
  waitForTx: true,
});
```

`deployContract` is a source-only alias for the same network submission path:

```ts
const submission = await client.deployContract({
  name: "con_counter",
  source,
  signer,
  mode: "checktx",
  waitForTx: true,
});
```

Transaction signing and broadcast use the same canonical serialization, including
Unicode and numeric-looking nested keys. Use `bigint` for large integers; runtime
wrappers are applied recursively through nested arrays and objects.

Nodes compile submitted source and store canonical IR themselves. Client-side
artifact compilation remains available only as an offline utility.

Use an injected wallet when a dapp must not see private keys:

```ts
import { verifyXianMessage } from "@xian-tech/client";
import { InjectedXianWallet } from "@xian-tech/provider";

const wallet = await InjectedXianWallet.waitForInjected({ timeoutMs: 1_000 });
if (!wallet) {
  throw new Error("No Xian wallet detected");
}

const [account] = await wallet.connect();
const chainId = await wallet.getChainId();
const info = await wallet.getWalletInfo();

const message = "Authorize this login";
const signature = await wallet.signMessage(message);
const messageIsValid = verifyXianMessage(
  account,
  { account, chainId, message },
  signature
);

const prepared = await wallet.prepareTransaction({
  chainId,
  contract: "currency",
  function: "transfer",
  kwargs: { to: "bob", amount: 5 },
});
const signed = await wallet.signTransaction(prepared);
const sent = await wallet.sendTransaction(prepared, {
  mode: "checktx",
  waitForTx: true,
});

console.log(account, info.capabilities, messageIsValid, signed, sent.txHash);
```

`xian_signMessage` uses the version-1 Xian signed-message envelope. The signed
bytes are length-prefixed and bound to both the active chain and account, so a
signature cannot be replayed as a raw transaction payload or on another Xian
chain/account. Dapps should verify wallet signatures with `verifyXianMessage`;
`verifyMessage` and `signMessage` are low-level raw Ed25519 primitives retained
for transaction internals and explicit low-level integrations.

Verification rejects small-order public keys and signature points, noncanonical
encodings and signature scalars, and signatures that only satisfy a cofactored
verification equation. Signing and the transaction wire format are unchanged.

For the common dapp path, let the wallet prepare, sign, and broadcast from an
intent:

```ts
const submission = await wallet.sendCall(
  {
    chainId,
    contract: "currency",
    function: "transfer",
    kwargs: { to: "bob", amount: 5 },
  },
  { mode: "checktx", waitForTx: true },
);
```

The reference `InMemoryXianProvider` applies the same per-chain, per-sender
ordered lifecycle to concurrent `xian_sendCall` requests. Prebuilt
`xian_sendTransaction` payloads keep their explicit nonce and bypass the
automatic manager. Wallet owners that have independently reconciled an
ambiguous broadcast can call `provider.resetNonceReservation()`; this is an
owner-side recovery method, not a provider request exposed to dapps.

`ProviderBackedXianSigner` delegates canonical transaction payloads through
`xian_signTransaction`. It does not expose a raw provider message-signing mode.

Subscribe to incoming transfers directly on the node. Include up to three
exact indexed parameters in `filters`. The client delivers each matching
event separately, even in a transaction with multiple transfers.

```ts
const payments = client.watch.events(
  { contract: "currency", event: "Transfer", filters: { to: signer.address } },
  (message) => console.log(message.data?.amount),
  { onError: console.error }
);
```

Call `await payments.unsubscribe()` when finished. Live subscriptions do
not replay missed events. The dashboard remains available for name patterns
when `dashboardUrl` is set and `filters` is omitted.

Subscribe to dashboard websocket streams. Watchers use the global
`WebSocket` or the client's `webSocketFactory` option. RPC calls work
without either.

```ts
const blockSub = client.watch.blocks((message) => {
  console.log("block", message.height, message.hash);
});

const balanceSub = client.watch.state(
  `currency.balances:${signer.address}`,
  (message) => {
    console.log("balance changed", message.value);
  },
  { onError: console.error },
);

// Later, for cleanup:
await blockSub.unsubscribe();
await balanceSub.unsubscribe();
```

Unsubscribing stops delivery of messages that have yet to reach the listener.

The [native XIAN private wallet](packages/client/MATRICT.md) builds deposits, payments and withdrawals using a local prover.

The browser dapp under
[`examples/browser-dapp`](examples/browser-dapp/README.md) exercises these
same flows interactively.

## Principles

- **Browser and wallet integration first.** The package surface is shaped
  for dapps, browser wallets, and TS-first Node.js code.
- **Official JS/TS surface for Xian.** This repo is the canonical home for
  the JS client, the wallet provider contract, and the injected-wallet
  discovery shape.
- **Aligned with `xian-py`.** Transaction signing behavior, broadcast modes,
  and wire formats stay aligned with the Python SDK so the same chain
  semantics apply on both sides.
- **No backend convenience here.** Backend- and operator-oriented patterns
  (SQLite projections, daemon helpers) belong in `xian-py`, not in the
  browser-focused core packages.
- **Wallet product is separate.** The browser wallet product lives in
  `xian-wallet-browser`; this repo only provides the SDK and provider
  primitives.

## Key Directories

- `packages/client/` — `@xian-tech/client`: typed RPC client, transaction
  builder, Ed25519 signer, websocket subscriptions.
- `packages/dex/` — `@xian-tech/dex`: deterministic exact-in route quotes,
  price impact, slippage/deadline, and ordered approval/swap call plans.
- `packages/provider/` — `@xian-tech/provider`: browser wallet provider
  contract, an in-memory reference implementation, and the injected-wallet
  discovery helpers.
- `packages/types/` — shared TypeScript types used across packages.
- `packages/web-kit/` — `@xian-tech/web-kit`: shared browser-app helpers for
  wallet connection (browser extension or WalletConnect), RPC client
  persistence, formatting, toasts, and React integration.
- `examples/` — runnable integration examples that exercise the public
  packages.
  - `browser-dapp/` — dapp-side playground for reads, provider calls,
    websocket subscriptions, and intent-based transaction flows.
- `docs/` — repo-local architecture, backlog, and release notes.

## Validation

```bash
npm ci
npm run test:compiler
npm run typecheck
npm run build
npm run test
```

`npm ci` installs the published WASM package. `npm run test:compiler` works
with just this checkout and Node.js. For the full `npm run validate` suite,
check out `../xian-contracting` at the revision in `release-manifest.json`
for wire fixtures and the MatRiCT asset comparison. CI and releases run
both commands and `npm audit --include=dev --audit-level=info`.

## Related Docs

- [AGENTS.md](AGENTS.md) — repo-specific guidance for AI agents and contributors
- [docs/README.md](docs/README.md) — index of internal docs
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — major components and dependency direction
- [docs/BACKLOG.md](docs/BACKLOG.md) — open work and follow-ups
- [docs/RELEASING.md](docs/RELEASING.md) — package release process
- [../xian-wallet-browser/README.md](../xian-wallet-browser/README.md) — the browser wallet product that consumes these packages
