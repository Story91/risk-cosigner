import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CoinGeckoOnchain } from '../src/vendor/exit-door/coingecko.ts'
import { JupiterQuotes } from '../src/vendor/exit-door/jupiter.ts'
import { cosign } from '../src/cosign.ts'
import { readMint } from '../src/mint.ts'

const MINT = 'Mint1111111111111111111111111111111111111111'
const NOW = Date.parse('2026-12-09T12:00:00Z')

interface World {
  /** Token-side liquidity near the price, in USD: loss = size / (depth + size). */
  depth: number
  mintInfo: Record<string, unknown>
  program?: string
  info?: Record<string, unknown>
  poolCreatedAt?: string
}

/** A fake chain, CoinGecko and Jupiter for one token priced at $1 with 6 decimals. */
const world = (w: World): typeof fetch => (async (input: string | URL, init?: RequestInit) => {
  const url = new URL(String(input))
  const json = (body: unknown) => new Response(JSON.stringify(body))
  if (url.hostname === 'api.mainnet-beta.solana.com') {
    return json({ result: { value: { owner: w.program ?? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null, ...w.mintInfo } } } } } })
  }
  if (url.hostname === 'lite-api.jup.ag' && url.pathname.endsWith('/quote')) {
    const sizeUsd = Number(url.searchParams.get('amount')) / 1e6
    const out = sizeUsd * (1 - sizeUsd / (w.depth + sizeUsd))
    return json({ inAmount: url.searchParams.get('amount'), outAmount: String(Math.round(out * 1e6)), priceImpactPct: '0.01', routePlan: [{ swapInfo: { label: 'Raydium' } }] })
  }
  if (url.hostname === 'lite-api.jup.ag' && url.pathname.endsWith('/swap')) {
    const body = JSON.parse(String(init?.body))
    return json({ swapTransaction: `UNSIGNED-FOR-${body.userPublicKey}`, lastValidBlockHeight: 123 })
  }
  if (url.pathname.endsWith(`/tokens/${MINT}/info`)) {
    return json({ data: { attributes: { address: MINT, holders: { count: 5000, distribution_percentage: { top_10: '30' } }, mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'no', gt_score: 80, developer_holding_percentage: '0', gt_verified: false, ...w.info } } })
  }
  if (url.pathname.endsWith(`/tokens/${MINT}/pools`)) {
    return json({ data: [{ attributes: { address: 'Pool1', name: 'T / SOL', reserve_in_usd: String(w.depth * 20), volume_usd: { h24: '100000' }, base_token_price_usd: '1', pool_created_at: w.poolCreatedAt ?? '2025-01-01T00:00:00Z' }, relationships: { dex: { data: { id: 'raydium' } }, base_token: { data: { id: `solana_${MINT}` } }, quote_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } } } }] })
  }
  if (url.pathname.endsWith(`/tokens/${MINT}`)) {
    return json({ data: { attributes: { address: MINT, symbol: 'TKN', name: 'Token', decimals: 6, price_usd: '1', total_reserve_in_usd: String(w.depth * 20), volume_usd: { h24: '100000' }, fdv_usd: null, image_url: null } } })
  }
  if (url.pathname.includes('/ohlcv/hour')) return json({ data: { attributes: { ohlcv_list: [] } } })
  return new Response('not found', { status: 404 })
}) as typeof fetch

const deps = (fetchImpl: typeof fetch) => ({
  coingecko: new CoinGeckoOnchain({ fetchImpl, minGapMs: 0 }),
  jupiter: new JupiterQuotes({ fetchImpl, minGapMs: 0 }),
  fetchImpl,
  now: () => NOW
})

test('GO: a clean token whose door is wider than the trade, with the unsigned swap for the wallet', async () => {
  const fetchImpl = world({ depth: 1_000_000, mintInfo: {} })
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 5_000, wallet: 'Wa11et1111111111111111111111111111111111111' }, deps(fetchImpl))
  assert.equal(answer.verdict, 'GO')
  assert.equal(answer.approvedUsd, 5_000)
  assert.equal(answer.swap?.unsignedTransaction, 'UNSIGNED-FOR-Wa11et1111111111111111111111111111111111111')
  assert.ok(answer.checks.every((check) => check.status !== 'fail'))
})

