const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')

// Pure renderer helpers only: no Electron, IPC, storage, sockets or provider calls.
function loadHelpers() {
  const cache = new Map()
  const context = vm.createContext({ console, Date, Error })
  function load(filename) {
    filename = path.resolve(filename)
    if (cache.has(filename)) return cache.get(filename).exports
    const module = { exports: {} }
    cache.set(filename, module)
    const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    }).outputText
    const scopedRequire = (name) => name.startsWith('.') ? load(`${path.resolve(path.dirname(filename), name)}.ts`) : require(name)
    vm.runInContext(`(function(require, module, exports) {\n${source}\n})`, context, { filename })(scopedRequire, module, module.exports)
    return module.exports
  }
  return load(path.join(root, 'src/lib/model-workspace.ts'))
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const keyFixture = (patch = {}) => ({ id: 'key', key: 'synthetic-key', status: 'active', quotaLimit: 0, quotaUsed: 0, ...patch })
const platformFixture = (patch = {}) => ({ id: 'owner-a', name: '同名平台', type: 'openai', upstreamProtocol: 'openai-chat', enabled: true, models: ['real-a', 'real-b'], modelAliases: [], keys: [keyFixture()], ...patch })
const filter = (patch = {}) => ({ query: '', platformId: 'all', availableOnly: false, ...patch })

const h = loadHelpers()

test('catalog groups each platform + real model once, retaining all public names', () => {
  const platform = platformFixture({ models: ['real-a', 'real-a', 'real-b'], modelAliases: [{ model: 'real-a', aliases: ['public-a', 'public-b'], showOriginal: false, maxContextTokens: 64000 }] })
  const rows = h.buildModelCatalog([platform], true, filter())
  assert.equal(rows.length, 2)
  assert.deepEqual(plain(rows[0].publicNames), ['public-a', 'public-b'])
  assert.equal(rows[0].maxContextTokens, 64000)
  assert.equal(rows[1].maxContextTokens, undefined, 'Do not infer unknown context capacity')
  assert.deepEqual(plain(rows[1].publicNames), ['real-b'])
})

test('same real name and same displayed platform name never merge distinct owners', () => {
  const first = platformFixture({ models: ['same'] })
  const second = platformFixture({ id: 'owner-b', models: ['same'] })
  const rows = h.buildModelCatalog([first, second], false, filter())
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].key, rows[1].key)
  assert.notEqual(h.modelIdentityKey({ platformId: 'a:b', model: 'c' }), h.modelIdentityKey({ platformId: 'a', model: 'b:c' }))
})

test('inactive aliases are searchable but only actual original names are publicly copyable', () => {
  const platform = platformFixture({ modelAliases: [{ model: 'real-a', aliases: ['Public-Custom'], showOriginal: false }] })
  const rows = h.buildModelCatalog([platform], false, filter({ query: 'public-custom' }))
  assert.equal(rows.length, 1)
  assert.deepEqual(plain(rows[0].publicNames), ['real-a'])
  assert.deepEqual(plain(rows[0].configuredAliases), ['Public-Custom'])
  assert.equal(h.buildModelCatalog([platform], true, filter({ query: 'REAL-A' })).length, 1, 'Hidden real names remain searchable')
})

test('models without public names remain configurable and orphan mappings stay out of catalog', () => {
  const platform = platformFixture({ models: ['real-a'], modelAliases: [{ model: 'real-a', aliases: [], showOriginal: false }, { model: 'removed-model', aliases: ['orphan-name'], showOriginal: true }] })
  const rows = h.buildModelCatalog([platform], true, filter())
  assert.equal(rows.length, 1)
  assert.deepEqual(plain(rows[0].publicNames), [])
  assert.equal(h.buildModelCatalog([platform], true, filter({ query: 'orphan-name' })).length, 0)
})

test('availability and owner filtering follow enabled state and eligible keys, not alias names', () => {
  const unavailable = [
    platformFixture({ enabled: false }), platformFixture({ keys: [] }),
    platformFixture({ keys: [keyFixture({ status: 'disabled' })] }),
    platformFixture({ keys: [keyFixture({ key: '  ' })] }),
    platformFixture({ keys: [keyFixture({ retryAt: Date.now() + 100000 })] }),
    platformFixture({ keys: [keyFixture({ quotaLimit: 100, quotaUsed: 100 })] })
  ]
  for (const platform of unavailable) assert.equal(h.buildModelCatalog([platform], true, filter({ availableOnly: true })).length, 0)
  const good = platformFixture()
  assert.equal(h.buildModelCatalog([good], true, filter({ availableOnly: true })).length, 2)
  assert.equal(h.buildModelCatalog([good], true, filter({ platformId: 'another-owner' })).length, 0)
})

