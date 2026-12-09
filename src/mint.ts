/**
 * What the token's mint account says onchain, read straight from a Solana RPC rather than from any index:
 * who can mint more, who can freeze holders, and the Token-2022 extensions that let an issuer take tokens
 * back, tax transfers, run code on every transfer or block transfers altogether.
 */

export const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

export interface MintFacts {
  program: 'spl-token' | 'token-2022' | 'other'
  decimals: number
  supply: string
  /** Address that can mint more, or null when minting is closed for good. */
  mintAuthority: string | null
  /** Address that can freeze any holder's account, or null. */
  freezeAuthority: string | null
  /** Token-2022: an address that can transfer or burn anyone's tokens. */
  permanentDelegate: string | null
  /** Token-2022: transfer fee in basis points, or null. */
  transferFeeBps: number | null
  /** Token-2022: a program that runs on every transfer, or null. */
  transferHookProgram: string | null
  /** Token-2022: tokens cannot be transferred at all. */
  nonTransferable: boolean
  /** Token-2022: new token accounts start frozen. */
  defaultFrozen: boolean
  /** Token-2022: the issuer can pause all transfers. */
  pausable: boolean
  /** Every extension the mint carries, by name. */
  extensions: string[]
}

interface ParsedExtension { extension: string; state?: Record<string, any> }

export async function readMint(mint: string, options: { rpcUrl?: string; fetchImpl?: typeof fetch } = {}): Promise<MintFacts> {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(options.rpcUrl ?? PUBLIC_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [mint, { encoding: 'jsonParsed' }] })
  })
  if (!response.ok) throw new Error(`Solana RPC answered ${response.status}`)
  const body = await response.json() as { error?: { message?: string }; result?: { value: null | { owner: string; data: { parsed?: { type?: string; info?: Record<string, any> } } } } }
  if (body.error) throw new Error(`Solana RPC: ${body.error.message ?? 'error'}`)
  const account = body.result?.value
  if (!account) throw new Error('No account at that address')
  const info = account.data.parsed?.info
  if (account.data.parsed?.type !== 'mint' || !info) throw new Error('That address is not a token mint')
  const extensions = (info.extensions ?? []) as ParsedExtension[]
  const find = (name: string): ParsedExtension | undefined => extensions.find((entry) => entry.extension === name)
  const fee = find('transferFeeConfig')?.state
  const feeBps = fee ? Number(fee.newerTransferFee?.transferFeeBasisPoints ?? fee.olderTransferFee?.transferFeeBasisPoints ?? 0) : null
  return {
    program: account.owner === TOKEN_PROGRAM ? 'spl-token' : account.owner === TOKEN_2022_PROGRAM ? 'token-2022' : 'other',
    decimals: Number(info.decimals),
    supply: String(info.supply),
    mintAuthority: info.mintAuthority ?? null,
    freezeAuthority: info.freezeAuthority ?? null,
    permanentDelegate: find('permanentDelegate')?.state?.delegate ?? null,
    transferFeeBps: feeBps,
    transferHookProgram: find('transferHook')?.state?.programId ?? null,
    nonTransferable: Boolean(find('nonTransferable')),
    defaultFrozen: find('defaultAccountState')?.state?.accountState === 'frozen',
    pausable: Boolean(find('pausableConfig')),
    extensions: extensions.map((entry) => entry.extension)
  }
}
