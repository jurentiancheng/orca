#!/usr/bin/env node
// Cross-platform whole-app verification suite for terminal prompt-editor account switch holds.
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)

const WORKTREE = path.resolve(process.env.CHECK_WORKTREE || process.cwd())
const WORK_DIR = path.resolve(process.env.CHECK_WORK_DIR)
const HARNESS_DIR = path.resolve(process.env.CHECK_HARNESS_DIR)
const OUT_DIR = path.resolve(process.env.CHECK_OUT_DIR)
const NPM_TOOLS_DIR = path.resolve(process.env.CHECK_NPM_TOOLS_DIR)
const HEAD_OUT_DIR = path.resolve(process.env.CHECK_HEAD_OUT_DIR)
const BASE_OUT_DIR = path.resolve(process.env.CHECK_BASE_OUT_DIR)
const TERM_HOST_BIN = path.resolve(process.env.CHECK_TERM_HOST_BIN)
const TERM_HOST_SHA = String(process.env.CHECK_TERM_HOST_SHA || '').trim().toLowerCase()
const HEAD_SHA = String(process.env.CHECK_HEAD_SHA || '')
const BASE_SHA = String(process.env.CHECK_BASE_SHA || '')
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'

const { chromium } = require(path.join(WORKTREE, 'node_modules', 'playwright-core'))
const ELECTRON_BIN = IS_WIN
  ? path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
  : IS_MAC
    ? path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
    : path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron')

fs.mkdirSync(OUT_DIR, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${msg}`)

function sha256File(filePath) {
  const h = crypto.createHash('sha256')
  h.update(fs.readFileSync(filePath))
  return h.digest('hex')
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

function findRealBinaries() {
  const claudePkg = path.join(NPM_TOOLS_DIR, 'node_modules', '@anthropic-ai', 'claude-code')
  let realClaude = null
  for (const rel of [
    path.join('bin', 'claude.exe'),
    path.join('bin', 'claude'),
    'cli.js'
  ]) {
    const cand = path.join(claudePkg, rel)
    if (fs.existsSync(cand)) {
      realClaude = fs.realpathSync(cand)
      break
    }
  }
  const codexPkg = path.join(NPM_TOOLS_DIR, 'node_modules', '@openai')
  let realCodex = null
  if (fs.existsSync(codexPkg)) {
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name)
        if (ent.isDirectory()) walk(full)
        else if (ent.isFile() && (ent.name === 'codex' || ent.name === 'codex.exe')) {
          if (full.includes('vendor')) realCodex = fs.realpathSync(full)
        }
      }
    }
    walk(codexPkg)
  }
  if (!realCodex) {
    const fallback = path.join(NPM_TOOLS_DIR, 'node_modules', '.bin', IS_WIN ? 'codex.cmd' : 'codex')
    if (fs.existsSync(fallback)) realCodex = fs.realpathSync(fallback)
  }
  let vimBin = null
  if (IS_WIN) {
    for (const cand of [
      'C:\\Program Files\\Git\\usr\\bin\\vim.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\vim.exe'
    ]) {
      if (fs.existsSync(cand)) {
        vimBin = cand
        break
      }
    }
  } else {
    for (const name of ['vim', 'nvim']) {
      const res = spawnSync('which', [name], { encoding: 'utf8' })
      if (res.status === 0 && res.stdout.trim()) {
        vimBin = res.stdout.trim()
        break
      }
    }
  }
  return { realClaude, realCodex, vimBin }
}

const BINS = findRealBinaries()
log(`Resolved binaries: ${JSON.stringify(BINS)}`)
if (!BINS.realClaude || !BINS.realCodex || !BINS.vimBin) {
  throw new Error(`Missing required binary: ${JSON.stringify(BINS)}`)
}

function getProcessTable() {
  if (IS_WIN) {
    const ps =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 20_000
    })
    if (res.status !== 0) return []
    try {
      const parsed = JSON.parse(res.stdout || '[]')
      const arr = Array.isArray(parsed) ? parsed : [parsed]
      return arr
        .filter((r) => r && typeof r.ProcessId === 'number')
        .map((r) => ({
          pid: r.ProcessId,
          ppid: r.ParentProcessId || 0,
          name: String(r.Name || ''),
          execPath: r.ExecutablePath ? String(r.ExecutablePath) : null,
          cmd: String(r.CommandLine || r.Name || '')
        }))
    } catch {
      return []
    }
  }
  const args = IS_MAC ? ['-axo', 'pid=,ppid=,stat=,comm=,args='] : ['-eo', 'pid=,ppid=,stat=,comm=,args=']
  const res = spawnSync('ps', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 15_000 })
  if (res.status !== 0) return []
  const rows = []
  for (const line of (res.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!m) continue
    if (m[3].includes('Z')) continue
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      stat: m[3],
      name: m[4],
      execPath: null,
      cmd: m[5]
    })
  }
  return rows
}

function descendantsOf(rows, rootPid) {
  const byParent = new Map()
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, [])
    byParent.get(r.ppid).push(r)
  }
  const out = []
  const q = [rootPid]
  const seen = new Set([rootPid])
  while (q.length > 0) {
    const cur = q.shift()
    for (const child of byParent.get(cur) || []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      out.push(child)
      q.push(child.pid)
    }
  }
  return out
}

function isPidAlive(rows, pid) {
  return rows.some((r) => r.pid === pid)
}

function resolveExecPath(pid, fallback) {
  if (fallback && fs.existsSync(fallback)) return fallback
  if (IS_LINUX) {
    try {
      return fs.readlinkSync(`/proc/${pid}/exe`)
    } catch {
      return fallback
    }
  }
  if (IS_MAC) {
    const res = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], { encoding: 'utf8', timeout: 8000 })
    if (res.status === 0) {
      for (const line of (res.stdout || '').split('\n')) {
        if (line.startsWith('n') && line.includes('orca-terminal-host')) {
          return line.slice(1).trim()
        }
      }
    }
  }
  return fallback
}

function makeFakeCodexJwt(email, sub, provId) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const payload = {
    email,
    email_verified: true,
    sub,
    iat: now - 60,
    exp: now + 30 * 86400,
    'https://api.openai.com/auth': {
      chatgpt_account_id: provId,
      chatgpt_plan_type: 'plus',
      chatgpt_user_id: sub,
      user_id: sub
    },
    'https://api.openai.com/profile': { email, email_verified: true }
  }
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(payload)}.test_sig`
}

function makeFakeAgyTokenJson(tag) {
  const t = tag.toLowerCase()
  const email = `agy-${t}@example.invalid`
  const sub = `sub_agy_${t}`
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const idToken = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({
    iss: 'https://accounts.google.com',
    sub,
    email,
    email_verified: true,
    iat: now - 60,
    exp: now + 3600
  })}.test_sig`
  return JSON.stringify(
    {
      auth_method: 'consumer',
      id_token: idToken,
      id_token_email: email,
      token: {
        access_token: `ya29.test-acct-${t}`,
        refresh_token: `1//test-refresh-${t}`,
        token_type: 'Bearer',
        expiry: new Date(Date.now() + 3600_000).toISOString()
      }
    },
    null,
    2
  )
}

function writeAgyCredentialToHostStore(homeDir, tag) {
  const json = makeFakeAgyTokenJson(tag)
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  if (IS_LINUX) {
    spawnSync('secret-tool', ['clear', 'service', 'gemini', 'username', 'antigravity-unified'], {
      stdio: 'ignore',
      timeout: 3000
    })
    const encoded = 'go-keyring-base64:' + Buffer.from(json, 'utf8').toString('base64')
    const res = spawnSync(
      'secret-tool',
      ['store', '--label=Password for antigravity on gemini', 'service', 'gemini', 'username', 'antigravity'],
      { input: encoded, encoding: 'utf8', timeout: 5000 }
    )
    if (res.status !== 0) {
      throw new Error(`secret-tool store failed: ${res.stderr}`)
    }
    return
  }
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), json, { mode: 0o600 })
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Synthetic Repo\n')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: IS_WIN ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir, env: gitEnv })
}

