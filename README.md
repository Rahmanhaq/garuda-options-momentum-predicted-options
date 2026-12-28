# garuda-options-momentum-predicted-options

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/Rahmanhaq/garuda-options-momentum-predicted-options/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/Rahmanhaq/garuda-options-momentum-predicted-options/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Bounty: https://make.fun/bounty/predicted-options-all-week-01

Garuda Options Momentum — conservative defined-risk options paper bot on
predicted.gg for predicted-options-all-week-01 (five NYSE sessions).
Long options only, never naked short: small near-ATM Deribit BTC/ETH
options around the clock plus at least one US listed SPY option per NYSE
session (the race's 252-day scoring grid needs a US listed fill). Strike
and expiry are chosen dynamically from the live instrument list, premium
per order is capped near 1.5% of equity, winners are sold to close, and a
2.5% drawdown kill-switch halts new buys and flattens. Every order is
tagged mf1.<commit8>.<n>. PREDICTED.json binds the entry to the Garuda
Options Momentum agent by signed receipt. Sandbox entrypoint main.ts
copies PREDICTED.json to /output.
