/**
 * The co-signer: an agent says what it wants to trade, the co-signer checks the token and the size against the
 * chain, CoinGecko and Jupiter, and answers GO, CAP (yes, up to a size) or NO, with every reason and the number
 * behind it. A GO or CAP can come with the unsigned swap for the approved size.
 */
import { CoinGeckoOnchain, type PoolSummary, type TokenInfo, type TokenSummary } from './vendor/exit-door/coingecko.ts'
import { dailyDepth } from './vendor/exit-door/door.ts'
import { JupiterQuotes, type ExitQuote } from './vendor/exit-door/jupiter.ts'
import { readMint, type MintFacts } from './mint.ts'
import { prepareSwap, type PreparedSwap } from './swap.ts'

export type Verdict = 'GO' | 'CAP' | 'NO'
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip'

export interface Check {
  id: string
  status: CheckStatus
  /** One plain sentence, with the number that decided it. */
  detail: string
}

export interface CosignRequest {
  mint: string
  side: 'buy' | 'sell'
  sizeUsd: number
  /** Most the trader accepts to lose getting out (buy) or now (sell), as a fraction. Default 0.03. */
  maxExitLoss?: number
  /** Public key to build the unsigned swap for. Without it the answer carries no transaction. */
  wallet?: string
  network?: string
}

export interface CosignAnswer {
  verdict: Verdict
  /** The size the co-signer approves, in USD: the request, a smaller cap, or 0. */
  approvedUsd: number
  requestedUsd: number
  token: Pick<TokenSummary, 'address' | 'symbol' | 'name' | 'priceUsd'>
  checks: Check[]
  /** What the agent should tell its human, in one line. */
  summary: string
  swap: PreparedSwap | null
  sources: string[]
  at: string
}

