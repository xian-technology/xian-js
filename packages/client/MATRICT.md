# Private native XIAN wallet

The experimental `xian-matrict-n50-v1` pool holds native XIAN. One atom is
0.00000001 XIAN. A deposit publicly opens two outputs. A payment spends two
notes and creates two private outputs. A withdrawal spends two notes, reveals
the beneficiary and payout, and creates one private change output. The public
fee payer submits an ordinary Xian account transaction to
`con_native_shielded_pool`. The wallet supplies the single `record` argument.
Supply an explicit `chiSupplied` when building the transaction. The client
keeps the record out of RPC simulation.
The pool must be enabled by the chain and provisioned with a unique 32-byte
pool ID. Each portfolio and backup is specific to one chain and pool.

## Reviewing the execution fee

Supply a numeric chi budget for a deposit, payment or withdrawal. Each private
payment or withdrawal record already authorizes the movement. A third party
holding a deposit record could fund and enroll its outputs. Keep these records
on the device until the user approves.

For a public allowance or revocation, the wallet can explicitly request
`chi: "estimate"`. The validating node sees the fee payer, pool and public
allowance amount. Read the selected validating node's committed policy with
`loadPrivatePaymentFeeCap(privateHistoryOptions(pin))`. Pass its result to
`estimatePrivatePaymentChi(client, sender, allowance, maxTxChi)`. The helper
rejects an estimate above that limit and adds up to two chi of headroom. Show the resulting
numeric budget for approval. A failed estimate requires a new review. A
numeric budget skips fee simulation. Read the cap before creating a spend
record and again before signing the outer transaction. A missing policy or
a lower limit that invalidates the review requires a fresh review. The node
enforces the policy in effect when it accepts and executes the signed bytes.

## Local calls

Import `createMatRiCTProver`, `executeMatRiCTWallet` and `loadMatRiCTHistory`
from `@xian-tech/client/matrict`. Instantiate the prover once from the bytes
of `@xian-tech/client/matrict/prover.wasm` supplied with the wallet. The SDK
checks its SHA-256 digest, rejects modules with imports and clears its I/O
buffers after each synchronous operation. Schedule private proving off the UI
thread. All private keys, note openings and proofs are produced locally.

The same engine is installed as `xian-matrict-wallet`. Send one JSON object
on standard input. It returns one JSON object on standard output, exits
nonzero on failure, and accepts no secrets in command-line arguments.
`XIAN_MATRICT_WASM` may specify a local copy of the identical package binary.

Each request has `version: 1` and an `op`. Wallet operations require a
`scope` with `chain_id`, `pool: "con_native_shielded_pool"` and the lowercase
hex `pool_id`, plus a local `password`. Supply the encrypted backup returned
by a previous successful operation. An `ok: false` response carries an
error and must prevent submission.

| Operation | Additional input | Successful response |
| --- | --- | --- |
| `create` | None | Fresh encrypted backup |
| `invoice` | Backup | One-time invoice containing two independent output descriptors |
| `restore`, `balance` | Backup | Backup and last cached balance and note count |
| `sync` | Backup and finalized history | Updated encrypted backup, balance in atoms, unspent note count, and `spendable`: the largest amount one payment can move |
| `deposit` | Backup, history, decimal atomic amount, optional recipient invoice | Updated backup and unsigned public fee-payer contract call |
| `transfer` | Backup, history, decimal atomic amount and recipient invoice | Updated backup and unsigned pay call |
| `withdraw` | Backup, history, decimal atomic amount and 64-character lowercase recipient account | Updated backup and unsigned withdraw call |
| `inspect` | Base64 `record` only | Record hash, operation and any public amount/beneficiary |
| `history` (command-line adapter) | `rpc_url`, scope and trust profile | Finalized public history from the selected validating RPC |

Deposit funds must previously have been approved from the fee payer to the
pool. Only a chain-finalized successful call spends funds or creates notes.
Use finalized receipts, serialize approvals, and refresh the chain history
before retrying after an uncertain submission. An exact private payment uses both
recipient descriptors. Public account addresses, including withdrawal beneficiaries,
remain 64 lowercase hex characters. A private invoice is a distinct `xmi1:` string
of 12,869 ASCII characters because it carries two recipient descriptors. Exchange the full
invoice through an authenticated channel; the wallet can verify formatting and
scope, while the payer must authenticate who supplied it. Anyone who sees an
invoice can recognize its one-time descriptors in the ledger. Use a private
channel when that link is sensitive.
A partial payment creates one recipient note and one
fresh change note. A wallet holding a single note can make a public, fee-paying
zero deposit to obtain a companion input. Reusing an invoice can reveal its
recipient; the wallet rejects already-enrolled descriptors and the contract
enforces unique one-time public keys.

## History and recovery

Use an operator-selected verifying node over HTTPS or local loopback, the
expected first block hash and the genesis pool ID. `loadMatRiCTHistory`
takes `{rpcUrl,scope,trust}`. The `trusted_validating_node` trust mode takes
`first_block_hash`. The `pinned_app_hash` mode also checks `height`, `app_hash`
and the successor header. Both modes trust this validating node for committed
headers and freshness. They require V4 state inclusion proofs for the flag,
pool ID, counts, notes, deliveries and serials. A missing successor can delay
the read up to 20 seconds. Missing proofs, a mismatched root or parent, and
incomplete pages stop synchronization. The reader samples the starting
counts, verifies every public index to those counts and never sends an owner,
key, invoice or tag to the index.

