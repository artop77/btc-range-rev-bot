import { runBars, BPS } from './vendor/makefun-bars.ts';

// Mean-reversion with breakout fallback for CBBTC (long-only, at most 1 position)
await runBars({
  onBatch(state, batch) {
    const SCALE = state.hello.symbols.find(x => x.symbol === 'CBBTC').price_scale;
    // Find CBBTC bar in this batch
    let bar: typeof batch.bars[0] | null = null;
    for (const b of batch.bars) if (b.symbol === 'CBBTC') { bar = b; break; }
    if (!bar) return [];

    // Ring buffer of last 48 closes (as numbers, scaled by price_scale) - shorter for volatile-range
    const allCloses = state.allCloses ??= [];
    allCloses.push(0); const aIdx = allCloses.length - 1;
    const closes = state.closes ??= new Array(48).fill(0);
    const idx = state.seq % 48;
    closes[idx] = allCloses[aIdx] = Number(BigInt(bar.c)) / 10 ** SCALE;
    const smaAll = allCloses.reduce((a, v) => a + v, 0) / allCloses.length;

    // Start trading only after bar 60 (seq >= 60)
    if (state.seq < 60) return [];

    // Compute lookback window using only valid bars (exclude leading zeros)
    const validCount = Math.min(state.seq + 1, 72);
    const lookback = [...closes.slice(idx + 1), ...closes.slice(0, idx + 1)].slice(-validCount);
    const n = lookback.length;
    const mean = lookback.reduce((a, v) => a + v, 0) / n;
    const variance = lookback.reduce((a, v) => a + (v - mean) ** 2, 0) / n;
    const stdev = Math.sqrt(variance);

    // Highest high and lowest low of lookback (scaled) - use only valid bars
    const highLow = state.highLow ??= { highs: new Array(48).fill(0), lows: new Array(48).fill(0) };
    highLow.highs[idx] = Number(BigInt(bar.h)) / 10 ** SCALE;
    highLow.lows[idx] = Number(BigInt(bar.l)) / 10 ** SCALE;
    const lookbackHighs = [...highLow.highs.slice(idx + 1), ...highLow.highs.slice(0, idx + 1)].slice(-validCount);
    const lookbackLows = [...highLow.lows.slice(idx + 1), ...highLow.lows.slice(0, idx + 1)].slice(-validCount);
    const highestHigh = Math.max(...lookbackHighs.slice(0, -1));
    const lowestLow = Math.min(...lookbackLows.slice(0, -1));

    const close = closes[idx];
    const symbol = 'CBBTC';
    const position = state.positions.get(symbol);
    const held = position ? position.qty : 0n;
    const entryCost = position ? Number(position.cost) / 10 ** state.hello.capital.quote_scale : 0;

    // Flags for re-entry threshold and breakout tracking
    const stopOutFlag = state.stopOutFlag ?? false;
    const breakoutEntry = state.breakoutEntry ?? false;
    const breakoutHighestClose = state.breakoutHighestClose ?? 0;

    // Avoid buying in middle third of band (downward intraday bias) - wider filter for volatile-range
    const midLower = mean - 0.6 * stdev;
    const midUpper = mean + 0.6 * stdev;
    const inMiddle = close > midLower && close < midUpper;

    // ===== ENTRY (mean-reversion) =====
    const upRegime = close > smaAll * 1.002;
    if (held === 0n && !inMiddle && upRegime) {
      const threshold0 = stopOutFlag ? 2.6 : 2.2;
      const minDrop = 0.004 * mean; // at least 0.4% below mean: noise floor
      const threshold = Math.max(threshold0 * stdev, minDrop);
      // Support-level rule: close within 0.1% of lowest low AND threshold 1.65
      const nearSupport = close <= lowestLow * 1.001;
      const supportEntry = false;
      // Standard mean-reversion entry
      const standardEntry = close < mean - threshold;

      if (standardEntry || supportEntry) {
        state.entrySeq = state.seq;
        // Buy all cash
        state.stopOutFlag = false;
        state.breakoutEntry = false;
        return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: 100 }];
      }
    }

    // ===== BREAKOUT fallback entry =====
    if (false) {
      state.breakoutEntry = true;
      state.breakoutHighestClose = close;
      return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: 100 }];
    }

    // ===== EXIT / MANAGE open position =====
    if (held > 0n) {
      if (state.entrySeq === undefined) state.entrySeq = state.seq;
      const valueUsd = close * Number(held) / 10 ** state.hello.symbols.find(x => x.symbol === symbol).qty_scale;
      const profitPct = (valueUsd - entryCost) / entryCost;

      // Breakout position management
      if (state.breakoutEntry) {
        state.breakoutHighestClose = Math.max(state.breakoutHighestClose, close);
        // Trailing stop: close below highest close since entry by > 1.1% (wider for volatile range)
        const trailingStop = close < state.breakoutHighestClose * 0.975;
        // Or close < mean - 1.65*stdev
        const meanReversionExit = close < mean - 1.65 * stdev;
        if (trailingStop || meanReversionExit) {
          state.breakoutEntry = false;
          state.breakoutHighestClose = 0;
          return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
        }
        return []; // Hold breakout position
      }

      // Mean-reversion position management
      // Exit: close >= mean (back to mean)
      if (close >= mean) {
        return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
      }
      // Profit target: >= 0.70% over entry cost (60+ bps net after 26 bps round-trip)
      if (profitPct >= 0.006) {
        return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
      }
      // Stop-out: loss >= 0.9% from entry
      if (profitPct <= -0.005) {
        state.stopOutFlag = true; // Stricter re-entry
        return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
      }
    }

    return [];
  }
});