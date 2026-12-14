import assert from 'node:assert/strict'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { projectVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const release = resolve(process.argv[2] || join(project, 'release', projectVersion))
const sevenZip = join(project, 'node_modules', 'electron-winstaller', 'vendor', '7z-x64.exe')
const output = await mkdtemp(join(project, 'test-results', 'installer-payload-'))
const archiveDirectory = join(output, 'archive')
const appDirectory = join(output, 'application')
const listing = execFileSync(sevenZip, ['l', '-slt', join(release, `Keyhide-Setup-${projectVersion}.exe`)], { cwd: project, encoding: 'utf8', timeout: 60000 })
const entry = listing.split(/\r?\n/).find(line => /^Path = /.test(line) && /app-64\.7z$/.test(line))?.slice(7)
assert(entry, 'Installer does not contain the x64 application archive')
execFileSync(sevenZip, ['x', join(release, `Keyhide-Setup-${projectVersion}.exe`), entry, `-o${archiveDirectory}`, '-y'], { cwd: project, stdio: 'inherit', timeout: 60000 })
async function findArchive(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isFile() && entry.name === 'app-64.7z') return path
    if (entry.isDirectory()) { const found = await findArchive(path); if (found) return found }
  }
}
const archive = await findArchive(archiveDirectory)
assert(archive)
execFileSync(sevenZip, ['x', archive, `-o${appDirectory}`, '-y'], { cwd: project, stdio: 'inherit', timeout: 60000 })
const label = process.argv[3] || 'installer'
assert.match(label, /^[a-z0-9-]+$/i)
execFileSync(process.execPath, [join(project, 'tests', 'inspect-release.mjs'), release, appDirectory, label], { cwd: project, stdio: 'inherit', timeout: 60000 })
await writeFile(join(project, 'test-results', `v${projectVersion}-${label}-extraction.json`), JSON.stringify({ output, archive, appDirectory }, null, 2))
console.log(`Installer payload: ${appDirectory}`)