test('editing another model and filtering never changes a first-edit baseline', () => {
  const platform = platformFixture({ modelAliases: [{ model: 'real-a', aliases: ['old'], showOriginal: true, maxContextTokens: 64000 }] })
  let edits = h.updateModelEdit({}, platform, 'real-a', { aliases: 'draft-one\ndraft-two' })
  const original = plain(edits[h.modelIdentityKey({ platformId: platform.id, model: 'real-a' })].original)
  edits = h.updateModelEdit(edits, platform, 'real-b', { maxContextTokens: '128000' })
  h.buildModelCatalog([platform], true, filter({ query: 'nothing matches' }))
  const refreshed = { ...platform, modelAliases: [{ model: 'real-a', aliases: ['remote-new'], showOriginal: false, maxContextTokens: 256000 }] }
  edits = h.updateModelEdit(edits, refreshed, 'real-a', { maxContextTokens: '1000000' })
  const edit = edits[h.modelIdentityKey({ platformId: platform.id, model: 'real-a' })]
  assert.deepEqual(plain(edit.original), original)
  assert.equal(edit.draft.aliases, 'draft-one\ndraft-two')
  assert.equal(h.modelEditConflicts(edit, refreshed), true)
  assert.equal(Object.keys(edits).length, 2)
})

test('save payload always carries the original aliases, original-name state and actual capacity', () => {
  const platform = platformFixture({ modelAliases: [{ model: 'real-a', aliases: ['old'], showOriginal: true, maxContextTokens: 64000 }] })
  const selection = { platformId: platform.id, model: 'real-a' }
  const edits = h.updateModelEdit({}, platform, selection.model, { aliases: 'new-a, new-b\nnew-a', showOriginal: false, maxContextTokens: '128000' })
  const remote = { ...platform, modelAliases: [{ model: 'real-a', aliases: ['externally-edited'], showOriginal: false, maxContextTokens: 256000 }] }
  const result = h.modelSaveRequest(remote, selection, edits[h.modelIdentityKey(selection)])
  assert.equal(result.ok, true)
  assert.deepEqual(plain(result.update), {
    platformId: platform.id, model: 'real-a', aliases: ['new-a', 'new-b'], showOriginal: false, maxContextTokens: 128000,
    expectedAliases: ['old'], expectedShowOriginal: true, expectedMaxContextTokens: 64000
  })
})

test('unknown capacity is null in both new and expected fields, never a fabricated limit', () => {
  const platform = platformFixture()
  const selection = { platformId: platform.id, model: 'real-a' }
  const edits = h.updateModelEdit({}, platform, selection.model, { aliases: 'custom' })
  const result = h.modelSaveRequest(platform, selection, edits[h.modelIdentityKey(selection)])
  assert.equal(result.ok, true)
  assert.equal(result.update.maxContextTokens, null)
  assert.equal(result.update.expectedMaxContextTokens, null)
})

test('missing model and deleted platform retain drafts and forbid saving to a different owner', () => {
  const platform = platformFixture()
  const selection = { platformId: platform.id, model: 'real-a' }
  const edits = h.updateModelEdit({}, platform, selection.model, { aliases: 'keep-this-draft' })
  const refreshed = { ...platform, models: ['real-b'] }
  assert.equal(h.missingModelEdits(edits, [refreshed]).length, 1)
  assert.equal(h.missingModelEdits(edits, []).length, 1)
  assert.equal(h.modelSaveRequest(refreshed, selection, edits[h.modelIdentityKey(selection)]).ok, false)
  assert.equal(h.modelSaveRequest(undefined, selection, edits[h.modelIdentityKey(selection)]).ok, false)
  assert.equal(h.modelSaveRequest({ ...platform, id: 'other-owner' }, selection, edits[h.modelIdentityKey(selection)]).ok, false)
  assert.equal(h.updateModelEdit(edits, refreshed, selection.model, { aliases: 'should-not-change' }), edits)
  assert.equal(edits[h.modelIdentityKey(selection)].draft.aliases, 'keep-this-draft')
  assert.equal(h.missingModelEdits(edits, [platform]).length, 0, 'Restoring the original owner/model makes its existing draft editable again')
})

