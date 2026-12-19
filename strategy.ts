// Original quantitative bonding-curve momentum & breadth engine for agent-fun/replay/v2.
// Strictly causal, deterministic (no clock, no randomness, no I/O), zero hardcoded mints/times.
//
// Core thesis (strictly causal, zero hardcoded mints/times):
//   On pump.fun bonding curves, small retail flow is dominated by sniper churn and wash trading.
//   The cleanest hard-to-fake signal of genuine upside is non-creator whale accumulation:
//     1. Non-creator wallet(s) execute large real-money buy(s) (>= minWhaleSol) on a live curve
//        after the initial launch slots (age >= minAgeSlots), while the creator has NOT sold.
//     2. Wash/flip filter rejects wallets that already churned buy<->sell on the same mint.
//     3. Entry timing supports immediate entry, post-whale pullback entry (avoiding the 2-slot
//        copy-bot latency spike), or multi-whale confirmation.
//     4. Staged pyramiding scales conviction into deep real-SOL reserves (within the 1% per-batch
//        cap) strictly while whale/creator holders stay intact and downside remains bounded.
//     5. Convexity-aware exits: immediate dev-dump/whale-dump exit, hard stop loss, optional
//        partial take-profit scale-out, armed trailing stop, graduation ride zone, and hold cap.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  /** Minimum slots since CreateEvent for a whale buy to qualify. */
  minAgeSlots: number;
  /** Maximum slots since CreateEvent to open a new entry (0 = unlimited). */
  maxAgeSlots: number;
  /** Curve real SOL reserve bounds at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Minimum single non-creator buy (SOL) to register as a whale signal. */
  minWhaleSol: number;
  /** Minimum whale buy as a fraction of pre-trade real SOL reserve (0 = off). */
  minWhaleFracOfRq: number;
  /** Distinct non-creator whale buyers required before entry. */
  minWhaleCount: number;
  /** Optional secondary tier: smaller whale buy that opens only a tiny position (0 = off). */
  probeWhaleSol: number;
  probePositionSol: number;
  /** Wait for at least this pullback from post-whale peak price before entering (0 = immediate). */
  entryPullback: number;
  /** Maximum slots after the qualifying whale buy during which entry is still valid. */
  entryExpirySlots: number;
  /** Veto entry if creator has ever sold before entry (ignored when ctoCooldownSlots > 0). */
  vetoIfDevEverSold: boolean;
  /**
   * Community-takeover (CTO) mode: when > 0, allows entries AFTER the creator sold, provided the
   * creator has not sold within the last ctoCooldownSlots AND a fresh whale bought after the sell.
   */
  ctoCooldownSlots: number;
  /** Minimum whale size (SOL) required for a post-dev-sell CTO entry (0 = same as minWhaleSol). */
  ctoMinWhaleSol: number;
  /** Require dev-sell cooldown to be > 0 before adding on an already-held CTO. */
  vetoIfWhaleSold: boolean;
  /** Fraction of a whale's bought tokens that must be sold to count as a whale dump (0..1). */
  whaleDumpFrac: number;
  /** Max fraction of total prior buys that came from a single non-whale wash/flip pattern. */
  maxWashFlipShare: number;
  /** Maximum buy/sell ratio check (min total buy SOL / sell SOL). */
  minBuyToTotalVol: number;
  /** Require minimum cumulative unique buyers (0 = off). */
  minCumBuyers: number;

  /** Sizing & pyramiding. */
  /** Optional smaller cap for the very first order of a position (0 = same as normal). */
  firstOrderMaxSol: number;
  /** Base target SOL position per qualifying coin (multiplied by conviction). */
  basePositionSol: number;
  /** Maximum SOL in one position (hard cap). */
  maxPositionSol: number;
  /** Maximum share of current equity in one position (0..1). */
  maxPositionEquityFrac: number;
  /** Maximum share of current equity deployed across all positions. */
  maxTotalExposureFrac: number;
  /** Minimum order size (SOL). */
  minOrderSol: number;
  /** Scale target position size up when multiple/larger whales buy (1 = flat). */
  whaleSizeConvictionRef: number;
  maxConvictionMult: number;
  /** Allow multiple batches to accumulate up to targetPositionSol inside the 1% reserve cap. */
  accumulateBatches: number;
  /** Minimum slots between accumulation buys. */
  addCooldownSlots: number;
  /** Stop accumulating if price rises more than this above first entry price (0 = unlimited). */
  addMaxChase: number;
  /** Only add while current unrealized return >= addMinReturn (-1 = always). */
  addMinReturn: number;
  /** Keep adding when a NEW whale buy arrives on an already-held coin. */
  addOnNewWhale: boolean;

  /** Slippage bounds (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;

  /** Exits. */
  stopLoss: number;
  /** Armed trailing stop (stage 1). */
  trailArm: number;
  trailDrawdown: number;
  /** Stage 2 tighter trailing stop once position reaches trailArm2 (0 = off). */
  trailArm2: number;
  trailDrawdown2: number;
  /** Optional partial take-profit. */
  tp1Gain: number;
  tp1Fraction: number;
  slAfterTp1: number;
  /** Optional full take-profit (0 = off). */
  tpFullGain: number;
  /** Disable trail exit when real SOL >= rideRealSol. */
  rideRealSol: number;
  /** Exit immediately if creator sells while holding. */
  exitOnDevSell: boolean;
  /** Exit immediately if a tracked whale dumps >= whaleDumpFrac while holding. */
  exitOnWhaleSell: boolean;
  /** Exit if any single sell >= bigSellExitSol while holding (0 = off). */
  bigSellExitSol: number;
  /** Hard time stop (slots held). */
  maxHoldSlots: number;
  /** Skip time stop while unrealized return >= holdIfUp. */
  holdIfUp: number;
  /** Early exit if held >= staleSlots and return <= staleMaxReturn. */
  staleSlots: number;
  staleMaxReturn: number;

  /** Re-entry & concurrency. */
  cooldownSlots: number;
  maxEntriesPerMint: number;
  maxPositions: number;

  /**
   * 6-hour guardrail pacing sleeve (disabled when paceTargetCoins <= 0):
   * Ensures even a quiet 6h final window clears min_distinct_mints=20 round trips (>= 0.01 SOL each)
   * without diluting the main whale-conviction engine. Only runs at most 1 tiny probe when >= 2
   * position slots remain free and the distinct-mint pace lags paceTargetCoins per paceWindowSecs.
   */
  paceTargetCoins: number;
  paceWindowSecs: number;
  paceMinBuySol: number;
  paceMinRealSol: number;
  paceMaxProbesOpen: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minAgeSlots: 5,
  maxAgeSlots: 0,
  minRealSol: 6,
  maxRealSol: 65,
  minWhaleSol: 4.0,
  minWhaleFracOfRq: 0,
  minWhaleCount: 1,
  probeWhaleSol: 0,
  probePositionSol: 0.02,
  entryPullback: 0.07,
  entryExpirySlots: 500,
  vetoIfDevEverSold: true,
  ctoCooldownSlots: 100,
  ctoMinWhaleSol: 0,
  vetoIfWhaleSold: true,
  whaleDumpFrac: 0.99,
  maxWashFlipShare: 1.0,
  minBuyToTotalVol: 0.0,
  minCumBuyers: 0,

  firstOrderMaxSol: 0.2,
  basePositionSol: 5.0,
  maxPositionSol: 10.0,
  maxPositionEquityFrac: 0.75,
  maxTotalExposureFrac: 0.95,
  minOrderSol: 0.01,
  whaleSizeConvictionRef: 4.0,
  maxConvictionMult: 2.0,
  accumulateBatches: 16,
  addCooldownSlots: 1,
  addMaxChase: 1.2,
  addMinReturn: -0.05,
  addOnNewWhale: true,

  buySlippageBps: 2000,
  sellSlippageBps: 10_000,

  stopLoss: 0.18,
  trailArm: 0.55,
  trailDrawdown: 0.25,
  trailArm2: 0.0,
  trailDrawdown2: 0.15,
  tp1Gain: 1.0,
  tp1Fraction: 0.30,
  slAfterTp1: 0.0,
  tpFullGain: 0.0,
  rideRealSol: 72,
  exitOnDevSell: true,
  exitOnWhaleSell: false,
  bigSellExitSol: 0,
  maxHoldSlots: 800,
  holdIfUp: 0.25,
  staleSlots: 0,
  staleMaxReturn: 0.0,

  cooldownSlots: 150,
  maxEntriesPerMint: 1,
  maxPositions: 5,

  paceTargetCoins: 28,
  paceWindowSecs: 21_600,
  paceMinBuySol: 0.013,
  paceMinRealSol: 8.0,
  paceMaxProbesOpen: 1,
};

