---
'@mysten-incubation/cctp-kit': patch
---

A locked MetaMask now opens to be unlocked when an EVM transfer approves and burns in one batch, instead of failing with "The operation cannot be completed while the controller is locked." If a wallet still turns the batch down for being locked, the approval and the burn go as two transactions.
