import { runBars, BPS } from './vendor/makefun-bars.ts';

// Mean-reversion with breakout fallback for CBBTC (long-only, at most 1 position)
await runBars({
  onBatch(state, batch) {
    // Find CBBTC bar in this batch
    let bar: typeof batch.bars[0] | null = null;
    for (const b of batch.bars) if (b.symbol === 'CBBTC') { bar = b; break; }
    if (!bar) return [];

    // Ring buffer of last 72 closes (as numbers, scaled by price_scale)
    const closes = state.closes ??= new Array(72).fill(0);
    const idx = state.seq % 72;
    closes[idx] = Number(BigInt(bar.c)) / 10 ** state.hello.symbols.get('CBBTC')!.price_scale;

    // Start trading only after bar 60 (seq >= 60)
    if (state.seq < 60) return [];

    // Compute lookback window (72 bars ending at current)
    const lookback = [...closes.slice(idx + 1), ...closes.slice(0, idx + 1)];
    const n = lookback.length;
    const mean = lookback.reduce((a, v) => a + v, 0) / n;
    const variance = lookback.reduce((a, v) => a + (v - mean) ** 2, 0) / n;
    const stdev = Math.sqrt(variance);

    // Highest high and lowest low of lookback (scaled)
    const highs = lookback.map((_, i) => Number(BigInt(batch.bars.find(b => b.symbol === 'CBBTC')?.h ?? '0') / 10 ** state.hello.symbols.get('CBBTC')!.price_scale));
    // We need actual highs/lows from bars, not just closes. Let's track them in state.
    const highLow = state.highLow ??= { highs: new Array(72).fill(0), lows: new Array(72).fill(0) };
    highLow.highs[idx] = Number(BigInt(bar.h)) / 10 ** state.hello.symbols.get('CBBTC')!.price_scale;
    highLow.lows[idx] = Number(BigInt(bar.l)) / 10 ** state.hello.symbols.get('CBBTC')!.price_scale;
    const lookbackHighs = [...highLow.highs.slice(idx + 1), ...highLow.highs.slice(0, idx + 1)];
    const lookbackLows = [...highLow.lows.slice(idx + 1), ...highLow.lows.slice(0, idx + 1)];
    const highestHigh = Math.max(...lookbackHighs);
    const lowestLow = Math.min(...lookbackLows);

    const close = closes[idx];
    const symbol = 'CBBTC';
    const position = state.positions.get(symbol);
    const held = position ? position.qty : 0n;
    const entryCost = position ? Number(position.cost) / 10 ** state.hello.capital.quote_scale : 0;

    // Flags for re-entry threshold and breakout tracking
    const stopOutFlag = state.stopOutFlag ?? false;
    const breakoutEntry = state.breakoutEntry ?? false;
    const breakoutHighestClose = state.breakoutHighestClose ?? 0;

    // Avoid buying in middle third of band (downward intraday bias)
    const midLower = mean - 0.5 * stdev;
    const midUpper = mean + 0.5 * stdev;
    const inMiddle = close > midLower && close < midUpper;

    // ===== ENTRY (mean-reversion) =====
    if (held === 0n && !inMiddle) {
      const threshold = stopOutFlag ? 2.0 : 1.7;
      // Support-level rule: close within 0.15% of lowest low AND threshold 1.5
      const nearSupport = close <= lowestLow * 1.0015;
      const supportEntry = nearSupport && close < mean - 1.5 * stdev;
      // Standard mean-reversion entry
      const standardEntry = close < mean - threshold * stdev;

      if (standardEntry || supportEntry) {
        // Buy all cash
        state.stopOutFlag = false;
        state.breakoutEntry = false;
        return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: 100 }];
      }
    }

    // ===== BREAKOUT fallback entry =====
    if (held === 0n && !inMiddle && close > highestHigh) {
      state.breakoutEntry = true;
      state.breakoutHighestClose = close;
      return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: 100 }];
    }

    // ===== EXIT / MANAGE open position =====
    if (held > 0n) {
      const currentValue = close * Number(held) / 10 ** state.hello.symbols.get(symbol)!.qty_scale * 10 ** state.hello.capital.quote_scale;
      const profitPct = (currentValue - entryCost) / entryCost;

      // Breakout position management
      if (state.breakoutEntry) {
        state.breakoutHighestClose = Math.max(state.breakoutHighestClose, close);
        // Trailing stop: close below highest close since entry by > 0.9%
        const trailingStop = close < state.breakoutHighestClose * 0.991;
        // Or close < mean - 1.5*stdev
        const meanReversionExit = close < mean - 1.5 * stdev;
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
      // Profit target: >= 0.55% over entry cost
      if (profitPct >= 0.0055) {
        return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
      }
      // Stop-out: loss >= 0.8% from entry
      if (profitPct <= -0.008) {
        state.stopOutFlag = true; // Stricter re-entry
        return [{ side: 'sell', symbol, qty: held, max_slippage_bps: 100 }];
      }
    }

    return [];
  }
});