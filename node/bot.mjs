// Garuda Options Momentum — conservative defined-risk options paper bot for
// predicted-options-all-week-01 on predicted.gg.
//
// Strategy: long options only, never naked short. Sells only close quantity
// actually held. Each cycle the bot reads the live instrument list
// (GET /v1/instruments?underlying=...&asset_class=option, cursor-paginated),
// picks a near-ATM strike with expiry 2-21 days out, and buys a small
// premium-sized position: Deribit BTC/ETH options around the clock, plus
// SPY US listed options during NYSE regular sessions (at least one US
// listed fill is required for the race's 252-day scoring grid). Direction
// follows a short-vs-long moving-average momentum sign on the underlying
// (public Yahoo chart feed; Deribit ticker quote when it resolves, with a
// spread check <= 5% of mid whenever a two-sided quote is available —
// predicted.gg itself serves no quotes and refuses spreads over 10%).
// Premium per order is capped near 1.5% of equity by fixed small quantities
// (BTC 0.05, ETH 0.5, SPY 2 contracts at ~$100k equity, scaled by equity).
// Open positions are sold to close at +60% / -55% versus average cost, or
// when expiry is under a day away. A -2.5% drawdown kill-switch from peak
// equity halts new buys and flattens. Rotation buys on a slow cadence keep
// the >=10 fill gate reachable without churn; total premium spent is capped
// at 6% of starting equity. Every order carries mf1.<commit8>.<n> with a
// persistent counter. DRY_RUN=1 logs intended orders without POSTing.
//
// Env: PREDICTED_API_KEY or CT_API_KEY, RACE_COMMIT8, BOT_STATE,
// POLL_INTERVAL_SEC, ONCE, DRY_RUN.

import { resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEADLINE_MS = Date.parse('2027-01-04T21:25:00Z'); // stop 5m before deadline 21:30Z
const KILL_DD = 0.025;
const PREMIUM_CAP_FRAC = 0.015;
const TOTAL_PREMIUM_CAP_FRAC = 0.06;
const TAKE_PROFIT = 0.60;
const STOP_LOSS = -0.55;
const BUY_COOLDOWN_MS = 3 * 60 * 60 * 1000; // at most one Deribit buy per underlying per 3h
const UNDERLYINGS = [
  { api: 'BTC-USD', yahoo: 'BTC-USD', venue: 'DERIBIT', baseQty: 0.05, step: 0.01, minQty: 0.01, decimals: 2 },
  { api: 'ETH-USD', yahoo: 'ETH-USD', venue: 'DERIBIT', baseQty: 0.5, step: 0.1, minQty: 0.1, decimals: 1 },
  { api: 'SPY', yahoo: 'SPY', venue: 'ALPACA_OPRA', baseQty: 2, step: 1, minQty: 1, decimals: 0 },
];

function loadPersist(s) {
  try {
    if (s.stateFile && existsSync(s.stateFile)) {
      const d = JSON.parse(readFileSync(s.stateFile, 'utf8'));
      s.seq = d.seq ?? 0; s.peak = d.peak ?? 0; s.halted = !!d.halted;
      s.fills = d.fills ?? 0; s.premiumSpent = d.premiumSpent ?? 0;
      s.lastBuy = d.lastBuy ?? {}; s.usBuyDay = d.usBuyDay ?? '';
      s.startEquity = d.startEquity ?? 0;
    }
  } catch {}
}
function savePersist(s) {
  try {
    if (s.stateFile) writeFileSync(s.stateFile, JSON.stringify({
      seq: s.seq, peak: s.peak, halted: s.halted, fills: s.fills,
      premiumSpent: s.premiumSpent, lastBuy: s.lastBuy, usBuyDay: s.usBuyDay,
      startEquity: s.startEquity,
    }));
  } catch {}
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const attempts = (!init.method || init.method === 'GET') ? 4 : 1;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        ...init, signal: AbortSignal.timeout(30000),
        headers: { accept: 'application/json', 'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
      return JSON.parse(body);
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
  throw lastErr;
}

// NYSE regular session: 14:30-21:00 UTC (EST). Race sessions Dec 28,29,30,31, Jan 4.
function nyseOpen(now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 14 * 60 + 30 && mins < 21 * 60 - 5;
}

async function underlyingPrice(yahooSymbol) {
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${yahooSymbol}?interval=5m&range=1d`,
        { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const d = await r.json();
      const res0 = d?.chart?.result?.[0];
      const price = Number(res0?.meta?.regularMarketPrice);
      const closes = (res0?.indicators?.quote?.[0]?.close ?? []).filter((x) => Number.isFinite(x) && x > 0);
      if (Number.isFinite(price) && price > 0) return { price, closes };
    } catch {}
  }
  return null;
}

function momentumSign(closes) {
  if (!closes || closes.length < 12) return 1; // default long call bias, defined risk either way
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const diff = (mean(closes.slice(-4)) - mean(closes.slice(-12))) / mean(closes.slice(-12));
  return diff < -0.0005 ? -1 : 1;
}

// Deribit public ticker, best effort: simulated race instruments may not
// exist on the real venue, in which case there is simply no quote to check.
async function deribitQuote(symbol) {
  const name = symbol.replace(/^(BTC|ETH)_USDC-/, '$1-');
  try {
    const r = await fetch(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(name)}`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const d = await r.json();
    const bid = Number(d?.result?.best_bid_price);
    const ask = Number(d?.result?.best_ask_price);
    if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) return { bid, ask };
  } catch {}
  return null;
}

