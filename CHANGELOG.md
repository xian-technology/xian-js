# Changelog

The headings set the next version, see the
[changelog rules](https://github.com/xian-technology/xian-meta/blob/main/docs/REPO_CONVENTIONS.md#changelog).
Earlier releases are on [GitHub](https://github.com/xian-technology/xian-js/releases).

## Unreleased

## 0.7.0 - 2026-12-25

### Added

- Sites can connect a wallet on another device: `enableWalletConnect()` in
  `@xian-tech/web-kit` offers the browser extension and WalletConnect in one
  dialog. It contains WalletConnect 2.26.2 under the WalletConnect Community
  License.
- The wallet shows the icon of the site it connects to.

### Changed

- `@xian-tech/client` also accepts `@xian-tech/compiler` 0.4.
- A WalletConnect session in `@xian-tech/provider` offers only the methods the
  user approved, and refuses a call for another account before it leaves the
  page.