export interface CosignDeps {
  coingecko?: CoinGeckoOnchain
  jupiter?: JupiterQuotes
  rpcUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

const usd = (n: number): string => '$' + Math.round(n).toLocaleString('en-US')
const pct = (n: number, digits = 1): string => `${(n * 100).toFixed(digits)}%`
const HOUR = 3_600_000
/** Below this the door is too narrow to be worth a trade at all. */
export const MIN_APPROVED_USD = 50

export async function cosign(request: CosignRequest, deps: CosignDeps = {}): Promise<CosignAnswer> {
  const network = request.network ?? 'solana'
  const maxExitLoss = request.maxExitLoss ?? 0.03
  const fetchImpl = deps.fetchImpl
  const cg = deps.coingecko ?? new CoinGeckoOnchain(fetchImpl ? { fetchImpl } : {})
  const jup = deps.jupiter ?? new JupiterQuotes(fetchImpl ? { fetchImpl } : {})
  const now = deps.now ?? Date.now
  const checks: Check[] = []

  const [token, pools, info, mint] = await Promise.all([
    cg.token(network, request.mint),
    cg.tokenPools(network, request.mint),
    cg.tokenInfo(network, request.mint).catch(() => null as TokenInfo | null),
    readMint(request.mint, { ...(deps.rpcUrl ? { rpcUrl: deps.rpcUrl } : {}), ...(fetchImpl ? { fetchImpl } : {}) }).catch(() => null as MintFacts | null)
  ])

  // 1. Authorities and Token-2022 traps, from the chain itself.
  // Regulated issuers (USDC, PYUSD) keep a freeze authority, a permanent delegate and custodial wallets on purpose;
  // on an unverified, thinly held token the same controls are a trap.
  const knownIssuer = Boolean(info?.verified) && (info?.holdersCount ?? 0) >= 10_000
  if (!mint) checks.push({ id: 'mint-onchain', status: 'warn', detail: 'The mint account could not be read onchain, so authorities rest on CoinGecko alone.' })
  else {
    checks.push(mint.freezeAuthority
      ? knownIssuer
        ? { id: 'freeze-authority', status: 'warn', detail: `${mint.freezeAuthority} can freeze holders: an issuer control on a verified token with ${(info?.holdersCount ?? 0).toLocaleString('en-US')} holders.` }
        : { id: 'freeze-authority', status: 'fail', detail: `${mint.freezeAuthority} can freeze any holder's tokens, and the token is not a verified, widely held asset.` }
      : { id: 'freeze-authority', status: 'pass', detail: 'No one can freeze holders: the freeze authority is closed.' })
    checks.push(mint.mintAuthority
      ? { id: 'mint-authority', status: 'warn', detail: `${mint.mintAuthority} can still mint more and dilute holders.` }
      : { id: 'mint-authority', status: 'pass', detail: 'Supply is fixed: the mint authority is closed.' })
    if (mint.program === 'token-2022') {
      if (mint.permanentDelegate) checks.push({ id: 'permanent-delegate', status: knownIssuer ? 'warn' : 'fail', detail: `${mint.permanentDelegate} is a permanent delegate: it can move or burn anyone's tokens${knownIssuer ? ' (an issuer control on a verified, widely held token)' : ''}.` })
      if (mint.nonTransferable) checks.push({ id: 'non-transferable', status: 'fail', detail: 'The token is non-transferable: it cannot be sold.' })
      if (mint.defaultFrozen) checks.push({ id: 'default-frozen', status: 'fail', detail: 'New token accounts start frozen: a buyer may not be able to move what it buys.' })
      if (mint.pausable) checks.push({ id: 'pausable', status: 'warn', detail: 'The issuer can pause all transfers.' })
      if (mint.transferHookProgram) checks.push({ id: 'transfer-hook', status: 'warn', detail: `Every transfer runs program ${mint.transferHookProgram}, which can refuse it.` })
      if (mint.transferFeeBps !== null && mint.transferFeeBps > 0) checks.push({ id: 'transfer-fee', status: mint.transferFeeBps >= 1000 ? 'fail' : 'warn', detail: `Each transfer pays a ${mint.transferFeeBps / 100}% fee to the issuer.` })
    }
  }

  // 2. Holders and CoinGecko's own flags.
  if (info) {
    if (info.honeypot === 'yes') checks.push({ id: 'honeypot', status: 'fail', detail: 'CoinGecko flags the token as a honeypot.' })
    if (info.top10Share !== null) {
      checks.push({
        id: 'holder-concentration',
        status: info.top10Share > 0.8 && !knownIssuer ? 'fail' : info.top10Share > 0.5 ? 'warn' : 'pass',
        detail: `The 10 largest holders own ${pct(info.top10Share, 0)} of supply${info.holdersCount ? `, across ${info.holdersCount.toLocaleString('en-US')} holders` : ''}.`
      })
    }
    if (info.developerShare !== null && info.developerShare > 0.1) checks.push({ id: 'developer-share', status: 'warn', detail: `The developer wallet holds ${pct(info.developerShare, 0)} of supply.` })
    if (info.gtScore !== null && info.gtScore < 40) checks.push({ id: 'trust-score', status: 'warn', detail: `CoinGecko's GT score is ${info.gtScore.toFixed(0)} of 100.` })
  } else checks.push({ id: 'token-info', status: 'skip', detail: 'CoinGecko has no holder data for this token.' })

  // 3. Pool age: money in a pool younger than a day can leave as fast as it came.
  const deepest = pools.slice(0, 3).filter((pool: PoolSummary) => pool.createdAt)
  const oldest = deepest.reduce<number | null>((min, pool) => { const at = Date.parse(pool.createdAt!); return Number.isFinite(at) && (min === null || at < min) ? at : min }, null)
  if (oldest !== null) {
    const ageHours = (now() - oldest) / HOUR
    checks.push({
      id: 'pool-age',
      status: ageHours < 2 ? 'fail' : ageHours < 24 ? 'warn' : 'pass',
      detail: ageHours < 48 ? `The oldest of its deepest pools is ${ageHours.toFixed(1)} hours old.` : `Its deepest pools are at least ${Math.floor(ageHours / 24)} days old.`
    })
  }

  // 4. The door: what the size loses getting out, and the largest size within the limit.
  const tvl = pools.reduce((sum, pool) => sum + pool.reserveUsd, 0)
  const ceiling = Math.max(request.sizeUsd * 1.5, 1_000)
  const [ladder, atSize] = await Promise.all([
    jup.exitLadder(request.mint, token.decimals, token.priceUsd, [maxExitLoss], ceiling),
    jup.sell(request.mint, token.decimals, token.priceUsd, request.sizeUsd)
  ])
  const door = ladder.steps[0]?.maxSizeUsd ?? 0
  const exitLoss = atSize?.loss ?? null
  if (!atSize) checks.push({ id: 'exit', status: 'fail', detail: 'Jupiter finds no route to sell this size into USDC.' })
  else {
    checks.push({
      id: 'exit',
      status: atSize.loss <= maxExitLoss ? 'pass' : 'warn',
      detail: `Selling ${usd(request.sizeUsd)} now returns ${usd(atSize.receivedUsd)}, a ${pct(atSize.loss, 2)} loss via ${atSize.venues.slice(0, 3).join(', ')}. ${door >= ceiling ? `The ${pct(maxExitLoss, 0)} door is at least ${usd(ceiling)}, wider than this trade needs.` : `The ${pct(maxExitLoss, 0)} door is ${usd(door)}${tvl > 0 ? `, ${pct(door / tvl, 1)} of its ${usd(tvl)} TVL` : ''}.`}`
    })
  }

  // 5. Door trend on the deepest pool, from CoinGecko hourly candles.
  const top = pools[0]
  if (top) {
    try {
      const candles = await cg.poolCandles(network, top.address, 'hour', { limit: 240, token: top.baseToken === request.mint ? 'base' : 'quote' })
      const days = [...dailyDepth(candles).entries()].sort((a, b) => a[0] - b[0]).map(([, depth]) => depth)
      if (days.length >= 8) {
        const recent = (days.at(-2)! + days.at(-3)!) / 2
        const weekAgo = (days[0]! + days[1]!) / 2
        const change = weekAgo > 0 ? recent / weekAgo - 1 : 0
        checks.push({ id: 'door-trend', status: change < -0.5 ? 'warn' : 'pass', detail: `Depth on its deepest pool is ${change >= 0 ? 'up' : 'down'} ${pct(Math.abs(change), 0)} on a week ago.` })
      }
    } catch {
      checks.push({ id: 'door-trend', status: 'skip', detail: 'No candle history for its deepest pool.' })
    }
  }

  // Verdict.
  const failed = checks.filter((check) => check.status === 'fail')
  let verdict: Verdict
  let approvedUsd: number
  if (failed.length > 0) { verdict = 'NO'; approvedUsd = 0 }
  else if (exitLoss === null || exitLoss > maxExitLoss) {
    approvedUsd = Math.floor(door / 10) * 10
    verdict = approvedUsd >= MIN_APPROVED_USD ? 'CAP' : 'NO'
    if (verdict === 'NO') { approvedUsd = 0; checks.push({ id: 'door-too-narrow', status: 'fail', detail: `Under ${usd(MIN_APPROVED_USD)} can leave within ${pct(maxExitLoss, 0)} loss.` }) }
  } else { verdict = 'GO'; approvedUsd = request.sizeUsd }

  const warns = checks.filter((check) => check.status === 'warn').length
  const summary = verdict === 'NO'
    ? `NO: ${checks.filter((check) => check.status === 'fail').map((check) => check.detail).join(' ')}`
    : verdict === 'CAP'
      ? `CAP at ${usd(approvedUsd)} instead of ${usd(request.sizeUsd)}: a larger ${request.side} loses more than ${pct(maxExitLoss, 0)} getting out.${warns ? ` ${warns} warning${warns > 1 ? 's' : ''} to read.` : ''}`
      : `GO for ${usd(approvedUsd)}.${warns ? ` ${warns} warning${warns > 1 ? 's' : ''} to read.` : ''}`

  const swap = verdict === 'NO' ? null : await prepareSwap({ side: request.side, mint: request.mint, decimals: token.decimals, priceUsd: token.priceUsd, sizeUsd: approvedUsd, wallet: request.wallet, ...(fetchImpl ? { fetchImpl } : {}) }).catch(() => null)

  return {
    verdict,
    approvedUsd,
    requestedUsd: request.sizeUsd,
    token: { address: token.address, symbol: token.symbol, name: token.name, priceUsd: token.priceUsd },
    checks,
    summary,
    swap,
    sources: [`${cg.source}: token, pools, holders, candles`, 'Solana RPC: mint account', 'Jupiter: quotes and the unsigned swap'],
    at: new Date(now()).toISOString()
  }
}

export type { ExitQuote }