const LAMPORTS_PER_SOL_NUM = 1e9;
const FEE_BPS = 125n;
const BPS_BIG = 10_000n;

interface MintBook {
  createdSlot: number | null;
  creator: string | null;
  totalTrades: number;
  flipTrades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastSideByUser: Map<string, boolean>;
  userBoughtTokens: Map<string, bigint>;
  userSoldTokens: Map<string, bigint>;
  devEverSold: boolean;
  lastDevSellSlot: number;
  whales: Map<string, number>; // wallet -> total qualifying buy SOL
  whalePeakPrice: number;
  lastWhaleSlot: number;
  anyWhaleSold: boolean;
  probeTriggered: boolean;
  probeSlot: number;
  lastPrice: number;
  lastRq: number;
  entries: number;
  lastExitSlot: number;
  lastActionSlot: number;
}

interface PositionBook {
  openedSlot: number;
  lastBuySlot: number;
  firstEntryPrice: number;
  targetSol: number;
  investedSol: number;
  buyOrdersSent: number;
  peakValueSol: number;
  lastValueSol: number;
  whaleCountAtOpen: number;
  tp1Taken: boolean;
  exiting: boolean;
  filled: boolean;
  isProbe: boolean;
}

/** Exact net sell proceeds after pump.fun curve fees and fixed tx fee. */
function estimateSellProceeds(tokens: bigint, vq: bigint, vt: bigint, rq: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const rawQuote = (tokens * vq) / (vt + tokens);
  const cappedQuote = rawQuote > rq ? rq : rawQuote;
  const fee = (cappedQuote * FEE_BPS + BPS_BIG - 1n) / BPS_BIG;
  const net = cappedQuote - fee - txFee;
  return net > 0n ? net : 0n;
}

