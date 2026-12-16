# @mysten-incubation/cctp-kit

## 0.4.0

### Minor Changes

- 149faf3: EVM transfers approve and burn in one wallet prompt where the wallet can batch calls
  (EIP-5792 `wallet_sendCalls`, atomic, including accounts that upgrade with EIP-7702). Other
  wallets, and users who decline the upgrade, get the approval and the burn as two transactions as
  before. A batch is recorded on the transfer (`sourceBatchId`) before it lands, so a run that
  resumes asks the wallet what became of it instead of burning again.

### Patch Changes

- ac8170f: A locked MetaMask no longer stops an EVM transfer that approves and burns in one batch.
  MetaMask turns a batch of more than one call down while locked, with "The operation cannot be
  completed while the controller is locked.", without opening. The kit now asks for the account
  permission, which opens MetaMask to be unlocked (and then shows its connect screen), and sends the
  batch again: still one transaction. If the wallet is still locked after that, the approval and the
  burn go as two transactions.

## 0.3.0

### Minor Changes

- 16a8101: Add `recipient: { editable: false }`, which takes the recipient out of the user's hands:
  the widget shows no "Send to a different address" toggle and no address field, transfers go to the
  connected destination wallet or to the address the host set with `kit.setRecipient()`, and that
  address stays set when the route changes, shown read-only. `ui.title: false` renders no heading.

## 0.2.0

### Minor Changes

- 54ab2d1: Add a `sponsor` option, `{ baseUrl, fetch? }`, for a service that claims transfers into
  Sui and pays the gas. With it, someone bridging USDC to Sui on a route the service serves sees
  "Claiming on Sui for you…" instead of a wallet prompt, and needs no SUI. A transfer left at Claim
  is sent to the service the next time the page loads. A transfer completes only once the chain
  shows it claimed. When the service cannot claim, the wallet, or `sui.executeTransaction`, is asked
  as before, and a press on Claim always goes straight to it. With `claim: 'manual'` the kit never
  asks the service.

  Transfers of less than 0.1 USDC after fees (`MIN_SPONSORED_AMOUNT`) never reach the service. The
  warnings about needing SUI are dropped, and the quote says "Claimed on Sui for you", only while
  the service serves the form's route and amount. The quote says "Mint on Sui" with an executor.

  `TransferRecord.sponsorClaim` is `pending`, `unavailable` or `refused`. When the service could not
  claim a transfer waiting at Claim, the card says so. One marked `unavailable` is sent to the
  service again at most every 5 minutes while the page is visible, once each time. One marked
  `refused` is not sent again, on a reload either; only the service's own refusal counts (a 422
  `ineligible`, a 400 for a body it rejected, or a recipient on USDC's deny list). A request worth
  retrying is retried after 3, 20 and 60 seconds, each lengthened by up to a quarter, with no
  attempt started after 120 seconds.

  `CctpKitConfig`, `TransferContext` and `CctpKitStores` gain `sponsor`, `sponsor` and `$sponsor`.
  `CctpKit` gains `claimer()` and `sponsorState(transfer)`.

  The kit now also re-checks claims on Sui while the page is open, with or without a sponsor: every
  15 seconds while the page is visible, and when it becomes visible or gains focus. A transfer
  someone else finished completes without a reload and emits `transfer:complete`.

- 5882e11: Add `sui.executeTransaction` to execute the kit's Sui burns and claims in place of
  dapp-kit's wallet, `claim: 'manual'` with `kit.claim(id)`, and `suiDepositForBurn` /
  `suiReceiveMessage` transaction thunks. `SuiDepositForBurnParams` now takes a `coin`;
  `buildSuiBurnTransaction` takes `SuiBurnTransactionParams`. With an executor, `warnings()` no
  longer asks for SUI to claim on Sui.

## 0.1.0

### Minor Changes

- 4e59e5d: Add `@mysten-incubation/cctp-kit`, an embeddable USDC bridge for Sui dapps built on
  Circle CCTP v2. It moves native USDC between Sui and 25 EVM chains plus Solana by burn and mint,
  with Fast Transfer where the source chain offers it. It ships a `<mysten-cctp-bridge>` web
  component, a headless core and React bindings, and takes its Sui wallet and client from dapp-kit
  2.0.
- 9d58c50: Claims on Solana are now v0 transactions compiled against Circle's address lookup table,
  so they stay under Solana's 1232-byte limit after a wallet adds its compute budget instructions.
  Breaking: `SolanaChainDefinition` has a new required `cctpLookupTable`,
  `buildSolanaReceiveTransaction` returns a `VersionedTransaction`, and a custom `wallets.solana`
  adapter must accept `Transaction | VersionedTransaction`.
