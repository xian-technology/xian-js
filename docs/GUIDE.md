# SDK Guide

Task by task guide to the `@xian-tech/*` packages. Start with the
[README](../README.md) for the installation and a first transaction.

The examples assume a node with its RPC at `http://127.0.0.1:26657` and, for
dashboard streams, a dashboard at `http://127.0.0.1:8080`.

- [Client with your own signer](#client-with-your-own-signer)
- [Reading state](#reading-state)
- [Sending transactions](#sending-transactions)
- [Deploying contracts](#deploying-contracts)
- [Names and pictures](#names-and-pictures)
- [Injected wallets](#injected-wallets)
- [Subscriptions](#subscriptions)
- [Exact numbers and VM profiles](#exact-numbers-and-vm-profiles)
- [DEX planning](#dex-planning)
- [Private XIAN](#private-xian)

## Client with your own signer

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

## Reading state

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

## Sending transactions

Submit a direct transaction with automatic chi estimation:

```ts
const submission = await client.token("currency").transfer({
  signer,
  to: process.env.XIAN_RECIPIENT!,
  amount: 5,
  mode: "checktx",
  waitForTx: true,
});

console.log(submission.txHash, submission.admission, submission.finalized);
```

### Build, sign and broadcast yourself

`buildTx` estimates the chi and reads the nonce, so the three steps can run in
different places:

```ts
const tx = await client.buildTx({
  sender: signer.address,
  contract: "currency",
  function: "transfer",
  kwargs: { to: process.env.XIAN_RECIPIENT!, amount: 5 },
});
const signedTx = await client.signTx(tx, signer);
const sent = await client.broadcastTx(signedTx, { mode: "checktx", waitForTx: true });
```

### Results

`admission` reports the observed CheckTx response as `"accepted"`,
`"rejected"`, or `"unknown"`. Async acknowledgments, duplicate notices,
and RPC refusals leave admission unknown. A refusal before CheckTx sets
`submitted: false`. A CheckTx rejection sets `admission: "rejected"`.

`finalized` indicates inclusion in a committed block, including failed execution.
Read `receipt.success` for the execution outcome. The client gets the receipt
from the `commit` response or by polling with `waitForTx: true`.

### Recipients

`normalizeXianRecipient(text)` trims a simple-send recipient and canonicalizes
64-hex public keys to lowercase. Named recipients retain their spelling.
Wallets apply it before review: account balance keys are case-sensitive and
transaction senders require canonical lowercase keys. Generic contract-call
kwargs are preserved exactly.

### Chi estimates

`estimateChi(...)` returns the simulated `estimated` chi with the full
`simulation`. `chiToSupply(estimated)` turns it into the chi to supply: the
estimate plus `CHI_ESTIMATE_MARGIN` (2 chi), up to a default cap of
`MAX_TX_CHI` (200,000). Automatic chi uses the cap in the simulation when
available. An estimate above the cap throws `TransactionError`. An explicit
`chi` always wins unchanged. The margin covers a transaction that lands between the
estimate and execution and grows a stored value by a byte, which costs one chi
more; a paid transaction pays half of the chi it leaves unused, so the margin
costs at most one chi. Withdrawals from a validator (`undelegate`, `unbond_self`)
get `WITHDRAWAL_CHI_MARGIN` (20 chi) and `claim_unbond` gets
`CLAIM_UNBOND_CHI_MARGIN` (120 chi), because other withdrawals can change the
queue. A `vote` of `validators` or `governance` gets `VALIDATOR_VOTE_CHI_MARGIN`
(1,900 chi), because it can be the one that decides, and `cancel_payout` of `dao` gets
`CANCEL_PAYOUT_CHI_MARGIN` (40 chi) for the same reason; pass the call, as in
`chiToSupply(estimated, undefined, { contract, function })`. On paid networks a generous explicit
`chi` pays half of its unused budget. If the state changes more than that (for
example a pool moved or a recipient was created), the transaction can still run out of chi and fails with
`Out of chi.`; estimate again and resubmit. Automatic chi simulates with the
nonce the transaction is signed with (`estimateChi({ ..., nonce })`; its
digits are bytes the transaction pays for) and throws `SimulationError`,
carrying the simulation's error text, instead of building a call whose
simulation failed, which would fail on chain and pay its fee. The Python SDK
uses the same rule.

To show a fee and calculate Max, use the policy from the same successful
simulation as the estimate. A skipped or older response without fee fields
returns `null`. Partial or inconsistent fields throw. Before any simulation
you can read the committed policy with `client.getFeePolicy()`. This checks
that the policy and rate came from one height and retries once if a block
committed between the two reads.

```ts
import { chiToSupply, executionFee, feePolicyFromSimulation, feeReservation } from "@xian-tech/client";

const { estimated, simulation } = await client.estimateChi(call);
if (simulation.status !== 0) throw Error("Simulation failed");
const policy = feePolicyFromSimulation(simulation) ?? await client.getFeePolicy();
const budget = chiToSupply(estimated, policy.maxTxChi, call);
const estimateXian = executionFee(estimated, policy);
const reserveXian = feeReservation(budget, policy);
```

Both amounts are exact decimal strings. The estimate covers the simulated
work. The reservation rounds up and includes the margin, so subtract it
from the spendable balance for Max. Keep the final chi limit within
`policy.maxTxChi` in both modes. Only `policy.txFeeMode === "free_metered"`
means fees are waived. A zero estimate or missing rate cannot establish that.
Staking helpers accept the same `feePolicy`. Explicit `null` means unknown.

### Nonces and uncertain outcomes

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

An error after the broadcast carries `txHash` and `nonce` (`XianClientError`).
With `waitForTx`, a lost answer does not end the call: the client looks for the
receipt until `timeoutMs` and throws the original error only when there is none.
Use a finite, positive `timeoutMs` and a finite, non-negative `pollIntervalMs`.
The client rejects invalid receipt timing before signing or sending.

To retry, pass the same signed transaction to `broadcastTx` again. It runs at
most once. When it already ran, the node refuses it because its own nonce is
used. The client then looks up the hash and returns the receipt, with
`admission: "unknown"`.

If a broadcast reply names a different transaction, the SDK raises
`RpcError` and leaves the outcome unresolved. Check the original transaction
using the local hash in `error.details.txHash` before sending again.

### Encoding

Transaction signing and broadcast use the same canonical serialization, including
Unicode and numeric-looking nested keys. Use `bigint` for large integers; runtime
wrappers are applied recursively through nested arrays and objects.

## Deploying contracts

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

Nodes compile submitted source and store canonical IR themselves. Client-side
artifact compilation remains available only as an offline utility.

## Names and pictures

`resolveName(client, text)` returns the account that an XSC-006 name in the
registry `con_nameservice` stands for, or `null`. It throws when the node gives
no answer, so that a failed lookup never looks like an unknown name.
`accountName(client, account)` returns the name an account chose for itself.
`nameAvatar(client, name, account)` returns the picture of a name as a `data:`
URL when it is stored on the chain, an `https:` URL when it is on the web, or
`null`. An NFT counts only while the account owns it. Show a picture in an image
element, never as markup, and remember that a web picture shows its server who
is looking. `lookupAccount(client, nameOrAccount)` answers all of this at once.

For the owner of a name, `nameOffer` returns the prices and the period of a
registration, `nameStanding` whether a name is free, and `ownedNames` the names
of an account with expiry, picture and primary name. `ownedPictures` finds NFTs
that can be the picture of a name. The lists need a node with an index;
`ownedNames` says with `complete: false` when names may be missing. `nameCalls`
builds the transactions. A registration and a renewal need `nameCalls.approve`
for the price first. Both take `"period"` or `"forever"`, and `namePrice` tells
what the choice costs. `foreverPrice` is `null` where names are sold for a period
only. A name without an end has `expires: "forever"`. While `expires` is `null`, the start time of a registration
is not known yet: send nothing for the name until then, since an estimate would
be a few chi too low.

## Injected wallets

The provider package uses `window.xian` for the default provider namespace,
`window.xianProviders` for multi-wallet discovery, and dispatches the
`xian#initialized` event when a wallet registers itself.

For transaction flows, injected wallets can:

- sign or send a fully prepared unsigned tx
- prepare the tx inside the wallet with `prepareTransaction(...)`
- send an intent directly with `sendCall(...)`

### Connect, sign and send from a dapp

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
  kwargs: { to: recipientAddress, amount: 5 },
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
    kwargs: { to: recipientAddress, amount: 5 },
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

Ask the wallet to track a token:

```ts
await wallet.watchAsset({
  type: "token",
  options: { contract: "currency", symbol: "XIAN", name: "Xian" },
});
```

### Register a wallet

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

## Subscriptions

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

## Exact numbers and VM profiles

New clients, standalone wire helpers, offline transaction preparation and the
compiler bridge use `xian_vm_v2` by default. Pass large integers as `bigint` and
decimal amounts as `fixed("0.000000000000000000000000000001")` from
`@xian-tech/client`. Use exact decimal strings for token helpers.
The SDK checks limits before signing or simulation. V2 reads return decimals
as `{ __fixed__: "1.25" }`. Pass the value directly into another contract call,
or use `fixedValueText(value)` for display. For archived V1 fixtures, explicitly
select `vmProfile: "xian_vm_v1"` on the client or compiler bridge, or pass
`"xian_vm_v1"` as the second argument to a standalone wire helper.

## DEX planning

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

For V2 swaps, `selectBestXianDexV2ExactInRoute` accepts reserve and input
amounts as strings. Supply each token's precision from metadata using
`precision0` and `precision1`. Omit them for tokens with no declared
precision. `planXianDexV2ExactInExecution` produces ready-to-sign approval
and swap calls with the same truncation as the router.

## Private XIAN

### Opt-in pool fees on experimental networks

Use the matching local engine and a trusted validating node on a fresh pool with private fees enabled. Keep the existing public-fee methods for public deposits. Call `client.getFeePolicy()`, then `privateFeeQuote("transfer", policy)` or `privateFeeQuote("withdraw", policy)` from the MatRiCT entry point. The quote contains chi and an exact decimal string of atoms. Show the owner the fee, amount, total, network, pool and destination before preparing any spend.

After approval call `executeMatRiCTWallet` with the ordinary scoped wallet, password, verified history and local prover. Set `op` to `private-fee-transfer` or `private-fee-withdraw`, supply `amount` in atoms and the invoice or public withdrawal address as `recipient`. Supply `privateFee: { policy, approvedAtoms }` with the exact fee the owner approved. The withdrawal amount is the net payout. An XPF1 payment needs two separate funded pairs and two disjoint lists of 100 candidate notes.

For opt-in single-proof payments the chain must also enable `single_proof_fees=True`. On this local test profile use `privateFeeQuote("single", policy)` and `op: "private-fee-single"` with the invoice and the exact approved fee as above. XPF2 consumes a single pair covering payment plus fee and uses 100 references. It charges 45,000 chi. No automatic fallback occurs. The public sees the fee and the candidate list but no public fee payer. The separate proof profile is experimental and unaudited.

Keep the successful result's encrypted backup. Save `privateFrameHash` locally before `client.broadcastPrivateFee(privateFrame, privateFrameHash)`. The bytes authorize the full payment. Avoid logging them, simulating them or passing them to a remote signer. After an interrupted broadcast, call `await client.waitForPrivateFee(privateFrameHash)` and sync before deciding whether to retry. A timeout leaves the outcome unknown. Private broadcasts, receipt recovery and pool reads reject redirects, omit credentials and referrers, and disable HTTP caching. Supply a trusted final RPC URL and ensure any custom Fetch implementation honors those settings. The ordinary account transaction field of a matching receipt is absent. The SDK uses nonce zero only as a submission placeholder. No public account nonce is advanced.

Use `PrivatePaymentRefused` and `PrivatePaymentUnknown` for wallet displays.
The first describes a confirmed refusal. The second keeps the signed payment
available for a status check before trying again. For a structured admission
outcome, `privatePaymentMessage("rejected", reason)` translates recognized
reasons into predefined explanations. Use `privatePaymentMessage("unknown")`
when the outcome is uncertain. Keep raw replies and signed records out of
activity and error displays. Native private payments still require a pinned
node, a paid fee policy and the local proving workflow.

The [native XIAN private wallet](../packages/client/MATRICT.md) builds deposits,
payments and withdrawals using a local prover.