test('CAP: the size loses more than the limit getting out, so the approved size is the door', async () => {
  // Depth $100k: loss = size / (100k + size). At 3%, size = 3,092. A $20k trade loses 16.7%.
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 20_000 }, deps(world({ depth: 100_000, mintInfo: {} })))
  assert.equal(answer.verdict, 'CAP')
  assert.ok(answer.approvedUsd <= 3_092 && answer.approvedUsd >= 2_800, `approved ${answer.approvedUsd}`)
  assert.equal(answer.swap?.sizeUsd, answer.approvedUsd)
  assert.equal(answer.swap?.unsignedTransaction, null)
})

test('NO: a freeze authority on an unverified token, read from the chain', async () => {
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 1_000 }, deps(world({ depth: 1_000_000, mintInfo: { freezeAuthority: 'Freezer11111111111111111111111111111111111' } })))
  assert.equal(answer.verdict, 'NO')
  assert.equal(answer.approvedUsd, 0)
  assert.equal(answer.swap, null)
  assert.match(answer.summary, /can freeze any holder's tokens/)
})

test('NO: Token-2022 permanent delegate and a 20% transfer fee on an unknown token', async () => {
  const fetchImpl = world({
    depth: 1_000_000,
    program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    mintInfo: { extensions: [{ extension: 'permanentDelegate', state: { delegate: 'De1egate111111111111111111111111111111111111' } }, { extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 2000 } } }] }
  })
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 1_000 }, deps(fetchImpl))
  assert.equal(answer.verdict, 'NO')
  const failed = answer.checks.filter((check) => check.status === 'fail').map((check) => check.id).sort()
  assert.deepEqual(failed, ['permanent-delegate', 'transfer-fee'])
})

test('a verified, widely held issuer keeps its controls as warnings, not refusals', async () => {
  const fetchImpl = world({
    depth: 1_000_000,
    program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    mintInfo: { freezeAuthority: 'Issuer1111111111111111111111111111111111111', extensions: [{ extension: 'permanentDelegate', state: { delegate: 'Issuer1111111111111111111111111111111111111' } }] },
    info: { gt_verified: true, holders: { count: 60_000, distribution_percentage: { top_10: '85' } } }
  })
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 1_000 }, deps(fetchImpl))
  assert.equal(answer.verdict, 'GO')
  for (const id of ['freeze-authority', 'permanent-delegate', 'holder-concentration']) {
    assert.equal(answer.checks.find((check) => check.id === id)?.status, 'warn', id)
  }
})

test('a pool younger than two hours is a refusal', async () => {
  const answer = await cosign({ mint: MINT, side: 'buy', sizeUsd: 500 }, deps(world({ depth: 1_000_000, mintInfo: {}, poolCreatedAt: '2026-12-09T11:30:00Z' })))
  assert.equal(answer.verdict, 'NO')
  assert.equal(answer.checks.find((check) => check.id === 'pool-age')?.status, 'fail')
})

test('readMint reports the Token-2022 traps by name', async () => {
  const fetchImpl = world({ depth: 1, program: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', mintInfo: { extensions: [{ extension: 'transferHook', state: { programId: 'Hook111111111111111111111111111111111111111' } }, { extension: 'nonTransferable' }, { extension: 'defaultAccountState', state: { accountState: 'frozen' } }] } })
  const facts = await readMint(MINT, { fetchImpl })
  assert.equal(facts.program, 'token-2022')
  assert.equal(facts.transferHookProgram, 'Hook111111111111111111111111111111111111111')
  assert.equal(facts.nonTransferable, true)
  assert.equal(facts.defaultFrozen, true)
  assert.deepEqual(facts.extensions, ['transferHook', 'nonTransferable', 'defaultAccountState'])
})
