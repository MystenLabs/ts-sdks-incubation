---
'@mysten-incubation/cctp-kit': minor
---

EVM transfers approve and burn in one wallet prompt where the wallet can batch calls
(EIP-5792 `wallet_sendCalls`, atomic, including accounts that upgrade with EIP-7702). Other
wallets, and users who decline the upgrade, get the approval and the burn as two transactions
as before. A batch is recorded on the transfer (`sourceBatchId`) before it lands, so a run that
resumes asks the wallet what became of it instead of burning again.
