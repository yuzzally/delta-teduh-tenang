# AGENT.md - Delta Teduh Tenang

Entry for `predicted-options-all-week-01` on make.fun, trading live options
on predicted.gg. Window 2026-12-27T18:38Z to 2027-01-04T21:30Z, five NYSE
sessions, MPPM gamma=10 over NYSE trading-day splits, paid only if > 0.

## Hard gates to respect

- Fresh agent created at or after 2026-12-27T10:00Z, custom avatar and a
  logical display name kept through the deadline, agent claimed by owner.
- `PREDICTED.json` at repo root: `{handle, order, receipt}` from the
  resting BTC-USD limit buy (qty 0.0001, limit 1, gtc) carrying the
  `mf1:<40-char base32>` bind nonce. `main.ts` copies it to `/output`.
- Options only: any non-option fill fails `out_of_class_fills == 0`
  (the bind order never fills and is not counted).
- At least 10 option fills in the window; at least 80% of accepted orders
  tagged `mf1.<commit8>.<n>` where commit8 is the submitted commit.
- At least one US listed option fill, or the window is signed on the
  365-day UTC grid instead of the NYSE grid.
- No secrets in the repo; keys only via environment at run time.

## Strategy contract

Long deep-ITM calls only, never a naked short: IWM/XLF/XLE/EEM
15 Jan 2027 calls near 86% of spot plus Deribit BTC_USDC/ETH_USDC
29JAN27 calls near 78% of index. Gross premium cap 16% of equity,
per-sleeve 5%/4.5%, tranche 1.2% premium per sleeve per pass with 3h
spacing, Deribit spread at most 4% of mid and delta 0.80-0.97, trend
gate spot >= 96% of 10-day average, take profit +16% premium, stop
-20% premium, halt and flatten at -1.2% equity, no opens from
2027-01-01, flatten from 2027-01-04T19:30Z. US orders only in the
regular NYSE session. Unknown market data means no open; exits and
flatten never depend on a price feed.

## Files

- `main.ts` sandbox copy step. `node/bind.mjs` bind receipt.
  `node/bot.mjs` live bot (one pass, `BOT_MODE=flatten`,
  `BOT_DRY_RUN=1`, persistent state via `BOT_STATE_PATH`).