test('individual discard affects only that owner/model and the original input map is immutable', () => {
  const platform = platformFixture()
  const a = { platformId: platform.id, model: 'real-a' }
  const b = { platformId: platform.id, model: 'real-b' }
  let edits = h.updateModelEdit({}, platform, a.model, { aliases: 'draft-a' })
  edits = h.updateModelEdit(edits, platform, b.model, { aliases: 'draft-b' })
  const discarded = h.discardModelEdit(edits, a)
  assert.equal(Object.keys(edits).length, 2)
  assert.equal(discarded[h.modelIdentityKey(a)], undefined)
  assert.equal(discarded[h.modelIdentityKey(b)].draft.aliases, 'draft-b')
})

test('raw alias separators stay editable and external refreshes never drop a stale baseline', () => {
  const platform = platformFixture({ modelAliases: [{ model: 'real-a', aliases: ['one', 'two'], showOriginal: true }] })
  const identity = { platformId: platform.id, model: 'real-a' }
  for (const separator of ['\n', ',']) {
    const edits = h.updateModelEdit({}, platform, 'real-a', { aliases: `one\ntwo${separator}` })
    assert.equal(edits[h.modelIdentityKey(identity)].draft.aliases, `one\ntwo${separator}`, 'Controlled input must keep the separator until the next alias is typed')
    const appended = h.updateModelEdit(edits, platform, 'real-a', { aliases: `one\ntwo${separator}three` })
    assert.deepEqual(plain(h.modelSaveRequest(platform, identity, appended[h.modelIdentityKey(identity)]).update.aliases), ['one', 'two', 'three'])
    assert.deepEqual(plain(h.updateModelEdit(edits, platform, 'real-a', { aliases: 'one\ntwo' })), {}, 'Returning to the exact saved text clears only this edit')
  }
  const edits = h.updateModelEdit({}, platform, 'real-a', { aliases: 'changed' })
  const remoteMatchingDraft = { ...platform, modelAliases: [{ model: 'real-a', aliases: ['changed'], showOriginal: true }] }
  assert.equal(h.modelEditConflicts(edits[h.modelIdentityKey(identity)], remoteMatchingDraft), true)
  assert.equal(Object.keys(edits).length, 1, 'A refresh must not silently drop a stale baseline even if it now matches the user draft')
})

test('validation rejects conflicting aliases and invalid capacity without changing drafts', () => {
  const platform = platformFixture()
  const selection = { platformId: platform.id, model: 'real-a' }
  for (const patch of [{ aliases: 'real-b' }, { aliases: 'bad/name' }, { maxContextTokens: '0' }, { maxContextTokens: '2.5' }, { maxContextTokens: '100000001' }, { maxContextTokens: 'NaN' }]) {
    const edits = h.updateModelEdit({}, platform, selection.model, patch)
    const before = plain(edits)
    assert.equal(h.modelSaveRequest(platform, selection, edits[h.modelIdentityKey(selection)]).ok, false)
    assert.deepEqual(plain(edits), before)
  }
})

test('deep links keep an explicit deleted owner instead of selecting the same model elsewhere', () => {
  const otherOwner = platformFixture({ id: 'other-owner', models: ['same'] })
  const selection = h.initialModelSelection([otherOwner], true, filter({ platformId: 'deleted-owner' }), 'same')
  assert.deepEqual(plain(selection), { platformId: 'deleted-owner', platformName: '已移除的平台', model: 'same' })
  assert.deepEqual(plain(h.initialModelSelection([otherOwner], true, filter(), 'same')), { platformId: 'other-owner', platformName: otherOwner.name, model: 'same' })
  assert.deepEqual(plain(h.initialModelSelection([otherOwner], true, filter({ platformId: 'other-owner' }), 'missing-model')), { platformId: 'other-owner', platformName: otherOwner.name, model: 'missing-model' })
})

test('initial selection respects catalog filters only when no model is explicitly requested', () => {
  const first = platformFixture({ id: 'first-owner', enabled: false })
  const second = platformFixture({ id: 'second-owner', models: ['visible'] })
  assert.deepEqual(plain(h.initialModelSelection([first, second], false, filter({ availableOnly: true }), null)), { platformId: second.id, platformName: second.name, model: 'visible' })
  assert.equal(h.initialModelSelection([first, second], false, filter({ query: 'not-in-catalog' }), null), null)
  assert.deepEqual(plain(h.initialModelSelection([first, second], false, filter({ query: 'not-in-catalog', availableOnly: true, platformId: first.id }), 'real-a')), { platformId: first.id, platformName: first.name, model: 'real-a' })
})