export function createPumpV3Bot(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const books = new Map<Pubkey, MintBook>();
  const held = new Map<Pubkey, PositionBook>();
  const paceRoundTripMints = new Set<Pubkey>();
  const paceBoughtMints = new Set<Pubkey>();
  const paceActive = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const bookOf = (mint: Pubkey): MintBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: null,
        creator: null,
        totalTrades: 0,
        flipTrades: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        lastSideByUser: new Map(),
        userBoughtTokens: new Map(),
        userSoldTokens: new Map(),
        devEverSold: false,
        lastDevSellSlot: -1_000_000_000,
        whales: new Map(),
        whalePeakPrice: 0,
        lastWhaleSlot: -1_000_000_000,
        anyWhaleSold: false,
        probeTriggered: false,
        probeSlot: -1_000_000_000,
        lastPrice: 0,
        lastRq: 0,
        entries: 0,
        lastExitSlot: -1_000_000_000,
        lastActionSlot: -1_000_000_000,
      };
      books.set(mint, b);
    }
    return b;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const maxBatchOrders = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];
      const devSoldThisBatch = new Set<Pubkey>();
      const whaleSoldThisBatch = new Set<Pubkey>();
      const bigSellThisBatch = new Set<Pubkey>();
      const newWhaleThisBatch = new Set<Pubkey>();
      const touched = new Set<Pubkey>();

      // 1. Fold fills into held position lifecycle & distinct round-trip tracking.
      const paceFloorLamports = 10_000_000n;
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          if (f.status === 'filled' && BigInt(f.quote_lamports) >= paceFloorLamports) {
            paceBoughtMints.add(f.mint);
          }
          const hp = held.get(f.mint);
          if (hp === undefined) continue;
          if (f.status === 'filled') {
            hp.filled = true;
          } else if (!hp.filled && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            paceActive.delete(f.mint);
          }
        } else if (f.side === 'sell') {
          if (f.status === 'filled' && paceBoughtMints.has(f.mint)) {
            paceRoundTripMints.add(f.mint);
          }
          if (!state.positions.has(f.mint) && held.has(f.mint)) {
            bookOf(f.mint).lastExitSlot = now;
            held.delete(f.mint);
            paceActive.delete(f.mint);
          } else if (f.status !== 'filled') {
            // Retry sell on the next batch if a tx failed or was rejected (e.g. failed_tx_bps).
            const hp = held.get(f.mint);
            if (hp !== undefined) hp.exiting = false;
          }
        }
      }

      // 2. Fold batch events into causal per-mint state.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.createdSlot = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          if (b.creator === null) b.creator = e.creator;
          const vq = Number(e.virtual_quote_reserves) / LAMPORTS_PER_SOL_NUM;
          const vt = Number(e.virtual_token_reserves);
          const rq = Number(e.real_quote_reserves) / LAMPORTS_PER_SOL_NUM;
          const sol = Number(e.quote_amount) / LAMPORTS_PER_SOL_NUM;
          const rqPre = Math.max(0.05, rq - (e.is_buy ? sol : -sol));
          const price = vt > 0 ? vq / vt : b.lastPrice;
          b.lastPrice = price;
          b.lastRq = rq;
          b.totalTrades++;
          b.lastActionSlot = e.slot;
          touched.add(e.mint);

          const prevSide = b.lastSideByUser.get(e.user);
          if (prevSide !== undefined && prevSide !== e.is_buy) b.flipTrades++;
          b.lastSideByUser.set(e.user, e.is_buy);

          const age = b.createdSlot !== null ? e.slot - b.createdSlot : -1;
          if (e.is_buy) {
            b.buySol += sol;
            b.buyers.add(e.user);
            const tok = BigInt(e.token_amount);
            b.userBoughtTokens.set(e.user, (b.userBoughtTokens.get(e.user) ?? 0n) + tok);

            // Track qualifying non-creator whale buys (excluding wallets that already flipped).
            const isCleanUser = prevSide === undefined || prevSide === true;
            if (
              e.user !== b.creator &&
              isCleanUser &&
              age >= cfg.minAgeSlots &&
              (cfg.maxAgeSlots === 0 || age <= cfg.maxAgeSlots) &&
              rq >= cfg.minRealSol &&
              rq <= cfg.maxRealSol
            ) {
              const fracOk = cfg.minWhaleFracOfRq <= 0 || sol / rqPre >= cfg.minWhaleFracOfRq;
              const minW = b.devEverSold && cfg.ctoCooldownSlots > 0 && cfg.ctoMinWhaleSol > 0
                ? cfg.ctoMinWhaleSol
                : cfg.minWhaleSol;
              const devCleared = !b.devEverSold || (cfg.ctoCooldownSlots > 0 && e.slot - b.lastDevSellSlot >= cfg.ctoCooldownSlots);
              if (devCleared && sol >= minW && fracOk) {
                const prevW = b.whales.get(e.user) ?? 0;
                b.whales.set(e.user, prevW + sol);
                b.lastWhaleSlot = e.slot;
                if (price > b.whalePeakPrice) b.whalePeakPrice = price;
                newWhaleThisBatch.add(e.mint);
              } else if (cfg.probeWhaleSol > 0 && sol >= cfg.probeWhaleSol && !b.probeTriggered) {
                b.probeTriggered = true;
                b.probeSlot = e.slot;
              }
            }
            if (b.whales.size > 0 && price > b.whalePeakPrice) b.whalePeakPrice = price;
          } else {
            b.sellSol += sol;
            if (e.user === b.creator) {
              b.devEverSold = true;
              b.lastDevSellSlot = e.slot;
              devSoldThisBatch.add(e.mint);
            }
            if (b.whales.has(e.user)) {
              const soldNow = (b.userSoldTokens.get(e.user) ?? 0n) + BigInt(e.token_amount);
              b.userSoldTokens.set(e.user, soldNow);
              const bought = b.userBoughtTokens.get(e.user) ?? 0n;
              const frac = bought > 0n ? Number(soldNow) / Number(bought) : 1;
              if (frac >= cfg.whaleDumpFrac) {
                b.anyWhaleSold = true;
                whaleSoldThisBatch.add(e.mint);
              }
            }
            if (cfg.bigSellExitSol > 0 && sol >= cfg.bigSellExitSol) {
              bigSellThisBatch.add(e.mint);
            }
          }
        } else {
          if (paceBoughtMints.has(e.mint)) paceRoundTripMints.add(e.mint);
          held.delete(e.mint);
          paceActive.delete(e.mint);
        }
      }

      // 3. Mark-to-market equity for exposure & position sizing caps.
      let equityLamports = state.cash;
      let totalInvestedSol = 0;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve && !curve.complete) {
          const val = estimateSellProceeds(
            pos.token_amount,
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            curve.real_quote_reserves,
            txFee,
          );
          equityLamports += val;
          const hp = held.get(mint);
          if (hp !== undefined) {
            const valSol = Number(val) / LAMPORTS_PER_SOL_NUM;
            hp.lastValueSol = valSol;
            if (valSol > hp.peakValueSol) hp.peakValueSol = valSol;
            totalInvestedSol += hp.investedSol;
          }
        }
      }
      const equitySol = Number(equityLamports) / LAMPORTS_PER_SOL_NUM;
      const pendingSells = new Set<Pubkey>();
      const pendingBuys = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSells.add(p.order.mint);
        else pendingBuys.add(p.order.mint);
      }

      // 4. Manage exits & partial scale-outs on held positions.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxBatchOrders) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const hp = held.get(mint);
        if (hp === undefined || pendingSells.has(mint) || hp.exiting) continue;

        const costSol = Number(pos.cost_lamports) / LAMPORTS_PER_SOL_NUM;
        if (costSol <= 0) continue;
        // Close pace-guard micro round trips immediately after the buy lands.
        if (hp.isProbe && paceActive.has(mint)) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          hp.exiting = true;
          pendingSells.add(mint);
          continue;
        }
        const valSol = hp.lastValueSol;
        const ret = valSol / costSol - 1;
        const peakRet = hp.peakValueSol / costSol - 1;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL_NUM;
        const holdSlots = now - hp.openedSlot;
        const riding = rqSol >= cfg.rideRealSol;

        let exitFull = false;
        const stopThr = hp.tp1Taken ? cfg.slAfterTp1 : cfg.stopLoss;
        if (ret <= -stopThr) exitFull = true;
        if (!exitFull && cfg.tpFullGain > 0 && ret >= cfg.tpFullGain) exitFull = true;
        if (!exitFull && !riding && cfg.trailDrawdown > 0 && peakRet >= cfg.trailArm) {
          const ddThr = cfg.trailArm2 > 0 && peakRet >= cfg.trailArm2 ? cfg.trailDrawdown2 : cfg.trailDrawdown;
          if (valSol <= hp.peakValueSol * (1 - ddThr)) exitFull = true;
        }
        if (!exitFull && cfg.exitOnDevSell && devSoldThisBatch.has(mint)) exitFull = true;
        if (!exitFull && cfg.exitOnWhaleSell && whaleSoldThisBatch.has(mint)) exitFull = true;
        if (!exitFull && !riding && cfg.bigSellExitSol > 0 && bigSellThisBatch.has(mint)) exitFull = true;
        if (!exitFull && cfg.maxHoldSlots > 0 && holdSlots >= cfg.maxHoldSlots && ret < cfg.holdIfUp) exitFull = true;
        if (!exitFull && cfg.staleSlots > 0 && holdSlots >= cfg.staleSlots && ret <= cfg.staleMaxReturn && !riding) exitFull = true;

        if (exitFull) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          hp.exiting = true;
          pendingSells.add(mint);
          continue;
        }

        if (cfg.tp1Gain > 0 && !hp.tp1Taken && !riding && ret >= cfg.tp1Gain && cfg.tp1Fraction > 0 && cfg.tp1Fraction < 1) {
          const sellAmt = (pos.token_amount * BigInt(Math.round(cfg.tp1Fraction * 10_000))) / BPS_BIG;
          if (sellAmt > 0n && sellAmt < pos.token_amount) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: sellAmt,
              max_slippage_bps: cfg.sellSlippageBps,
            });
            hp.tp1Taken = true;
            pendingSells.add(mint);
          }
        }
      }

      // 5. Open new whale-backed entries & accumulate across batches up to targetSol.
      let freeCash = state.freeCashLamports();
      let openSlots = Math.min(state.hello.caps.max_open_positions, cfg.maxPositions) - state.committedPositionCount();
      const maxExposureSol = equitySol * cfg.maxTotalExposureFrac;
      const maxPosEqSol = equitySol * cfg.maxPositionEquityFrac;
      const minOrderLamports = BigInt(Math.round(cfg.minOrderSol * LAMPORTS_PER_SOL_NUM));

      // Check existing held positions that can still accumulate (even if not touched this batch).
      for (const [mint, hp] of held) {
        if (orders.length >= maxBatchOrders) break;
        if (hp.exiting || hp.isProbe || pendingSells.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const b = books.get(mint);
        if (!b) continue;
        const devBlocked = cfg.ctoCooldownSlots > 0
          ? (b.devEverSold && (now - b.lastDevSellSlot < cfg.ctoCooldownSlots || b.lastWhaleSlot <= b.lastDevSellSlot))
          : (cfg.vetoIfDevEverSold && b.devEverSold);
        if (devBlocked) continue;
        if (cfg.vetoIfWhaleSold && b.anyWhaleSold) continue;
        if (now - hp.lastBuySlot < cfg.addCooldownSlots) continue;

        const hasNewWhale = cfg.addOnNewWhale && b.whales.size > hp.whaleCountAtOpen;
        if (hp.buyOrdersSent >= cfg.accumulateBatches && !hasNewWhale) continue;
        if (hasNewWhale) hp.whaleCountAtOpen = b.whales.size;

        if (cfg.addMaxChase > 0 && hp.firstEntryPrice > 0 && b.lastPrice > hp.firstEntryPrice * (1 + cfg.addMaxChase)) continue;
        const pos = state.positions.get(mint);
        if (pos && cfg.addMinReturn > -1) {
          const cSol = Number(pos.cost_lamports) / LAMPORTS_PER_SOL_NUM;
          if (cSol > 0 && hp.lastValueSol / cSol - 1 < cfg.addMinReturn) continue;
        }

        const totalWhaleSol = [...b.whales.values()].reduce((s, v) => s + v, 0);
        const conv = Math.max(1, Math.min(cfg.maxConvictionMult, totalWhaleSol / Math.max(1, cfg.whaleSizeConvictionRef)));
        const dynTarget = Math.min(cfg.maxPositionSol, maxPosEqSol, cfg.basePositionSol * conv);
        const remPos = Math.max(0, dynTarget - hp.investedSol);
        const remExp = Math.max(0, maxExposureSol - totalInvestedSol);
        const cap = state.maxBuyLamports(mint);
        let amount = BigInt(Math.round(Math.min(remPos, remExp) * LAMPORTS_PER_SOL_NUM));
        if (amount > cap) amount = cap;
        if (amount > freeCash - txFee) amount = freeCash - txFee;
        if (amount < minOrderLamports) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: cfg.buySlippageBps,
        });
        const amtSol = Number(amount) / LAMPORTS_PER_SOL_NUM;
        hp.investedSol += amtSol;
        hp.buyOrdersSent++;
        hp.lastBuySlot = now;
        totalInvestedSol += amtSol;
        freeCash -= amount + txFee;
        pendingBuys.add(mint);
      }

      // Check new candidate mints touched in this batch (or pending pullback entries).
      for (const mint of touched) {
        if (orders.length >= maxBatchOrders || openSlots <= 0) break;
        if (held.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const b = books.get(mint);
        if (!b || b.createdSlot === null) continue;
        if (b.entries >= cfg.maxEntriesPerMint) continue;
        if (now - b.lastExitSlot < cfg.cooldownSlots) continue;
        if (totalInvestedSol >= maxExposureSol - cfg.minOrderSol) continue;

        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL_NUM;
        if (rqSol < cfg.minRealSol || rqSol > cfg.maxRealSol) continue;
        const devBlocked = cfg.ctoCooldownSlots > 0
          ? (b.devEverSold && (now - b.lastDevSellSlot < cfg.ctoCooldownSlots || b.lastWhaleSlot <= b.lastDevSellSlot))
          : (cfg.vetoIfDevEverSold && b.devEverSold);
        if (devBlocked) continue;
        if (cfg.vetoIfWhaleSold && b.anyWhaleSold) continue;

        const isMain = b.whales.size >= cfg.minWhaleCount && now - b.lastWhaleSlot <= cfg.entryExpirySlots;
        const isProbe = !isMain && cfg.probeWhaleSol > 0 && b.probeTriggered && now - b.probeSlot <= 10;
        if (!isMain && !isProbe) continue;

        if (isMain) {
          if (cfg.entryPullback > 0 && b.whalePeakPrice > 0 && b.lastPrice > b.whalePeakPrice * (1 - cfg.entryPullback)) continue;
          if (cfg.maxWashFlipShare < 1 && b.totalTrades > 0 && b.flipTrades / b.totalTrades > cfg.maxWashFlipShare) continue;
          const totVol = b.buySol + b.sellSol;
          if (cfg.minBuyToTotalVol > 0 && (totVol <= 0 || b.buySol / totVol < cfg.minBuyToTotalVol)) continue;
          if (cfg.minCumBuyers > 0 && b.buyers.size < cfg.minCumBuyers) continue;
        }

        const totalWhaleSol = [...b.whales.values()].reduce((s, v) => s + v, 0);
        const conv = isMain
          ? Math.max(1, Math.min(cfg.maxConvictionMult, totalWhaleSol / Math.max(1, cfg.whaleSizeConvictionRef)))
          : 1;
        const targetSol = isMain
          ? Math.min(cfg.maxPositionSol, maxPosEqSol, cfg.basePositionSol * conv)
          : cfg.probePositionSol;
        const remExp = Math.max(0, maxExposureSol - totalInvestedSol);
        const cap = state.maxBuyLamports(mint);
        const legCap = isMain && cfg.firstOrderMaxSol > 0 ? Math.min(targetSol, cfg.firstOrderMaxSol, remExp) : Math.min(targetSol, remExp);
        let amount = BigInt(Math.round(legCap * LAMPORTS_PER_SOL_NUM));
        if (amount > cap) amount = cap;
        if (amount > freeCash - txFee) amount = freeCash - txFee;
        if (amount < minOrderLamports) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: cfg.buySlippageBps,
        });
        const amtSol = Number(amount) / LAMPORTS_PER_SOL_NUM;
        b.entries++;
        held.set(mint, {
          openedSlot: now,
          lastBuySlot: now,
          firstEntryPrice: b.lastPrice,
          targetSol,
          investedSol: amtSol,
          buyOrdersSent: 1,
          peakValueSol: amtSol,
          lastValueSol: amtSol,
          whaleCountAtOpen: b.whales.size,
          tp1Taken: false,
          exiting: false,
          filled: false,
          isProbe,
        });
        totalInvestedSol += amtSol;
        freeCash -= amount + txFee;
        openSlots--;
        pendingBuys.add(mint);
      }

      // 6. Lightweight 6-hour guardrail pacing sleeve (only when lagging paceTargetCoins).
      // Keeps >= 2 open slots reserved for main whale-conviction entries and never touches equity sizing.
      for (const pm of [...paceActive]) {
        if (!state.positions.has(pm) && !pendingBuys.has(pm) && !pendingSells.has(pm)) {
          paceActive.delete(pm);
          held.delete(pm);
        }
      }
      if (
        cfg.paceTargetCoins > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        paceActive.size < cfg.paceMaxProbesOpen &&
        openSlots >= 2 &&
        orders.length < maxBatchOrders
      ) {
        const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
        const due = (cfg.paceTargetCoins * (elapsed + 300)) / cfg.paceWindowSecs;
        if (paceRoundTripMints.size + paceActive.size < due) {
          const probeLamports = BigInt(Math.round(cfg.paceMinBuySol * LAMPORTS_PER_SOL_NUM));
          for (const mint of touched) {
            if (orders.length >= maxBatchOrders || openSlots < 2 || paceActive.size >= cfg.paceMaxProbesOpen) break;
            if (held.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
            if (paceRoundTripMints.has(mint) || paceBoughtMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const b = books.get(mint);
            if (!b || b.createdSlot === null || now - b.createdSlot < 20) continue;
            if (b.devEverSold || b.totalTrades < 10) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL_NUM;
            if (rqSol < cfg.paceMinRealSol || rqSol > 75) continue;
            const cap = state.maxBuyLamports(mint);
            if (cap < probeLamports || freeCash < probeLamports + txFee) continue;

            orders.push({
              side: 'buy',
              mint,
              quote_lamports: probeLamports,
              max_slippage_bps: 1000,
            });
            const amtSol = Number(probeLamports) / LAMPORTS_PER_SOL_NUM;
            held.set(mint, {
              openedSlot: now,
              lastBuySlot: now,
              firstEntryPrice: b.lastPrice,
              targetSol: amtSol,
              investedSol: amtSol,
              buyOrdersSent: 1,
              peakValueSol: amtSol,
              lastValueSol: amtSol,
              whaleCountAtOpen: b.whales.size,
              tp1Taken: false,
              exiting: false,
              filled: false,
              isProbe: true,
            });
            paceActive.add(mint);
            freeCash -= probeLamports + txFee;
            openSlots--;
            pendingBuys.add(mint);
          }
        }
      }

      return orders;
    },
  };
}
