import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const artifacts = await mkdtemp(join(project, 'test-results', 'native-window-repro-'))
const profile = join(artifacts, 'profile')
const env = { ...process.env, KEYHIDE_USER_DATA_DIR: profile }
for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS']) delete env[name]
let application, page
const samples = []
async function measure(label) {
  const native = await application.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0]
    return { bounds: win.getBounds(), content: win.getContentBounds(), zoom: win.webContents.getZoomFactor(), display: screen.getDisplayMatching(win.getBounds()) }
  })
  const renderer = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, outerWidth, outerHeight, dpr: devicePixelRatio, rootWidth: document.getElementById('root').getBoundingClientRect().width, rootHeight: document.getElementById('root').getBoundingClientRect().height }))
  const sample = { label, native, renderer, viewportOverride: page.viewportSize() }
  samples.push(sample)
  console.log(JSON.stringify(sample))
  return sample
}
try {
  application = await _electron.launch({ executablePath: require('electron'), args: [project, `--user-data-dir=${profile}`], cwd: project, env, timeout: 60000 })
  page = await application.firstWindow()
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor()
  assert.equal(await application.evaluate(({ app }) => app.getPath('userData')), profile)
  await measure('actual-native-window')
  await page.setViewportSize({ width: 1440, height: 900 })
  await measure('old-test-browser-override')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await cdp.detach()
  const corrected = await measure('native-after-clearing-override')
  assert(Math.abs(corrected.native.content.width / corrected.native.zoom - corrected.renderer.width) <= 2)
  assert(Math.abs(corrected.native.content.height / corrected.native.zoom - corrected.renderer.height) <= 2)
} finally {
  if (application) await application.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ samples, profileRemoved: true }, null, 2))
  console.log(`Native reproduction results: ${join(artifacts, 'results.json')}`)
}