function swapBuildOut(targetOutDir) {
  const dest = path.join(WORKTREE, 'out')
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
  fs.cpSync(targetOutDir, dest, { recursive: true })
}

function prepareEnvironment(runName, opts = {}) {
  const runDir = path.join(WORK_DIR, 'runs', runName)
  fs.rmSync(runDir, { recursive: true, force: true })
  const homeDir = path.join(runDir, 'home')
  const userData = path.join(runDir, 'userData')
  const binDir = path.join(runDir, 'bin')
  const wsDir = path.join(runDir, 'workspaces')
  const tmpDir = path.join(runDir, 'tmp')
  const repoMain = path.join(runDir, 'repo-main')
  const repoHidden = path.join(runDir, 'repo-hidden')
  const appData = path.join(homeDir, 'AppData', 'Roaming')
  const localAppData = path.join(homeDir, 'AppData', 'Local')
  const mockPort = opts.mockPort

  for (const d of [
    homeDir,
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.gemini', 'antigravity-cli'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.local', 'share'),
    path.join(homeDir, '.local', 'state'),
    path.join(homeDir, '.cache'),
    appData,
    localAppData,
    userData,
    binDir,
    wsDir,
    tmpDir
  ]) {
    fs.mkdirSync(d, { recursive: true })
  }

  initGitRepo(repoMain)
  initGitRepo(repoHidden)

  // Shell rc files for Case 4 optional background shell viewer (only triggers when TEST_BG_VIEWER_FILE is set).
  const bgScript = path.join(HARNESS_DIR, 'bg-viewer.mjs')
  const posixRc = `export PS1="$ "\nif [ -n "\${TEST_BG_VIEWER_FILE:-}" ]; then "${process.execPath}" "${bgScript}" "$TEST_BG_VIEWER_FILE" >/dev/null 2>&1 & fi\n`
  fs.writeFileSync(path.join(homeDir, '.bashrc'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.zshrc'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.profile'), 'export PS1="$ "\n')
  fs.writeFileSync(path.join(homeDir, '.vimrc'), 'set shortmess+=I noswapfile nobackup\n')
  fs.writeFileSync(path.join(homeDir, '_vimrc'), 'set shortmess+=I noswapfile nobackup\n')
  if (IS_WIN) {
    const psLine = `if ($env:TEST_BG_VIEWER_FILE) { Start-Process -NoNewWindow -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList @('${bgScript.replace(/'/g, "''")}', $env:TEST_BG_VIEWER_FILE) }\r\n`
    for (const sub of ['Documents\\WindowsPowerShell', 'Documents\\PowerShell']) {
      const pdir = path.join(homeDir, sub)
      fs.mkdirSync(pdir, { recursive: true })
      fs.writeFileSync(path.join(pdir, 'Microsoft.PowerShell_profile.ps1'), psLine)
    }
  }

  // Stand-in agy & real claude/codex in binDir.
  fs.writeFileSync(path.join(binDir, 'package.json'), JSON.stringify({ type: 'module' }))
  const agyScriptDest = path.join(binDir, 'agy')
  const agySrc = fs.readFileSync(path.join(HARNESS_DIR, 'standin-agy.mjs'), 'utf8').replace(/^#!.*\n/, '')

  if (IS_WIN) {
    fs.writeFileSync(agyScriptDest, agySrc)
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(HARNESS_DIR, 'win-wrappers.ps1'),
        '-BinDir',
        binDir,
        '-NodeExe',
        process.execPath,
        '-StandinAgyScript',
        agyScriptDest,
        '-RealClaudeExe',
        BINS.realClaude,
        '-MockPort',
        String(mockPort),
        '-VimExe',
        BINS.vimBin
      ],
      { stdio: 'inherit' }
    )
  } else {
    fs.writeFileSync(agyScriptDest, `#!${process.execPath}\n${agySrc}`, { mode: 0o755 })
    const claudeWrapper = path.join(binDir, 'claude')
    fs.writeFileSync(
      claudeWrapper,
      `#!/usr/bin/env bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:${mockPort}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_AUTOUPDATER=1
if [ -n "\${CLAUDE_CONFIG_DIR:-}" ] && [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then
  export CLAUDE_CODE_OAUTH_TOKEN=$("${process.execPath}" -e "try{console.log(JSON.parse(require('fs').readFileSync(process.env.CLAUDE_CONFIG_DIR+'/.credentials.json','utf8')).claudeAiOauth.accessToken||'')}catch{}")
fi
exec -a claude "${BINS.realClaude}" "$@"
`,
      { mode: 0o755 }
    )
    fs.symlinkSync(BINS.realCodex, path.join(binDir, 'codex'))
  }

  // Codex config.toml & accounts
  const mcpScript = path.join(HARNESS_DIR, 'mcp-server.mjs')
  const mcpToml = opts.enableMcp
    ? `\n[mcp_servers.local_test]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(mcpScript)}]\n`
    : ''
  const codexConfigToml = `model = "gpt-5.4"
model_provider = "mock"
chatgpt_base_url = "http://127.0.0.1:${mockPort}/backend-api"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false

[features]
apps = false

[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${mockPort}/v1"
env_key = "MOCK_OPENAI_KEY"
wire_api = "responses"
supports_websockets = false
env_http_headers = { "x-test-codex-home" = "CODEX_HOME" }

[projects.${JSON.stringify(repoMain)}]
trust_level = "trusted"

[projects.${JSON.stringify(repoHidden)}]
trust_level = "trusted"
${mcpToml}`

  fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), codexConfigToml)
  const sysJwt = makeFakeCodexJwt('system@example.invalid', 'user_system', 'acct_system')
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'auth.json'),
    JSON.stringify(
      {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: { id_token: sysJwt, access_token: sysJwt, refresh_token: 'ref-sys', account_id: 'acct_system' },
        last_refresh: new Date().toISOString()
      },
      null,
      2
    ),
    { mode: 0o600 }
  )

  const nowMs = Date.now()
  const codexDefs = [
    { id: 'test-codex-a', email: 'alpha@example.invalid', provId: 'acct_a', label: 'alpha@example.invalid' },
    { id: 'test-codex-b', email: 'beta@example.invalid', provId: 'acct_b', label: 'beta@example.invalid' },
    { id: 'test-codex-c', email: 'gamma@example.invalid', provId: 'acct_c', label: 'gamma@example.invalid' }
  ]
  const codexManagedAccounts = codexDefs.map(({ id, email, provId, label }, i) => {
    const managedHomePath = path.join(userData, 'codex-accounts', id, 'home')
    fs.mkdirSync(managedHomePath, { recursive: true })
    fs.writeFileSync(path.join(managedHomePath, '.orca-managed-home'), `${id}\n`)
    const jwt = makeFakeCodexJwt(email, `user_${id}`, provId)
    fs.writeFileSync(
      path.join(managedHomePath, 'auth.json'),
      JSON.stringify(
        {
          auth_mode: 'chatgpt',
          OPENAI_API_KEY: null,
          tokens: { id_token: jwt, access_token: jwt, refresh_token: `ref-${id}`, account_id: provId },
          last_refresh: new Date().toISOString()
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
    fs.writeFileSync(path.join(managedHomePath, 'config.toml'), codexConfigToml)
    return {
      id,
      email,
      displayName: label,
      managedHomePath,
      managedHomeRuntime: 'host',
      providerAccountId: provId,
      workspaceAccountId: provId,
      workspaceLabel: 'Plus',
      chatgptUser: { id: `user_${id}` },
      createdAt: nowMs - 120_000 + i,
      updatedAt: nowMs - 120_000 + i,
      lastAuthenticatedAt: nowMs - 120_000 + i
    }
  })

  // Claude accounts
  const claudeMcpObj = opts.enableMcp
    ? { local_test: { type: 'stdio', command: process.execPath, args: [mcpScript] } }
    : {}
  const claudeBaseSettings = { skipDangerousModePermissionPrompt: true }
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
  fs.writeFileSync(
    path.join(homeDir, '.claude.json'),
    JSON.stringify(
      {
        hasCompletedOnboarding: true,
        bypassPermissionsModeAccepted: true,
        mcpServers: claudeMcpObj,
        projects: {
          [repoMain]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj },
          [repoHidden]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj }
        }
      },
      null,
      2
    )
  )

  const claudeDefs = [
    { tag: 'a', id: 'test-claude-a', email: 'claude-a@example.invalid', label: 'Claude A' },
    { tag: 'b', id: 'test-claude-b', email: 'claude-b@example.invalid', label: 'Claude B' },
    { tag: 'c', id: 'test-claude-c', email: 'claude-c@example.invalid', label: 'Claude C' }
  ]
  const claudeManagedAccounts = claudeDefs.map(({ tag, id, email, label }, i) => {
    const profileHome = path.join(userData, 'claude-profiles', id, 'home')
    fs.mkdirSync(profileHome, { recursive: true, mode: 0o700 })
    const hexTag = Buffer.from(`t-${tag}`).toString('hex').padStart(12, '0').slice(-12)
    const accountUuid = `00000000-0000-4000-8000-${hexTag}`
    const orgUuid = `00000000-0000-4000-9000-${hexTag}`
    fs.writeFileSync(
      path.join(profileHome, '.credentials.json'),
      JSON.stringify(
        {
          claudeAiOauth: {
            accessToken: `sk-ant-oat01-test-oauth-${tag}`,
            refreshToken: `sk-ant-ort01-test-refresh-${tag}`,
            expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
            scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
            subscriptionType: 'max',
            rateLimitTier: 'default_claude_max_20x'
          }
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
    fs.writeFileSync(
      path.join(profileHome, '.claude.json'),
      JSON.stringify(
        {
          oauthAccount: {
            accountUuid,
            emailAddress: email,
            organizationUuid: orgUuid,
            organizationName: `Org ${tag.toUpperCase()}`,
            organizationRole: 'admin',
            billingType: 'stripe_subscription',
            displayName: label
          },
          hasCompletedOnboarding: true,
          bypassPermissionsModeAccepted: true,
          mcpServers: claudeMcpObj,
          projects: {
            [repoMain]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj },
            [repoHidden]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj }
          }
        },
        null,
        2
      )
    )
    fs.writeFileSync(path.join(profileHome, 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
    return {
      id,
      email,
      displayName: label,
      managedAuthPath: '',
      managedAuthRuntime: 'host',
      authMethod: 'subscription-oauth',
      organizationUuid: orgUuid,
      organizationName: `Org ${tag.toUpperCase()}`,
      createdAt: nowMs - 120_000 + i,
      updatedAt: nowMs - 120_000 + i,
      lastAuthenticatedAt: nowMs - 120_000 + i
    }
  })

  // Pre-trust folders for Antigravity
  fs.writeFileSync(
    path.join(homeDir, '.gemini', 'antigravity-cli', 'trustedFolders.json'),
    JSON.stringify({ [repoMain]: 'TRUST_FOLDER', [repoHidden]: 'TRUST_FOLDER' }, null, 2)
  )

  const agyLogPath = path.join(runDir, 'agy-events.jsonl')
  const agyScenarioPath = path.join(runDir, 'agy-scenario.json')
  fs.writeFileSync(
    agyScenarioPath,
    JSON.stringify({ limitedAccounts: [], mcpScript: opts.enableMcp ? mcpScript : null }, null, 2)
  )

  const settings = {
    workspaceDir: wsDir,
    agentStatusHooksEnabled: true,
    claudeOAuthUsageEnabled: false,
    codexShareHistoryAcrossAccounts: opts.codexShareHistory !== false,
    claudeAccountSwitchRunningSessions: opts.claudePolicy || 'restart',
    antigravityAccountSwitchRunningSessions: opts.agyPolicy || 'restart',
    automaticAccountSwitching: opts.autoSwitch === true,
    automaticUpdateMode: 'off',
    automaticUpdates: false,
    checkAgentCliUpdates: false,
    nativeChatAutoContinueAfterUsageLimit: true,
    nativeChatAutoContinueAfterUsageLimitDefaultedOn: true,
    nativeChatInheritShellEnvironment: false,
    nativeChatProviders: { claude: false, codex: false, antigravity: false },
    statusBarUsageMode: 'verbose',
    usagePercentageDisplay: 'used',
    telemetry: {
      optedIn: false,
      installId: '00000000-0000-4000-8000-000000000000',
      existedBeforeTelemetryRelease: false
    },
    automaticAccountSwitchFloors: {
      codex: nowMs - 60_000,
      claude: nowMs - 60_000,
      antigravity: nowMs - 60_000
    },
    codexManagedAccounts,
    activeCodexManagedAccountId: codexManagedAccounts[0].id,
    activeCodexManagedAccountIdsByRuntime: { host: codexManagedAccounts[0].id, wsl: {} },
    claudeManagedAccounts,
    activeClaudeManagedAccountId: claudeManagedAccounts[0].id,
    activeClaudeManagedAccountIdsByRuntime: { host: claudeManagedAccounts[0].id, wsl: {} },
    providerAccountOrder: {
      codex: codexManagedAccounts.map((a) => a.id),
      claude: claudeManagedAccounts.map((a) => a.id)
    }
  }

  const orcaData = {
    settings,
    onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
    ui: {
      contextualToursAutoEligible: false,
      usagePercentageDisplayChangeNoticeDismissed: true,
      statusBarUsageMode: 'verbose',
      usagePercentageDisplay: 'used',
      statusBarUsageCompactNoticeDismissed: true
    }
  }
  fs.writeFileSync(path.join(userData, 'orca-data.json'), JSON.stringify(orcaData, null, 2))
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2))

  return {
    runDir,
    homeDir,
    userData,
    binDir,
    wsDir,
    tmpDir,
    repoMain,
    repoHidden,
    appData,
    localAppData,
    agyLogPath,
    agyScenarioPath,
    flagPath: path.join(runDir, 'limit-flag.json'),
    serverLogPath: path.join(runDir, 'server.jsonl'),
    appLogPath: path.join(runDir, 'app.log')
  }
}

async function waitForCdp(port, timeoutMs = 60_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return await r.json()
    } catch {}
    await sleep(300)
  }
  throw new Error(`CDP port ${port} did not become ready`)
}

