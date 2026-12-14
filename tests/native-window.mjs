import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'

const windowIds = new WeakMap()

export async function nativeWindowId(application, page) {
  if (windowIds.has(page)) return windowIds.get(page)
  const session = await page.context().newCDPSession(page)
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo')
    const id = await application.evaluate(({ BrowserWindow, webContents }, targetId) => {
      const contents = webContents.fromDevToolsTargetId(targetId)
      const win = contents && BrowserWindow.fromWebContents(contents)
      if (!win || win.isDestroyed()) throw new Error('The tested page has no native window')
      return win.id
    }, targetInfo.targetId)
    windowIds.set(page, id)
    return id
  } finally { await session.detach() }
}

export async function nativeWindowMetrics(application, page) {
  const id = await nativeWindowId(application, page)
  const native = await application.evaluate(({ BrowserWindow, screen }, id) => {
    const win = BrowserWindow.fromId(id)
    if (!win || win.isDestroyed()) throw new Error('The tested native window no longer exists')
    const display = screen.getDisplayMatching(win.getBounds())
    return { id, bounds: win.getBounds(), content: win.getContentBounds(), zoom: win.webContents.getZoomFactor(), maximized: win.isMaximized(), scaleFactor: display.scaleFactor, workArea: display.workArea }
  }, id)
  const renderer = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, root: document.getElementById('root').getBoundingClientRect().toJSON() }))
  return { native, renderer, emulatedViewport: page.viewportSize() }
}

export async function assertNativeWindow(application, page) {
  const metrics = await nativeWindowMetrics(application, page)
  assert.equal(metrics.emulatedViewport, null, 'Desktop acceptance must resize BrowserWindow, never emulate a separate browser viewport')
  assert(Math.abs(metrics.native.content.width / metrics.native.zoom - metrics.renderer.width) <= 2, `Renderer width differs from native client area: ${JSON.stringify(metrics)}`)
  assert(Math.abs(metrics.native.content.height / metrics.native.zoom - metrics.renderer.height) <= 2, `Renderer height differs from native client area: ${JSON.stringify(metrics)}`)
  assert(Math.abs(metrics.renderer.root.width - metrics.renderer.width) <= 1, 'Application root must fill the actual client width')
  assert(Math.abs(metrics.renderer.root.height - metrics.renderer.height) <= 1, 'Application root must fill the actual client height')
  const b = metrics.native.maximized ? metrics.native.content : metrics.native.bounds
  const a = metrics.native.workArea
  assert(b.x >= a.x - 1 && b.y >= a.y - 1 && b.x + b.width <= a.x + a.width + 1 && b.y + b.height <= a.y + a.height + 1, `Test window must be fully on screen: ${JSON.stringify(metrics)}`)
  return metrics
}

export async function resizeNativeWindow(application, page, { width, height, box = 'content' }) {
  assert(width >= 760 && height >= 600, 'Resize must respect the application minimum window size')
  assert.equal(page.viewportSize(), null, 'A previous viewport override invalidates native-window acceptance')
  const id = await nativeWindowId(application, page)
  await application.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id)
    if (!win.isMaximized()) return
    return new Promise(resolve => { win.once('unmaximize', resolve); win.unmaximize() })
  }, id)
  const expected = await application.evaluate(({ BrowserWindow, screen }, input) => {
    const win = BrowserWindow.fromId(input.id)
    const area = screen.getDisplayMatching(win.getBounds()).workArea
    if (input.box === 'content') win.setContentSize(input.width, input.height)
    else win.setSize(input.width, input.height)
    const bounds = win.getBounds()
    win.setPosition(area.x + Math.max(0, Math.floor((area.width - bounds.width) / 2)), area.y + Math.max(0, Math.floor((area.height - bounds.height) / 2)))
    const content = win.getContentBounds()
    const requested = input.box === 'content' ? content : win.getBounds()
    if (Math.abs(requested.width - input.width) > 2 || Math.abs(requested.height - input.height) > 2) throw new Error('Native window rejected the requested dimensions')
    return { width: content.width / win.webContents.getZoomFactor(), height: content.height / win.webContents.getZoomFactor() }
  }, { id, width, height, box })
  await page.waitForFunction(size => Math.abs(innerWidth - size.width) <= 2 && Math.abs(innerHeight - size.height) <= 2, expected)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return assertNativeWindow(application, page)
}

export async function maximizeNativeWindow(application, page) {
  assert.equal(page.viewportSize(), null)
  const id = await nativeWindowId(application, page)
  await application.evaluate(({ BrowserWindow }, id) => {
    const win = BrowserWindow.fromId(id)
    if (win.isMaximized()) return
    return new Promise(resolve => { win.once('maximize', resolve); win.maximize() })
  }, id)
  const expected = (await nativeWindowMetrics(application, page)).native
  await page.waitForFunction(size => Math.abs(innerWidth - size.width) <= 2 && Math.abs(innerHeight - size.height) <= 2, { width: expected.content.width / expected.zoom, height: expected.content.height / expected.zoom })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return assertNativeWindow(application, page)
}

export async function captureNativeWindow(application, page, path) {
  const metrics = await assertNativeWindow(application, page)
  const captured = await application.evaluate(async ({ BrowserWindow }, id) => {
    const image = await BrowserWindow.fromId(id).capturePage()
    return { base64: image.toPNG().toString('base64'), size: image.getSize() }
  }, metrics.native.id)
  await writeFile(path, Buffer.from(captured.base64, 'base64'))
  return { path, imageSize: captured.size, ...metrics }
}

export async function assertControlVisible(application, page, locator, name) {
  await assertNativeWindow(application, page)
  const measurement = await locator.evaluate(element => {
    const r = element.getBoundingClientRect()
    let left = 0, top = 0, right = innerWidth, bottom = innerHeight
    const clips = []
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), bounds = parent.getBoundingClientRect()
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left, bounds.left + parent.clientLeft); right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth) }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top, bounds.top + parent.clientTop); bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight) }
      clips.push({ className: parent.className, overflowX: style.overflowX, overflowY: style.overflowY })
    }
    const insetX = Math.min(6, r.width / 4), insetY = Math.min(6, r.height / 4)
    const occluded = []
    for (const x of [r.left + insetX, r.left + r.width / 2, r.right - insetX]) {
      for (const y of [r.top + insetY, r.top + r.height / 2, r.bottom - insetY]) {
        const hit = document.elementFromPoint(x, y)
        // Disabled controls may delegate pointer hits to an ancestor; unrelated overlays must not win.
        if (!hit || !(element.contains(hit) || hit.contains(element))) {
          occluded.push({ x, y, tag: hit?.tagName || null, className: hit?.getAttribute('class') || null })
        }
      }
    }
    return { x: r.x, y: r.y, width: r.width, height: r.height, left, top, right, bottom, clips, occluded }
  })
  assert(measurement.width > 0 && measurement.height > 0, `${name} must be visible`)
  assert(measurement.x >= measurement.left - 1 && measurement.y >= measurement.top - 1 && measurement.x + measurement.width <= measurement.right + 1 && measurement.y + measurement.height <= measurement.bottom + 1, `${name} is clipped by the actual window or a scrolling ancestor: ${JSON.stringify(measurement)}`)
  assert.equal(measurement.occluded.length, 0, `${name} is covered by another layer: ${JSON.stringify(measurement.occluded)}`)
  return { name, ...measurement }
}
