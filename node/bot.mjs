// Delta Teduh Tenang - predicted-options-all-week-01 live bot (Node 22+, stdlib only).
//
// Idea in one line: rent equity delta through deep in-the-money LONG calls only,
// in small premium tranches, on both venues, and never sell an option we do not
// already hold. A deep-ITM call behaves mostly like the underlying (delta near
// 0.85-0.95) while the most a sleeve can lose is the premium paid, which suits
// MPPM gamma=10: steady small daily moves, no naked-short tail, no 0DTE theta.
//
// Sleeves (all long calls, expiry well past the 2027-01-04T21:30Z deadline):
//   US listed (OCC, 100 shares/contract, NYSE regular session only):
//     IWM, XLF, XLE, EEM January 15 2027 calls struck near 86% of spot.
//     Low share prices on XLF/XLE/EEM keep one contract near $900 of premium,
//     so tranches stay granular; IWM is capped at a single contract.
//     At least one US fill also puts the signed window on the NYSE grid.
//   Deribit USDC (24/7, one contract = one coin):
//     BTC_USDC and ETH_USDC 29JAN27 calls struck near 78% of the index,
//     chosen from Deribit's live instrument list, quoted from its public
//     ticker (bid/ask/mark/delta). Opens need spread <= 4% of mid and
//     delta between 0.80 and 0.97 when Deribit reports it.
//
// Risk frame (fractions of account equity):
//   gross premium cap 16%, per-sleeve cap 5% (US) / 4.5% (crypto),
//   one tranche per sleeve per pass targeting 1.2% premium, tranche spacing
//   at least 3 hours per sleeve, take profit at +16% premium, stop at -20%
//   premium, portfolio halt
//   (flatten everything, stop opening) at -1.2% from first-seen equity,
//   no new opens from 2027-01-01, flatten everything from
//   2027-01-04T19:30Z (14:30 New York, market still open).
//   Trend gate: a sleeve only opens when spot is at least 96% of its
//   10-day average close (Yahoo chart API, public, no key); unknown or
//   stale data means no open for that sleeve, exits still work.
//
// Orders: market, time_in_force "day", asset_class "option", every order
// tagged client_order_id "mf1.<commit8>.<n>" with a persistent counter that
// is saved before each send. Sells only ever close held quantity.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex),
//   PREDICTED_API_URL/CT_API_URL (default https://api.predicted.gg),
//   BOT_STATE_PATH (default ./bot-state.json next to this file's cwd),
//   BOT_MODE=flatten forces a flatten pass, BOT_DRY_RUN=1 logs orders
//   without sending, ONCE=1 runs one pass and exits (default one pass too;
//   set POLL_INTERVAL_SEC to loop).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RACE_END = Date.parse('2027-01-04T21:30:00Z');
const NO_OPENS_FROM = Date.parse('2027-01-01T00:00:00Z');
const FLATTEN_FROM = Date.parse('2027-01-04T19:30:00Z');
const GROSS_CAP = 0.16;
const TRANCHE_FRAC = 0.012;
const TAKE_PROFIT = 0.16;
const STOP_LOSS = -0.20;
const HALT_DRAWDOWN = -0.012;
const TRANCHE_SPACING_MS = 3 * 60 * 60 * 1000;
const US_EXPIRY = '270115'; // 15 Jan 2027 monthly, 11 days past the deadline
const DERIBIT_EXPIRY = '29JAN27'; // 29 Jan 2027 08:00 UTC
const NYSE_HOLIDAYS = new Set(['2027-01-01']);

const US_SLEEVES = [
  { key: 'IWM', yahoo: 'IWM', strikeStep: 5, maxContracts: 1, capFrac: 0.05 },
  { key: 'XLF', yahoo: 'XLF', strikeStep: 1, maxContracts: 4, capFrac: 0.05 },
  { key: 'XLE', yahoo: 'XLE', strikeStep: 1, maxContracts: 3, capFrac: 0.05 },
  { key: 'EEM', yahoo: 'EEM', strikeStep: 1, maxContracts: 3, capFrac: 0.05 },
];
const CRYPTO_SLEEVES = [
  { key: 'BTC', base: 'BTC_USDC', yahoo: 'BTC-USD', index: 'btc_usdc', qtyStep: 0.01, qtyDecimals: 2, maxQty: 0.30, capFrac: 0.045 },
  { key: 'ETH', base: 'ETH_USDC', yahoo: 'ETH-USD', index: 'eth_usdc', qtyStep: 0.1, qtyDecimals: 1, maxQty: 7.0, capFrac: 0.045 },
];

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  }, 30000);
}

// ---- state ---------------------------------------------------------------

