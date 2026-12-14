import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectVersion } from './project-version.mjs'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const release = resolve(process.argv[2] || join(project, 'release', projectVersion))
const results = []
function run(script, args = [], target = 'inspection') {
  console.log(`\nVERIFY ${target}: ${script}`)
  execFileSync(process.execPath, [join(project, 'tests', script), ...args], { cwd: project, stdio: 'inherit', timeout: 300000 })
  results.push({ target, script, success: true })
}
run('inspect-release.mjs', [release])
if (process.argv.includes('--reuse-inspection')) {
  for (const label of ['installer', 'portable']) {
    const prior = JSON.parse(readFileSync(join(project, 'test-results', `v${projectVersion}-${label}-extraction.json`), 'utf8'))
    const stored = relative(join(project, 'test-results'), prior.appDirectory)
    assert(stored && !stored.startsWith('..') && !isAbsolute(stored))
    run('inspect-release.mjs', [release, prior.appDirectory, label])
  }
} else {
  run('extract-installer.mjs', [release, 'installer'])
  run('extract-portable.mjs', [release, 'portable'])
}
const extraction = JSON.parse(readFileSync(join(project, 'test-results', `v${projectVersion}-installer-extraction.json`), 'utf8'))
const location = relative(join(project, 'test-results'), extraction.appDirectory)
assert(location && !location.startsWith('..') && !isAbsolute(location), 'Installer payload must stay in its fresh test directory')
const installed = join(extraction.appDirectory, 'Keyhide.exe')
const portable = join(release, `Keyhide-Portable-${projectVersion}.exe`)
for (const [label, executable] of [['installer-payload', installed], ['portable-launcher', portable]]) {
  run('startup-lifecycle.mjs', [executable], label)
  run('theme-desktop.mjs', [executable, ...(label === 'portable-launcher' ? ['--portable'] : [])], label)
  run('log-errors-desktop.mjs', [executable], label)
  run('protocol-desktop.mjs', [executable], label)
  run('conversion-compat-desktop.mjs', [executable], label)
  run('full-protocol-desktop.mjs', [executable], label)
  if (label === 'installer-payload') run('desktop-smoke.mjs', [executable], label)
}
writeFileSync(join(release, 'verification.json'), JSON.stringify({ success: true, version: projectVersion, installerPayload: installed, portableLauncher: portable, checks: results, method: 'Fresh extraction, byte/version/icon inspection, actual isolated executable launches; synthetic credentials and loopback upstreams only.' }, null, 2), { flag: 'wx' })
console.log(`PASS all Windows ${projectVersion} package acceptance checks`)
