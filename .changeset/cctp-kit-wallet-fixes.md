---
'@mysten-incubation/cctp-kit': patch
---

Clear the source balance when the source chain's EVM or Solana wallet disconnects, so the form no longer shows the last wallet's balance next to "Connect wallet". Take the `{ publicKey, signature }` that Phantom's injected provider answers `signAndSendTransaction` with, not only a signature: a transaction signed that way no longer waits out the 240 s confirmation timeout after it has landed.

The AppKit wallet layer's `connect()` now resolves when its wallet picker closes, not when it opens. On the deposit tab, the recovery address's wallet button always opens the source chain's wallet picker and fills in the wallet connected when it closes, instead of taking whichever wallet was already connected.

A wallet that answers with EIP-1193 code 4100 (it has not given the site the account it was asked to use) now gets a message that says to disconnect and connect again, not the library's "The requested method and/or account has not been authorized by the user."

The AppKit wallet layer now moves AppKit to the Solana cluster a transaction is for before the wallet signs it. AppKit starts on mainnet and tells the wallet that cluster, so a wallet such as MetaMask simulated a devnet burn on mainnet, where it failed.
