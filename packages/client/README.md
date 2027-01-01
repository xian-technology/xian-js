# @xian-tech/client

This package owns the typed Xian client surface for JS / TS consumers.

It includes:

- HTTP and ABCI query helpers
- [Fee estimates and budget reservations](../../docs/GUIDE.md#chi-estimates) for free and paid networks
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

Pass the complete account name to `getTokenBalances`, including any
slashes. The client sends all three pagination and balance options for
such accounts so the node can distinguish them from the name.

To resume an event history, pass the last ID as `afterId` to `listEvents`.
It must be a safe integer. The client checks the entire forward page for
increasing IDs before returning it. Gaps between IDs are allowed.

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

## Accounts

On a strict network (version 2 of `_accounts.policy`) an account needs no
registration. Its keys exist as soon as its recovery phrase does, and with them its
address: 64 lowercase hex characters, the same on every strict network.

```ts
import { XianAccount, XianClient } from "@xian-tech/client";

const account = XianAccount.fromPhrase(phrase); // or fromPhrase(phrase, 1) for the next one
console.log(account.address); // offline and free; the account can receive now

await client.sendTx({ sender: account.address, contract: "currency", function: "transfer",
  kwargs: { to, amount }, signer: account, waitForTx: true });
```

Ed25519 and ML-DSA-65 sign together. The first transaction carries the public keys,
which cost no extra chi, and the network keeps them. The client finds out by itself which
form is due: it asks for the committed keys before a signature until it has seen them.
Several transactions sent before the first is in a block work too.

- `XianAccount.generate()` makes an account without a phrase. Keep `masterSeed`.
- `account.onChain(chainId)` is a `HybridAccountSigner` for one network. It signs permits
  and approvals.
- `account.signTransaction` signs offline. It carries the keys, which a strict network also
  accepts later, as long as they were never replaced.
- `accountToShow(client, oldAddress, newAddress)` tells a wallet which address of a phrase
  is of use on a network, and `ACCOUNT_TEXT` has the words.
- A wallet with several accounts and networks keeps a `WalletAccounts` record. `nextAccount`
  adds an account. `askNetwork` and `withNetworkFacts` learn which addresses work on a network,
  and `shownAccounts` and `withShownAddress` say which ones to list and to use. No address is
  shown before the first answer, and none that nobody could use there.
- An `AccountError` says in plain words why an account can't sign. Its `code` is
  `keys_replaced` (the phrase alone no longer opens the account), `not_here` (the network has
  no such accounts) or `first_transaction_needed` (a contract can check a permit only after
  the network has the keys).

Neither a contract nor a payment service can check a signature of an account that
never sent anything, because only the address is known.

`account.master(chainId)` is the backup of these keys for one network, and
`exportAccountMaster` encrypts it with a password of at least 12 characters. It is also the
authority to replace the keys: pass `accountBackupFromMaster(master, "recovery")` to
`draft.sign` or `vault.submit`. After that the new backup file opens the account, and
the phrase does not.

`createAccountMaster(chain, undefined, 0, seed, policy, version)` recomputes an account from a bare
seed. State the version that made it: 2 up to 0.6, 3 since. Backup files of
versions 1 and 2 stay valid and open the same accounts.

### Keep keys in a wallet

`AccountVault` signs for all accounts of a wallet through an encrypted, atomic store and an
`XianClient`. Use one shared store per wallet. Pass the shown `XianAccount` as third argument;
the vault stores nothing of it. `vault.sign(tx, legacySigner)` picks the right keys and form,
and `reconcile(sender)` tells what the vault can do for an address. Keys of a self-made
account that an earlier version of a wallet stored, also those with an unfinished
registration, work at once on a strict network.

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

Existing addresses can enroll while a version-1 registry allows migration, or once on a
strict network that lists them. Version 2 requires both signatures for spending. Keys can be
replaced (`rotate`, `recover`) after the first transaction, with approval from the
current recovery credential. Every transition preserves the existing address and
nonce. Once a protected wallet has local active, retained, or pending keys, a
missing remote record cannot switch it back to legacy signing. Transport errors
and malformed registry responses propagate to the caller.

For strict version-2 ordinary spends, the transaction wire format contains the five-byte
`XIAN\x01` tag, the 3,401-byte authorization frame, and the canonical V2
JSON payload. A first transaction has the tag `XIAN\x02` and the 3,968 bytes of the four
public keys after the frame. Its scheme is `xian_account_opening_v1`, and `auth.record`
holds the keys. Lifecycle transactions and migration-network spends use the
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

## Other keys for an account of a phrase

If somebody may have seen the words, an account can get keys that don't follow from them. Its
address stays. The phrase holds the authority for the first change, so no old file is needed.
The same vault guides a wallet through it, for the `XianAccount` that it got as third argument:

1. `keyChangeStatus(address)` tells whether it is possible, what it costs and how far it is.
   An account that never sent anything is `unused`: the network has no keys to replace.
2. `prepareKeyChange(address)` creates the new master, or returns the one already saved.
   Write it to a file with `exportAccountMaster`.
3. `confirmKeyChange(address, file, password)` opens that file and compares it.
4. `sendKeyChange(address, cost)` signs and sends once. `resendUpgrade(address)` repeats it.

An account whose keys are in a file (`from_file`), or were changed before (`changed`), carries the
same steps in `again`. The last one needs the file from before: `sendKeyChange(address, cost, old)`.

Until the network decided, the vault signs nothing else for this account. Afterwards it signs with
the new keys. Another wallet with the same words sees `replaced`, and
`openFile(address, file, password, openWallet)` takes the keys from the file. `KEY_CHANGE_TEXT` has the
words that all wallets show.
