# Changelog

The headings set the next version, see the
[changelog rules](https://github.com/xian-technology/xian-meta/blob/main/docs/REPO_CONVENTIONS.md#changelog).
Earlier releases are on [GitHub](https://github.com/xian-technology/xian-js/releases).

## Unreleased

### Changed

- Private broadcasts, receipt recovery and pool reads reject redirects and omit credentials and referrers. Configure the final RPC URL directly.

### Added

- Pay transaction fees from private notes on opted-in test networks. Choose single-proof transfers explicitly and use `waitForPrivateFee` to reconcile an interrupted broadcast.
- Support pinned local Node proving, independent sponsor verification and pool activity warnings. The default private transfer and withdrawal budget is 43,800 chi.

### Breaking

- Use admission revision 8 binary frames for strict deposits and withdrawals. Private sync now requires pool proofs and committed headers. Reuse `createMatRiCTHistoryLoader()` for incremental reads. Node accelerates public SHA3-384 scans when supported.

## 0.10.0 - 2027-01-01

### Breaking

- TypeScript wallets that read `PrivatePaymentReview.chiRate` must also
  handle decimal strings. The review uses a string when the wallet gives
  the SDK a `bigint` rate. Keep those digits exact when calculating fees.

### Added

- Wallets can read the fee mode, rate and transaction limit from a completed
  simulation or query the committed policy before simulating. The client
  calculates both the execution fee and the full reservation in XIAN
  without rounding through a floating-point number.
- Private wallet integrations can distinguish a confirmed refusal from an
  unknown outcome and show a safe message for each.

### Fixed

- Private payments keep the original transaction available for status
  checks after a lost reply. A later error before signing no longer
  points to the previous transaction.
- Staking uses the network's fee mode for Max and fee warnings. Wallets can
  keep large rates exact when checking staking and private payment balances.
- The Xian DEX planners refuse supplied quotes that use the same pool twice,
  even in reverse. This keeps them in step with the router's path checks.
- The client checks that a network-selected signer has the intended
  address before asking it to sign. It also checks the account workflow
  against the original payload and keeps the submitted nonce on errors
  if a caller changes the input while waiting.
- Native live watches reject repeated or out-of-order match indexes
  before delivering any events from that transaction. A resumed
  `listEvents` call rejects malformed replies that previously looked
  like the end of history.
- Resumed event reads reject unsafe cursors and stale or out-of-order
  rows. An invalid cursor could silently switch to newest-first data.
- Token balance queries keep slashes and segments like `/include_zero=true`
  in an account name separate from the query options.
- A failed WebSocket reconnect or subscription send no longer stops a
  live watch or throws an uncaught error from a background callback.
- The client checks receipt wait times before signing or broadcasting.
  Previously a payment could be sent before an invalid timeout caused an
  immediate error or an indefinite wait.
- Staking reads stop on invalid validator offsets and missing or repeated
  unbond entries. Previously a repeated page could double the pending
  amount or keep a wallet reading the same page.
- Filtered event pages reject stalled or invalid cursors and repeated or
  out-of-range events. A stale page could make a wallet count a staking
  reward twice.

## 0.9.0 - 2026-12-30

### Breaking

- `expires` of an owned name can be `"forever"`, for a name that was bought without an end.

### Added

- Xian Names (`names.xian.technology`) is one of `XIAN_APPS`, the apps that wallets show.
- Names can be bought forever: `nameCalls.register` and `nameCalls.renew` take `"forever"`,
  `nameOffer` tells its price in `foreverPrice`, and `namePrice` gives the price of a choice.
  On networks that sell names for a period only, `foreverPrice` is `null`.
- `nameStatistics` says who holds which names and what every account paid for them, and
  lists every purchase with its time. `nameHistory` says what happened to one name. Both
  take a node with an index.
- `nameAuctions` and `nameAuction` read auctions of names, and `nameCalls` has the
  transactions for them (`offer`, `auction`, `approveBid`, `bid`, `settle`, `cancel`).
- `offersToBuy` lists what accounts offer for names of others, and `nameCalls` has the
  transactions for it (`approveOffer`, `makeOffer`, `withdrawOffer`, `allowSale`, `acceptOffer`).
- `nameCalls.records` changes the text and website of a name, `nameCalls.give` gives it away.
- `nameExpiry`, `nameRecords` and `avatarImage` tell a page about a name of anybody.

## 0.8.0 - 2026-12-29

### Added

- `appsOverview`, `XIAN_APPS` and `APPS_TEXT` hold what the Apps page of a wallet shows: the
  apps for Xian with their pictures, the connected sites, and the words for both.
  `XIAN_APP_ADDRESSES` is the one place for the web addresses, by chain ID. It has all eight
  apps for `xian-mainnet-1`. An app without an address on a network is not shown there.
- `appRuleText` says in words what an app may do without asking.
- `activeChain` gives the chain ID of the network in use, also while the node is away.
- `sendKeyChange` takes the backup file from before as a third argument. So an account whose
  keys are in a file gets other keys too, and an account can change them again.

### Changed

- `keyChangeStatus` answers `from_file` for an account whose keys are in a file. `from_file` and
  `changed` carry the next change in `again`.
- `resendUpgrade` also works on networks without a list of old accounts.
- Keys that were checked once are not checked again as long as nothing about them changed. A phone
  needed a third of a second for each check, and a key change repeated it dozens of times.

## 0.7.1 - 2026-12-28

### Added

- `missingNewAccounts` and `withNewAccounts` give the accounts of a wallet from an earlier
  version their new addresses, without a network.
- `uncheckedAddressText` says whether the network has confirmed the address yet, for sites and
  signatures.

### Changed

- An account from a recovery phrase has its new address before the wallet has ever reached the
  network. `publicKey` was empty until then. An account that is only a private key still waits.

## 0.7.0 - 2026-12-28

### Breaking

- `getBalance` and `token().balanceOf` throw `TokenNotFoundError` for a token that
  does not exist, as in `xian-tech-py`. They returned `null`, also when the node
  was only busy; now that throws the error of the failed read. An account without
  an entry has 0. Show an error as unknown, never as a balance of 0.
- A new account needs no registration on a strict network, so the operation `create` is gone:
  `MasterAccountTransitionDraft.create`, `AccountVault.beginCreate`, and `create` in
  `AccountOperation`. Use `XianAccount`. Accounts whose registration a wallet stored
  earlier work at once.
- `createAccountMaster` makes masters of version 3, whose address is the same on every strict
  network. With a bare seed and no address it needs the version that made the account.
  Backup files of versions 1 and 2 open the same accounts as before.

### Added

- `XianAccount`: an account from a recovery phrase, offline and free. Its address is known at
  once, it can receive, and it simply sends. The first transaction carries the public keys;
  the client finds out by itself when that is due.
- `accountToShow` tells a wallet which address of a phrase is of use on a network.
- The accounts of a whole wallet, for wallets: `askNetwork` finds out which addresses are of use
  on a network, `withNetworkFacts` keeps it for good, and `withShownAddress` and `shownAccounts`
  say which address to use and to list. A node that lies later changes nothing.
- `AccountError` says in plain words why an account can't sign: its keys were replaced, the
  network has no such accounts, or a permit needs a first transaction.
- Sites can connect a wallet on another device: `enableWalletConnect()` in
  `@xian-tech/web-kit` offers the browser extension and WalletConnect in one
  dialog. It contains WalletConnect 2.26.2 under the WalletConnect Community
  License.
- The wallet shows the icon of the site it connects to.
- Private XIAN can be turned on without a profile file: the wallet reads the
  pool from the selected node with `discoverMatRiCTPool`.
- A private balance tells how much one payment can move, as `spendable`, and an
  empty deposit prepares a balance of one single piece for spending.
- A private payment stops before the slow proof when the public account cannot
  pay for it, and the review can show the fee in XIAN.
- `typeCommasAsPoints` turns a comma typed into a decimal field of a page into a
  point. Many phone keyboards for numbers have only a comma. `NO_COMMAS` is the
  message for pasted ones.
- `selectBestXianDexV2ExactInRoute` takes `feeOnTransferTokens` and chooses no route
  through them. The router refuses such routes, even if they pay the most.
- `@xian-tech/web-kit` tells a transaction that failed from one that nobody knows
  about: `UnconfirmedError` when the wallet gave no clear answer or no block has
  the transaction yet. Refusals of the wallet come in plain words.
- `displayName` in `@xian-tech/web-kit` shows a name that anybody can choose
  without hidden characters and never too long.
- `AccountUpgradeVault` gives an account of an old network its new keys, for wallets.
  It keeps the keys before anything is signed, asks for an opened backup file, and goes
  on with the same keys after every stop. `UpgradeError.code` names the reason of a
  refusal, as in `xian-tech-py`.
- `AccountUpgradeVault` also gives an account of a recovery phrase other keys:
  `keyChangeStatus`, `prepareKeyChange`, `confirmKeyChange` and `sendKeyChange`. The phrase is the
  authority, so no old backup file is needed. `AccountVault.openFile` takes the keys
  of an account from a backup file, and `KEY_CHANGE_TEXT` has the words for the holder.
- `listedAccounts` finds the listed addresses of a recovery phrase under all four
  derivations of released wallets, and `oldPrivateKey` reads every exported form of a key.
- `AccountVault.readCredential` finds the current keys of an account in its own master
  backup or in the backup file of a whole wallet.
- `loadXianDollars`, `loadDollarRate` and `formatFiat` show an amount of XIAN in one of 14
  currencies: the price comes from a DEX pool, exchange rates from `api.frankfurter.dev`.
- `stakingOverview` reads the staking of an account for a wallet: the validators to choose
  from, what each stake is worth now, open rewards, and what is on its way out.
  `stakingCalls` has the transactions, `stakingRoom` keeps the fees for taking out again,
  `stakeToFetch` finds what is free, `chooseStakeAmount` checks a typed amount,
  `stakingReview` says before signing what a step does and costs, and `validatorStatus`,
  `leavingText` and `stakingRefusal` say the rest in words.
- `describeTreasuryPayout` reads amount, token and recipient for `dao.pay` and
  `dao.cancel_payout`, whose arguments only carry a number.

### Changed

- `@xian-tech/client` also accepts `@xian-tech/compiler` 0.4.
- A WalletConnect session in `@xian-tech/provider` offers only the methods the
  user approved, and refuses a call for another account before it leaves the
  page.
- A private withdrawal without a recipient goes to the wallet's own account.
- Errors of private payments say what to do next.
- `token().transfer` only pays an address of 64 lowercase hex characters or a
  deployed contract. A token sent to a mistyped address was lost. `sendTx` still
  takes any text.
- `propose` and `vote` of a DAO and `unlock` of `con_dao_power` get 250 chi more
  than their simulation (`DAO_CHI_MARGIN`). A vote that turned the result could
  run out of chi.
- `vote` of `validators` and `governance` gets 1,900 chi more than its simulation
  (`VALIDATOR_VOTE_CHI_MARGIN`). When several validators voted at once, the vote
  that decided ran out of chi and the proposal stayed open. A vote that does not
  decide pays 950 chi for it. With more than 13 validators or `hybrid` selection
  a deciding vote can still run out of chi: vote again.
- `dao.pay` and `dao.cancel_payout` are never approved by a stored rule, and no rule can
  be made for them (`isTreasuryPayoutCall`).

### Fixed

- While the network changes the keys of an account, `AccountVault` signs nothing with the old ones and
  gives up a change that lost against another one. `upgradeStatus` no longer says that the
  keys were changed elsewhere during a change of this wallet.
- A wrong password for a backup file of an account says "That password is not right."
- Every automatic nonce is at least the one the node names. A send failed once with "nonce
  was already used" after another wallet with the same account had sent something.
- Sending the same signed transaction again after it ran returns its receipt. It
  was reported as rejected, although the payment had gone through.
- When the answer to a broadcast is lost, `waitForTx` still finds the receipt, and
  every error after a broadcast names the transaction in `txHash` and `nonce`.
  Before, nothing told which transaction to look up.
- After a send that could not be prepared, the client asks the node for the next
  nonce again. When a transaction that seemed lost arrived late, every later send
  ended with "nonce was already used" until the page or wallet was restarted.
- Private payments refuse an amount with a comma. "1,000" was read as 1.
- When a phone wallet gives no answer, a site no longer says "Please try again".
  It says to look into the wallet first, because the payment may have been sent.
- A private payment that the node refuses no longer blocks private XIAN. Before,
  the wallet waited for it forever once another transaction had taken its place.
- Accounts work on a strict network that lists the addresses of an old one. The SDK
  did not know `enrollment_open` in the account policy of such a network, so nobody
  could send there. New keys are created and signed only for a listed address.
- `cancel_payout` of `dao` gets 40 chi more than its simulation
  (`CANCEL_PAYOUT_CHI_MARGIN`). When two validators cancelled a treasury payout at
  the same moment, the second call ran out of chi and the payout kept waiting.
