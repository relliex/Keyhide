import assert from 'node:assert/strict'

export async function installClipboardCapture(application, profile) {
  await application.evaluate(({ app, ipcMain }, profile) => {
    if (app.getPath('userData') !== profile) throw new Error('Clipboard capture requires the isolated test profile')
    const original = ipcMain._invokeHandlers.get('clipboard-write')
    if (!original) throw new Error('Clipboard IPC handler is unavailable')
    if (globalThis.__KEYHIDE_TEST_CLIPBOARD__) throw new Error('Clipboard capture is already installed')
    globalThis.__KEYHIDE_TEST_CLIPBOARD__ = { original, values: [] }
    ipcMain.removeHandler('clipboard-write')
    ipcMain.handle('clipboard-write', (_event, text) => {
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 10 * 1024 * 1024) throw new Error('Invalid clipboard payload')
      globalThis.__KEYHIDE_TEST_CLIPBOARD__.values.push(text)
    })
  }, profile)
}

export async function clearCapturedClipboard(application) {
  await application.evaluate(() => { globalThis.__KEYHIDE_TEST_CLIPBOARD__.values = [] })
}

export async function assertCapturedClipboard(application, expected) {
  const values = await application.evaluate(() => globalThis.__KEYHIDE_TEST_CLIPBOARD__.values)
  assert.deepEqual(values, [expected], 'The UI must send exactly the selected value through clipboard IPC')
}

export async function restoreClipboardCapture(application) {
  await application.evaluate(({ ipcMain }) => {
    const state = globalThis.__KEYHIDE_TEST_CLIPBOARD__
    if (!state) return
    ipcMain.removeHandler('clipboard-write')
    ipcMain.handle('clipboard-write', state.original)
    delete globalThis.__KEYHIDE_TEST_CLIPBOARD__
  })
}