async function launchApp(ctx, opts = {}) {
  const cdpPort = await freePort()
  const mockPort = ctx.mockPort
  fs.writeFileSync(ctx.flagPath, JSON.stringify({ claude: [], codex: [] }))
  const mockProc = spawn(
    process.execPath,
    [path.join(HARNESS_DIR, 'mock-server.mjs'), String(mockPort), ctx.flagPath, ctx.serverLogPath],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  )
  await sleep(400)

  const editorVal = opts.editor || BINS.vimBin
  const env = {
    ...process.env,
    HOME: ctx.homeDir,
    USERPROFILE: ctx.homeDir,
    APPDATA: ctx.appData,
    LOCALAPPDATA: ctx.localAppData,
    XDG_CONFIG_HOME: path.join(ctx.homeDir, '.config'),
    XDG_DATA_HOME: path.join(ctx.homeDir, '.local', 'share'),
    XDG_STATE_HOME: path.join(ctx.homeDir, '.local', 'state'),
    XDG_CACHE_HOME: path.join(ctx.homeDir, '.cache'),
    CLAUDE_CONFIG_DIR: path.join(ctx.homeDir, '.claude'),
    CODEX_HOME: path.join(ctx.homeDir, '.codex'),
    TMPDIR: ctx.tmpDir,
    TEMP: ctx.tmpDir,
    TMP: ctx.tmpDir,
    EDITOR: editorVal,
    VISUAL: editorVal,
    MOCK_OPENAI_KEY: 'test-mock-openai-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockPort}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DO_NOT_TRACK: '1',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
    ORCA_E2E_USER_DATA_DIR: ctx.userData,
    ORCA_E2E_HOME_DIR: ctx.homeDir,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    TEST_AGY_LOG: ctx.agyLogPath,
    TEST_AGY_SCENARIO: ctx.agyScenarioPath,
    PATH: `${ctx.binDir}${path.delimiter}${IS_WIN ? `${path.dirname(BINS.realCodex)}${path.delimiter}` : ''}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`
  }
  if (!IS_LINUX) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  }
  if (opts.bgViewerFile) {
    env.TEST_BG_VIEWER_FILE = opts.bgViewerFile
  } else {
    delete env.TEST_BG_VIEWER_FILE
  }
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'ZDOTDIR']) {
    delete env[k]
  }
  if (IS_LINUX) {
    env.XDG_SESSION_TYPE = 'x11'
    env.GDK_BACKEND = 'x11'
    env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'
    env.OZONE_PLATFORM = 'x11'
    delete env.WAYLAND_DISPLAY
  }

  const electronArgs = [
    WORKTREE,
    `--user-data-dir=${ctx.userData}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--no-sandbox',
    '--disable-gpu'
  ]
  if (IS_LINUX) {
    electronArgs.push('--ozone-platform=x11', '--password-store=gnome-libsecret')
  } else {
    electronArgs.push('--use-mock-keychain')
  }

  const appLogFd = fs.openSync(ctx.appLogPath, 'a')
  const appProc = spawn(ELECTRON_BIN, electronArgs, {
    env,
    stdio: ['ignore', appLogFd, appLogFd]
  })

  await waitForCdp(cdpPort, 60_000)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 30_000 })
  let page = null
  const dead = Date.now() + 45_000
  while (Date.now() < dead && !page) {
    for (const bc of browser.contexts()) {
      for (const p of bc.pages()) {
        try {
          if (await p.evaluate(() => Boolean(window.api?.runtime?.call && window.api?.pty && window.api?.repos))) {
            page = p
            break
          }
        } catch {}
      }
      if (page) break
    }
    if (!page) await sleep(300)
  }
  if (!page) throw new Error('Renderer page did not become ready')
  await page.setViewportSize({ width: 1280, height: 800 })
  await sleep(1800)
  await dismissPopups(page)
  await installToastRecorder(page)

  // Add repoMain and repoHidden
  await page.evaluate(
    async ({ mainP, hiddenP }) => {
      const list = await window.api.repos.list()
      if (!list.some((r) => r.path === mainP)) await window.api.repos.add({ path: mainP, kind: 'git' })
      if (!list.some((r) => r.path === hiddenP)) await window.api.repos.add({ path: hiddenP, kind: 'git' })
    },
    { mainP: ctx.repoMain, hiddenP: ctx.repoHidden }
  )
  await sleep(1000)
  await dismissPopups(page)

  // Seed Antigravity accounts A, B, C through real RPC accounts.antigravityAddCurrent
  const agyIds = {}
  for (const d of [
    { tag: 'A', sub: 'sub_agy_a', name: 'Agy A' },
    { tag: 'B', sub: 'sub_agy_b', name: 'Agy B' },
    { tag: 'C', sub: 'sub_agy_c', name: 'Agy C' }
  ]) {
    writeAgyCredentialToHostStore(ctx.homeDir, d.tag)
    const added = await rpc(page, 'accounts.antigravityAddCurrent', { runtime: 'host' })
    const found = (added.accounts || []).find((a) => a.subject === d.sub)
    if (!found) throw new Error(`Failed to add Antigravity ${d.name}: ${JSON.stringify(added)}`)
    agyIds[d.tag] = found.id
    await rpc(page, 'accounts.antigravityRename', {
      target: { runtime: 'host' },
      accountId: found.id,
      displayName: d.name
    })
  }
  await rpc(page, 'accounts.antigravityReorder', {
    target: { runtime: 'host' },
    accountIds: [agyIds.A, agyIds.B, agyIds.C]
  })
  await rpc(page, 'accounts.antigravitySelect', {
    target: { runtime: 'host' },
    accountId: agyIds.A
  })
  await sleep(800)

  const stop = async () => {
    try {
      await browser.close()
    } catch {}
    try {
      if (appProc.pid && !appProc.killed) {
        if (IS_WIN) {
          spawnSync('taskkill', ['/PID', String(appProc.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          process.kill(appProc.pid, 'SIGTERM')
          await sleep(1500)
          try {
            process.kill(appProc.pid, 'SIGKILL')
          } catch {}
        }
      }
    } catch {}
    // Also stop any detached orca-terminal-host owned by this runDir
    const procs = getProcessTable()
    for (const r of procs) {
      if (r.cmd.includes(ctx.userData) && r.pid !== process.pid) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(r.pid), '/T', '/F'], { stdio: 'ignore' })
          else process.kill(r.pid, 'SIGKILL')
        } catch {}
      }
    }
    try {
      mockProc.kill()
    } catch {}
    try {
      fs.closeSync(appLogFd)
    } catch {}
  }

  return { browser, page, appProc, mockProc, agyIds, stop }
}

async function rpc(page, method, params = {}) {
  const resp = await page.evaluate((a) => window.api.runtime.call(a), { method, params })
  if (!resp || resp.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(resp)}`)
  return resp.result ?? resp.data ?? resp
}

