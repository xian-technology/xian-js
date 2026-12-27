# @xian-tech/client

This package owns the typed Xian client surface for JS / TS consumers.

It includes:

- HTTP and ABCI query helpers
- transaction payload building, signing, and broadcast helpers
- versioned, chain/account-bound external message signing helpers
- raw Ed25519 primitives for transaction internals and explicit low-level use
- native indexed event subscriptions and dashboard state and event streams
- the [local private native XIAN wallet and command-line engine](MATRICT.md)

It does not own:

- browser wallet discovery
- wallet-provider event contracts
- framework-specific bindings

```mermaid
flowchart LR
  App["JS or TS app"] --> Client["XianClient"]
  Client --> Queries["ABCI and HTTP queries"]
  Client --> Tx["Build, sign, and broadcast tx"]
  Client --> Watch["Websocket subscriptions"]
  Signer["Ed25519Signer"] --> Tx
  Queries --> Node["Xian node"]
  Tx --> Node
  Watch -->|exact indexed event filters| Node
  Watch --> Dashboard["Dashboard websocket"]
```

`XianClient.sendTx(...)` reserves automatic nonces per client instance, chain,
and sender, including across concurrent calls. It serializes each same-scope
build/sign/broadcast lifecycle so sequential nonces reach CheckTx in order;
different senders and chains remain concurrent. Explicit nonces bypass the
manager. Structured rejection makes the next send refresh the network nonce;
an async acknowledgment without finalization, ambiguous transport failure,
or wait timeout blocks further automatic sends until
the network nonce advances or the caller deliberately invokes
`resetNonceReservation(...)` after independent reconciliation.

Send with one client instance per key. Two clients or processes that make the
same call at the same moment can read the same nonce and sign the very same
transaction. The chain runs it once, and both calls report that one receipt.
Compare the transaction hashes when two equal payments must both happen.

`requestTimeoutMs` covers response headers and JSON body consumption for both
RPC requests. A zero or negative value disables the deadline.
`maxResponseBytes` (default `MAX_RESPONSE_BYTES`, 32 MiB) caps an RPC
response body. The client stops reading at the limit, also for chunked bodies
without a length, and throws `ResponseTooLargeError`, a `TransportError`.
Per-call query options can override it or supply an abort signal; caller
cancellation preserves its original reason. Request completion releases timers
and fallback abort listeners.

Use `signXianMessage(...)` and `verifyXianMessage(...)` for external messages.
Their version-1 payload is length-prefixed and binds the signature to a Xian
chain ID and account. `signMessage(...)` and `verifyMessage(...)` operate on raw
UTF-8 bytes and must not be used to implement a wallet's `xian_signMessage`
request.

Indexed transaction `payload` and event `data` / `dataIndexed` fields are
normalized to records whether BDS returns objects or JSON text. Large integers
remain `bigint`; malformed or non-object columns become `null`. The original
row remains available as `raw`. Event consumers should read both `dataIndexed`
(indexed identifiers) and `data` (other fields). An absent recent-events index
returns `available: false`; an available index with no events returns an empty
list with `available: true`.

The client, compiler bridge, standalone wire codecs and transaction preparation default to `xian_vm_v2`. For an archived V1 test configuration, explicitly set `vmProfile: "xian_vm_v1"` or pass `"xian_vm_v1"` to the standalone helpers.
Pass decimals as `fixed("1.25")` and integers above the safe-integer range
as `bigint`. For user-entered nested JSON use `parseContractJson(text)`. It
reads numeric tokens before JavaScript rounds them. V2 contract calls and state
reads return decimals as `{ __fixed__: "1.25" }` and large integers as `bigint`.
Pass the returned value directly to another contract call or use
`fixedValueText(value)` for display. Receipt execution results use these same
types. The signed transaction in a receipt preserves its original wire tags.

For amounts that people type into a page, call `typeCommasAsPoints(document)`
once: a comma typed into a field with `inputmode="decimal"` or `data-decimal`
becomes a point. `fixed` refuses a pasted comma, because "1,000" can mean a
thousand; `NO_COMMAS` is the message for it.

`getTx` throws `TxNotFoundError` for an unknown hash. `waitForTx` can recover
committed receipts from recent blocks when the transaction index is unavailable.

