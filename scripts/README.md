# Scripts

## Contents

- `release-context.mjs` — checks the release manifest, resolves a tag to an immutable commit,
  checks the pinned sibling source and lockfile versions, and verifies the packed packages
- `release-context.node-test.mjs` — tests of the manifest and version rules, run with Node's
  own test runner
- `packed-install-smoke.mjs` — packs the types, client and provider packages and installs them
  in an isolated project with a fresh npm cache
- `fixtures/packed-nonce-smoke.mjs` — the program that project runs
- `verify-matrict-source.mjs` — checks that the shipped private payment module equals the one
  in the pinned `xian-contracting` source
- `dex-live-smoke.mjs` — trades on a live DEX with the built packages; configured through
  environment variables

## Notes

- The install check needs access to the npm registry. It tests the dependency ranges of the
  packed packages through normal npm resolution and does not reuse the workspace lockfile. It
  prints the resulting lockfile with exact versions, URLs and hashes, and removes all
  temporary files on success and on failure.