async function dismissPopups(page) {
  for (let round = 0; round < 4; round++) {
    const n = await page
      .evaluate(() => {
        let count = 0
        for (const b of document.querySelectorAll('button')) {
          const t = (b.textContent || '').trim()
          const r = b.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          if (/^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Later|No thanks)$/i.test(t)) {
            b.click()
            count++
          }
        }
        return count
      })
      .catch(() => 0)
    if (n === 0) break
    await sleep(200)
  }
}

async function installToastRecorder(page) {
  await page.evaluate(() => {
    if (window.__qaToastObserver) {
      try {
        window.__qaToastObserver.disconnect()
      } catch {}
    }
    window.__qaToastSeen = new WeakSet()
    window.__qaToasts = []
    const record = () => {
      for (const el of document.querySelectorAll('[data-sonner-toast]')) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        if (!window.__qaToastSeen.has(el)) {
          window.__qaToastSeen.add(el)
          window.__qaToasts.push({ at: Date.now(), text })
        }
      }
    }
    record()
    const obs = new MutationObserver(record)
    obs.observe(document.body, { childList: true, subtree: true, characterData: true })
    window.__qaToastObserver = obs
  })
}

async function clearToasts(page) {
  await page
    .evaluate(() => {
      for (const b of document.querySelectorAll(
        '[data-sonner-toast] button[aria-label*="Close" i], [data-sonner-toast] [data-close-button]'
      )) {
        b.click()
      }
    })
    .catch(() => {})
  await sleep(250)
  await installToastRecorder(page)
}

async function getToasts(page) {
  return await page.evaluate(() => (window.__qaToasts || []).map((t) => t.text))
}

function heldMessages(toasts) {
  return toasts.filter((t) => /wasn.?t moved to the new account|may have unsent text/i.test(t))
}

async function getPtys(page) {
  return await page.evaluate(() => window.api.pty.listSessions())
}

async function getScreenText(page, ptyId) {
  return await page.evaluate(async (id) => {
    try {
      const s = await window.api.pty.getMainBufferSnapshot(id)
      const raw =
        typeof s === 'string'
          ? s
          : [s?.data, s?.frameRestoreAnsi, s?.scrollbackAnsi, s?.snapshotAnsi, s?.text]
              .filter((v) => typeof v === 'string' && v.length > 0)
              .join('\n')
      return raw
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[@-Z\\-_]/g, '')
    } catch {
      return ''
    }
  }, ptyId)
}