Use `compileContractArtifacts({ moduleName, source })` from `@xian-tech/client` with the optional WASM compiler installed to inspect a V2 artifact offline. Pass `vmProfile: "xian_vm_v1"` to reproduce archived V1 artifacts. Deployments send cleartext source to the validator.

## Hybrid account custody

`MasterAccountTransitionDraft.create(chainId)` generates a native account with
a 64-character lowercase hex address at `draft.active.sender`. Both Ed25519 and
ML-DSA-65 sign each spend. The active and recovery keys are independent. Keep
the master backup offline. The child wallet for routine use needs only active
keys. Master backups require encryption and a password of at least 12 characters.

Applications can use `AccountVault` with an encrypted, atomic store and their
`XianClient`. Use one shared store per wallet. Call `vault.beginCreate()`, save
the file returned by `draft.exportMasterBackup(password)`, and reopen it with
`draft.verifyMasterBackup(contents, password)`. Fund the address to cover the
network's transition fee and call `vault.submit(draft, "create")`. The vault
persists the candidate before broadcasting. Call `reconcile(sender)` to check
the committed record. Use `HybridAccountSigner` or `vault.sign` for regular
transactions through the existing client, nonce, and broadcast interfaces.
`signer.signContractProof(contract, message)` signs a contract proof, such as
an XSC-002 permit message, for `crypto.verify_account` in exactly that contract
(signing role `contract_proof`); `verifyContractProof` checks one off chain.
`signer.signWalletApproval(proposalId)` approves one wallet proposal digest
with its own signing role, `wallet_approval`, and `verifyWalletApproval`
checks one, as `xian-wallet-cli` does.

`constructPermitMessage(terms)` builds the XSC-002 permit message byte for byte
as xian-py's `construct_permit_message` does (shared vectors in
`tests/fixtures/permit-messages.json`). `signer.signPermit(terms)` builds and
signs it for the signer's chain and account:

```ts
const owner = signer.getAddress();
const nonce = BigInt(((await client.getState(token, "permit_nonces", [owner])) as number | bigint | null) ?? 0);
const terms = { tokenContract: token, spender: "con_dex", value: "2.5", deadline: "2099-01-01 00:00:00", nonce };
const signature = signer.signPermit(terms);
// Send { owner, spender, amount: terms.value, deadline, nonce, signature } to `permit` on the token.
```

The amount is decimal text, a `bigint` or a `fixed(...)` value; the deadline
is canonical UTC `YYYY-MM-DD HH:MM:SS` text or a `Date`. Floats, other
deadline spellings and unpaired surrogates are refused.

Existing addresses can enroll while a version-1 registry allows migration.
Version 2 accepts native creation, rotation and recovery and requires both
signatures for spending. Both rotation and recovery require approval from the
current recovery credential. Every transition preserves the existing address and
nonce. Once a protected wallet has local active, retained, or pending keys, a
missing remote record cannot switch it back to legacy signing. Transport errors
and malformed registry responses propagate to the caller.

For strict version-2 ordinary spends, the transaction wire format contains the five-byte
`XIAN\x01` tag, the 3,401-byte authorization frame, and the canonical V2
JSON payload. Lifecycle transactions and migration-network spends use the
ASCII-hex envelope. `prepareTransaction(tx)` exposes the exact RPC body bytes
in base64 via `rpcBase64`, their SHA-256 `txHash`, and canonical signed JSON
for durable replay. The vault reads the committed policy before signing. Supply
`new HybridAccountSigner(backup, policyVersion)` when offline with an
unmarked role backup. No signer retries an admission refusal with another
signature scheme or encoding.

## Accounts from the old network

A strict network can list addresses of an old network, which may register new
keys once. `AccountUpgradeVault` is an `AccountVault` that guides a wallet through
it and can stop at any point:

1. `upgradeStatus(address)` tells whether the network lists the address, what the
   step costs and how far it is. `upgradeNotice(status)` puts it into words.
2. `prepareUpgrade(address)` creates the new keys, or returns those already saved.
   Write them to a backup file.
3. Open that file again and pass the vault it holds to
   `confirmUpgradeBackup(address, opened)`. Nothing is signed before.
4. `sendUpgrade(address, oldPrivateKey, cost)` signs and sends once. While the status
   is `sent`, call `resendUpgrade(address)`: it repeats the same transaction.

`listedAccounts(client, seed)` finds the listed accounts of a recovery phrase in all
the ways released wallets derived them.
