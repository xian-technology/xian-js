# Tests

## Purpose

Tests of the public behavior of `@xian-tech/client`.

## Contents

- `encoding.test.ts`, `transaction-wire.test.ts`, `chi-supply.test.ts`, `nonce-reservation.test.ts`
  — encoding, building, signing and sending transactions
- `client.test.ts`, `broadcast.test.ts`, `indexed-json.test.ts` — RPC, WebSocket and indexed
  data
- `hybrid*.test.ts`, `account-*.test.ts`, `backup-key.test.ts`, `permit-message.test.ts` —
  hybrid accounts, backups and permits
- `compiler*.test.ts`, `contract-proof.test.ts` — contract compiler and proofs
- `matrict-*.test.ts` — private payments
- `names.test.ts`, `owned-names.test.ts` — names
- `staking.test.ts` — staking with validators
- `staking-steps.test.ts` — the steps of staking that every wallet shows
- `fixtures/` — test vectors

## Next

- Run `npm test` from the repo root.
