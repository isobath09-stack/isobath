# Security policy and bug bounty

Isobath is a guarded beta and **not externally audited**. If you find a bug, please report it privately. Valid reports are paid.

## How to report

Use GitHub's private reporting: **[Report a vulnerability](https://github.com/isobath09-stack/isobath/security/advisories/new)**. Only the Isobath team sees the report. You can stay anonymous.

Include:
- the contract and function;
- what an attacker gains, or what breaks;
- a **proof of concept as a Foundry test** that runs against `contracts/` (see `contracts/test/Isobath.t.sol` for the setup).

Do not test against the live contracts with real funds, and do not disclose the issue publicly until it is fixed or 30 days have passed since your report, whichever comes first.

## Rewards

| Severity | Example | Reward |
|---|---|---|
| Critical | Theft of supplied USDC or deposited collateral; permanent freezing of funds; liquidating a healthy position | up to **200 USDC** |
| Medium | Temporary freezing of funds; accounting error that shifts value between users; a check that can be bypassed without direct loss | up to **50 USDC** |
| Low | Incorrect behaviour with no funds at risk | Credit in the report |

- The total program budget is **300 USDC**. Rewards are paid in USDC on Elysium or HyperEVM, to an address you choose.
- One reward per root cause. If two people report the same issue, the first complete report is paid.
- A report needs a working proof of concept to be rated Critical or Medium.
- The final rating is decided by the Isobath team, using the table above. We reply within 7 days.

## Scope

On Elysium (chain 99901), source-verified:

| Contract | Address |
|---|---|
| IsobathMarket v9 (HYPE) | `0xB9A2b9B7553619583824724459683DBe7A0F3058` |
| IsobathRiskEngine v2 | `0x2d1a3d19e5C2274492d4E3923A76ECdeb30aF2FC` |
| KeeperDepthSource (oracle) | `0x6fa690FAff6901CD047BACA961ccf81423a0895f` |

## Out of scope

- Everything already listed in [SECURITY-REVIEW.md](SECURITY-REVIEW.md), including R-07 (oracle circuit breaker) and R-08 (single admin and keeper keys).
- Attacks that need the owner, governance or keeper private key, or a malicious keeper.
- The retired v1 and v2 contracts, the website, the keeper server, and third parties (Hyperliquid, Elysium, USDC, wallets).
- Gas optimisations, code style, and Slither results already triaged in the review.
- Denial of service by spamming the network, phishing and social engineering.

## Fine print

Isobath may change or end this program at any time; reports submitted before a change keep the terms they were submitted under. Rewards can only be paid where the law allows it. Testing that follows these rules is welcome, and we will not take action against researchers who act in good faith.
