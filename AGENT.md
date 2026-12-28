# Garuda Options Momentum entry notes

- Entrypoint: main.ts only (authored). Copies PREDICTED.json to /output.
- Live bot: node/bot.mjs, long options only (defined risk, sells only to
  close held quantity), Deribit BTC/ETH near-ATM 24/7 plus SPY US listed
  options in NYSE sessions, premium cap ~1.5% equity/order, kill-switch
  -2.5% from peak, dynamic strike/expiry from /v1/instruments.
- Bind: PREDICTED.json written by the bind step before submit.
- Tags: mf1.<commit8>.<n> on every order; commit locked before first order.
- Dry-run: DRY_RUN=1 logs intended orders without POSTing.