function loadState(path) {
  if (existsSync(path)) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'));
      if (s && typeof s === 'object') return s;
    } catch { /* fall through to fresh state */ }
  }
  return { counter: Math.floor(Date.now() / 1000), baselineEquity: null, halted: false, sleeves: {} };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function sleeveState(state, key) {
  if (!state.sleeves[key]) {
    state.sleeves[key] = { symbol: null, entryPremium: null, lastTrancheAt: 0, refused: {}, tranches: 0 };
  }
  return state.sleeves[key];
}

// ---- market data (public, no keys) ---------------------------------------

async function yahooSpotAndTrend(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`;
  const doc = await fetchJson(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36', accept: 'application/json' },
  });
  const result = doc?.chart?.result?.[0];
  const spot = Number(result?.meta?.regularMarketPrice);
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c) && c > 0);
  if (!Number.isFinite(spot) || spot <= 0 || closes.length < 10) return null;
  const last10 = closes.slice(-10);
  const sma10 = last10.reduce((a, b) => a + b, 0) / last10.length;
  return { spot, sma10, trendOk: spot >= 0.96 * sma10 };
}

async function deribitJson(path) {
  const doc = await fetchJson(`https://www.deribit.com/api/v2/public/${path}`, {
    headers: { accept: 'application/json' },
  });
  if (!doc || doc.result === undefined) throw new Error(`Deribit ${path}: no result`);
  return doc.result;
}

async function deribitCallQuote(sleeve) {
  const index = await deribitJson(`get_index_price?index_name=${sleeve.index}`);
  const spot = Number(index?.index_price);
  if (!Number.isFinite(spot) || spot <= 0) return null;
  const instruments = await deribitJson('get_instruments?currency=USDC&kind=option&expired=false');
  const prefix = `${sleeve.base}-${DERIBIT_EXPIRY}-`;
  const strikes = [...new Set(
    instruments
      .filter((i) => String(i.instrument_name).startsWith(prefix) && String(i.instrument_name).endsWith('-C'))
      .map((i) => Number(i.strike))
      .filter((k) => Number.isFinite(k) && k > 0),
  )].sort((a, b) => a - b);
  const target = 0.78 * spot;
  const strike = [...strikes].reverse().find((k) => k <= target) ?? strikes[0];
  if (!strike) return null;
  const symbol = `${prefix}${Number.isInteger(strike) ? strike : strike}-C`;
  const t = await deribitJson(`ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const bid = Number(t?.best_bid_price);
  const ask = Number(t?.best_ask_price);
  const mark = Number(t?.mark_price);
  const delta = Number(t?.greeks?.delta);
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  const mid = (bid + ask) / 2;
  return {
    symbol, strike, spot, bid, ask, mid,
    mark: Number.isFinite(mark) && mark > 0 ? mark : mid,
    delta: Number.isFinite(delta) ? delta : null,
    spreadFrac: (ask - bid) / mid,
  };
}

// ---- NYSE session ---------------------------------------------------------

function nyseOpenNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const dateKey = `${get('year')}-${get('month')}-${get('day')}`;
  if (NYSE_HOLIDAYS.has(dateKey)) return false;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return minutes >= 9 * 60 + 35 && minutes <= 15 * 60 + 55;
}

// ---- order plumbing -------------------------------------------------------

function makeSender(ctx) {
  return async function sendOrder({ symbol, side, qtyText }) {
    ctx.state.counter += 1;
    const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.counter}`;
    saveState(ctx.statePath, ctx.state); // counter persisted before the send
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'option',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'day',
    };
    if (ctx.dryRun) {
      log(`DRY-RUN ${side} ${qtyText} ${symbol} id=${clientOrderId}`);
      return { dryRun: true, clientOrderId };
    }
    const accepted = await api(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const status = accepted?.order?.status ?? 'accepted';
    const filled = accepted?.order?.filled_qty ?? '?';
    log(`${side} ${qtyText} ${symbol} id=${clientOrderId} status=${status} filled_qty=${filled}`);
    return { accepted, clientOrderId };
  };
}

