import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'

/** Runs the stdio server, sends the messages, and returns the replies by id. No network: no tool call succeeds. */
const talk = (messages: unknown[]): Promise<Map<number, any>> => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['src/mcp.ts'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const replies = new Map<number, any>()
  let buffer = ''
  const want = messages.filter((m: any) => m.id !== undefined).length
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const message = JSON.parse(line)
      replies.set(message.id, message)
      if (replies.size === want) { child.kill(); resolve(replies) }
    }
  })
  child.on('error', reject)
  setTimeout(() => { child.kill(); reject(new Error('timed out')) }, 10_000)
  for (const message of messages) child.stdin.write(JSON.stringify(message) + '\n')
})

test('the MCP server initializes, lists cosign_swap and rejects bad input as a tool error', async () => {
  const replies = await talk([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cosign_swap', arguments: { mint: '0xnot-solana', side: 'buy', sizeUsd: 100 } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'other_tool', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'nope' }
  ])
  assert.equal(replies.get(1).result.serverInfo.name, 'risk-cosigner')
  assert.deepEqual(replies.get(1).result.capabilities, { tools: {} })
  const tool = replies.get(2).result.tools[0]
  assert.equal(tool.name, 'cosign_swap')
  assert.deepEqual(tool.inputSchema.required, ['mint', 'side', 'sizeUsd'])
  assert.equal(replies.get(3).result.isError, true)
  assert.match(replies.get(3).result.content[0].text, /mint must be a Solana address/)
  assert.equal(replies.get(4).error.code, -32602)
  assert.equal(replies.get(5).error.code, -32601)
})
