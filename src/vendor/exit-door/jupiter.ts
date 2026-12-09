// Vendored from https://github.com/Story91/exit-door (MIT), src/jupiter.ts: the exit-door engine this project builds on.
/**
 * Live exit quotes from Jupiter: what selling a USD-sized amount of a token into USDC actually returns right now,
 * routed across every Solana venue Jupiter reaches. The loss is measured against the market price, so it counts
 * price impact, pool fees and route costs together: what the seller really gives up.
 */

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const QUOTE_URL = 'https://lite-api.jup.ag/swap/v1/quote'

export interface ExitQuote {
  sizeUsd: number
  receivedUsd: number
  /** 0.02 = the seller receives 2% less than the size is worth at the market price. */
  loss: number
  hops: number
  venues: string[]
}

export interface ExitStep {
  /** Loss threshold, e.g. 0.02. */
  threshold: number
  /** Largest sell, in USD at the market price, that stays within the threshold. */
  maxSizeUsd: number
}

export interface JupiterOptions {
  fetchImpl?: typeof fetch
  minGapMs?: number
}

export class JupiterQuotes {
  private readonly fetchImpl: typeof fetch
  private readonly minGapMs: number
  private lastCall = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: JupiterOptions = {}) {
    this.fetchImpl = (options.fetchImpl ?? fetch).bind(globalThis)
    this.minGapMs = options.minGapMs ?? 350
  }

  /** Sell `sizeUsd` worth of `mint` (at `priceUsd`) into USDC. Null when no route exists. */
  async sell(mint: string, decimals: number, priceUsd: number, sizeUsd: number): Promise<ExitQuote | null> {
    const run = async (): Promise<ExitQuote | null> => {
      const wait = this.lastCall + this.minGapMs - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      this.lastCall = Date.now()
      const amount = BigInt(Math.max(1, Math.round((sizeUsd / priceUsd) * 10 ** decimals)))
      const query = new URLSearchParams({ inputMint: mint, outputMint: USDC_MINT, amount: amount.toString(), slippageBps: '5000', restrictIntermediateTokens: 'true' })
      const response = await this.fetchImpl(`${QUOTE_URL}?${query}`)
      if (response.status === 400) return null
      if (!response.ok) throw new Error(`Jupiter answered ${response.status}`)
      const body = await response.json() as { outAmount?: string; routePlan?: Array<{ swapInfo?: { label?: string } }> }
      if (!body.outAmount) return null
      const receivedUsd = Number(body.outAmount) / 1e6
      const routePlan = body.routePlan ?? []
      return {
        sizeUsd,
        receivedUsd,
        loss: 1 - receivedUsd / sizeUsd,
        hops: routePlan.length,
        venues: [...new Set(routePlan.map((step) => step.swapInfo?.label ?? 'unknown'))]
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }

  /**
   * For each threshold, the largest sell that loses no more than it. Searches sizes on a log scale between
   * $10 and `ceilingUsd`, about eight quotes per threshold, and returns every quote taken for the curve.
   */
  async exitLadder(mint: string, decimals: number, priceUsd: number, thresholds: number[], ceilingUsd: number): Promise<{ steps: ExitStep[]; quotes: ExitQuote[] }> {
    const quotes = new Map<number, ExitQuote | null>()
    const at = async (size: number): Promise<ExitQuote | null> => {
      const key = Math.round(size)
      if (!quotes.has(key)) quotes.set(key, await this.sell(mint, decimals, priceUsd, key))
      return quotes.get(key) ?? null
    }
    const steps: ExitStep[] = []
    let floor = 10
    for (const threshold of [...thresholds].sort((a, b) => a - b)) {
      let low = floor
      let high = ceilingUsd
      const top = await at(high)
      if (top && top.loss <= threshold) { steps.push({ threshold, maxSizeUsd: high }); continue }
      const bottom = await at(low)
      if (!bottom || bottom.loss > threshold) { steps.push({ threshold, maxSizeUsd: 0 }); continue }
      for (let i = 0; i < 9 && high / low > 1.08; i += 1) {
        const mid = Math.sqrt(low * high)
        const quote = await at(mid)
        if (quote && quote.loss <= threshold) low = mid
        else high = mid
      }
      steps.push({ threshold, maxSizeUsd: low })
      floor = low
    }
    const curve = [...quotes.values()].filter((quote): quote is ExitQuote => quote !== null).sort((a, b) => a.sizeUsd - b.sizeUsd)
    return { steps, quotes: curve }
  }
}
