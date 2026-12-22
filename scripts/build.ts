import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createBuildManifest } from '../src/runtime/build-identity.js'
import { captureBuildSource, verifySourceSnapshot } from '../src/runtime/source-change-protocol.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const patched = spawnSync(process.execPath, [path.join(root, 'scripts/apply-node-pty-patch.mjs'), '--root', root], {
  cwd: root, stdio: 'inherit', windowsHide: true,
})
if (patched.error) throw patched.error
if (patched.status !== 0) process.exit(patched.status ?? 1)
const sourceSnapshot = captureBuildSource(root)
const before = createBuildManifest(root)
const directory = path.join(root, 'dist/runtime')
// A failed or interrupted build must not leave an old manifest certifying partially replaced output.
rmSync(path.join(directory, 'build-manifest.json'), { force: true })
const result = spawnSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmitOnError'], {
  cwd: root, stdio: 'inherit', windowsHide: true,
})
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
// Fail before certifying the build if optional native dependencies were omitted on this host.
if (existsSync(path.join(root, 'src/core/image-generation'))) {
  const decoder = await import(pathToFileURL(path.join(root, 'dist/core/image-generation/verified-output.js')).href)
  await decoder.verifyImageDecoderRuntime()
}
// tsc does not emit .mjs assets. TerminalManager launches this file beside
// dist/terminal/index.js, so plain engine builds must ship it as well as SDK builds.
const shellAsset = path.join(root, 'dist/terminal/workspace-shell.mjs')
mkdirSync(path.dirname(shellAsset), { recursive: true })
copyFileSync(path.join(root, 'src/terminal/workspace-shell.mjs'), shellAsset)
copyFileSync(path.join(root,'src/api/http/admin/icon.png'), path.join(root,'dist/api/http/admin/icon.png'))
// Git jobs require the build-time packaged supervisor; tsc does not copy assets.
const supervisorAssets=path.join(root,'dist/workspace/assets')
mkdirSync(supervisorAssets,{recursive:true})
for(const name of ['repository-supervisor.exe','repository-supervisor.sha256','repository-supervisor.cs','repository-supervisor-linux-amd64','repository-supervisor-linux-amd64.sha256','repository-supervisor-linux.go']) {
  const source = path.join(root, 'src/workspace', name.endsWith('.go') ? name : `assets/${name}`)
  const destination = path.join(supervisorAssets, name)
  // An existing desktop may hold the audited native helper open. Rebuilding
  // identical bytes must not replace its inode or require stopping that app.
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) copyFileSync(source, destination)
  if (name === 'repository-supervisor-linux-amd64') {
    chmodSync(destination, 0o755)
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(`${source}.sha256`, 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error('Linux Git supervisor integrity check failed during build')
  }
}
// Windows command jobs require the build-time packaged Job Object supervisor and OS sandbox runner; tsc does not copy assets.
const commandSupervisorAssets = path.join(root, 'dist/core/command-jobs/assets')
mkdirSync(commandSupervisorAssets, { recursive: true })
for (const name of [
  'command-supervisor.exe',
  'command-supervisor.sha256',
  'command-supervisor.cs',
  'aether-sandbox-runner.exe',
  'aether-sandbox-runner.sha256',
  'aether-sandbox-runner.cs',
]) {
  const source = path.join(root, 'src/core/command-jobs/assets', name)
  const destination = path.join(commandSupervisorAssets, name)
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) copyFileSync(source, destination)
  if (name === 'command-supervisor.exe' || name === 'aether-sandbox-runner.exe') {
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(path.join(root, 'src/core/command-jobs/assets', name.replace(/\.exe$/, '.sha256')), 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error(`Windows command asset integrity check failed during build: ${name}`)
  }
}
// Controlled Windows Desktop CUA helper assets; tsc does not copy native executables.
const desktopCuaAssets = path.join(root, 'dist/tools/desktop/assets')
mkdirSync(desktopCuaAssets, { recursive: true })
for (const name of [
  'aether-desktop-cua.exe',
  'aether-desktop-cua.sha256',
  'aether-desktop-cua.cs',
]) {
  const source = path.join(root, 'src/tools/desktop/assets', name)
  const destination = path.join(desktopCuaAssets, name)
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) copyFileSync(source, destination)
  if (name === 'aether-desktop-cua.exe') {
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(path.join(root, 'src/tools/desktop/assets', 'aether-desktop-cua.sha256'), 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error(`Windows desktop CUA asset integrity check failed during build: ${name}`)
  }
}
// Skill Markdown and references are runtime assets, included under dist/**.
cpSync(path.join(root, 'src/skills/builtin'), path.join(root, 'dist/skills/builtin'), { recursive: true })
const after = createBuildManifest(root)
const sourceCheck = verifySourceSnapshot(sourceSnapshot)
if (sourceCheck.changed || after.buildId !== before.buildId) {
  throw new Error('SOURCE_CHANGED_DURING_BUILD: engine sources changed during compilation; choose pause, recheck, rebuild, or explicit skip before using this artifact')
}
mkdirSync(directory, { recursive: true })
copyFileSync(path.join(root, 'node_modules/node-pty/.aether-node-pty-patch.json'), path.join(directory, 'dependency-patches.json'))
const temporary = path.join(directory, `build-manifest.${process.pid}.tmp`)
writeFileSync(temporary, JSON.stringify(after, null, 2) + '\n', 'utf8')
renameSync(temporary, path.join(directory, 'build-manifest.json'))
console.log(`Engine build: ${after.version} ${after.buildId}`)
