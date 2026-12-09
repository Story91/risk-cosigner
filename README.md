# Risk co-signer

**A second signature for AI trading agents on Solana.** Before an agent buys or sells a token, it asks the
co-signer. The co-signer reads the token's mint straight from the chain, its holders and flags from CoinGecko, and
what the size would lose getting out through Jupiter. It answers **GO**, **CAP** (yes, but only up to a size) or
**NO**, with every check and the number behind it. A GO or CAP can carry the unsigned Jupiter swap for the
approved size, ready for the agent's human to sign.

Agents are getting wallets. They fall for the same traps people do: a freeze authority, a Token-2022 permanent
delegate that can take tokens back, a 20% transfer tax, a pool that went live an hour ago, or a position that fits
through the door on the way in and not on the way out. The co-signer is the guardrail an agent calls first.

Built for **Long Tail: a Coingecko API Hackathon on Solana** (AI Agents track). It builds on the exit-door engine
from [Story91/exit-door](https://github.com/Story91/exit-door) (vendored in `src/vendor/exit-door`).

## What it answers

Measured on 2026-12-09:

```
CAP  POPCAT (POPCAT)  buy $50,000  ->  approved $37,350
  CAP at $37,350 instead of $50,000: a larger buy loses more than 3% getting out. 1 warning to read.
  [ok  ] freeze-authority: No one can freeze holders: the freeze authority is closed.
  [ok  ] mint-authority: Supply is fixed: the mint authority is closed.
  [ok  ] holder-concentration: The 10 largest holders own 41% of supply, across 137,151 holders.
  [ok  ] pool-age: Its deepest pools are at least 1092 days old.
  [WARN] exit: Selling $50,000 now returns $48,057, a 3.89% loss via Raydium, BisonFi, Deriverse. The 3% door is $37,353, 1.4% of its $2,589,953 TVL.
  [ok  ] door-trend: Depth on its deepest pool is up 94% on a week ago.
  Swap ready: buy $37,350 via BisonFi, Raydium, Deriverse, impact 3.27%
```

```
GO  PYUSD (PayPal USD)  buy $5,000  ->  approved $5,000
  GO for $5,000. 5 warnings to read.
  [WARN] freeze-authority: 2apB…qYJjk can freeze holders: an issuer control on a verified token with 59,304 holders.
  [WARN] mint-authority: DRXA…FwApX can still mint more and dilute holders.
  [WARN] permanent-delegate: 2apB…qYJjk is a permanent delegate: it can move or burn anyone's tokens (an issuer control on a verified, widely held token).
  [WARN] holder-concentration: The 10 largest holders own 85% of supply, across 59,304 holders.
  [ok  ] exit: Selling $5,000 now returns $4,989, a 0.22% loss via Whirlpool. The 3% door is at least $7,500, wider than this trade needs.
```

The same freeze authority and permanent delegate on an unverified, thinly held token turn the answer into **NO**.

## The checks

| Check | Source | Fails (NO) when | Warns when |
|---|---|---|---|
| Freeze authority | Solana RPC, mint account | set, on a token that is not verified and widely held | set, on a verified token with 10,000+ holders |
| Mint authority | Solana RPC | | still open |
| Permanent delegate (Token-2022) | Solana RPC, mint extensions | set, unless a verified, widely held issuer | set on such an issuer |
| Transfer fee (Token-2022) | Solana RPC | 10% or more | any fee |
| Transfer hook, pausable (Token-2022) | Solana RPC | | present |
| Non-transferable, default-frozen (Token-2022) | Solana RPC | present | |
| Honeypot | CoinGecko token info | flagged | |
| Holder concentration | CoinGecko token info | top 10 hold over 80%, unless a verified, widely held issuer | top 10 hold over 50% |
| Developer holding | CoinGecko token info | | over 10% |
| Trust score | CoinGecko GT score | | under 40 |
| Pool age | CoinGecko pools | oldest deep pool under 2 hours | under 24 hours |
| Exit | Jupiter quotes | no route | the size loses more than `maxExitLoss` (default 3%) getting out |
| Door trend | CoinGecko hourly candles | | depth on the deepest pool down over 50% in a week |

**Verdict:** any failed check means NO. If the size loses more than `maxExitLoss` getting out, the answer is CAP at
the largest size that does not (found with a Jupiter quote ladder), or NO when that is under $50. Otherwise GO.
Warnings never block; they are listed for the agent to pass on.

## Run it

Needs Node.js 22.18 or later. No install step and no dependencies.

```bash
git clone https://github.com/Story91/risk-cosigner.git
cd risk-cosigner
cp .env.example .env   # optional: a CoinGecko API key and your own Solana RPC
npm test
npm run cosign -- 7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr --side buy --size 50000
npm run cosign -- JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN --side buy --size 2000 --wallet <your public key>
```

With `--wallet` a GO or CAP includes `swap.unsignedTransaction`: a base64 versioned transaction from Jupiter for
the approved size. Nothing in this repository holds a key or signs.

### As an MCP server for your agent

```bash
claude mcp add risk-cosigner -- node /absolute/path/to/risk-cosigner/src/mcp.ts
```

Cursor, Codex and other MCP clients take the same command: `node src/mcp.ts` over stdio. The server exposes one
tool, `cosign_swap` (`mint`, `side`, `sizeUsd`, optional `maxExitLoss` and `wallet`). Its description tells the
agent to call it before any Solana swap and never to trade more than `approvedUsd`. The answer is both text and
`structuredContent`.

Then ask your agent something like: *"Buy $50,000 of POPCAT with my wallet."* A well-behaved agent calls
`cosign_swap` first and comes back with a CAP and a smaller swap to sign.

## How CoinGecko API is used

| Endpoint (onchain) | Used for |
|---|---|
| `/networks/solana/tokens/{address}` | Price, decimals and symbol to size every quote |
| `/networks/solana/tokens/{address}/info` | Holder count and top-10 share, CoinGecko's honeypot flag, GT score, developer holding, verified status |
| `/networks/solana/tokens/{address}/pools` | Pool ages, TVL behind the door, the deepest pool |
| `/networks/solana/pools/{pool}/ohlcv/hour` | 10 days of hourly candles for the door trend (Amihud depth) |

Without a key the client uses the public GeckoTerminal API (CoinGecko's onchain data); with `COINGECKO_API_KEY`
it uses the CoinGecko Pro API with the same paths.

## How Solana is used

- **The mint, from the chain:** `getAccountInfo` with `jsonParsed` on the mint. Authorities and every Token-2022
  extension come from the account itself, not from an index that can lag.
- **Jupiter routing:** every exit loss and every cap is a real Solana route quoted for the current pool state.
- **The transaction:** for a GO or CAP with a wallet, Jupiter builds the versioned swap transaction for exactly the
  approved size, for the agent's human to sign.

## Built during the hackathon

Everything here was written from 2026-12-01 for the hackathon: the onchain mint reader with Token-2022
extensions, the policy and its verdicts, the capped swap builder, the dependency-free MCP server, the CLI and the
tests. The vendored exit-door engine is the same hackathon's work, published at
[Story91/exit-door](https://github.com/Story91/exit-door). The co-signer adds the CoinGecko token info call to it.

## Data attribution

Token, holder and pool data: [CoinGecko](https://www.coingecko.com/en/api) (onchain data via the CoinGecko API and
GeckoTerminal). Quotes and swaps: [Jupiter](https://jup.ag). Mint accounts: Solana RPC.

## License

MIT