async function writePty(page, ptyId, data) {
  await page.evaluate(({ id, d }) => window.api.pty.write(id, d, 'driving'), { id: ptyId, d: data })
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return []
  return fs
    .readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { raw: l }
      }
    })
}

async function waitForTurn(ctx, agent, fromIdx, marker, timeoutMs = 45_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    if (agent === 'antigravity') {
      const evs = readJsonl(ctx.agyLogPath).slice(fromIdx)
      const hit = evs.find(
        (e) => e.event === 'tui/prompt' && (!marker || String(e.text || '').includes(marker))
      )
      if (hit) return hit
    } else {
      const evs = readJsonl(ctx.serverLogPath).slice(fromIdx)
      const hit = evs.find(
        (e) =>
          e.provider === agent &&
          e.method === 'POST' &&
          (!marker || String(e.lastUser || '').includes(marker))
      )
      if (hit) return hit
    }
    await sleep(200)
  }
  throw new Error(`Timeout waiting for ${agent} turn marker=${marker}`)
}

async function waitForScreen(page, ptyId, regex, timeoutMs = 20_000) {
  const dead = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < dead) {
    last = await getScreenText(page, ptyId)
    if (regex.test(last)) return { matched: true, text: last }
    await sleep(250)
  }
  return { matched: false, text: last }
}

function findAgentAndEditorPids(rootPid, agent) {
  const rows = getProcessTable()
  const desc = descendantsOf(rows, rootPid)
  const agentRe =
    agent === 'claude'
      ? /(?:^|[\\/])claude(?:\.exe)?(?:\s|$)/i
      : agent === 'codex'
        ? /(?:^|[\\/])codex(?:\.exe)?(?:\s|$)/i
        : /(?:^|[\\/])agy(?:\.exe)?(?:\s|$)/i
  const promptRe =
    /(?:claude-prompt-[\da-f-]{36}\.md|editor[\\/]\.tmp\w{6}\.md|antigravity-prompt-\d+\.txt)/i
  const agents = desc.filter((r) => agentRe.test(r.cmd) && !r.cmd.includes('app-server'))
  const agentPid = agents[0]?.pid || null
  const belowAgent = agentPid ? descendantsOf(rows, agentPid) : []
  const editors = belowAgent.filter((r) => promptRe.test(r.cmd))
  const editorRow = editors[0] || null
  let promptFile = null
  if (editorRow) {
    const m = /([^\s"']*(?:claude-prompt-[\da-f-]{36}\.md|editor[\\/]\.tmp\w{6}\.md|antigravity-prompt-\d+\.txt))/i.exec(
      editorRow.cmd
    )
    if (m) promptFile = m[1]
  }
  const mcpRow = belowAgent.find((r) => r.cmd.includes('mcp-server.mjs')) || null
  const belowAgentPids = new Set(belowAgent.map((r) => r.pid))
  const bgViewerRow =
    desc.find((r) => r.cmd.includes('bg-viewer.mjs') && !belowAgentPids.has(r.pid)) || null
  return { rows, desc, agentPid, agents, editorRow, editors, promptFile, mcpRow, bgViewerRow }
}

async function getRootPidForPty(page, ptyId) {
  const list = await getPtys(page)
  const found = list.find((p) => p.id === ptyId)
  return found?.pid ?? found?.rootProcessId ?? null
}

function inspectOrcaRecords(ctx) {
  const snap = {}
  for (const name of ['terminal-pane-accounts', 'codex-pane-accounts']) {
    const p = path.join(ctx.userData, `${name}.json`)
    if (fs.existsSync(p)) {
      try {
        snap[name] = JSON.parse(fs.readFileSync(p, 'utf8'))
      } catch {}
    }
  }
  const hookDb = path.join(ctx.userData, 'agent-hooks', 'last-status.db')
  if (fs.existsSync(hookDb)) {
    try {
      const db = new DatabaseSync(hookDb, { readOnly: true })
      try {
        snap.hookRows = db.prepare('select key, value from rows').all().map((r) => {
          try {
            const v = JSON.parse(r.value)
            return {
              key: r.key,
              agentType: v?.payload?.agentType ?? null,
              sessionId: v?.providerSession?.id ?? null
            }
          } catch {
            return { key: r.key }
          }
        })
      } finally {
        db.close()
      }
    } catch {}
  }
  return snap
}

async function getConversationId(ctx, page, agent, ptyId, paneKey) {
  const recs = inspectOrcaRecords(ctx)
  const row = (recs.hookRows || []).find((r) => r.key.includes(paneKey) || r.agentType === agent)
  if (row?.sessionId) return row.sessionId
  if (agent === 'antigravity') {
    const evs = readJsonl(ctx.agyLogPath).filter((e) => e.event === 'tui/start')
    const hit = evs.findLast((e) => !paneKey || e.paneKey === paneKey) || evs[evs.length - 1]
    if (hit?.conversationId) return hit.conversationId
  }
  return null
}

async function launchAgentPane(ctx, page, agent, worktreePath, marker, opts = {}) {
  const fromIdx = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
  let ptyId = null
  let paneKey = null

  if (opts.unshown) {
    const cmd = agent === 'antigravity' ? 'agy' : agent
    const created = await rpc(page, 'terminal.create', {
      worktree: `path:${worktreePath}`,
      command: cmd,
      launchAgent: agent,
      presentation: 'background'
    })
    ptyId = created?.ptyId ?? created?.id ?? created?.terminal?.ptyId
    paneKey = created?.paneKey ?? created?.terminal?.paneKey ?? null
    if (!ptyId) {
      const list = await getPtys(page)
      const last = list[list.length - 1]
      ptyId = last?.id
      paneKey = last?.paneKey ?? null
    }
    await sleep(agent === 'antigravity' ? 1800 : 5000)
    await writePty(page, ptyId, `Hello [M=${marker}]`)
    await sleep(300)
    await writePty(page, ptyId, '\r')
  } else {
    const launch = await rpc(page, 'agent.launch', {
      agent,
      surface: 'terminal',
      target: { kind: 'existing', worktree: `path:${worktreePath}` },
      prompt: { text: `Hello [M=${marker}]`, delivery: 'submit' },
      presentation: 'focused'
    })
    paneKey = launch?.outcome?.paneKey ?? launch?.paneKey
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      const pty = (await getPtys(page)).find((p) => p.paneKey === paneKey)
      if (pty) {
        ptyId = pty.id
        break
      }
      await sleep(200)
    }
  }
  if (!ptyId) throw new Error(`PTY not found for ${agent}`)
  const turn1 = await waitForTurn(ctx, agent, fromIdx, marker, 60_000)
  await sleep(1800)
  const rootPid = await getRootPidForPty(page, ptyId)
  const tree = findAgentAndEditorPids(rootPid, agent)
  const convId = await getConversationId(ctx, page, agent, ptyId, paneKey)
  return { ptyId, paneKey, rootPid, agentPid: tree.agentPid, convId, turn1 }
}

async function openPromptEditorAndTypeUnsaved(ctx, page, ptyId, rootPid, agent, unsavedToken, opts = {}) {
  await writePty(page, ptyId, 'draft ')
  await sleep(400)
  await writePty(page, ptyId, '\x07')
  const dead = Date.now() + 20_000
  let info = null
  while (Date.now() < dead) {
    const t = findAgentAndEditorPids(rootPid, agent)
    if (t.editorRow) {
      info = t
      break
    }
    await sleep(250)
  }
  if (!info?.editorRow) {
    throw new Error(`Prompt editor did not open for ${agent} (rootPid=${rootPid})`)
  }
  await sleep(800)

  if (opts.notepad) {
    const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(info.editorRow.pid), '-Action', 'append', '-Text', unsavedToken],
      { encoding: 'utf8', timeout: 10_000 }
    )
    return { ...info, notepadBeforeText: out }
  }

  // In vim: enter insert mode at end of line, type unsavedToken, return to normal mode WITHOUT saving.
  await writePty(page, ptyId, `A${unsavedToken}\x1b`)
  await sleep(600)
  return info
}

