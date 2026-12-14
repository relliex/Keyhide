import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

async function unusedPort() {
  const server = createServer()
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', accept) })
  const port = server.address().port
  await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()))
  return port
}

async function endpoint(url, child, timeout) {
  const end = Date.now() + timeout
  let lastError
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Portable launcher exited before debugger readiness: ${child.exitCode ?? child.signalCode}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) })
      if (response.ok) return await response.json()
    } catch (error) { lastError = error }
    await delay(250)
  }
  throw new Error(`Portable debugger did not become ready: ${url}; ${lastError?.message || 'no response'}`)
}

async function inspector(url) {
  const socket = new WebSocket(url)
  await new Promise((accept, reject) => { socket.addEventListener('open', accept, { once: true }); socket.addEventListener('error', reject, { once: true }) })
  const pending = new Map()
  let sequence = 0
  socket.addEventListener('message', event => {
    const response = JSON.parse(String(event.data))
    const operation = pending.get(response.id)
    if (!operation) return
    pending.delete(response.id)
    clearTimeout(operation.timer)
    if (response.error) operation.reject(new Error(JSON.stringify(response.error)))
    else operation.accept(response.result)
  })
  socket.addEventListener('close', () => {
    for (const operation of pending.values()) { clearTimeout(operation.timer); operation.reject(new Error('Portable inspector disconnected')) }
    pending.clear()
  })
  return {
    send(method, params) {
      const id = ++sequence
      return new Promise((accept, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Inspector timeout: ${method}`)) }, 10000)
        pending.set(id, { accept, reject, timer })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    close() { socket.close() }
  }
}

export async function launchPortable(executable, { cwd, env, userData, artifacts, timeout = 60000 }) {
  assert.equal(env.KEYHIDE_USER_DATA_DIR, userData)
  const temporary = join(artifacts, 'portable-temp')
  await mkdir(temporary)
  const nodePort = await unusedPort(), chromePort = await unusedPort()
  const environment = { ...env, TEMP: temporary, TMP: temporary }
  delete environment.NODE_OPTIONS
  const child = spawn(executable, [`--inspect=127.0.0.1:${nodePort}`, `--remote-debugging-port=${chromePort}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${userData}`], { cwd, env: environment, shell: false, windowsHide: true, stdio: 'ignore' })
  let spawnError, connection, browser
  child.once('error', error => { spawnError = error })
  const exited = new Promise(accept => child.once('exit', accept))
  async function terminate() {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
      await Promise.race([exited, delay(5000).then(() => { throw new Error('Portable launcher did not exit after termination') })])
    }
  }
  try {
    const [targets, chrome] = await Promise.all([
      endpoint(`http://127.0.0.1:${nodePort}/json/list`, child, timeout),
      endpoint(`http://127.0.0.1:${chromePort}/json/version`, child, timeout)
    ])
    if (spawnError) throw spawnError
    connection = await inspector(targets[0].webSocketDebuggerUrl)
    browser = await chromium.connectOverCDP(chrome.webSocketDebuggerUrl, { timeout })
    const evaluate = async (operation, argument) => {
      const response = await connection.send('Runtime.evaluate', { expression: `(${operation.toString()})(require('electron'), ${JSON.stringify(argument) ?? 'undefined'})`, includeCommandLineAPI: true, returnByValue: true, awaitPromise: true })
      if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails))
      return response.result.value
    }
    return {
      process: () => child,
      evaluate,
      async firstWindow() {
        const context = browser.contexts()[0]
        return context.pages()[0] || await context.waitForEvent('page', { timeout })
      },
      async close() {
        try { await evaluate(({ app }) => { app.quit(); return true }) }
        finally {
          connection.close()
          await browser.close()
        }
        await Promise.race([exited, delay(10000).then(() => { throw new Error('Portable launcher did not exit after app quit') })])
      }
    }
  } catch (error) {
    connection?.close()
    await browser?.close().catch(() => {})
    await terminate().catch(cleanup => { error.message += `; cleanup: ${cleanup.message}` })
    throw spawnError || error
  }
}