test('an externally deleted platform draft cannot migrate to a duplicate owner and can recover its baseline', () => {
  const owner = platformFixture({ models: ['same'], modelAliases: [{ model: 'same', aliases: ['saved-name'], showOriginal: false, maxContextTokens: 64000 }] })
  const identity = { platformId: owner.id, model: 'same' }
  const edits = h.updateModelEdit({}, owner, identity.model, { aliases: 'retained-draft', maxContextTokens: '128000' })
  const baseline = plain(edits)
  const duplicate = platformFixture({ id: 'another-owner', models: ['same'], modelAliases: [{ model: 'same', aliases: ['other-saved'], showOriginal: true, maxContextTokens: 1000000 }] })
  const missing = h.missingModelEdits(edits, [duplicate])
  assert.equal(missing.length, 1)
  assert.equal(missing[0].platformId, owner.id)
  assert.equal(h.modelSaveRequest(duplicate, identity, missing[0]).ok, false)
  assert.deepEqual(plain(edits), baseline, 'A failed save request does not remove or mutate a deleted owner draft')
  const restored = { ...owner, modelAliases: [{ model: 'same', aliases: ['remote-restored'], showOriginal: true, maxContextTokens: 256000 }] }
  assert.equal(h.missingModelEdits(edits, [duplicate, restored]).length, 0)
  const request = h.modelSaveRequest(restored, identity, edits[h.modelIdentityKey(identity)])
  assert.equal(request.ok, true)
  assert.deepEqual(plain(request.update.expectedAliases), ['saved-name'])
  assert.equal(request.update.expectedShowOriginal, false)
  assert.equal(request.update.expectedMaxContextTokens, 64000)
  assert.deepEqual(plain(edits), baseline)
})

test('validation failure keeps every draft and a corrected retry uses the original baseline', () => {
  const owner = platformFixture({ modelAliases: [{ model: 'real-a', aliases: ['saved-name'], showOriginal: false, maxContextTokens: 64000 }] })
  const identity = { platformId: owner.id, model: 'real-a' }
  const another = { platformId: owner.id, model: 'real-b' }
  let edits = h.updateModelEdit({}, owner, identity.model, { aliases: 'invalid/name', maxContextTokens: '128000' })
  edits = h.updateModelEdit(edits, owner, another.model, { aliases: 'another-draft' })
  const beforeFailure = plain(edits)
  const failure = h.modelSaveRequest(owner, identity, edits[h.modelIdentityKey(identity)])
  assert.equal(failure.ok, false)
  assert.ok(failure.error.length > 0)
  assert.deepEqual(plain(edits), beforeFailure)
  const refreshed = { ...owner, modelAliases: [{ model: 'real-a', aliases: ['externally-changed'], showOriginal: true, maxContextTokens: 256000 }] }
  const corrected = h.updateModelEdit(edits, refreshed, identity.model, { aliases: 'corrected-name' })
  const retry = h.modelSaveRequest(refreshed, identity, corrected[h.modelIdentityKey(identity)])
  assert.equal(retry.ok, true)
  assert.deepEqual(plain(retry.update.expectedAliases), ['saved-name'])
  assert.equal(retry.update.expectedShowOriginal, false)
  assert.equal(retry.update.expectedMaxContextTokens, 64000)
  assert.equal(corrected[h.modelIdentityKey(another)].draft.aliases, 'another-draft')
})

test('draft name preview respects the global alias switch and original-name toggle', () => {
  const draft = { aliases: 'alias-one\nalias-two', showOriginal: false, maxContextTokens: '' }
  assert.deepEqual(plain(h.draftPublicNames('real-a', draft, false)), ['real-a'])
  assert.deepEqual(plain(h.draftPublicNames('real-a', draft, true)), ['alias-one', 'alias-two'])
  assert.deepEqual(plain(h.draftPublicNames('real-a', { ...draft, showOriginal: true }, true)), ['alias-one', 'alias-two', 'real-a'])
  assert.deepEqual(plain(h.draftPublicNames('real-a', { ...draft, aliases: '' }, true)), [])
})
