// Vendored from https://github.com/Story91/exit-door (MIT), src/coingecko.ts: the exit-door engine this project builds on.
/**
 * CoinGecko onchain API client (the same data GeckoTerminal serves).
 *
 * Works with three bases: the CoinGecko Pro API with an Analyst/Lite key, the Demo API with a demo key, or the
 * public GeckoTerminal API with no key (about 30 calls a minute, used while building). Calls are spaced to stay
 * under the plan's rate limit and answers are cached for a short while, because one report reads the same token
 * and pools several times.
 */

export interface CoinGeckoConfig {
  /** Pro or Demo key. Without one the public GeckoTerminal API is used. */
  apiKey?: string
  /** 'pro' (paid plans, the hackathon Analyst key) or 'demo'. Ignored without a key. */
  plan?: 'pro' | 'demo'
  /** Minimum gap between calls in milliseconds. Defaults to the plan's safe rate. */
  minGapMs?: number
  /** How long an answer stays cached, in milliseconds. */
  cacheMs?: number
  fetchImpl?: typeof fetch
}

export interface PoolSummary {
  address: string
  name: string
  dex: string
  baseToken: string
  quoteToken: string
  reserveUsd: number
  volume24hUsd: number
  priceUsd: number
  createdAt: string | null
}

export interface TokenSummary {
  address: string
  symbol: string
  name: string
  decimals: number
  priceUsd: number
  totalReserveUsd: number
  volume24hUsd: number
  fdvUsd: number | null
  imageUrl: string | null
}

/** CoinGecko's token info: holders, authorities as CoinGecko reads them, honeypot flag and its trust score. */
export interface TokenInfo {
  address: string
  holdersCount: number | null
  /** Share of supply held by the 10 largest holders, 0 to 1. */
  top10Share: number | null
  mintAuthority: 'yes' | 'no' | 'unknown'
  freezeAuthority: 'yes' | 'no' | 'unknown'
  honeypot: 'yes' | 'no' | 'unknown'
  /** 0 to 100. */
  gtScore: number | null
  developerShare: number | null
  verified: boolean
}

export interface PoolTrade {
  at: number
  /** Block number; on Solana, the slot. */
  slot: number
  txHash: string
  wallet: string
  kind: 'buy' | 'sell'
  fromToken: string
  toToken: string
  fromAmount: number
  toAmount: number
  fromPriceUsd: number
  toPriceUsd: number
  volumeUsd: number
  anomalous: boolean
}

/** [unix seconds, open, high, low, close, volume in USD]. */
export type Candle = [number, number, number, number, number, number]

