import assert from 'node:assert/strict'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { projectVersion } from './project-version.mjs'

const project = resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire(join(project, 'package.json'))
const asar = require('@electron/asar')
const { NtExecutable, NtExecutableResource, Resource, Data } = require('resedit')
const release = resolve(process.argv[2] || join(project, 'release', projectVersion))
const appDirectory = resolve(process.argv[3] || join(release, 'win-unpacked'))
const label = process.argv[4] || 'win-unpacked'
assert.match(label, /^[a-z0-9-]+$/i)
const expected = JSON.parse(await readFile(join(project, 'package.json'), 'utf8'))
assert.equal(expected.build.extraMetadata.version, projectVersion)
const archive = join(appDirectory, 'resources', 'app.asar')
const embedded = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'))
assert.equal(embedded.version, projectVersion)
assert.equal(embedded.main, expected.main)
const hashes = []
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function verifyTree(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await verifyTree(path)
    else if (entry.isFile()) {
      const name = relative(project, path).replaceAll('\\', '/')
      const built = await readFile(path)
      const packed = asar.extractFile(archive, relative(project, path))
      assert.equal(sha256(packed), sha256(built), `Packaged bytes differ: ${name}`)
      hashes.push({ path: name, bytes: built.length, sha256: sha256(built) })
    } else throw new Error(`Unexpected non-file source entry: ${path}`)
  }
}
await verifyTree(join(project, 'out'))
await verifyTree(join(project, 'resources'))
const main = asar.extractFile(archive, join('out', 'main', 'index.js')).toString('utf8')
const serverStart = main.indexOf('function createServer()')
assert(serverStart >= 0, 'Built proxy server factory is missing')
for (const dependency of ['fastify', '@fastify/cors']) {
  assert(main.indexOf(`require("${dependency}")`) > serverStart, `${dependency} must not load before the proxy server factory`)
}
const runtime = asar.getRawHeader(archive).header.files.node_modules.files
for (const dependency of ['fastify', 'zod']) assert(runtime[dependency], `Missing runtime dependency ${dependency}`)
assert(runtime['@fastify']?.files?.cors, 'Missing optional CORS runtime dependency')
for (const dependency of ['lucide-react', 'react-router-dom', 'zustand', 'clsx', 'react', 'react-dom']) {
  assert.equal(runtime[dependency], undefined, `Bundled renderer dependency must not be shipped again: ${dependency}`)
}
assert.match(main, /setPath\(["']userData["'],\s*process\.env\.KEYHIDE_USER_DATA_DIR\)/)
assert.match(main, /KEYHIDE_USER_DATA_DIR[\s\S]{0,180}["']data["']/)

const brandIcons = Data.IconFile.from(await readFile(join(project, 'resources', 'icon.ico'))).icons.map(icon => ({
  width: icon.width || 256,
  height: icon.height || 256,
  sha256: sha256(Buffer.from(icon.data.isRaw() ? icon.data.bin : icon.data.generate()))
}))
const executables = []
for (const path of [join(release, `Keyhide-Setup-${projectVersion}.exe`), join(release, `Keyhide-Portable-${projectVersion}.exe`), join(appDirectory, 'Keyhide.exe')]) {
  const bytes = await readFile(path)
  assert.equal(bytes.subarray(0, 2).toString(), 'MZ')
  const executable = NtExecutable.from(bytes)
  const entries = NtExecutableResource.from(executable).entries
  const versions = Resource.VersionInfo.fromEntries(entries)
  assert(versions.length, `No PE version resource: ${path}`)
  const strings = versions.flatMap(info => info.getAllLanguagesForStringValues().map(language => info.getStringValues(language)))
  const baseVersion = projectVersion.replace(/-.*$/, '')
  const expectedProductVersions = new Set([projectVersion, ...(baseVersion.split('.').length === 3 ? [`${baseVersion}.0`] : [])])
  assert(strings.some(values => expectedProductVersions.has(values.ProductVersion)), `Wrong PE product version: ${path}`)
  assert(strings.some(values => values.FileVersion === projectVersion), `Wrong PE file version: ${path}`)
  const iconGroups = Resource.IconGroupEntry.fromEntries(entries).map(group => ({
    id: group.id,
    language: group.lang,
    icons: group.icons.map(icon => {
      const entry = entries.find(entry => entry.type === 3 && entry.id === icon.iconID && entry.lang === group.lang)
      assert(entry, `Missing PE icon payload: ${path} / ${icon.iconID}`)
      assert.equal(entry.bin.byteLength, icon.dataSize)
      return { width: icon.width || 256, height: icon.height || 256, sha256: sha256(Buffer.from(entry.bin)) }
    })
  }))
  assert(iconGroups.length, `No PE icon group: ${path}`)
  for (const group of iconGroups) {
    assert.equal(group.icons.length, brandIcons.length, `Incomplete brand icon group: ${path}`)
    for (const expectedIcon of brandIcons) {
      assert(group.icons.some(icon => icon.width === expectedIcon.width && icon.height === expectedIcon.height && icon.sha256 === expectedIcon.sha256), `Wrong brand icon at ${expectedIcon.width}px: ${path}`)
    }
  }
  executables.push({ path: relative(project, path).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha256(bytes), versions: strings, iconGroups })
}
const result = { success: true, version: projectVersion, label, applicationDirectory: appDirectory, archiveSha256: sha256(await readFile(archive)), verifiedFiles: hashes, executables }
const resultPath = join(project, 'test-results', `v${projectVersion}-package-inspection-${label}.json`)
await writeFile(resultPath, JSON.stringify(result, null, 2))
console.log(`PASS ${hashes.length} packaged source/resource files match the final build byte-for-byte`)
console.log(`PASS embedded package and all PE product versions are ${projectVersion}`)
console.log(`PASS all executable icon groups match the ${brandIcons.length}-size brand ICO byte-for-byte`)
console.log(`Inspection result: ${resultPath}`)
