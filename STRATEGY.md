# Strategy notes — Surge Rider

## What it does
Momentum paper-trading on pump.fun bonding curves, replayed by the
agent-fun/replay/v2 harness. Capital 10 SOL, at most 5 open positions.

**Entry** (per coin, at most once per run): the coin is at least 400 slots old,
its real SOL reserve is 1.5–80 SOL, and over the last 40 slots its price rose
8–60% toward its window high, with at least 4 buys from at least 6 distinct
buyers, net inflow of at least 1 SOL, inflow accelerating into the second half
of the window, and no single buyer over 60% of the window's buy volume.

**Size**: 0.012 SOL per entry (capped at 1% of the coin's real reserve, the
harness cap). Small stakes on purpose: on thin curves a big buy moves the
price against the buyer, and the sweep on the dev window showed every larger
stake scoring worse (0.30 SOL: −1.72 SOL; 0.05: −0.57; 0.02: −0.26;
0.012: −0.08). The 0.01 SOL round-trip guardrail is still met with margin.

**Exits** (checked every batch on the live mark): take-profit at 1.35× cost,
trailing stop (arms at 1.10×, sells at 85% of peak), hard stop-loss at 0.82×,
max hold 1800 slots, or a fade exit when the last 20 slots show net outflow
beyond 1 SOL. No re-entry on a coin once exited (re-entries lost money on
the dev window).

**Probe mode**: if fewer than 12 distinct coins have completed a round trip
after 40,000 elapsed slots, entries loosen (2% rise, 3 buyers, 0.2 SOL net)
at a 0.02 SOL stake so the 20-coin guardrail is still met on a short window.

## Dev-window result (kit's own data, local sim + grade-local --driver process)
- Net PnL ≈ −0.08 SOL on the 24 h dev window (99 coins, 99 round trips,
  23 wins, max drawdown 0.9%). Guardrails met.
- Honest read: the dev window is hard — both house baselines lose far more
  (momentum −9.49 SOL, reversion −4.07 SOL, sniper −0.46 SOL) and none of
  them meets the guardrails except the sniper. This bot is the least-bad of
  the set, not a proven winner: the final window is a fresh 6 h sample, so
  the result there is decided by variance as much as by edge. A buy-the-dip
  variant was tried and abandoned (it fired on 1–11 coins in the whole
  window with no edge).

## Determinism
No clock, no environment, no randomness. Every decision comes from the slot
number, the reserves and the fills the harness delivers. Two runs of the
entry produce byte-identical action logs (verified by grade-local's L1
regrade).
