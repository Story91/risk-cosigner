#!/usr/bin/env node
/**
 * risk-cosigner CLI: the same check an agent gets over MCP.
 *   npm run cosign -- <mint> --side buy --size 5000 [--max-loss 0.03] [--wallet <pubkey>] [--json]
 */
import { CoinGeckoOnchain } from './vendor/exit-door/coingecko.ts'
import { JupiterQuotes } from './vendor/exit-door/jupiter.ts'
import { cosign } from './cosign.ts'

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined }
const mint = args.find((arg, i) => !arg.startsWith('--') && !args[i - 1]?.startsWith('--'))
const side = flag('side') === 'sell' ? 'sell' : 'buy'
const size = Number(flag('size') ?? '1000')
if (!mint) {
  console.log('Usage: npm run cosign -- <mint> --side buy|sell --size 5000 [--max-loss 0.03] [--wallet <pubkey>] [--json]')
  process.exit(1)
}
const answer = await cosign(
  { mint, side, sizeUsd: size, ...(flag('max-loss') ? { maxExitLoss: Number(flag('max-loss')) } : {}), ...(flag('wallet') ? { wallet: flag('wallet')! } : {}) },
  { coingecko: new CoinGeckoOnchain({ apiKey: process.env.COINGECKO_API_KEY || undefined, plan: process.env.COINGECKO_PLAN === 'demo' ? 'demo' : 'pro' }), jupiter: new JupiterQuotes(), ...(process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : {}) }
)
if (args.includes('--json')) console.log(JSON.stringify(answer, null, 2))
else {
  const mark = { pass: 'ok  ', warn: 'WARN', fail: 'FAIL', skip: 'skip' } as const
  console.log(`\n${answer.verdict}  ${answer.token.symbol} (${answer.token.name})  ${side} ${'$' + size.toLocaleString('en-US')}  ->  approved $${answer.approvedUsd.toLocaleString('en-US')}`)
  console.log(`  ${answer.summary}`)
  for (const check of answer.checks) console.log(`  [${mark[check.status]}] ${check.id}: ${check.detail}`)
  if (answer.swap) console.log(`  Swap ready: ${answer.swap.side} $${answer.swap.sizeUsd.toLocaleString('en-US')} via ${answer.swap.venues.join(', ')}, impact ${answer.swap.priceImpactPct.toFixed(2)}%${answer.swap.unsignedTransaction ? `, unsigned transaction ${answer.swap.unsignedTransaction.length} base64 chars` : ' (pass --wallet for the unsigned transaction)'}`)
  console.log(`  Sources: ${answer.sources.join('; ')}`)
}
