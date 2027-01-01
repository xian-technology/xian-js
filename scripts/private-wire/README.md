# Private payment wire research

This offline experiment compares a reversible transport representation with the current XMP1 wallet and models the space needed by a future proof system. It has no package export or RPC endpoint. Generated records are relayable test artifacts. Use only disposable keys, a fresh directory and the fixed local fixture. No experiment flag enables XPR2 on a validator.

## Generate a corpus

Use the matching xian-contracting research checkout as a sibling. From the xian-js root with development dependencies installed, run the following in a disposable shell.

```sh
set -eu
umask 077
npm run build
node --test scripts/private-wire/*.node-test.mjs
lab=$(mktemp -d)
trap 'rm -rf "$lab"' EXIT
node scripts/private-wire/vectors.mjs "$lab/corpus" 50 > "$lab/frames.json"
cd ../xian-contracting/packages/xian-matrict
XIAN_WIRE_CORPUS="$lab/corpus" cargo test --release --locked --offline --lib wire_experiment::corpus -- --ignored --nocapture
```

Choose 50 or 500 deposits to start with 100 or 1,000 candidate notes. Each case then generates eight payments and eight withdrawals, covering exact and partial spends. Each owner receives a distinct random master. The SDK signs and checks each original enrolled-account transaction, checks payment sponsorship against the fixture history, recovers balances by scanning the public outputs and ensures that the ordinary transaction decoder rejects the compact representation. Five timed encodes per frame follow warm-up. Time covers packing and copying the complete frame. It excludes proving, account authorization, broadcast and extraction of the original binary record.

The paired Rust test checks equality of the complete signed frame and ordinary verification of the reconstructed record. Its layout and test boundaries are in `packages/xian-matrict/WIRE_EXPERIMENT.md`. This is a local history fixture. It does not simulate consensus, account fees, RPC authentication or block inclusion.

## Why model the set description too

[Lyubashevsky, Nguyen and Seiler, Figure 3](https://opencryptology.org/2021/564/versions/20210516T091008Z.pdf#page=12) give rounded proof sizes for their two-input, two-output construction at five set sizes. [IBM's publication entry](https://research.ibm.com/publications/smile-set-membership-from-ideal-lattices-with-applications-to-ring-signatures-and-confidential-transactions) provides the conference context. The paper describes a different construction. No SMILE code executes here.

From this directory, pass an observed current signed payment length to the sizing calculation.

```sh
node --input-type=module -e 'import {project} from "./scaling.mjs"; console.table(project(100856))'
```

The model subtracts the current 66,864 proof bytes and 400 index bytes, retains every other byte even where designs differ, interprets a published KB as 1,024 bytes and adds three alternative descriptions of the candidate set. One explicit list costs four bytes per index, two lists cost eight, and a hypothetical authenticated catalog ID costs 48 bytes. The last case assumes the validator can already resolve the catalog unambiguously. It excludes distribution, storage, authenticated updates, selection policy, any additional commitments and verification costs. No equivalence of security level, statement, anonymity or proof time is assumed.

At 32,768 candidates with an illustrative 100,856-byte baseline, those totals are 195,384, 326,456 and 64,360 bytes. The first two would exceed the current payload cap even before Base64. The third is a research target. Its feasibility depends on a common authenticated set that preserves owner privacy without disclosing wallet-specific lookups. A larger nominal set alone gives no independent-owner guarantee.

Before evaluating a replacement, require a full interoperable implementation, proof and parameter review, an explicit scheme and scope binding, and tests for escrow conservation, serial uniqueness, delivery, recovery, censorship and reorgs. Measure the actual serialized transaction, prover memory and latency, validation and ledger reads on minimum hardware. Do not select a replacement based on the projected sizes.
