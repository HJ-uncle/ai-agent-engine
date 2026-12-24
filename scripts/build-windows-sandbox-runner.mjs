#!/usr/bin/env node
/**
 * Compile `src/core/command-jobs/assets/aether-sandbox-runner.cs` using Windows built-in
 * .NET Framework 4.x x64 `csc.exe`, compute its SHA-256 digest, write `.sha256`,
 * and optionally sync `PACKAGED_SANDBOX_RUNNER_SHA256` / `dist/` copies.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const assetsDir = path.join(root, 'src/core/command-jobs/assets')
const csPath = path.join(assetsDir, 'aether-sandbox-runner.cs')
const exePath = path.join(assetsDir, 'aether-sandbox-runner.exe')
const shaPath = path.join(assetsDir, 'aether-sandbox-runner.sha256')

if (process.platform !== 'win32') {
  console.error('build-windows-sandbox-runner.mjs must run on Windows (win32).')
  process.exit(1)
}

const cscCandidates = [
  process.env.AETHER_CSC_PATH,
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
].filter(Boolean)

const cscPath = cscCandidates.find(candidate => fs.existsSync(candidate))
if (!cscPath) {
  console.error('Unable to locate .NET Framework csc.exe. Set AETHER_CSC_PATH or install .NET Framework 4.x.')
  process.exit(1)
}

const tmpExe = `${exePath}.build.${process.pid}.tmp`
const res = spawnSync(
  cscPath,
  [
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    `/out:${tmpExe}`,
    csPath,
  ],
  { cwd: assetsDir, stdio: 'inherit', windowsHide: true },
)

if (res.error) {
  fs.rmSync(tmpExe, { force: true })
  throw res.error
}
if (res.status !== 0) {
  fs.rmSync(tmpExe, { force: true })
  process.exit(res.status ?? 1)
}

const bytes = fs.readFileSync(tmpExe)
const digest = createHash('sha256').update(bytes).digest('hex')

fs.renameSync(tmpExe, exePath)
fs.writeFileSync(shaPath, `${digest}  aether-sandbox-runner.exe\n`, 'utf8')

// Run both v1 and v2 self-tests immediately against the newly built binary.
for (const ver of ['1', '2']) {
  const probe = spawnSync(exePath, ['--protocol-version', ver, '--self-test'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (probe.status !== 0) {
    console.error(`Self-test failed for protocol v${ver} (exit=${probe.status}):\n${probe.stderr || probe.stdout}`)
    process.exit(1)
  }
  console.log(`[self-test v${ver}] ${probe.stdout.trim()}`)
}

console.log(`Built ${exePath}`)
console.log(`SHA-256: ${digest}`)
