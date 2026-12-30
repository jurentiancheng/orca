#!/usr/bin/env node
// Background shell helper holding open a file named like a prompt file (not below any agent).
import fs from 'node:fs'

const target = process.argv[2]
if (target && fs.existsSync(target)) {
  try {
    fs.readFileSync(target, 'utf8')
  } catch {}
}
const timer = setInterval(() => {}, 10_000)
const stop = () => {
  clearInterval(timer)
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.on('SIGHUP', stop)
