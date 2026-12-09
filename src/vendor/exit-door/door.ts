// Vendored from https://github.com/Story91/exit-door (MIT), src/door.ts: the exit-door engine this project builds on.
/**
 * Exit door: how big a position in a Solana token can actually be sold right now, how that compares with what
 * the pools' TVL suggests, and whether the door has been narrowing.
 *
 * - Now: Jupiter quotes a ladder of USD sells into USDC across every venue; the largest sell within 1%, 2%, 5%
 *   and 10% loss is the door's width.
 * - Illusion: that width divided by the TVL CoinGecko reports for all the token's pools. TVL counts liquidity
 *   far from the current price, which a seller never reaches.
 * - Trend: for the most liquid pools, CoinGecko hourly candles give the Amihud illiquidity of each day
 *   (mean |hourly return| per dollar traded). Its inverse, summed over pools, is a depth index; the trend is that
 *   index today against 7 and 30 days ago. It is a relative measure, anchored to today's Jupiter width.
 */
import { CoinGeckoOnchain, type Candle, type PoolSummary, type TokenSummary } from './coingecko.ts'
import { JupiterQuotes, type ExitQuote, type ExitStep } from './jupiter.ts'

export const THRESHOLDS = [0.01, 0.02, 0.05, 0.1]

export interface DepthDay {
  /** UTC midnight, unix seconds. */
  day: number
  /** USD that moves the price about 1% that day, summed over the pools read. */
  depthUsd: number
}

export interface ExitDoorReport {
  token: TokenSummary
  pools: PoolSummary[]
  steps: ExitStep[]
  curve: ExitQuote[]
  /** Width at 2% loss divided by the TVL of all pools. */
  illusion: number | null
  position: null | {
    sizeUsd: number
    /** The first threshold the position fits under, or null when it is wider than the 10% door. */
    fitsUnder: number | null
    quote: ExitQuote | null
    /** Position size as days of the token's 24h volume. */
    volumeDays: number | null
  }
  depth: DepthDay[]
  /** Depth today against 7 and 30 days ago, e.g. -0.4 = 40% narrower. Null without enough history. */
  trend7d: number | null
  trend30d: number | null
  sources: { market: string; quotes: string }
  at: string
}

/** Daily depth (USD per 1% move) of one pool from hourly candles: the inverse Amihud measure. */
export const dailyDepth = (candles: Candle[]): Map<number, number> => {
  const byDay = new Map<number, number[]>()
  for (const [time, open, , , close, volume] of candles) {
    if (open <= 0 || close <= 0 || volume <= 0) continue
    const r = Math.abs(Math.log(close / open))
    const day = Math.floor(time / 86_400) * 86_400
    const list = byDay.get(day) ?? []
    list.push(r / volume)
    byDay.set(day, list)
  }
  const depth = new Map<number, number>()
  for (const [day, ratios] of byDay) {
    if (ratios.length < 6) continue
    const sorted = [...ratios].sort((a, b) => a - b)
    // Median, not mean: one quiet hour with a big wick should not decide the day.
    const illiquidity = sorted[Math.floor(sorted.length / 2)]!
    if (illiquidity > 0) depth.set(day, 0.01 / illiquidity)
  }
  return depth
}

const relative = (series: DepthDay[], daysAgo: number): number | null => {
  if (series.length < daysAgo + 1) return null
  const recent = series.slice(-3)
  const past = series.slice(-(daysAgo + 3), -(daysAgo)).filter(Boolean)
  if (recent.length === 0 || past.length === 0) return null
  const avg = (list: DepthDay[]) => list.reduce((sum, d) => sum + d.depthUsd, 0) / list.length
  const before = avg(past)
  return before > 0 ? avg(recent) / before - 1 : null
}

export interface ExitDoorOptions {
  network?: string
  positionUsd?: number
  coingecko?: CoinGeckoOnchain
  jupiter?: JupiterQuotes
  /** Pools read for the depth trend. */
  trendPools?: number
}

export async function exitDoor(mint: string, options: ExitDoorOptions = {}): Promise<ExitDoorReport> {
  const network = options.network ?? 'solana'
  const cg = options.coingecko ?? new CoinGeckoOnchain()
  const jup = options.jupiter ?? new JupiterQuotes()
  const token = await cg.token(network, mint)
  const pools = await cg.tokenPools(network, mint)
  const tvl = pools.reduce((sum, pool) => sum + pool.reserveUsd, 0) || token.totalReserveUsd
  const ceiling = Math.max(50_000, tvl * 2, (options.positionUsd ?? 0) * 2)

  const ladder = await jup.exitLadder(mint, token.decimals, token.priceUsd, THRESHOLDS, ceiling)
  const width2 = ladder.steps.find((step) => step.threshold === 0.02)?.maxSizeUsd ?? 0

  let position: ExitDoorReport['position'] = null
  if (options.positionUsd && options.positionUsd > 0) {
    const quote = await jup.sell(mint, token.decimals, token.priceUsd, options.positionUsd)
    const fitsUnder = quote ? THRESHOLDS.find((threshold) => quote.loss <= threshold) ?? null : null
    position = { sizeUsd: options.positionUsd, fitsUnder, quote, volumeDays: token.volume24hUsd > 0 ? options.positionUsd / token.volume24hUsd : null }
  }

  // Depth trend over the most liquid pools, 30 days of hourly candles each, priced in this token.
  const merged = new Map<number, number>()
  for (const pool of pools.slice(0, options.trendPools ?? 3)) {
    const side = pool.baseToken === mint ? 'base' : 'quote'
    try {
      const candles = await cg.poolCandles(network, pool.address, 'hour', { limit: 720, token: side })
      for (const [day, depth] of dailyDepth(candles)) merged.set(day, (merged.get(day) ?? 0) + depth)
    } catch {
      // A pool without history leaves the trend to the others.
    }
  }
  const depth = [...merged.entries()].map(([day, depthUsd]) => ({ day, depthUsd })).sort((a, b) => a.day - b.day)
  // Today's partial day is noisy; drop it.
  const today = Math.floor(Date.now() / 86_400_000) * 86_400
  const complete = depth.filter((d) => d.day < today)

  return {
    token,
    pools,
    steps: ladder.steps,
    curve: ladder.quotes,
    illusion: tvl > 0 ? width2 / tvl : null,
    position,
    depth: complete,
    trend7d: relative(complete, 7),
    trend30d: relative(complete, 27),
    sources: { market: cg.source, quotes: 'Jupiter quote API' },
    at: new Date().toISOString()
  }
}
