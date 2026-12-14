import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { projectVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const release = resolve(process.argv[2])
const label = process.argv[3]
assert.match(label, /^[a-z0-9-]+$/i)
const sevenZip = join(project, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe')
const output = await mkdtemp(join(project, 'test-results', 'portable-payload-'))
const appDirectory = join(output, 'application')
// Extract into a fresh directory; never execute the NSIS launcher during inspection.
execFileSync(sevenZip, ['x', join(release, `Keyhide-Portable-${projectVersion}.exe`), `-o${appDirectory}`, '-y'], { cwd: project, stdio: 'inherit', timeout: 60000 })
execFileSync(process.execPath, [join(project, 'tests', 'inspect-release.mjs'), release, appDirectory, label], { cwd: project, stdio: 'inherit', timeout: 60000 })
await writeFile(join(project, 'test-results', `v${projectVersion}-${label}-extraction.json`), JSON.stringify({ output, appDirectory }, null, 2))
console.log(`Portable payload: ${appDirectory}`)
