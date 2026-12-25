# Packages

## Purpose

This folder contains the publishable `xian-js` workspace packages.

## Contents

- `client/`: typed RPC client, tx helpers, Ed25519 signer, and websocket
  subscriptions (`@xian-tech/client`)
- `dex/`: protocol-neutral exact-in routing, constant-product math, and named
  transaction-call adapters (`@xian-tech/dex`)
- `provider/`: browser provider contract, injected-wallet discovery, and a
  simple in-memory provider (`@xian-tech/provider`)
- `types/`: shared transaction, signer, number, and broadcast-mode types
  (`@xian-tech/types`)
- `web-kit/`: shared browser-app helpers for wallet connection, RPC client
  persistence, formatting, toasts, and React integration
  (`@xian-tech/web-kit`)

## Dependency Direction

- `types/` has no workspace dependencies
- `dex/` has no workspace dependencies and performs no network or wallet I/O;
  future DEXes add adapters without duplicating its routing core
- `client/` and `provider/` build on `types/`
- `provider/` may depend on the client contract; `client/` must remain
  provider-agnostic
- `web-kit/` builds on `client/` and `provider/`

```mermaid
flowchart LR
  Types["packages/types"] --> Client["packages/client"]
  Dex["packages/dex"] --> Dapp["DEX app or agent"]
  Types --> Provider["packages/provider"]
  Client --> RPC["Xian RPC and websockets"]
  Provider --> Client
  Client --> WebKit["packages/web-kit"]
  Provider --> WebKit
  Example["examples/browser-dapp"] --> Provider
  Example --> Client
  WalletProduct["xian-wallet-browser"] --> Provider
  WalletProduct --> Client
```
