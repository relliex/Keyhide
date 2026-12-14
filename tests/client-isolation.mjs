import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_CLAUDE = process.env.CLAUDE_CLI_PATH || join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
export const DEFAULT_GIT_BASH = 'C:/Program Files/Git/bin/bash.exe'
export const SYNTHETIC_KEY = 'sk-ant-keyhide-local-acceptance-not-a-real-key'

export function assertLoopback(raw) {
  const url = new URL(raw)
  assert.equal(url.protocol, 'http:', 'Acceptance endpoints must use localhost HTTP')
  assert(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname), 'Remote endpoint refused')
  assert(!url.username && !url.password && !url.hash && !url.search, 'Endpoint must not include credentials/query/fragment')
  return url
}

export async function prepareIsolation({ artifacts, cli = DEFAULT_CLAUDE, gitBash = DEFAULT_GIT_BASH } = {}) {
  assert(isAbsolute(artifacts), 'An absolute artifacts directory is required')
  await mkdir(artifacts, { recursive: true })
  const root = await mkdtemp(join(artifacts, 'client-'))
  const home = join(root, 'home'), config = join(home, '.claude'), coding = join(root, 'coding'), temp = join(root, 'temp')
  const appdata = join(home, 'AppData', 'Roaming'), localAppdata = join(home, 'AppData', 'Local')
  for (const dir of [home, config, coding, temp, appdata, localAppdata]) await mkdir(dir, { recursive: true })
  // Do not spread process.env: no parent provider auth, OAuth, proxies, MCP, NODE_OPTIONS, or plugins.
  // SystemRoot and ComSpec are operating-system paths, not account or provider settings.
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:/Windows'
  const env = {
    SystemRoot: systemRoot, SYSTEMROOT: systemRoot, windir: systemRoot,
    ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
    PATH: [dirname(process.execPath), dirname(gitBash), join(dirname(dirname(gitBash)), 'usr', 'bin'), join(systemRoot, 'System32'), systemRoot].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    APPDATA: appdata, LOCALAPPDATA: localAppdata, TEMP: temp, TMP: temp,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_GIT_BASH_PATH: gitBash,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_AUTO_CONNECT_IDE: '0', CLAUDE_CODE_ENABLE_TELEMETRY: '0',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', MAX_THINKING_TOKENS: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'empty-gitconfig'),
    NO_PROXY: '*', no_proxy: '*', LANG: 'en_US.UTF-8', TERM: 'dumb',
  }
  await writeFile(join(home, 'empty-gitconfig'), '')
  return { root, home, config, coding, temp, appdata, localAppdata, cli: resolve(cli), gitBash: resolve(gitBash), env }
}

// Installed 2.1.285 --bare exposes only Bash/Edit/Read and drops Write, even with --tools.
// Full mode is still isolated by empty settings sources, fresh CLAUDE_CONFIG_DIR, strict empty
// MCP, disabled skills/hooks/plugins, fake API auth and a child-only environment whitelist.
export const RESTRICTIVE_CLI_ARGS = [
  '--print', '--no-chrome', '--output-format', 'stream-json', '--verbose',
  '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--disable-slash-commands', '--no-session-persistence',
  '--settings', '{"disableAllHooks":true,"enabledPlugins":{},"enableAllProjectMcpServers":false}',
  '--tools', 'Read,Edit,Write,Bash',
  '--allowedTools', 'Read(./**) Edit(./**) Write(./**) Bash(node coding-test.cjs)',
  '--max-turns', '8', '--model', 'claude-sonnet-4-5',
]

export async function invokeCLI(isolation, { args, baseUrl, stdin = '', timeoutMs = 90000 } = {}) {
  if (baseUrl) assertLoopback(baseUrl)
  const env = { ...isolation.env }
  if (baseUrl) {
    env.ANTHROPIC_BASE_URL = baseUrl
    env.ANTHROPIC_API_KEY = SYNTHETIC_KEY
    // This is fake auth on an explicitly loopback base URL, never provider credentials.
  }
  const child = spawn(isolation.cli, args, { cwd: isolation.coding, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = '', timedOut = false
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', text => { stdout += text })
  child.stderr.on('data', text => { stderr += text })
  const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
  child.stdin.on('error', () => {})
  child.stdin.end(stdin)
  const exit = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', (code, signal) => accept({ code, signal })) }).finally(() => clearTimeout(timer))
  return { args, cwd: isolation.coding, env, stdout, stderr, timedOut, ...exit }
}

export async function isolationFiles(isolation) {
  const walk = async dir => {
    const entries = await readdir(dir, { withFileTypes: true })
    return (await Promise.all(entries.map(async entry => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? walk(path) : [path]
    }))).flat()
  }
  return walk(isolation.root)
}

// Kept as an explicit entry point to inspect installed flags without touching real config.
if (process.argv[1] && resolve(process.argv[1]).endsWith('client-isolation.mjs')) {
  const artifacts = resolve(process.argv[2] || resolve(dirname(fileURLToPath(import.meta.url)), '..', 'test-results', 'cli-isolation-probe'))
  const isolation = await prepareIsolation({ artifacts })
  const help = await invokeCLI(isolation, { args: ['--help'], timeoutMs: 20000 })
  await writeFile(join(isolation.root, 'help.txt'), help.stdout + help.stderr)
  await writeFile(join(isolation.root, 'isolation.json'), JSON.stringify({ ...help, files: await isolationFiles(isolation) }, null, 2))
  console.log(JSON.stringify({ root: isolation.root, code: help.code, help: join(isolation.root, 'help.txt') }, null, 2))
  assert.equal(help.code, 0)
}