const num = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export class CoinGeckoOnchain {
  private readonly base: string
  private readonly headers: Record<string, string>
  private readonly minGapMs: number
  private readonly cacheMs: number
  private readonly fetchImpl: typeof fetch
  private readonly cache = new Map<string, { at: number; value: unknown }>()
  private queue: Promise<unknown> = Promise.resolve()
  private lastCall = 0

  constructor(config: CoinGeckoConfig = {}) {
    this.fetchImpl = (config.fetchImpl ?? fetch).bind(globalThis)
    this.cacheMs = config.cacheMs ?? 60_000
    if (config.apiKey && config.plan !== 'demo') {
      this.base = 'https://pro-api.coingecko.com/api/v3/onchain'
      this.headers = { accept: 'application/json', 'x-cg-pro-api-key': config.apiKey }
      this.minGapMs = config.minGapMs ?? 150
    } else if (config.apiKey) {
      this.base = 'https://api.coingecko.com/api/v3/onchain'
      this.headers = { accept: 'application/json', 'x-cg-demo-api-key': config.apiKey }
      this.minGapMs = config.minGapMs ?? 2_100
    } else {
      this.base = 'https://api.geckoterminal.com/api/v2'
      this.headers = { accept: 'application/json' }
      this.minGapMs = config.minGapMs ?? 2_100
    }
  }

  /** Which API answers, for the attribution line. */
  get source(): string {
    return this.base.includes('geckoterminal') ? 'GeckoTerminal (CoinGecko onchain data)' : 'CoinGecko API'
  }

  private async get(path: string): Promise<any> {
    const hit = this.cache.get(path)
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.value
    const run = async (): Promise<unknown> => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const wait = this.lastCall + this.minGapMs - Date.now()
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
        this.lastCall = Date.now()
        const response = await this.fetchImpl(`${this.base}${path}`, { headers: this.headers })
        if (response.status === 429) {
          await new Promise((resolve) => setTimeout(resolve, 15_000 * (attempt + 1)))
          continue
        }
        if (!response.ok) throw new Error(`CoinGecko answered ${response.status} for ${path}`)
        const value = await response.json()
        this.cache.set(path, { at: Date.now(), value })
        return value
      }
      throw new Error(`CoinGecko kept rate-limiting ${path}`)
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => undefined)
    return next
  }

  async tokenInfo(network: string, address: string): Promise<TokenInfo> {
    const a = (await this.get(`/networks/${network}/tokens/${address}/info`)).data.attributes
    const flag = (value: unknown): 'yes' | 'no' | 'unknown' => (value === 'yes' || value === true ? 'yes' : value === 'no' || value === false ? 'no' : 'unknown')
    const share = (value: unknown): number | null => (value === null || value === undefined || value === '' ? null : num(value) / 100)
    return {
      address: a.address,
      holdersCount: a.holders?.count ?? null,
      top10Share: share(a.holders?.distribution_percentage?.top_10),
      mintAuthority: flag(a.mint_authority),
      freezeAuthority: flag(a.freeze_authority),
      honeypot: flag(a.is_honeypot),
      gtScore: a.gt_score === null || a.gt_score === undefined ? null : num(a.gt_score),
      developerShare: share(a.developer_holding_percentage),
      verified: Boolean(a.gt_verified)
    }
  }

  /** USD prices for up to 30 tokens per call, batched for longer lists. Tokens without a price are left out. */
  async tokenPrices(network: string, addresses: string[]): Promise<Map<string, number>> {
    const prices = new Map<string, number>()
    for (let i = 0; i < addresses.length; i += 30) {
      const batch = addresses.slice(i, i + 30)
      const body = await this.get(`/simple/networks/${network}/token_price/${batch.join(',')}`)
      const found = (body.data?.attributes?.token_prices ?? {}) as Record<string, string | null>
      for (const [address, price] of Object.entries(found)) {
        const value = num(price)
        if (value > 0) prices.set(address, value)
      }
    }
    return prices
  }

  async token(network: string, address: string): Promise<TokenSummary> {
    const a = (await this.get(`/networks/${network}/tokens/${address}`)).data.attributes
    return {
      address: a.address,
      symbol: a.symbol,
      name: a.name,
      decimals: num(a.decimals),
      priceUsd: num(a.price_usd),
      totalReserveUsd: num(a.total_reserve_in_usd),
      volume24hUsd: num(a.volume_usd?.h24),
      fdvUsd: a.fdv_usd === null ? null : num(a.fdv_usd),
      imageUrl: a.image_url && a.image_url !== 'missing.png' ? a.image_url : null
    }
  }

  /** The token's pools, most liquid first (one page: up to 20). */
  async tokenPools(network: string, address: string): Promise<PoolSummary[]> {
    const data = (await this.get(`/networks/${network}/tokens/${address}/pools?page=1`)).data as any[]
    return data.map((p) => {
      const a = p.attributes
      const base = String(p.relationships?.base_token?.data?.id ?? '').replace(`${network}_`, '')
      const quote = String(p.relationships?.quote_token?.data?.id ?? '').replace(`${network}_`, '')
      return {
        address: a.address,
        name: a.name,
        dex: String(p.relationships?.dex?.data?.id ?? 'unknown'),
        baseToken: base,
        quoteToken: quote,
        reserveUsd: num(a.reserve_in_usd),
        volume24hUsd: num(a.volume_usd?.h24),
        priceUsd: num(base === address ? a.base_token_price_usd : a.quote_token_price_usd),
        createdAt: a.pool_created_at ?? null
      }
    }).sort((x, y) => y.reserveUsd - x.reserveUsd)
  }

  /** Up to the last 300 trades in the past day. */
  async poolTrades(network: string, pool: string): Promise<PoolTrade[]> {
    const data = (await this.get(`/networks/${network}/pools/${pool}/trades`)).data as any[]
    return data.map((t) => {
      const a = t.attributes
      return {
        at: Date.parse(a.block_timestamp),
        slot: num(a.block_number),
        txHash: a.tx_hash,
        wallet: a.tx_from_address,
        kind: a.kind === 'sell' ? 'sell' : 'buy',
        fromToken: a.from_token_address,
        toToken: a.to_token_address,
        fromAmount: num(a.from_token_amount),
        toAmount: num(a.to_token_amount),
        fromPriceUsd: num(a.price_from_in_usd),
        toPriceUsd: num(a.price_to_in_usd),
        volumeUsd: num(a.volume_in_usd),
        anomalous: Boolean(a.is_anomalous)
      } satisfies PoolTrade
    })
  }

  /**
   * Candles for a pool, newest first, priced in the token given as `token` (the base by default).
   * timeframe 'day' | 'hour' | 'minute'; aggregate e.g. 1, 4, 12 for hours; up to 1000 candles.
   */
  async poolCandles(network: string, pool: string, timeframe: 'day' | 'hour' | 'minute', options: { aggregate?: number; limit?: number; before?: number; token?: 'base' | 'quote' } = {}): Promise<Candle[]> {
    const query = new URLSearchParams({ aggregate: String(options.aggregate ?? 1), limit: String(options.limit ?? 100), currency: 'usd', token: options.token ?? 'base' })
    if (options.before) query.set('before_timestamp', String(options.before))
    const data = await this.get(`/networks/${network}/pools/${pool}/ohlcv/${timeframe}?${query}`)
    return (data.data.attributes.ohlcv_list as number[][]).map((c) => [c[0], c[1], c[2], c[3], c[4], c[5]] as Candle)
  }
}