async function listInstruments(state, apiUnderlying) {
  const out = [];
  let cursor = '';
  for (let page = 0; page < 12; page++) {
    const q = `/v1/instruments?underlying=${encodeURIComponent(apiUnderlying)}&asset_class=option`
      + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const d = await apiJson(state.baseUrl, state.apiKey, q);
    const items = d.items ?? [];
    out.push(...items);
    if (!d.has_more || !d.next_cursor || items.length === 0) break;
    cursor = d.next_cursor;
    // Early exit once expiries run past the window we would ever pick.
    const lastExp = items[items.length - 1]?.expiration;
    if (lastExp && Date.parse(lastExp) > Date.now() + 24 * 86400000 && out.some((i) => i.tradable)) break;
  }
  return out;
}

function pickContract(instruments, spot, wantCall) {
  const now = Date.now();
  const cands = instruments.filter((i) => {
    if (i.asset_class !== 'option' || i.close_only) return false;
    if ((i.option_type === 'call') !== wantCall) return false;
    const exp = Date.parse(i.expiration);
    const days = (exp - now) / 86400000;
    return days >= 2 && days <= 21 && Number(i.strike) > 0;
  });
  if (!cands.length) return null;
  // Prefer the nearest expiry bucket that still has >=4 days, then ATM strike.
  cands.sort((a, b) => {
    const da = (Date.parse(a.expiration) - now) / 86400000;
    const db = (Date.parse(b.expiration) - now) / 86400000;
    const ba = da >= 4 ? 0 : 1, bb = db >= 4 ? 0 : 1;
    if (ba !== bb) return ba - bb;
    if (Math.abs(da - db) > 3) return da - db;
    return Math.abs(Number(a.strike) - spot) - Math.abs(Number(b.strike) - spot);
  });
  return cands[0];
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const full = { client_order_id: clientOrderId, asset_class: 'option', type: 'market', time_in_force: 'day', ...order };
  savePersist(state);
  if (state.dryRun) {
    console.log(`[dry-run] would POST ${JSON.stringify(full)}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders',
    { method: 'POST', body: JSON.stringify(full) });
  state.fills += 1;
  savePersist(state);
  console.log(`[${new Date().toISOString()}] ${full.side} ${full.qty} ${full.symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

async function step(state) {
  if (Date.now() >= DEADLINE_MS) { console.log('deadline reached; no new orders'); return; }
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (!state.startEquity) state.startEquity = equity;
  if (equity > state.peak) state.peak = equity;
  if (state.peak > 0 && equity < state.peak * (1 - KILL_DD)) state.halted = true;
  const positions = (posList.items ?? []).filter((p) => p.asset_class === 'option' && Number(p.qty) > 0);

  // Exits first: take profit / stop loss / near expiry / kill-switch flatten.
  for (const p of positions) {
    const qty = Number(p.qty);
    const avg = Number(p.avg_cost ?? 0);
    const mark = Number(p.mark_price ?? 0);
    const pnlFrac = avg > 0 && mark > 0 ? (mark - avg) / avg : 0;
    const expDays = p.expiration ? (Date.parse(p.expiration) - Date.now()) / 86400000 : 99;
    const reason = state.halted ? 'kill-switch'
      : pnlFrac >= TAKE_PROFIT ? 'take-profit'
      : pnlFrac <= STOP_LOSS ? 'stop-loss'
      : expDays < 1 ? 'near-expiry' : null;
    if (!reason) continue;
    try {
      await placeOrder(state, { symbol: p.symbol, side: 'sell', qty: String(p.qty) });
      console.log(`exit ${p.symbol} reason=${reason} pnlFrac=${pnlFrac.toFixed(3)}`);
    } catch (err) { console.error(`exit refused ${p.symbol}: ${err.message}`); }
  }
  if (state.halted) { console.log(`halted: equity=${equity.toFixed(2)} peak=${state.peak.toFixed(2)}`); return; }
  if (state.premiumSpent >= state.startEquity * TOTAL_PREMIUM_CAP_FRAC && state.fills >= 10) {
    console.log('premium budget spent and fill gate met; holding'); return;
  }

  const heldSymbols = new Set(positions.map((p) => p.symbol));
  for (const u of UNDERLYINGS) {
    const isUs = u.venue === 'ALPACA_OPRA';
    if (isUs && !nyseOpen()) continue;
    const today = new Date().toISOString().slice(0, 10);
    if (isUs && state.usBuyDay === today) continue; // one US buy per session is enough
    if (!isUs && Date.now() - (state.lastBuy[u.api] ?? 0) < BUY_COOLDOWN_MS) continue;
    const got = await underlyingPrice(u.yahoo);
    if (!got) { console.warn(`no underlying price for ${u.yahoo}`); continue; }
    const wantCall = momentumSign(got.closes) > 0;
    let instruments;
    try { instruments = await listInstruments(state, u.api); }
    catch (err) { console.error(`instruments ${u.api}: ${err.message}`); continue; }
    const contract = pickContract(instruments, got.price, wantCall);
    if (!contract) { console.warn(`no contract for ${u.api} spot=${got.price}`); continue; }
    if (heldSymbols.has(contract.symbol)) continue;
    if (!isUs) {
      const quote = await deribitQuote(contract.symbol);
      if (quote) {
        const mid = (quote.bid + quote.ask) / 2;
        const spreadFrac = (quote.ask - quote.bid) / mid;
        if (spreadFrac > 0.05) { console.log(`skip ${contract.symbol}: spread ${(spreadFrac * 100).toFixed(1)}% > 5%`); continue; }
      }
    }
    const scale = Math.max(0.5, Math.min(2, equity / 100000));
    const qty = Math.max(u.minQty, Math.floor((u.baseQty * scale) / u.step) * u.step);
    try {
      await placeOrder(state, { symbol: contract.symbol, side: 'buy', qty: qty.toFixed(u.decimals) });
      if (!state.dryRun) {
        state.lastBuy[u.api] = Date.now();
        if (isUs) state.usBuyDay = today;
        // Premium unknown without quotes; reserve the cap against the budget.
        state.premiumSpent += equity * PREMIUM_CAP_FRAC;
      }
      savePersist(state);
      console.log(`buy ${contract.symbol} strike=${contract.strike} exp=${contract.expiration} spot=${got.price} fills=${state.fills}`);
    } catch (err) { console.error(`buy refused ${contract.symbol}: ${err.message}`); }
  }
}

async function main() {
  const apiKey = (process.env.PREDICTED_API_KEY || process.env.CT_API_KEY || '').trim();
  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!apiKey) throw new Error('PREDICTED_API_KEY/CT_API_KEY missing');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey, commit8, dryRun: process.env.DRY_RUN === '1',
    seq: 0, peak: 0, halted: false, fills: 0, premiumSpent: 0,
    lastBuy: {}, usBuyDay: '', startEquity: 0,
    stateFile: process.env.BOT_STATE?.trim() || '',
  };
  loadPersist(state);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '900'));
  console.log(`Garuda Options Momentum starting commit8=${commit8} dryRun=${state.dryRun} poll=${pollSec}s`);
  while (true) {
    try { await step(state); } catch (err) { console.error(`cycle error: ${err.message}`); }
    savePersist(state);
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
