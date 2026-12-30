import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import {
  DEFAULT_CHANDELIER_PARAMS,
  chandelierParamsError,
  decideChandelierTrades,
  generateChandelierSignals,
} from "./chandelier"
import type { Bar, Quote } from "./types"

function bar(
  index: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
): Bar {
  const date = new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10)
  return { date, open, high, low, close, volume }
}

function flatBars(count: number, price = 100, spread = 1): Bar[] {
  return Array.from({ length: count }, (_, i) =>
    bar(i, price, price + spread, price - spread, price),
  )
}

function loadQuote(symbol: string): Quote {
  const raw = readFileSync(new URL(`../data/${symbol}.json`, import.meta.url), "utf8")
  return JSON.parse(raw) as Quote
}

describe("chandelierParamsError", () => {
  it("accepts the default parameters", () => {
    assert.equal(chandelierParamsError(DEFAULT_CHANDELIER_PARAMS), null)
    assert.equal(DEFAULT_CHANDELIER_PARAMS.breakoutLookback, 22)
    assert.equal(DEFAULT_CHANDELIER_PARAMS.atrPeriod, 22)
    assert.equal(DEFAULT_CHANDELIER_PARAMS.stopMultiplier, 3)
  })

  it("rejects invalid periods and multipliers", () => {
    assert.ok(chandelierParamsError({ ...DEFAULT_CHANDELIER_PARAMS, breakoutLookback: 1 }))
    assert.ok(chandelierParamsError({ ...DEFAULT_CHANDELIER_PARAMS, atrPeriod: 1 }))
    assert.ok(chandelierParamsError({ ...DEFAULT_CHANDELIER_PARAMS, stopMultiplier: 0 }))
    assert.ok(chandelierParamsError({ ...DEFAULT_CHANDELIER_PARAMS, stopMultiplier: Number.NaN }))
  })
})

describe("decideChandelierTrades", () => {
  it("enters at the next session open after a close strictly above the prior lookback high", () => {
    const params = { breakoutLookback: 3, atrPeriod: 2, stopMultiplier: 3 }
    const bars = [
      ...flatBars(5, 100, 1), // highs = 101, TR = 2, ATR = 2
      bar(5, 100, 102, 100, 101.5), // close 101.5 > prior 3-bar high 101 -> signal
      bar(6, 103, 105, 102, 104), // fill entry at open = 103
      bar(7, 104, 106, 103, 105),
    ]
    const { trades, stops } = decideChandelierTrades(bars, params)
    assert.equal(trades.length, 1)
    assert.equal(trades[0].entryIndex, 6)
    assert.equal(trades[0].entryDate, bars[6].date)
    assert.equal(trades[0].entryPrice, 103)
    assert.equal(trades[0].channelLevel, 101)
    assert.ok(Number.isNaN(trades[0].target))
    assert.equal(stops[5], null)
    assert.ok(stops[6] != null && Number.isFinite(stops[6]))
  })

  it("ignores a close that only touches the prior lookback high or a wick above it", () => {
    const params = { breakoutLookback: 3, atrPeriod: 2, stopMultiplier: 3 }
    const bars = [
      ...flatBars(5, 100, 1),
      bar(5, 100, 105, 99, 101), // wick above 101, close equals 101 -> no signal
      bar(6, 101, 102, 100, 100.5),
    ]
    const { trades } = decideChandelierTrades(bars, params)
    assert.equal(trades.length, 0)
  })

  it("does not open a trade when the breakout occurs on the final bar with no next open", () => {
    const params = { breakoutLookback: 3, atrPeriod: 2, stopMultiplier: 3 }
    const bars = [
      ...flatBars(5, 100, 1),
      bar(5, 100, 104, 100, 103.5),
    ]
    const { trades } = decideChandelierTrades(bars, params)
    assert.equal(trades.length, 0)
  })

  it("ratchets the stop upward with new highs and never moves it down", () => {
    const params = { breakoutLookback: 3, atrPeriod: 2, stopMultiplier: 3 }
    const bars = [
      ...flatBars(5, 100, 1), // TR = 2
      bar(5, 100, 102, 100, 102), // breakout signal
      bar(6, 102, 104, 102, 103), // entry at 102, highest = 104
      bar(7, 103, 110, 103, 109), // new high 110 -> stop rises
      bar(8, 109, 109.5, 102, 105), // volatility expands & lower high -> stop must NOT fall
      bar(9, 105, 106, 95, 104), // huge wick expands ATR even more -> stop still must NOT fall
    ]
    const { stops } = decideChandelierTrades(bars, params)
    const activeStops = stops.slice(6).filter((s): s is number => s != null)
    assert.equal(activeStops.length, 4)
    for (let i = 1; i < activeStops.length; i += 1) {
      assert.ok(
        activeStops[i] >= activeStops[i - 1],
        `stop moved down from ${activeStops[i - 1]} to ${activeStops[i]}`,
      )
    }
  })

  it("exits at the next session open only after a close strictly below the stop, ignoring wicks", () => {
    const params = { breakoutLookback: 3, atrPeriod: 2, stopMultiplier: 2 }
    const bars = [
      ...flatBars(5, 100, 1),
      bar(5, 100, 102, 100, 102), // breakout signal
      bar(6, 102, 104, 102, 103), // entry at 102
      bar(7, 103, 104, 90, 103), // wicked way below stop, closed at 103 -> stays open!
      bar(8, 103, 103, 85, 86), // closed below stop -> exit signal
      bar(9, 84, 86, 83, 85), // exit filled at next open = 84
    ]
    const { trades } = decideChandelierTrades(bars, params)
    assert.equal(trades.length, 1)
    assert.equal(trades[0].exitIndex, 9)
    assert.equal(trades[0].exitDate, bars[9].date)
    assert.equal(trades[0].exitPrice, 84)
    assert.equal(trades[0].exitReason, "stop")
  })
})

describe("generateChandelierSignals on cached demo histories", () => {
  it("runs cleanly on AAPL and 0700.HK with ratcheting stops and next-open fills", () => {
    for (const symbol of ["AAPL", "0700.HK"]) {
      const quote = loadQuote(symbol)
      const result = generateChandelierSignals(quote.bars, DEFAULT_CHANDELIER_PARAMS)
      assert.equal(result.error, null)
      for (const trade of result.trades) {
        assert.equal(trade.direction, "long")
        assert.ok(Number.isNaN(trade.target))
        assert.equal(trade.entryPrice, result.bars[trade.entryIndex].open)
        if (trade.exitIndex != null) {
          assert.equal(trade.exitPrice, result.bars[trade.exitIndex].open)
          assert.equal(trade.exitReason, "stop")
        }
        // Verify chandelier stop never decreases within a trade.
        const end = trade.exitIndex ?? result.bars.length - 1
        for (let i = trade.entryIndex + 1; i <= end; i += 1) {
          const prev = result.bars[i - 1].chandelierStop
          const curr = result.bars[i].chandelierStop
          assert.ok(prev != null && curr != null && curr >= prev - 1e-12)
        }
      }
      console.log(`${symbol} chandelier: ${result.trades.length} trades`)
    }
  })
})
