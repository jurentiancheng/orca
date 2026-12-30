#!/usr/bin/env node
// Minimal stdio MCP server for false-alarm verification.
import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  if (msg.id === undefined || msg.id === null) return
  let result = {}
  if (msg.method === 'initialize') {
    result = {
      protocolVersion: msg.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'local-check-mcp', version: '1.0.0' }
    }
  } else if (msg.method === 'tools/list') {
    result = { tools: [] }
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
})
// Keep process alive until stdin closes or parent terminates.
rl.on('close', () => process.exit(0))