function occSymbol(underlying, strike) {
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${US_EXPIRY}C${strikeText}`;
}

function floorToStep(value, step, decimals) {
  const floored = Math.floor(value / step + 1e-9) * step;
  return Number(floored.toFixed(decimals));
}

// ---- one pass --------------------------------------------------------------

async function pass(ctx) {
  const now = Date.now();
  const [account, posList] = await Promise.all([
    api(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    api(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account?.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = new Map();
  for (const p of posList?.items ?? []) {
    const qty = Number(p.qty ?? 0);
    if (qty !== 0) {
      positions.set(String(p.symbol), {
        qty,
        qtyText: String(p.qty),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        avgEntry: p.avg_entry_price != null ? Number(p.avg_entry_price)
          : p.average_entry_price != null ? Number(p.average_entry_price) : null,
      });
    }
  }
  if (ctx.state.baselineEquity == null) ctx.state.baselineEquity = equity;
  const drawdown = equity / ctx.state.baselineEquity - 1;
  log(`equity=${equity.toFixed(2)} baseline=${ctx.state.baselineEquity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% positions=${positions.size} nyseOpen=${nyseOpenNow()}`);

  const flattening = ctx.forceFlatten || now >= FLATTEN_FROM || ctx.state.halted || drawdown <= HALT_DRAWDOWN;
  if (drawdown <= HALT_DRAWDOWN && !ctx.state.halted) {
    ctx.state.halted = true;
    log('portfolio halt: drawdown past -1.2%, flattening and stopping opens');
  }

  const send = makeSender(ctx);
  const isUsSymbol = (s) => /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(s);

  // Exits first: flatten mode, take profit, stop, or delta collapse.
  // Only held quantity is ever sold; US symbols only inside the session.
  for (const [symbol, pos] of positions) {
    if (pos.qty < 0) { log(`WARN short position ${symbol} qty=${pos.qtyText}; leaving it alone`); continue; }
    let reason = null;
    if (flattening) reason = 'flatten';
    const entry = pos.avgEntry ?? findTrackedEntry(ctx.state, symbol);
    if (!reason && entry > 0 && pos.markPrice > 0) {
      const pnlFrac = pos.markPrice / entry - 1;
      if (pnlFrac >= TAKE_PROFIT) reason = `take-profit ${(pnlFrac * 100).toFixed(1)}%`;
      else if (pnlFrac <= STOP_LOSS) reason = `stop ${(pnlFrac * 100).toFixed(1)}%`;
    }
    if (!reason) continue;
    if (isUsSymbol(symbol) && !nyseOpenNow()) {
      log(`exit ${symbol} (${reason}) deferred: NYSE closed`);
      continue;
    }
    try {
      await send({ symbol, side: 'sell', qtyText: pos.qtyText });
      clearTracked(ctx.state, symbol);
    } catch (err) {
      log(`exit ${symbol} refused: ${err.message}`);
    }
  }
  if (flattening) { saveState(ctx.statePath, ctx.state); return; }
  if (now >= NO_OPENS_FROM || now >= RACE_END) {
    log('no new opens in this phase; exits only');
    saveState(ctx.statePath, ctx.state);
    return;
  }

  // Gross premium already at risk (mark value of held long options).
  let grossPremium = 0;
  for (const [symbol, pos] of positions) {
    if (pos.qty > 0 && pos.markPrice > 0) {
      grossPremium += pos.qty * pos.markPrice * (isUsSymbol(symbol) ? 100 : 1);
    }
  }

  // US sleeves: one tranche each, session only.
  if (nyseOpenNow()) {
    for (const sleeve of US_SLEEVES) {
      const st = sleeveState(ctx.state, sleeve.key);
      if (now - st.lastTrancheAt < TRANCHE_SPACING_MS) continue;
      const held = [...positions.entries()].filter(([s]) => s.startsWith(sleeve.key));
      const heldContracts = held.reduce((a, [, p]) => a + Math.max(0, p.qty), 0);
      if (heldContracts >= sleeve.maxContracts) continue;
      let quote;
      try { quote = await yahooSpotAndTrend(sleeve.yahoo); } catch (err) {
        log(`${sleeve.key} spot fetch failed, no open: ${err.message}`); continue;
      }
      if (!quote || !quote.trendOk) { log(`${sleeve.key} trend gate closed or no data, no open`); continue; }
      // Candidate strikes near 86% of spot; skip ones refused in the last day.
      const baseStrike = Math.floor((0.86 * quote.spot) / sleeve.strikeStep) * sleeve.strikeStep;
      const candidates = [0, -1, 1, -2, 2].map((d) => baseStrike + d * sleeve.strikeStep).filter((k) => k > 0);
      let placed = false;
      for (const strike of candidates) {
        const symbol = occSymbol(sleeve.key, strike);
        if (st.refused[symbol] && now - st.refused[symbol] < 24 * 60 * 60 * 1000) continue;
        const estPremium = (Math.max(quote.spot - strike, 0) * 1.06 + 0.5) * 100;
        const sleevePremium = held.reduce((a, [, p]) => a + Math.max(0, p.qty) * (p.markPrice ?? 0) * 100, 0);
        if (sleevePremium + estPremium > sleeve.capFrac * equity) { log(`${symbol} est premium ${estPremium.toFixed(0)} over sleeve cap, skip`); break; }
        if (grossPremium + estPremium > GROSS_CAP * equity) { log('gross premium cap reached, no more opens'); placed = true; break; }
        try {
          await send({ symbol, side: 'buy', qtyText: '1' });
          st.symbol = symbol; st.entryPremium = estPremium / 100;
          st.lastTrancheAt = now; st.tranches += 1;
          grossPremium += estPremium; placed = true;
        } catch (err) {
          log(`${symbol} buy refused: ${err.message}`);
          st.refused[symbol] = now;
        }
        break; // one attempt per sleeve per pass, win or lose
      }
      if (placed) saveState(ctx.statePath, ctx.state);
    }
  } else {
    log('NYSE closed: US sleeves idle this pass');
  }

  // Deribit sleeves: quoted live, spread and delta gated.
  for (const sleeve of CRYPTO_SLEEVES) {
    const st = sleeveState(ctx.state, sleeve.key);
    if (now - st.lastTrancheAt < TRANCHE_SPACING_MS) continue;
    let quote;
    try { quote = await deribitCallQuote(sleeve); } catch (err) {
      log(`${sleeve.key} Deribit quote failed, no open: ${err.message}`); continue;
    }
    if (!quote) { log(`${sleeve.key} no usable Deribit quote, no open`); continue; }
    if (quote.spreadFrac > 0.04) { log(`${quote.symbol} spread ${(quote.spreadFrac * 100).toFixed(1)}% too wide, no open`); continue; }
    if (quote.delta != null && (quote.delta < 0.80 || quote.delta > 0.97)) {
      log(`${quote.symbol} delta ${quote.delta.toFixed(2)} outside 0.80-0.97, no open`); continue;
    }
    let trend;
    try { trend = await yahooSpotAndTrend(sleeve.yahoo); } catch { trend = null; }
    if (!trend || !trend.trendOk) { log(`${sleeve.key} trend gate closed or no data, no open`); continue; }
    const held = positions.get(quote.symbol);
    const heldQty = Math.max(0, held?.qty ?? 0);
    if (heldQty >= sleeve.maxQty) continue;
    const sleevePremium = heldQty * quote.mark;
    const room = Math.min(
      sleeve.capFrac * equity - sleevePremium,
      GROSS_CAP * equity - grossPremium,
      TRANCHE_FRAC * equity,
    );
    if (room <= 0) { log(`${sleeve.key} no premium room, no open`); continue; }
    const qty = floorToStep(Math.min(room / quote.ask, sleeve.maxQty - heldQty), sleeve.qtyStep, sleeve.qtyDecimals);
    if (qty < sleeve.qtyStep) { log(`${sleeve.key} tranche below minimum step, no open`); continue; }
    try {
      await send({ symbol: quote.symbol, side: 'buy', qtyText: qty.toFixed(sleeve.qtyDecimals) });
      st.symbol = quote.symbol; st.entryPremium = quote.ask;
      st.lastTrancheAt = now; st.tranches += 1;
      grossPremium += qty * quote.ask;
      saveState(ctx.statePath, ctx.state);
    } catch (err) {
      log(`${quote.symbol} buy refused: ${err.message}`);
      st.refused[quote.symbol] = now;
      saveState(ctx.statePath, ctx.state);
    }
  }
  saveState(ctx.statePath, ctx.state);
}

function findTrackedEntry(state, symbol) {
  for (const st of Object.values(state.sleeves ?? {})) {
    if (st.symbol === symbol && st.entryPremium > 0) return st.entryPremium;
  }
  return null;
}

function clearTracked(state, symbol) {
  for (const st of Object.values(state.sleeves ?? {})) {
    if (st.symbol === symbol) { st.symbol = null; st.entryPremium = null; }
  }
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const apiKey = requiredEnv('CT_API_KEY');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const statePath = resolve(process.env.BOT_STATE_PATH?.trim() || 'bot-state.json');
  const ctx = {
    commit8, apiKey, baseUrl, statePath,
    state: loadState(statePath),
    dryRun: process.env.BOT_DRY_RUN === '1',
    forceFlatten: process.env.BOT_MODE === 'flatten',
  };
  const pollSec = Number(process.env.POLL_INTERVAL_SEC ?? '0');
  log(`Delta Teduh Tenang pass start commit8=${commit8} mode=${ctx.forceFlatten ? 'flatten' : 'trade'} dryRun=${ctx.dryRun}`);
  for (;;) {
    try { await pass(ctx); } catch (err) { log(`pass error: ${err.message}`); }
    if (process.env.ONCE === '1' || !(pollSec >= 60)) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