async function saveAndCloseEditor(ctx, page, ptyId, editorPid, opts = {}) {
  if (opts.notepad) {
    const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(editorPid), '-Action', 'save-close'],
      { encoding: 'utf8', timeout: 10_000 }
    )
  } else {
    await writePty(page, ptyId, '\x1b:wq\r')
  }
  const dead = Date.now() + 15_000
  while (Date.now() < dead) {
    if (!isPidAlive(getProcessTable(), editorPid)) break
    await sleep(200)
  }
  await sleep(1000)
}

async function switchAccountUI(page, agent, targetLabel, codexChoice = 'Restart') {
  await dismissPopups(page)
  const ariaLabel =
    agent === 'claude'
      ? 'Open Claude details and account switcher'
      : agent === 'codex'
        ? 'Open Codex details and account switcher'
        : 'Open Antigravity details and account switcher'
  const trigger = page.locator(`button[aria-label*="${ariaLabel}" i]`).first()
  if (await trigger.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
    await trigger.click({ force: true })
  } else {
    const usageBtn = page.locator('button[aria-label="Usage"]').first()
    await usageBtn.waitFor({ state: 'visible', timeout: 8000 })
    await usageBtn.click({ force: true })
    await sleep(300)
    const labelName = agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : 'Antigravity'
    const sub = page.locator(`[data-slot="dropdown-menu-sub-trigger"]:has-text("${labelName}")`).first()
    if (await sub.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
      await sub.hover({ force: true })
      await sleep(300)
    }
  }
  await sleep(400)
  const item = page
    .locator(
      `[role="menu"] [role="menuitem"]:has-text("${targetLabel}"), [role="menu"] [role="menuitemradio"]:has-text("${targetLabel}"), [role="menu"] button:has-text("${targetLabel}")`
    )
    .first()
  await item.waitFor({ state: 'visible', timeout: 8000 })
  await item.click({ force: true })
  await sleep(800)

  // Handle confirmation dialog if shown (always shown for Codex; shown for Claude/Agy if policy is ask).
  const dialog = page.locator('[role="dialog"]').last()
  if (await dialog.isVisible().catch(() => false)) {
    const btnRe = codexChoice === 'Keep' ? /Keep old|Keep running|Keep/i : /^Restart|Restart all|Restart/i
    const btn = dialog.locator('button:visible').filter({ hasText: btnRe }).first()
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true })
    }
  }
  await sleep(500)
}

async function waitForNewAgentPid(rootPid, agent, oldPid, timeoutMs = 25_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    const t = findAgentAndEditorPids(rootPid, agent)
    if (t.agentPid && t.agentPid !== oldPid) return t.agentPid
    await sleep(300)
  }
  return null
}

async function provePackagedTerminalHost(ctx) {
  const rows = getProcessTable()
  const hostRows = rows.filter(
    (r) =>
      /orca-terminal-host/i.test(r.cmd) &&
      (r.cmd.includes(ctx.userData) || r.cmd.includes('pty-host'))
  )
  const nodePtyRows = rows.filter((r) => /node-pty/i.test(r.cmd))
  const live = hostRows.map((r) => {
    const execPath = resolveExecPath(r.pid, r.execPath || TERM_HOST_BIN)
    let sha = null
    if (execPath && fs.existsSync(execPath)) {
      try {
        sha = sha256File(execPath)
      } catch {}
    }
    return { pid: r.pid, ppid: r.ppid, execPath, sha256: sha, shaMatch: sha === TERM_HOST_SHA }
  })
  return {
    expectedPath: TERM_HOST_BIN,
    expectedSha: TERM_HOST_SHA,
    liveHostCount: live.length,
    live,
    nodePtyCount: nodePtyRows.length,
    ok: live.some((x) => x.shaMatch) && nodePtyRows.length === 0
  }
}