`loadMatRiCTCheckpoint(options)` checks the pool without history pages.
Reuse a loader from `createMatRiCTHistoryLoader()` to fetch only the suffix.
Its private in-memory cache holds one verified public prefix for the selected
RPC, chain, pool and trust profile. A failed scan leaves the cache unchanged.
Use a single loader serially. A full `loadMatRiCTHistory(options)` also
works without retaining a cache. Neither function verifies validator
certificates independently.

Backups encrypt a 256-bit master and last-scan checkpoint with AES-256-GCM
and scope-bound associated data. The password KDF is PBKDF2-HMAC-SHA-256,
600,000 iterations, with a random 16-byte salt. Choose a high-entropy password
of at least 12 Unicode characters for creation. Restore and sync accept the
original password for existing backups.
Persist successful updates atomically. The original encrypted backup taken
before an invoice was issued can recover future receipts by scanning every
published tag. Each tag has a random 16-byte prefix and a 16-byte truncated
HMAC-SHA-384 discovery MAC keyed by the master. A matching tag triggers key
derivation and authenticated decryption. Coin and lattice key recomputation
precede credit. The current engine scans the entire indexed history per
synchronization and keeps the public note bytes locally in memory. Work and
memory grow with pool size. Network reads after a cached scan cover only
the status, headers and appended rows. Node uses platform SHA3-384 when
available and falls back to the same portable digest as the browser. Restore requires a complete
retained index or a trusted snapshot reproducing it. A cached balance can be
stale. Compromise of the master reveals historical receipts and spend keys.

## Wire and ownership

Admission revision 8 requires binary records for strict deposits, payments
and withdrawals. Sign the usual padded Base64 argument. The SDK places the
raw operation-specific record before the JSON header, after any opening
keys, and sends the exact frame to binary broadcast. Pending transactions
keep the hash and wire bytes of their originating network.

Let D(label) be ASCII `XIAN-MATRICT-N50-` followed by label, a zero byte,
and byte 1. The scope is the one-byte UTF-8 chain-ID length, chain ID,
32-byte pool ID and ASCII `con_native_shielded_pool\0currency\0`, with
literal zero bytes. For a tag, HKDF-SHA-512 uses the master as IKM, scope
as salt, and D(label) followed by the tag as info. The `LATTICE`, `MLDSA65`
and `MLKEM768` labels derive 32, 32 and 64 bytes respectively. Each one-time
lattice descriptor is derived from the lattice seed and the serial bound to
its ML-DSA-65 public key. Both owners sign a SHA3-384 digest of the full
payment body, slot and scope. Independent of that spend authority, the
fee payer signs the normal account envelope. The KEM key is separate from both.

An output's 1,605-byte delivery is the 32-byte tag followed by single-shot
HPKE base-mode ciphertext using ML-KEM-768 (0x0041), HKDF-SHA-256 (0x0001)
and AES-256-GCM (0x0002). HPKE info is D(DELIVERY), scope, tag, ordinal
byte and SHA3-384 of the concatenated public lattice key and coin. External
AAD is empty. The 469-byte plaintext is a 461-byte opening followed by the
little-endian u64 amount. The 1,088-byte encapsulation and 16-byte AEAD tag
are included in the delivery. Independent Go FIPS 203/204 and HPKE vectors
are checked in under `tests/fixtures/matrict`. Upstream source credits and
distribution notices accompany the WASM under `assets/NOTICE.txt`.

Each proof uses 50 candidate pairs from 100 distinct prior ledger outputs.
The wallet recovers co-creation from the enabled pool's immutable ordinal
sequence. Deposit and pay append [0,1]; withdrawal appends [1]. All fifty
rows must share the real pair's co-creation relationship. A co-created
real pair requires 49 disjoint prior co-created pairs. Otherwise the wallet
samples without replacement and rejects any draw with a co-created pair.
Every row's orientation and the real row's position are randomized.

This protects against identifying a single co-created row by simple
inspection. Deposits and withdrawals expose amounts and participants. Amount,
age, pool size, external payment history, timing, recipients who disclose
their keys and a participant who funds many decoys can narrow the candidate
set. A 50-row proof makes no guarantee of 50 plausible independent owners.
The sampler and combined protocol still require independent cryptographic
and anonymity review before a public-network decision.

## Optional local acceleration

The Node wallet uses WASM by default. For local transfers and withdrawals
on a supported POSIX desktop, set `XIAN_MATRICT_NATIVE` to an absolute path
to a trusted `xian-matrict-prove` build and `XIAN_MATRICT_NATIVE_SHA256`
to its independently established lowercase SHA-256 digest. The build comes
from `packages/xian-matrict/scripts/build-native.sh` in xian-contracting.
The process receives private input. Protect the host, configuration and
build. Never accept executable paths or hashes supplied by a counterparty.

The wallet runs a verified copy once with empty environment and private
pipes. WASM checks both output openings and the proof, and the wallet
checks input serials before authorization. A configured failure stops
the spend. Unset both variables to return to WASM. Mobile and browser
clients continue to use WASM. After building the SDK, run
`npm run test:matrict:native` with both settings and
`XIAN_MATRICT_TEST_SPEND` pointing to the public spend vector produced
by the native ABI tests for full cross-checks.

## Checking a sponsored payment

Use `verifySponsorablePayment(record, scope, history, prover)` only with
complete, independently authenticated pool history and a local verifier.
This checks a pay record against the snapshot, including its scope, spend
authorizations, unspent serials, ring, outputs and proof. It returns the
operation and record digest. The Node wallet exposes this as
`verify-payment` without wallet credentials. Never submit the record to
a simulator. A competing transaction can still arrive before inclusion.
The sponsor must separately approve the public fee and can lose fees on
a failed transaction. The sponsor can relay the payment once it has the
record. Timing and fee payer are visible on chain.
