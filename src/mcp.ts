#!/usr/bin/env node
/**
 * Risk co-signer as an MCP server over stdio (newline-delimited JSON-RPC 2.0), with no dependencies.
 * Add it to Claude Code:  claude mcp add risk-cosigner -- node /path/to/risk-cosigner/src/mcp.ts
 * Logs go to stderr; stdout carries protocol messages only.
 */
import { createInterface } from 'node:readline'
import { CoinGeckoOnchain } from './vendor/exit-door/coingecko.ts'
import { JupiterQuotes } from './vendor/exit-door/jupiter.ts'
import { cosign, type CosignRequest } from './cosign.ts'

const SERVER = { name: 'risk-cosigner', version: '0.1.0' }
const PROTOCOL = '2025-06-18'
const BASE58 = '^[1-9A-HJ-NP-Za-km-z]{32,44}$'

const cg = new CoinGeckoOnchain({ apiKey: process.env.COINGECKO_API_KEY || undefined, plan: process.env.COINGECKO_PLAN === 'demo' ? 'demo' : 'pro' })
const jup = new JupiterQuotes()
const deps = { coingecko: cg, jupiter: jup, ...(process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : {}) }

const TOOLS = [
  {
    name: 'cosign_swap',
    title: 'Co-sign a Solana swap',
    description: 'Call this before buying or selling a Solana token. Checks the mint onchain (freeze and mint authority, Token-2022 permanent delegate, transfer fee, transfer hook, non-transferable, default-frozen), holder concentration and honeypot flags from CoinGecko, pool age, and how much the size would lose getting out through Jupiter. Answers GO, CAP (yes, but only up to approvedUsd) or NO, with every check and its number. Pass wallet to receive the unsigned Jupiter swap for the approved size; it is never signed here. Follow the verdict: never trade more than approvedUsd.',
    inputSchema: {
      type: 'object',
      properties: {
        mint: { type: 'string', pattern: BASE58, description: 'Mint address of the token to buy or sell.' },
        side: { type: 'string', enum: ['buy', 'sell'], description: 'buy: USDC into the token. sell: the token into USDC.' },
        sizeUsd: { type: 'number', exclusiveMinimum: 0, maximum: 100000000, description: 'Trade size in US dollars.' },
        maxExitLoss: { type: 'number', exclusiveMinimum: 0, maximum: 0.5, description: 'Most the trader accepts to lose getting out, as a fraction. Default 0.03.' },
        wallet: { type: 'string', pattern: BASE58, description: 'Optional public key to build the unsigned swap transaction for.' }
      },
      required: ['mint', 'side', 'sizeUsd'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }
] as const

const send = (message: unknown): void => { process.stdout.write(JSON.stringify(message) + '\n') }
const reply = (id: unknown, result: unknown): void => send({ jsonrpc: '2.0', id, result })
const fail = (id: unknown, code: number, message: string): void => send({ jsonrpc: '2.0', id, error: { code, message } })

const parseCosign = (args: Record<string, unknown>): CosignRequest => {
  const re = new RegExp(BASE58)
  if (typeof args.mint !== 'string' || !re.test(args.mint)) throw new Error('mint must be a Solana address')
  if (args.side !== 'buy' && args.side !== 'sell') throw new Error('side must be buy or sell')
  const sizeUsd = Number(args.sizeUsd)
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0 || sizeUsd > 1e8) throw new Error('sizeUsd must be a positive number of dollars')
  const request: CosignRequest = { mint: args.mint, side: args.side, sizeUsd }
  if (args.maxExitLoss !== undefined) {
    const loss = Number(args.maxExitLoss)
    if (!Number.isFinite(loss) || loss <= 0 || loss > 0.5) throw new Error('maxExitLoss must be between 0 and 0.5')
    request.maxExitLoss = loss
  }
  if (args.wallet !== undefined) {
    if (typeof args.wallet !== 'string' || !re.test(args.wallet)) throw new Error('wallet must be a Solana address')
    request.wallet = args.wallet
  }
  return request
}

const handle = async (message: { id?: unknown; method?: string; params?: any }): Promise<void> => {
  const { id, method, params } = message
  if (id === undefined) return // notifications (initialized, cancelled) need no answer
  switch (method) {
    case 'initialize':
      return reply(id, { protocolVersion: params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER, instructions: 'Ask cosign_swap before any Solana swap and never trade more than its approvedUsd.' })
    case 'ping':
      return reply(id, {})
    case 'tools/list':
      return reply(id, { tools: TOOLS })
    case 'tools/call': {
      if (params?.name !== 'cosign_swap') return fail(id, -32602, `Unknown tool ${String(params?.name)}`)
      try {
        const answer = await cosign(parseCosign(params.arguments ?? {}), deps)
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(answer, null, 2) }], structuredContent: answer, isError: false })
      } catch (error) {
        return reply(id, { content: [{ type: 'text', text: `Could not co-sign: ${error instanceof Error ? error.message : 'unknown error'}` }], isError: true })
      }
    }
    default:
      return fail(id, -32601, `Method not found: ${String(method)}`)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (line) => {
  if (!line.trim()) return
  let message: unknown
  try { message = JSON.parse(line) } catch { return fail(null, -32700, 'Parse error') }
  void handle(message as { id?: unknown; method?: string; params?: unknown }).catch((error) => process.stderr.write(`risk-cosigner: ${String(error)}\n`))
})
process.stderr.write('risk-cosigner MCP server ready on stdio\n')
