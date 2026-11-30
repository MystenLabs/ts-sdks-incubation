---
'@mysten-incubation/cctp-kit': patch
---

Clear the source balance when the source chain's EVM or Solana wallet disconnects, so the form no longer shows the last wallet's balance next to "Connect wallet". Take the `{ publicKey, signature }` that Phantom's injected provider answers `signAndSendTransaction` with, not only a signature: a transaction signed that way no longer waits out the 240 s confirmation timeout after it has landed.