async function runCase1(buildTag, agent, opts = {}) {
  const caseId = `${buildTag}-case1-${agent}${opts.suffix || ''}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, { mockPort, claudePolicy: 'restart', agyPolicy: 'restart' })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx, { editor: opts.editor })
  const evidence = { caseId, buildTag, agent, editor: opts.editor || BINS.vimBin }
  try {
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C1_T1_${agent}`)
    evidence.initial = { ptyId: p1.ptyId, rootPid: p1.rootPid, agentPid: p1.agentPid, convId: p1.convId, account: p1.turn1.account }
    if (buildTag === 'head' && agent === 'claude' && !opts.suffix) {
      evidence.terminalHostProof = await provePackagedTerminalHost(ctx)
    }

    const unsavedToken = `UNSAVED_${buildTag.toUpperCase()}_${agent.toUpperCase()}_${Date.now().toString().slice(-4)}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p1.ptyId, p1.rootPid, agent, unsavedToken, {
      notepad: opts.notepad
    })
    const diskBefore = ed.promptFile && fs.existsSync(ed.promptFile) ? fs.readFileSync(ed.promptFile, 'utf8') : null
    evidence.editorOpen = {
      editorPid: ed.editorRow.pid,
      editorCmd: ed.editorRow.cmd,
      promptFile: ed.promptFile,
      unsavedAbsentOnDisk: diskBefore !== null ? !diskBefore.includes(unsavedToken) : true
    }

    await clearToasts(app.page)
    const labelB = agent === 'claude' ? 'Claude B' : agent === 'codex' ? 'beta@example.invalid' : 'Agy B'
    const labelA = agent === 'claude' ? 'Claude A' : agent === 'codex' ? 'alpha@example.invalid' : 'Agy A'
    await switchAccountUI(app.page, agent, labelB, 'Restart')
    await sleep(4500)

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, p1.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)
    const diskAfterSwitch = ed.promptFile && fs.existsSync(ed.promptFile) ? fs.readFileSync(ed.promptFile, 'utf8') : null

    evidence.afterSwitch = {
      agentAlive,
      editorAlive,
      heldCount: held.length,
      heldMessages: held,
      allToasts: toastsAfter,
      diskStillUnsaved: diskAfterSwitch !== null ? !diskAfterSwitch.includes(unsavedToken) : null,
      orcaRecords: inspectOrcaRecords(ctx)
    }

    if (buildTag === 'base') {
      // On merge base, expect editor killed and unsaved text lost!
      const screenAfter = await getScreenText(app.page, p1.ptyId)
      const textLost = !editorAlive && !screenAfter.includes(unsavedToken)
      evidence.baseLossProof = {
        editorKilled: !editorAlive,
        agentRestarted: !agentAlive,
        textAbsentFromPrompt: !screenAfter.includes(unsavedToken),
        textLost
      }
      evidence.pass = Boolean(textLost)
      return evidence
    }

    // On head: verify Notepad Edit text still holds unsavedToken if notepad
    if (opts.notepad && editorAlive) {
      const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
      const npText = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(ed.editorRow.pid), '-Action', 'read'],
        { encoding: 'utf8', timeout: 10_000 }
      )
      evidence.afterSwitch.notepadTextIntact = npText.includes(unsavedToken)
    }

    // Save and close editor -> verify text appears in prompt -> submit -> verify server received unsavedToken on A!
    await saveAndCloseEditor(ctx, app.page, p1.ptyId, ed.editorRow.pid, { notepad: opts.notepad })
    const screenWait = await waitForScreen(app.page, p1.ptyId, new RegExp(unsavedToken), 10_000)
    const fromIdx2 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    await writePty(app.page, p1.ptyId, '\r')
    const turn2 = await waitForTurn(ctx, agent, fromIdx2, unsavedToken, 35_000)
    await sleep(1500)
    evidence.afterSave = {
      textSeenInPrompt: screenWait.matched,
      turn2Account: turn2.account,
      turn2HadUnsavedText: String(turn2.lastUser || turn2.text || '').includes(unsavedToken)
    }

    // Next switch or Restart moves terminal to B in the SAME conversation!
    if (agent === 'codex') {
      const restartBtn = app.page.locator('button:visible').filter({ hasText: /^Restart$/i }).first()
      await restartBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await restartBtn.click({ force: true })
    } else {
      // Switch B -> A (already on A, no restart), then A -> B with restart.
      await switchAccountUI(app.page, agent, labelA, 'Keep')
      await sleep(1500)
      await switchAccountUI(app.page, agent, labelB, 'Restart')
    }
    const newPid = await waitForNewAgentPid(p1.rootPid, agent, p1.agentPid, 30_000)
    await sleep(3000)
    const fromIdx3 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    const m3 = `C1_AFTER_MOVE_${agent}`
    await writePty(app.page, p1.ptyId, `Next [M=${m3}]`)
    await sleep(300)
    await writePty(app.page, p1.ptyId, '\r')
    const turn3 = await waitForTurn(ctx, agent, fromIdx3, m3, 45_000)
    const convAfter = await getConversationId(ctx, app.page, agent, p1.ptyId, p1.paneKey)
    const sameConv =
      (p1.convId && convAfter && p1.convId === convAfter) ||
      (agent !== 'antigravity' && (turn3.userTurnCount || 0) >= 3) ||
      (agent === 'antigravity' && turn3.conversationId === p1.convId && turn3.resumed === true)

    evidence.afterNextMove = {
      newAgentPid: newPid,
      pidChanged: Boolean(newPid && newPid !== p1.agentPid),
      turn3Account: turn3.account,
      convBefore: p1.convId,
      convAfter: convAfter || turn3.conversationId || null,
      sameConv
    }

    evidence.pass = Boolean(
      agentAlive &&
        editorAlive &&
        held.length === 1 &&
        evidence.afterSave.turn2HadUnsavedText &&
        evidence.afterNextMove.pidChanged &&
        turn3.account === 'B' &&
        sameConv &&
        (!opts.notepad || evidence.afterSwitch.notepadTextIntact)
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase2(agent) {
  const caseId = `head-case2-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    autoSwitch: true,
    codexShareHistory: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart'
  })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx)
  const evidence = { caseId, agent }
  try {
    // Pane 1 (trigger) and Pane 2 (editor open) both on Account A.
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C2_TRIG_${agent}`)
    const p2 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C2_EDIT_${agent}`)
    evidence.initial = {
      trigger: { ptyId: p1.ptyId, agentPid: p1.agentPid, convId: p1.convId },
      editorPane: { ptyId: p2.ptyId, rootPid: p2.rootPid, agentPid: p2.agentPid, convId: p2.convId }
    }

    const unsavedToken = `AUTO_UNSAVED_${agent.toUpperCase()}_${Date.now().toString().slice(-4)}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p2.ptyId, p2.rootPid, agent, unsavedToken)
    evidence.editorOpen = { editorPid: ed.editorRow.pid, promptFile: ed.promptFile }

    // Set Account A limited!
    if (agent === 'antigravity') {
      fs.writeFileSync(ctx.agyScenarioPath, JSON.stringify({ limitedAccounts: ['A'], mcpScript: null }))
    } else {
      fs.writeFileSync(ctx.flagPath, JSON.stringify({ claude: agent === 'claude' ? ['A'] : [], codex: agent === 'codex' ? ['A'] : [] }))
    }

    await clearToasts(app.page)
    // Send prompt in Pane 1 -> hits limit on A -> triggers automatic switch A -> B!
    await writePty(app.page, p1.ptyId, `HitLimit [M=C2_LIMIT_1_${agent}]`)
    await sleep(300)
    await writePty(app.page, p1.ptyId, '\r')

    // Wait for Pane 1 to restart on B (proving automatic switch ran!).
    const p1NewPid = await waitForNewAgentPid(p1.rootPid, agent, p1.agentPid, 40_000)
    await sleep(4500)

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const p2AgentAlive = isPidAlive(rowsAfter, p2.agentPid)
    const p2EditorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)

    evidence.afterAutoSwitch = {
      triggerMovedPid: p1NewPid,
      editorPaneAgentAlive: p2AgentAlive,
      editorPaneEditorAlive: p2EditorAlive,
      heldCount: held.length,
      heldMessages: held
    }

    // Save & close editor in Pane 2 -> text in prompt -> submit -> hits limit on A -> auto-moves to B and continues!
    await saveAndCloseEditor(ctx, app.page, p2.ptyId, ed.editorRow.pid)
    const screenWait = await waitForScreen(app.page, p2.ptyId, new RegExp(unsavedToken), 10_000)
    const fromIdx = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    await writePty(app.page, p2.ptyId, '\r')

    const p2NewPid = await waitForNewAgentPid(p2.rootPid, agent, p2.agentPid, 45_000)
    await sleep(3000)
    // Wait for a turn on B from Pane 2 (auto-continue or follow-up check)
    let continuedOnB = false
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      if (agent === 'antigravity') {
        const evs = readJsonl(ctx.agyLogPath).slice(fromIdx)
        if (evs.some((e) => e.event === 'tui/prompt' && e.account === 'B' && e.conversationId === p2.convId)) {
          continuedOnB = true
          break
        }
      } else {
        const evs = readJsonl(ctx.serverLogPath).slice(fromIdx)
        if (evs.some((e) => e.provider === agent && e.account === 'B' && e.status === 200)) {
          continuedOnB = true
          break
        }
      }
      await sleep(300)
    }

    evidence.afterCloseAndNextLimit = {
      textSeenInPrompt: screenWait.matched,
      p2NewPid,
      p2Moved: Boolean(p2NewPid && p2NewPid !== p2.agentPid),
      continuedOnB
    }

    evidence.pass = Boolean(
      p1NewPid &&
        p2AgentAlive &&
        p2EditorAlive &&
        held.length >= 1 &&
        evidence.afterCloseAndNextLimit.p2Moved &&
        continuedOnB
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase3(shareHistory) {
  const caseId = `head-case3-codex-share-${shareHistory ? 'on' : 'off'}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, { mockPort, codexShareHistory: shareHistory })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx)
  const evidence = { caseId, shareHistory }
  try {
    const p1 = await launchAgentPane(ctx, app.page, 'codex', ctx.repoMain, `C3_T1_${shareHistory}`)
    // Switch Codex A -> B choosing Keep old so CodexRestartChip appears on the pane!
    await switchAccountUI(app.page, 'codex', 'beta@example.invalid', 'Keep')
    await sleep(1200)

    const unsavedToken = `CHIP_UNSAVED_${shareHistory ? 'ON' : 'OFF'}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p1.ptyId, p1.rootPid, 'codex', unsavedToken)
    await clearToasts(app.page)

    const restartBtn = app.page.locator('button:visible').filter({ hasText: /^Restart$/i }).first()
    await restartBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await restartBtn.click({ force: true })
    await sleep(4000)

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, p1.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)

    evidence.afterRestartClick = { agentAlive, editorAlive, heldCount: held.length, heldMessages: held }

    // Close editor, submit text, click Restart again -> moves to B!
    await saveAndCloseEditor(ctx, app.page, p1.ptyId, ed.editorRow.pid)
    await writePty(app.page, p1.ptyId, '\r')
    await sleep(1800)
    const restartBtn2 = app.page.locator('button:visible').filter({ hasText: /^Restart$/i }).first()
    if (await restartBtn2.isVisible().catch(() => false)) {
      await restartBtn2.click({ force: true })
    }
    const newPid = await waitForNewAgentPid(p1.rootPid, 'codex', p1.agentPid, 25_000)
    evidence.afterCloseRestart = { newPid, moved: Boolean(newPid && newPid !== p1.agentPid) }

    evidence.pass = Boolean(agentAlive && editorAlive && held.length === 1 && evidence.afterCloseRestart.moved)
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase4(agent) {
  const caseId = `head-case4-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    enableMcp: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart'
  })
  ctx.mockPort = mockPort

  // Create a real prompt-named file for the shell's background viewer!
  const fakePromptFile =
    agent === 'claude'
      ? path.join(ctx.tmpDir, 'claude-prompt-11111111-1111-4111-8111-111111111111.md')
      : agent === 'codex'
        ? path.join(ctx.tmpDir, 'editor', '.tmpAb12Cd.md')
        : path.join(ctx.tmpDir, 'antigravity-prompt-123456789.txt')
  fs.mkdirSync(path.dirname(fakePromptFile), { recursive: true })
  fs.writeFileSync(fakePromptFile, 'decoy prompt file viewed in shell background\n')

  const app = await launchApp(ctx, { bgViewerFile: fakePromptFile })
  const evidence = { caseId, agent, fakePromptFile }
  try {
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C4_T1_${agent}`)
    await sleep(1500)
    const tree = findAgentAndEditorPids(p1.rootPid, agent)
    evidence.beforeSwitch = {
      rootPid: p1.rootPid,
      agentPid: p1.agentPid,
      mcpPid: tree.mcpRow?.pid || null,
      mcpCmd: tree.mcpRow?.cmd || null,
      bgViewerPid: tree.bgViewerRow?.pid || null,
      bgViewerCmd: tree.bgViewerRow?.cmd || null,
      editorOpen: Boolean(tree.editorRow)
    }

    await clearToasts(app.page)
    const labelB = agent === 'claude' ? 'Claude B' : agent === 'codex' ? 'beta@example.invalid' : 'Agy B'
    await switchAccountUI(app.page, agent, labelB, 'Restart')
    const newPid = await waitForNewAgentPid(p1.rootPid, agent, p1.agentPid, 30_000)
    await sleep(2500)
    const toasts = await getToasts(app.page)
    const held = heldMessages(toasts)

    const fromIdx2 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    const m2 = `C4_T2_${agent}`
    await writePty(app.page, p1.ptyId, `AfterMove [M=${m2}]`)
    await sleep(300)
    await writePty(app.page, p1.ptyId, '\r')
    const turn2 = await waitForTurn(ctx, agent, fromIdx2, m2, 45_000)

    evidence.afterSwitch = {
      newAgentPid: newPid,
      moved: Boolean(newPid && newPid !== p1.agentPid),
      turn2Account: turn2.account,
      heldCount: held.length,
      heldMessages: held
    }

    evidence.pass = Boolean(
      evidence.beforeSwitch.mcpPid &&
        evidence.beforeSwitch.bgViewerPid &&
        !evidence.beforeSwitch.editorOpen &&
        evidence.afterSwitch.moved &&
        turn2.account === 'B' &&
        held.length === 0
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase5(agent) {
  const caseId = `head-case5-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    autoSwitch: agent === 'codex',
    codexShareHistory: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart'
  })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx)
  const evidence = { caseId, agent }
  try {
    // Launch agent in repoHidden without a window pane!
    const pHidden = await launchAgentPane(ctx, app.page, agent, ctx.repoHidden, `C5_HID_${agent}`, {
      unshown: true
    })
    const isShownInWindow = await app.page.evaluate((ptyId) => {
      const s = window.__orcaStore?.getState?.()
      if (!s) return null
      for (const tabs of Object.values(s.tabsByWorktree || {})) {
        for (const tab of tabs || []) {
          if (tab.ptyId === ptyId) return true
          if ((s.ptyIdsByTabId?.[tab.id] || []).includes(ptyId)) return true
        }
      }
      return false
    }, pHidden.ptyId)

    const unsavedToken = `HIDDEN_UNSAVED_${agent.toUpperCase()}`
    const ed = await openPromptEditorAndTypeUnsaved(
      ctx,
      app.page,
      pHidden.ptyId,
      pHidden.rootPid,
      agent,
      unsavedToken
    )
    evidence.beforeSwitch = {
      ptyId: pHidden.ptyId,
      rootPid: pHidden.rootPid,
      agentPid: pHidden.agentPid,
      editorPid: ed.editorRow.pid,
      isShownInWindow
    }

    await clearToasts(app.page)
    if (agent === 'codex') {
      // Launch a visible Codex pane in repoMain and hit limit on A to trigger host automatic switch on unshown pane!
      const pTrig = await launchAgentPane(ctx, app.page, 'codex', ctx.repoMain, 'C5_CODEX_TRIG')
      fs.writeFileSync(ctx.flagPath, JSON.stringify({ claude: [], codex: ['A'] }))
      await writePty(app.page, pTrig.ptyId, 'Limit [M=C5_CODEX_LIM]')
      await sleep(300)
      await writePty(app.page, pTrig.ptyId, '\r')
      await waitForNewAgentPid(pTrig.rootPid, 'codex', pTrig.agentPid, 40_000)
      await sleep(4000)
    } else {
      const labelB = agent === 'claude' ? 'Claude B' : 'Agy B'
      await switchAccountUI(app.page, agent, labelB, 'Restart')
      await sleep(5000)
    }

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, pHidden.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)

    evidence.afterSwitch = {
      agentAlive,
      editorAlive,
      heldCount: held.length,
      heldMessages: held,
      allToasts: toastsAfter
    }
    evidence.pass = Boolean(isShownInWindow === false && agentAlive && editorAlive && held.length >= 1)
    return evidence
  } finally {
    await app.stop()
  }
}

