---
'@mysten-incubation/cctp-kit': minor
---

Add deposit addresses: a "Send to an address" tab where the user gets an address on Base or Solana, with a QR code, sends USDC to it from any wallet or exchange, and receives it on Sui. The widget derives the address itself and watches it; the claimer service (`deposit.baseUrl`, or `sponsor.baseUrl`) processes the deposit, and the transfer then runs like any other. `deposit.recovery` sets whether users may (`optional`) or must (`required`) give a recovery address on the source chain; the default, `none`, makes Sui-only addresses. Testnet only for now: no deposit contracts are on mainnet yet.

`deposit.only` makes it a deposit-only widget, with no wallet form.

Recover funds: with a recovery address, users can take back what was not bridged. When the claimer has recovery mode, on the widget's own Recover page (`ui.initialView: 'recover'`, prefilled by `ui.recover`); otherwise through a link to a page that has it, `deposit.recoverUrl` (the Sui bridge app by default), carrying the deposit in its query.

New: `CctpKitConfig.deposit`, `kit.depositChains()`, `kit.depositAddress()`, `kit.watchDeposit()`, `kit.savedRecovery()`, `kit.saveRecovery()`, `kit.recoveryRecipients()`, `kit.recoveryAvailable()`, `kit.depositAssets()`, `kit.recoverDepositAsset()`, `kit.recoverLink()`, `kit.suiUsdcBalance()`, `ui.recover`, `stores.$deposit`, and the exports `deriveDepositAddress`, `DEPOSIT_CONTRACTS`, `minimumDeposit`, `watchDepositAddress` and `requestDepositProcess`. Adds the `uqr` dependency for the QR code.
