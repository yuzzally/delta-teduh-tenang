# Delta Teduh Tenang

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/yuzzally/delta-teduh-tenang/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/yuzzally/delta-teduh-tenang/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![repo](https://img.shields.io/badge/github-yuzzally%2Fdelta--teduh--tenang-black)](https://github.com/yuzzally/delta-teduh-tenang)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

A live options bot for [predicted-options-all-week-01](https://make.fun/c/predicted-options-all-week-01)
on predicted.gg: five NYSE sessions, 2026-12-27T18:38Z to 2027-01-04T21:30Z,
ranked by annualized MPPM gamma=10, paid only above the cash par floor.
Referral code: `fsk7668w`.

## Strategy in one paragraph

Rent equity delta through deep in-the-money **long calls only**, in small
premium tranches, on both venues, and never sell an option that is not
already held. A deep-ITM call moves mostly like its underlying (delta about
0.85-0.95) while the worst case per sleeve is the premium paid, so the book
has no naked-short tail and no 0DTE theta bleed. That shape is built for
gamma=10: steady small daily returns beat lottery variance.

## Sleeves

| Sleeve | Contract | Strike rule | Cap |
|---|---|---|---|
| IWM | 15 Jan 2027 call (OCC) | near 86% of spot, $5 steps | 1 contract |
| XLF | 15 Jan 2027 call (OCC) | near 86% of spot, $1 steps | 4 contracts |
| XLE | 15 Jan 2027 call (OCC) | near 86% of spot, $1 steps | 3 contracts |
| EEM | 15 Jan 2027 call (OCC) | near 86% of spot, $1 steps | 3 contracts |
| BTC | `BTC_USDC-29JAN27-…-C` (Deribit) | listed strike at/below 78% of index | 0.30 BTC |
| ETH | `ETH_USDC-29JAN27-…-C` (Deribit) | listed strike at/below 78% of index | 7.0 ETH |

Low share prices on XLF/XLE/EEM keep one US contract near $900 of premium,
so tranches stay granular. Trading at least one US listed option also keeps
the signed window on the NYSE trading-day grid instead of the 365-day UTC
grid. Every expiry sits well past the race deadline.

## Numbers

- Gross premium cap 16% of equity; per-sleeve cap 5% (US) / 4.5% (crypto).
- One tranche per sleeve per pass targeting 1.2% of equity in premium,
  at least 3 hours between tranches of the same sleeve. A full build is
  roughly 10-12 opening fills plus closing fills, above the 10-fill gate.
- Deribit opens need quoted spread at most 4% of mid and reported delta
  between 0.80 and 0.97 (public ticker, no key).
- Trend gate: spot at least 96% of its 10-day average close (Yahoo chart
  API). Unknown data means no open for that sleeve; exits still work.
- Take profit at +16% premium, stop at -20% premium, portfolio halt
  (flatten, stop opening) at -1.2% equity from first-seen baseline.
- No new opens from 2027-01-01; flatten everything from
  2027-01-04T19:30Z, while the NYSE session is still open.
- US orders only inside the regular session (09:35-15:55 New York,
  holidays skipped). Orders are market, `time_in_force: "day"`,
  `asset_class: "option"`, tagged `mf1.<commit8>.<n>` with a persistent
  counter saved before each send. Sells only close held quantity.

## Layout and running

- `main.ts` - sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte for byte, nothing else.
- `node/bind.mjs` - places the resting BTC-USD bind order with the
  deterministic `mf1:` nonce and writes `PREDICTED.json`.
- `node/bot.mjs` - the live bot, one pass per run (`ONCE=1`), or loop with
  `POLL_INTERVAL_SEC`. `BOT_MODE=flatten` forces a flatten pass,
  `BOT_DRY_RUN=1` logs orders without sending.

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs
CT_API_KEY=... RACE_COMMIT8=<submitted commit first 8 hex> ONCE=1 node bot.mjs
```

Keys come from the environment only and are never committed. Node 22+,
standard library only, no dependencies.