async function main() {
  const results = []
  const runSafe = async (name, fn) => {
    try {
      const res = await fn()
      results.push(res)
      fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify(res, null, 2))
      log(`RESULT ${name}: ${res.pass ? 'PASS' : 'FAIL'}`)
    } catch (err) {
      const failRes = { caseId: name, pass: false, error: String(err?.stack || err) }
      results.push(failRes)
      fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify(failRes, null, 2))
      log(`RESULT ${name}: ERROR ${err.message}`)
    }
  }

  // Verify head build is installed
  swapBuildOut(HEAD_OUT_DIR)

  // Head Case 1: claude, codex, antigravity (+ Windows cmd /c and notepad variants)
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`head-case1-${agent}`, () => runCase1('head', agent))
  }
  if (IS_WIN) {
    await runSafe('head-case1-codex-win-cmd', () =>
      runCase1('head', 'codex', {
        suffix: '-win-cmd',
        editor: `cmd /c ${path.join(WORK_DIR, 'runs', 'head-case1-codex-win-cmd', 'bin', 'edit-cmd.cmd')}`
      })
    )
    await runSafe('head-case1-claude-win-notepad', () =>
      runCase1('head', 'claude', {
        suffix: '-win-notepad',
        editor: 'notepad.exe',
        notepad: true
      })
    )
  }

  // Head Case 2: automatic switch after limit
  for (const agent of ['claude', 'antigravity', 'codex']) {
    await runSafe(`head-case2-${agent}`, () => runCase2(agent))
  }

  // Head Case 3: Codex window Restart button, history sharing ON and OFF
  await runSafe('head-case3-codex-share-on', () => runCase3(true))
  await runSafe('head-case3-codex-share-off', () => runCase3(false))

  // Head Case 4: MCP server below agent + background shell viewer (no editor open) -> moves as before
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`head-case4-${agent}`, () => runCase4(agent))
  }

  // Head Case 5: Terminal no window shows -> held + message
  for (const agent of ['claude', 'antigravity', 'codex']) {
    await runSafe(`head-case5-${agent}`, () => runCase5(agent))
  }

  // Merge base Case 1: prove text is lost on merge base
  swapBuildOut(BASE_OUT_DIR)
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`base-case1-${agent}`, () => runCase1('base', agent))
  }

  const passed = results.filter((r) => r.pass).length
  const summary = {
    platform: process.platform,
    arch: process.arch,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    passed,
    total: results.length,
    cases: results.map((r) => ({ caseId: r.caseId, pass: r.pass, error: r.error || null }))
  }
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2))
  log(`SUMMARY: ${passed}/${results.length} passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
