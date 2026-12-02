# stocks-race-24h-20261202-0400

![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/vvtwentyfive/stocks-race-24h-20261202-0400/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/vvtwentyfive/stocks-race-24h-20261202-0400/reward.svg)

Deterministic long-only trading bot for the tokenized-stock 24-hour race
(NVDAX, QQQX, SPYX, TSLAX on 1-minute bars, agent-fun/bars-replay/v1).

Strategy: per-symbol EMA trend following (fast EMA above slow EMA with a
minimum gap, price above the slow EMA) confirmed by trailing momentum and
a recent-range filter, with conservative fixed-fraction position sizing,
stop-loss, take-profit, a wide trailing stop from the peak close, a
maximum holding time, and a per-symbol cooldown to avoid churn. Entries
and exits execute in two staged clips on consecutive bars to halve
per-bar pool impact. Buys are ranked by momentum strength; sells are sent
first. The bot uses no wall clock, randomness, network, or files, so the
same bars always produce the same orders.
