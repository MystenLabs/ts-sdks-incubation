---
'@mysten-incubation/cctp-kit': patch
---

A locked MetaMask no longer stops an EVM transfer that approves and burns in one batch. MetaMask turns a batch of more than one call down while locked, with "The operation cannot be completed while the controller is locked.", without opening. The kit now asks for the account permission, which opens MetaMask to be unlocked (and then shows its connect screen), and sends the batch again: still one transaction. If the wallet is still locked after that, the approval and the burn go as two transactions.
