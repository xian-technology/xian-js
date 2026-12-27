# @xian-tech/web-kit

This package owns the reusable browser-app glue shared by Xian web frontends:
wallet connection helpers, RPC client persistence, formatting, toasts, and
React integration.

It builds on `@xian-tech/provider`, so individual web apps do not re-implement
the same wallet/RPC plumbing. An app brings its own client, usually the
`XianClient` of `@xian-tech/client`.

## Contents

- `src/wallet.ts`, `src/wallet-react.tsx`: injected-wallet connection helpers
  plus the React wallet context and hooks (`WalletProvider`,
  `useXianWallet`, `connectWallet`, `sendCall`). `sendCallFailureMessage`
  and `assertSendCallSucceeded` turn a failed call into user-facing text.
  `sendCall` and `assertSendCallSucceeded` throw an `UnconfirmedError` when
  nobody knows yet whether the transaction ran: show it as an open question,
  not as a failure, because sending again could run it twice. `failureNotice`
  is the toast for either.
  `txFailureText` explains an `Out of chi.` failure as a chain-state change
  since the estimate (transactions supply their simulated chi plus a small
  margin).
- `src/walletconnect.ts`, `src/wallet-connection.ts`, `src/connect-dialog.ts`,
  `src/walletconnect-client.ts`: the choice between the browser extension and a
  wallet on the phone (see below).
- `src/rpc.ts`, `src/rpc-react.ts`: RPC client creation and persisted
  RPC-endpoint stores (`createXianRpcStore`).
- `src/toast-react.tsx`: toast provider and helpers.
- `src/format.ts`: address, number, date, and clipboard utilities
  (`shortAddress`, …). Pass every name a stranger can choose, such as a token
  symbol, through `displayName`.

## WalletConnect

Call `enableWalletConnect` once, before the app renders:

```ts
enableWalletConnect({
  projectId: "...",         // of your Reown project; empty keeps the extension only
  name: "My site",          // shown by the wallet when it asks for approval
  network: () => client,    // the XianClient of the network the site shows
  walletUrl: "https://..."  // optional: where people get a wallet
});
```

From then on the helpers, `useXianWallet` and `getInjectedWallet` use the wallet
the user picks. Connecting opens a dialog with the extension (when the browser
has one) and a WalletConnect code; on a phone it offers a button that opens the
wallet instead. The connection survives a reload and ends when either side
disconnects, so a site needs a way to disconnect (`disconnect` of
`useXianWallet`).

- A phone is connected for one network. After the site moves to another one,
  connecting asks for approval again.
- Only `xian_sendCall` goes through the relay. The site waits for the receipt
  itself, through `network()`: the relay refuses answers above about 60 KB, and
  a phone suspends the wallet once the user is back in the browser.
- The wallet shows the page's favicon (`<link rel="icon">`) next to the site's name.
- A call with a whole number too long for WalletConnect's encoding is refused
  with an explanation instead of reaching the wallet changed.
- The client is loaded when someone picks the phone. Sites with a content
  security policy allow `wss://relay.walletconnect.org` and
  `https://verify.walletconnect.org` in `connect-src`, and the latter in
  `frame-src`.
- Theme the dialog with `--xian-connect-surface`, `-text`, `-muted`, `-line`,
  `-accent`, `-accent-text`, `-radius` and `-font` on `:root`.

Pages without a build step import `dist/standalone/wallet-connection.js`; it
exports `createWalletConnection`, which returns a provider with the same
`request` and `on` as the extension's. Serve the files of that folder together.

`scripts/bundle.mjs` packs the WalletConnect client at build time, so sites
install none of its packages.

The client is under the WalletConnect Community License, not under this
package's MIT license: Portions © 2025 Reown, Inc. All Rights Reserved. Whoever
runs a site with it accepts those terms. They need a commercial license above
500 monthly active users or 2.5 million RPC calls a month, ask for this
notice and a copy of the license, and allow the client only with Reown's
network. The dialog shows the notice and links it to
`walletconnect-client.LICENSES.txt`, which Vite puts into the site's build;
with another bundler, check that the link works.

## Notes

- Keep this package app-agnostic: shared helpers only, no app-specific
  business logic or styling systems.

`createXianRpcStore` keeps the selected endpoint in memory. Set `storageKey`
to persist it in the supplied storage adapter or available browser localStorage.
Memory-only stores do not access browser storage. Endpoint changes replace the
cached client and notify epoch subscribers once per changed URL.

`maybeDate` interprets offset-free contract timestamps as UTC, including
microsecond fractions (truncated to JavaScript milliseconds). Explicit timezone
offsets are honored. This keeps chain timestamps consistent across browser
timezones.
