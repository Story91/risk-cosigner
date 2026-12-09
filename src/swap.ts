/**
 * The swap the co-signer approves, as an unsigned Solana transaction: Jupiter quotes the approved size and builds
 * the transaction for the caller's wallet. Nothing here holds a key or signs; the agent or its human signs and
 * sends it, or does not.
 */

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const QUOTE_URL = 'https://lite-api.jup.ag/swap/v1/quote'
const SWAP_URL = 'https://lite-api.jup.ag/swap/v1/swap'

export interface PreparedSwap {
  side: 'buy' | 'sell'
  inputMint: string
  outputMint: string
  /** Raw amount of the input token, as Jupiter expects it. */
  inAmount: string
  /** Raw amount of the output token Jupiter quotes. */
  outAmount: string
  /** Size in USD at the market price. */
  sizeUsd: number
  slippageBps: number
  priceImpactPct: number
  venues: string[]
  /** Base64 versioned transaction, unsigned. Present only when a wallet was given. */
  unsignedTransaction: string | null
  lastValidBlockHeight: number | null
}

export async function prepareSwap(args: {
  side: 'buy' | 'sell'
  mint: string
  decimals: number
  priceUsd: number
  sizeUsd: number
  wallet?: string | undefined
  slippageBps?: number
  fetchImpl?: typeof fetch
}): Promise<PreparedSwap | null> {
  const fetchImpl = (args.fetchImpl ?? fetch).bind(globalThis)
  const slippageBps = args.slippageBps ?? 100
  const buy = args.side === 'buy'
  const inputMint = buy ? USDC_MINT : args.mint
  const outputMint = buy ? args.mint : USDC_MINT
  const amount = buy ? BigInt(Math.round(args.sizeUsd * 1e6)) : BigInt(Math.round((args.sizeUsd / args.priceUsd) * 10 ** args.decimals))
  const query = new URLSearchParams({ inputMint, outputMint, amount: amount.toString(), slippageBps: String(slippageBps), restrictIntermediateTokens: 'true' })
  const quoteResponse = await fetchImpl(`${QUOTE_URL}?${query}`)
  if (quoteResponse.status === 400) return null
  if (!quoteResponse.ok) throw new Error(`Jupiter quote answered ${quoteResponse.status}`)
  const quote = await quoteResponse.json() as { inAmount: string; outAmount: string; priceImpactPct: string; routePlan?: Array<{ swapInfo?: { label?: string } }> }
  let unsignedTransaction: string | null = null
  let lastValidBlockHeight: number | null = null
  if (args.wallet) {
    const swap = await fetchImpl(SWAP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: args.wallet, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true })
    })
    if (!swap.ok) throw new Error(`Jupiter swap build answered ${swap.status}`)
    const built = await swap.json() as { swapTransaction?: string; lastValidBlockHeight?: number }
    unsignedTransaction = built.swapTransaction ?? null
    lastValidBlockHeight = built.lastValidBlockHeight ?? null
  }
  return {
    side: args.side,
    inputMint,
    outputMint,
    inAmount: quote.inAmount,
    outAmount: quote.outAmount,
    sizeUsd: args.sizeUsd,
    slippageBps,
    priceImpactPct: Number(quote.priceImpactPct) * 100,
    venues: [...new Set((quote.routePlan ?? []).map((step) => step.swapInfo?.label ?? 'unknown'))],
    unsignedTransaction,
    lastValidBlockHeight
  }
}
