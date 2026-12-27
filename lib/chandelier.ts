import { priorChannelHigh } from "./donchian"
import { sanitizeBars, wilderAtr } from "./strategy"
import type {
  Bar,
  ChandelierParams,
  EnrichedBar,
  SignalMarker,
  SignalResult,
  Trade,
} from "./types"

/**
 * Le Beau Chandelier Exit (long-only trend-following with trailing ATR stop).
 *
 * Daily bars, same rules for US and Hong Kong names. Four rules:
 *
 * 1. Entry. While flat, when the session close finishes strictly above the
 *    prior `breakoutLookback`-session high (default 22, current bar excluded)
 *    and Wilder ATR(`atrPeriod`, default 22) is finite and positive, buy at
 *    the **next session's open**. If the signal prints on the final bar in
 *    the history, no future open exists yet so no trade is opened.
 *
 * 2. Trailing stop. Starting on the entry bar, track `highestHigh` since
 *    entry. The candidate stop is `highestHigh − stopMultiplier × ATR`
 *    (default multiplier 3).
 *
 * 3. Ratchet up only. On each subsequent bar while long, update
 *    `highestHigh = max(highestHigh, bar.high)` and set
 *    `stop = max(previousStop, highestHigh − stopMultiplier × ATR)`.
 *    The stop never moves down.
 *
 * 4. Exit. When the session close finishes strictly below the active
 *    chandelier stop (`close < stop`), exit at the **next session's open**.
 *    A wick through the stop does not exit. There is no fixed take-profit
 *    target (`target` is `NaN`). After an exit, that bar cannot open a new
 *    trade; the book waits for a later fresh breakout close.
 */
export const DEFAULT_CHANDELIER_PARAMS: ChandelierParams = {
  breakoutLookback: 22,
  atrPeriod: 22,
  stopMultiplier: 3,
}

export function chandelierParamsError(params: ChandelierParams): string | null {
  if (!Number.isInteger(params.breakoutLookback) || params.breakoutLookback < 2) {
    return "Breakout lookback must be a whole number of at least 2."
  }
  if (!Number.isInteger(params.atrPeriod) || params.atrPeriod < 2) {
    return "ATR period must be a whole number of at least 2."
  }
  if (!Number.isFinite(params.stopMultiplier) || params.stopMultiplier <= 0) {
    return "Stop multiplier must be greater than 0."
  }
  return null
}

type PendingEntry = {
  channelLevel: number
  atr: number
}

export type ChandelierDecision = {
  trades: Trade[]
  stops: (number | null)[]
}

/**
 * Long-only breakout + ratcheting chandelier trailing stop state machine.
 * Entries and exits are signaled on the close and filled on the next open.
 */
export function decideChandelierTrades(
  bars: Bar[],
  params: ChandelierParams,
): ChandelierDecision {
  const atr = wilderAtr(bars, params.atrPeriod)
  const stops: (number | null)[] = Array(bars.length).fill(null)
  const trades: Trade[] = []

  let open: Trade | null = null
  let highestHigh = -Infinity
  let stop = -Infinity
  let pendingEntry: PendingEntry | null = null
  let pendingExit = false

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index]
    const barAtr = atr[index]

    if (open && pendingExit) {
      open.exitIndex = index
      open.exitDate = bar.date
      open.exitPrice = bar.open
      open.exitReason = "stop"
      stops[index] = stop
      open = null
      highestHigh = -Infinity
      stop = -Infinity
      pendingExit = false
      // An exit bar does not also open a new trade.
      continue
    }

    if (!open && pendingEntry) {
      const entryAtr = barAtr != null && Number.isFinite(barAtr) && barAtr > 0 ? barAtr : pendingEntry.atr
      highestHigh = bar.high
      stop = highestHigh - params.stopMultiplier * entryAtr
      const trade: Trade = {
        id: trades.length + 1,
        entryIndex: index,
        entryDate: bar.date,
        entryPrice: bar.open,
        atrAtEntry: pendingEntry.atr,
        stop,
        target: Number.NaN,
        exitIndex: null,
        exitDate: null,
        exitPrice: null,
        exitReason: null,
        direction: "long",
        channelLevel: pendingEntry.channelLevel,
        highestHigh,
      }
      trades.push(trade)
      open = trade
      stops[index] = stop
      pendingEntry = null
      if (bar.close < stop) {
        pendingExit = true
      }
      continue
    }

    if (open) {
      if (bar.high > highestHigh) highestHigh = bar.high
      if (barAtr != null && Number.isFinite(barAtr) && barAtr > 0) {
        const candidate = highestHigh - params.stopMultiplier * barAtr
        if (candidate > stop) stop = candidate
      }
      open.stop = stop
      open.highestHigh = highestHigh
      stops[index] = stop
      if (bar.close < stop) {
        pendingExit = true
      }
      continue
    }

    if (barAtr == null || !Number.isFinite(barAtr) || !(barAtr > 0)) continue
    const channelHigh = priorChannelHigh(bars, index, params.breakoutLookback)
    if (channelHigh == null) continue
    if (bar.close > channelHigh) {
      pendingEntry = { channelLevel: channelHigh, atr: barAtr }
    }
  }

  return { trades, stops }
}

function markersFor(trade: Trade): SignalMarker[] {
  const entry: SignalMarker = {
    date: trade.entryDate,
    side: "entry",
    label: "Buy",
    reason: null,
    direction: "long",
  }
  if (!trade.exitDate || !trade.exitReason) return [entry]
  return [
    entry,
    {
      date: trade.exitDate,
      side: "exit",
      label: "Stop",
      reason: trade.exitReason,
      direction: "long",
    },
  ]
}

export function generateChandelierSignals(bars: Bar[], params: ChandelierParams): SignalResult {
  const cleaned = sanitizeBars(bars)
  const paramError = chandelierParamsError(params)
  if (paramError) {
    return {
      bars: cleaned.map((bar) => ({
        ...bar,
        emaFast: null,
        emaSlow: null,
        atr: null,
        channelHigh: null,
        chandelierStop: null,
      })),
      trades: [],
      markers: [],
      levelsTrade: null,
      error: paramError,
    }
  }

  const atr = wilderAtr(cleaned, params.atrPeriod)
  const { trades, stops } = decideChandelierTrades(cleaned, params)
  const enriched: EnrichedBar[] = cleaned.map((bar, index) => ({
    ...bar,
    emaFast: null,
    emaSlow: null,
    atr: atr[index] ?? null,
    channelHigh: priorChannelHigh(cleaned, index, params.breakoutLookback),
    chandelierStop: stops[index],
  }))

  return {
    bars: enriched,
    trades,
    markers: trades.flatMap(markersFor),
    levelsTrade: trades.length > 0 ? trades[trades.length - 1] : null,
    error: null,
  }
}
