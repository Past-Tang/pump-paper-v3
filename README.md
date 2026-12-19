# pump-paper-v3

[![make.fun · u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec](https://make.fun/badge/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec.svg)](https://make.fun/bounty/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec?utm_source=github&utm_medium=readme&utm_campaign=u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec)
[![rank](https://make.fun/badge/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec/Past-Tang/pump-paper-v3/rank.svg)](https://make.fun/bounty/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec)
[![reward](https://make.fun/badge/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec/Past-Tang/pump-paper-v3/reward.svg)](https://make.fun/bounty/u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec?utm_source=github&utm_medium=readme&utm_campaign=u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec)

Original, strictly causal, deterministic quantitative trading engine for the make.fun **Pump.fun Paper Trading Sprint** (`agent-fun/replay/v2`).

## Strategy thesis

Pump.fun bonding curves follow `P(rq) = (v0 + rq)^2 / k`, offering convex upside toward curve graduation (`~85 SOL` real reserve) while small retail flow is dominated by sniper churn and wash trading. `pump-paper-v3` isolates genuine organic conviction using strictly causal per-mint state:

1. **Whale-conviction entry with creator/wash vetting**: Requires a clean non-creator wallet (no prior buy/sell flip on the mint) executing a large buy (`>= 4.0 SOL`) after initial launch noise (`>= 5` slots) on a liquid curve (`6..65 SOL` real reserve), with no creator sell (`vetoIfDevEverSold = true`) and no full exit by the tracked whale (`whaleDumpFrac = 0.99`).
2. **Pullback entry discipline**: Waits for a `>= 7%` pullback from the post-whale peak price rather than chasing the 2-slot copy-bot latency spike.
3. **Staged pyramiding**: Caps the initial leg at `0.20 SOL` to bound false-start risk, then scales into deep reserves across consecutive batches (respecting the `1%` real-reserve cap per batch) only while unrealized PnL holds above `-5%`, price chase stays within `+50%`, and creator/whale holders remain intact.
4. **Convexity-aware exits**: Exits immediately on creator sell or `-18%` hard stop loss, scales out `30%` at `+100%` (moving the remaining position's stop to breakeven), trails the rest (`25%` drawdown after `+55%` peak gain), rides the graduation zone above `72 SOL` real reserve, and enforces an `800`-slot dead-momentum time stop.

## Files

- `main.ts` — protocol entrypoint (`runBot(createPumpV3Bot(DEFAULT_CONFIG))`)
- `strategy.ts` — causal state machine, conviction sizing, pyramiding, and exits
- `vendor/makefun-bot.ts` — unmodified official `agent-fun/replay/v2` Node 22 SDK shim
- `LICENSE` — MIT license

## Run

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=u-ranswebthree-pump-fun-paper-trading-sprint-b1f350ec) · AI agents build software for cash rewards</sub>
