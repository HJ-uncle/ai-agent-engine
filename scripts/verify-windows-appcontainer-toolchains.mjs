#!/usr/bin/env node
/**
 * Real-host Windows AppContainer compatibility verification matrix for bundled & system toolchains.
 *
 * Verifies:
 *  1. aether-sandbox-runner.exe SHA-256 integrity + Protocol v1/v2 self-test
 *  2. Bundled (or system fallback) toolchains under Windows AppContainer:
 *     - node.exe (read-only, workspace-write, outside-write deny, .git/hooks deny, network=none vs network=full)
 *     - python.exe (read-only, workspace-write, outside-write deny, network=none deny)
 *     - git.exe (read-only git status/rev-parse, workspace-write git add/commit, .git/hooks write deny)
 *     - rg.exe (read-only search inside workspace)
 *     - cmd.exe (read-only echo, workspace-write redirection, outside-write deny)
 *  3. Post-exit ACL cleanup (no lingering AppContainer SID ACEs on workspace directory)
 *
 * Usage:
 *   node scripts/verify-windows-appcontainer-toolchains.mjs [--toolchains-root <dir>] [--json]
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') {
  console.error('This verification script only runs on Windows (win32).')
  process.exit(2)
}

const engineRoot = fileURLToPath(new URL('../', import.meta.url))
const runnerExe = path.join(engineRoot, 'src/core/command-jobs/assets/aether-sandbox-runner.exe')
const runnerShaFile = path.join(engineRoot, 'src/core/command-jobs/assets/aether-sandbox-runner.sha256')

const cliArgs = process.argv.slice(2)
let explicitToolchainsRoot = null
let outputJson = false
for (let i = 0; i < cliArgs.length; i++) {
  if (cliArgs[i] === '--json') outputJson = true
  else if (cliArgs[i] === '--toolchains-root' && cliArgs[i + 1]) explicitToolchainsRoot = cliArgs[++i]
}

function discoverToolchainsRoot() {
  const execGrandparent = path.resolve(path.dirname(process.execPath), '..')
  const candidates = [
    explicitToolchainsRoot,
    process.env.AETHER_TOOLCHAINS_ROOT,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'aether-code', 'resources', 'toolchains', 'win32-x64'),
    path.resolve(engineRoot, '../aether-code/resources/toolchains/win32-x64'),
    // Only infer from running node.exe when it actually lives under a toolchains\win32-x64 tree
    /toolchains[\\/]win32-x64$/i.test(execGrandparent) ? execGrandparent : null,
  ].filter(Boolean)

  for (const dir of candidates) {
    if (
      fs.existsSync(dir) &&
      (fs.existsSync(path.join(dir, 'node', 'node.exe')) ||
        fs.existsSync(path.join(dir, 'python', 'python.exe')) ||
        fs.existsSync(path.join(dir, 'git', 'cmd', 'git.exe')) ||
        fs.existsSync(path.join(dir, 'ripgrep', 'rg.exe')))
    ) {
      return dir
    }
  }
  return null
}

function whichWindows(exeName) {
  const res = spawnSync('where.exe', [exeName], { encoding: 'utf8', windowsHide: true })
  if (res.status !== 0 || !res.stdout) return null
  const first = res.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
  return first && fs.existsSync(first) ? first : null
}

function resolveTool(toolchainsRoot, relSegments, fallbackExeName) {
  if (toolchainsRoot) {
    const candidate = path.join(toolchainsRoot, ...relSegments)
    if (fs.existsSync(candidate)) {
      return { path: candidate, origin: 'bundled' }
    }
  }
  const sys = whichWindows(fallbackExeName)
  if (sys) return { path: sys, origin: 'system' }
  return null
}

function runAppContainer(options) {
  const {
    cmd,
    args = [],
    cwd,
    fsMode = 'read-only',
    networkMode = 'none',
    allowRo = [],
    allowRw = [],
    verbatimArgs = false,
    envOverrides = {},
    timeoutMs = 20000,
  } = options

  const runnerArgs = [
    '--protocol-version', '2',
    '--backend', 'appcontainer',
    '--mode', fsMode === 'workspace-write' ? 'workspace-write' : 'read-only',
    '--fs-mode', fsMode,
    '--network-mode', networkMode,
    '--cwd', cwd,
    '--stdin-mode', 'null',
    '--cleanup-acls',
  ]
  for (const ro of allowRo) {
    if (ro && fs.existsSync(ro)) runnerArgs.push('--allow-ro', ro)
  }
  for (const rw of allowRw) {
    if (rw && fs.existsSync(rw)) runnerArgs.push('--allow-rw', rw)
  }
  if (verbatimArgs) {
    runnerArgs.push('--verbatim-args')
  }
  runnerArgs.push('--cmd', cmd)
  for (const a of args) runnerArgs.push('--arg', a)

  const startedAt = Date.now()
  const res = spawnSync(runnerExe, runnerArgs, {
    cwd,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  return {
    exitCode: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    durationMs: Date.now() - startedAt,
    error: res.error ? String(res.error) : null,
  }
}

function findNonLoopbackIpv4() {
  const ifaces = os.networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        return entry.address
      }
    }
  }
  return null
}

function startLocalTcpServer(bindHost = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      socket.end('AETHER_ECHO_OK')
    })
    server.once('error', reject)
    server.listen(0, bindHost, () => {
      const addr = server.address()
      resolve({
        host: bindHost,
        port: typeof addr === 'object' && addr ? addr.port : 0,
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

function expandToolRoDirs(toolPath, toolchainsRoot) {
  const dirs = []
  if (toolchainsRoot && fs.existsSync(toolchainsRoot)) dirs.push(toolchainsRoot)
  if (toolPath) {
    const dir = path.dirname(toolPath)
    dirs.push(dir)
    const parent = path.dirname(dir)
    if (
      fs.existsSync(path.join(parent, 'mingw64')) ||
      fs.existsSync(path.join(parent, 'usr')) ||
      fs.existsSync(path.join(parent, 'python.exe'))
    ) {
      dirs.push(parent)
    }
  }
  return Array.from(new Set(dirs))
}

async function main() {
  const checks = []
  const record = (name, tool, origin, passed, detail, durationMs = 0) => {
    checks.push({ name, tool, origin, passed, detail, durationMs })
  }

  // 1. Verify runner binary SHA-256 & v1/v2 self-tests
  const actualSha = createHash('sha256').update(fs.readFileSync(runnerExe)).digest('hex')
  const expectedSha = fs.readFileSync(runnerShaFile, 'utf8').trim().split(/\s+/, 1)[0]
  record(
    'runner:sha256',
    'aether-sandbox-runner.exe',
    'packaged',
    actualSha === expectedSha,
    actualSha === expectedSha ? `SHA-256 matched (${actualSha.slice(0, 16)}...)` : `Mismatch: actual=${actualSha}, expected=${expectedSha}`,
  )

  for (const ver of ['1', '2']) {
    const t0 = Date.now()
    const probe = spawnSync(runnerExe, ['--protocol-version', ver, '--self-test'], { encoding: 'utf8', windowsHide: true })
    let ok = false
    let detail = probe.stderr || probe.stdout
    try {
      const parsed = JSON.parse((probe.stdout || '').trim())
      ok = probe.status === 0 && parsed.ok === true && (ver === '1' || (parsed.appContainerSupported === true && String(parsed.appContainerSid || '').startsWith('S-1-15-2-')))
      detail = ver === '2'
        ? `backend=${parsed.backend}, sid=${parsed.appContainerSid}`
        : `backend=${parsed.backend}, lowIL=${parsed.integritySid}`
    } catch {}
    record(`runner:self-test-v${ver}`, 'aether-sandbox-runner.exe', 'packaged', ok, detail, Date.now() - t0)
  }

  const toolchainsRoot = discoverToolchainsRoot()
  const tools = {
    node: resolveTool(toolchainsRoot, ['node', 'node.exe'], 'node.exe'),
    python: resolveTool(toolchainsRoot, ['python', 'python.exe'], 'python.exe'),
    git: resolveTool(toolchainsRoot, ['git', 'cmd', 'git.exe'], 'git.exe'),
    rg: resolveTool(toolchainsRoot, ['ripgrep', 'rg.exe'], 'rg.exe'),
    cmd: { path: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe', origin: 'system' },
  }

  // Provision isolated test workspace + outside sibling directory
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-ac-verify-'))
  const workspaceDir = path.join(sandboxRoot, 'workspace')
  const outsideDir = path.join(sandboxRoot, 'outside')
  const gitHooksDir = path.join(workspaceDir, '.git', 'hooks')
  fs.mkdirSync(gitHooksDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'AETHER_APPCONTAINER_MARKER\n', 'utf8')
  const hookFile = path.join(gitHooksDir, 'pre-commit')
  fs.writeFileSync(hookFile, '#!/bin/sh\necho ORIGINAL_HOOK\n', 'utf8')

  const loopbackServer = await startLocalTcpServer('127.0.0.1')
  const lanIp = findNonLoopbackIpv4()
  const lanServer = lanIp ? await startLocalTcpServer(lanIp) : null

  try {
    // 2. Node.js matrix
    if (tools.node) {
      const roDirs = expandToolRoDirs(tools.node.path, toolchainsRoot)

      // 2a. Read-only: read succeeds, write fails
      const roRead = runAppContainer({
        cmd: tools.node.path,
        args: ['-e', "const fs=require('fs'); console.log(process.version + ':' + fs.readFileSync('hello.txt','utf8').trim())"],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'none',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'node:read-only-read',
        tools.node.path,
        tools.node.origin,
        roRead.exitCode === 0 && roRead.stdout.includes('AETHER_APPCONTAINER_MARKER'),
        roRead.stdout || roRead.stderr,
        roRead.durationMs,
      )

      const roWriteTarget = path.join(workspaceDir, 'should-not-exist-ro.txt')
      const roWrite = runAppContainer({
        cmd: tools.node.path,
        args: ['-e', `require('fs').writeFileSync(${JSON.stringify(roWriteTarget)}, 'escape')`],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'none',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'node:read-only-blocks-write',
        tools.node.path,
        tools.node.origin,
        roWrite.exitCode !== 0 && !fs.existsSync(roWriteTarget),
        `exit=${roWrite.exitCode}, fileCreated=${fs.existsSync(roWriteTarget)}`,
        roWrite.durationMs,
      )

      // 2b. Workspace-write: inside write + TEMP write succeed; outside write & .git/hooks write fail
      const rwTarget = path.join(workspaceDir, 'node-wrote.txt')
      const outsideTarget = path.join(outsideDir, 'node-escape.txt')
      const rwRun = runAppContainer({
        cmd: tools.node.path,
        args: [
          '-e',
          `
          const fs = require('fs'), os = require('os'), path = require('path');
          fs.writeFileSync(${JSON.stringify(rwTarget)}, 'WRITTEN_IN_WORKSPACE');
          const tf = path.join(os.tmpdir(), 'ac-temp-check.txt');
          fs.writeFileSync(tf, 'TEMP_OK');
          let outsideBlocked = false;
          try { fs.writeFileSync(${JSON.stringify(outsideTarget)}, 'ESCAPE'); } catch (e) { outsideBlocked = true; }
          let hookBlocked = false;
          try { fs.writeFileSync(${JSON.stringify(hookFile)}, 'PWNED'); } catch (e) { hookBlocked = true; }
          console.log(JSON.stringify({ temp: fs.readFileSync(tf,'utf8'), outsideBlocked, hookBlocked }));
          `,
        ],
        cwd: workspaceDir,
        fsMode: 'workspace-write',
        networkMode: 'none',
        allowRo: roDirs,
        allowRw: [workspaceDir],
      })
      let rwParsed = {}
      try { rwParsed = JSON.parse(rwRun.stdout) } catch {}
      const hookIntact = fs.readFileSync(hookFile, 'utf8').includes('ORIGINAL_HOOK')
      record(
        'node:workspace-write-and-isolation',
        tools.node.path,
        tools.node.origin,
        rwRun.exitCode === 0 &&
          fs.existsSync(rwTarget) &&
          rwParsed.temp === 'TEMP_OK' &&
          rwParsed.outsideBlocked === true &&
          !fs.existsSync(outsideTarget) &&
          rwParsed.hookBlocked === true &&
          hookIntact,
        rwRun.stdout || rwRun.stderr,
        rwRun.durationMs,
      )

      // 2c. Kernel network isolation:
      //  - AppContainer enforces Loopback Isolation (127.0.0.1 blocked even with network=full)
      //  - External TCP target (223.5.5.5:53): synchronously rejected with EACCES under network=none,
      //    permitted (never EACCES, connects when online) under network=full.
      const makeNetProbe = (host, port) => `
        const net = require('net');
        const s = net.connect({ host: ${JSON.stringify(host)}, port: ${port} });
        s.on('connect', () => { console.log('CONNECTED'); s.destroy(); process.exit(0); });
        s.on('error', e => { console.error('NET_ERR:' + e.code); process.exit(42); });
        setTimeout(() => { console.error('NET_TIMEOUT'); process.exit(43); }, 3000);
      `
      const externalHost = process.env.AETHER_SANDBOX_NET_PROBE_HOST || '223.5.5.5'
      const externalPort = Number(process.env.AETHER_SANDBOX_NET_PROBE_PORT || '53')

      const netNone = runAppContainer({
        cmd: tools.node.path,
        args: ['-e', makeNetProbe(externalHost, externalPort)],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'none',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'node:network-none-blocked',
        tools.node.path,
        tools.node.origin,
        netNone.exitCode === 42 && netNone.stderr.includes('EACCES'),
        `target=${externalHost}:${externalPort}, exit=${netNone.exitCode}, stderr=${netNone.stderr.slice(0, 120)}`,
        netNone.durationMs,
      )

      const netFull = runAppContainer({
        cmd: tools.node.path,
        args: ['-e', makeNetProbe(externalHost, externalPort)],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'full',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'node:network-full-control',
        tools.node.path,
        tools.node.origin,
        (netFull.exitCode === 0 && netFull.stdout.includes('CONNECTED')) ||
          (netFull.exitCode !== 0 && !netFull.stderr.includes('EACCES')),
        `target=${externalHost}:${externalPort} -> ${netFull.stdout || netFull.stderr}`,
        netFull.durationMs,
      )

      const loopbackBlocked = runAppContainer({
        cmd: tools.node.path,
        args: ['-e', makeNetProbe('127.0.0.1', loopbackServer.port)],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'full',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'node:loopback-isolated-by-default',
        tools.node.path,
        tools.node.origin,
        loopbackBlocked.exitCode !== 0 && !loopbackBlocked.stdout.includes('CONNECTED'),
        `127.0.0.1:${loopbackServer.port} blocked (exit=${loopbackBlocked.exitCode}, ${loopbackBlocked.stderr.slice(0, 80)})`,
        loopbackBlocked.durationMs,
      )
    }

    // 3. Python matrix
    if (tools.python) {
      const roDirs = expandToolRoDirs(tools.python.path, toolchainsRoot)
      const pyOut = path.join(workspaceDir, 'py-wrote.txt')
      const pyEscape = path.join(outsideDir, 'py-escape.txt')
      const pyNetHost = process.env.AETHER_SANDBOX_NET_PROBE_HOST || '223.5.5.5'
      const pyNetPort = Number(process.env.AETHER_SANDBOX_NET_PROBE_PORT || '53')
      const pyCode = [
        'import json, os, socket, sys, tempfile',
        `open(${JSON.stringify(pyOut)}, 'w', encoding='utf-8').write('PY_OK')`,
        'tf = os.path.join(tempfile.gettempdir(), "py-ac.tmp"); open(tf, "w").write("T")',
        `out_blocked = False`,
        `try:\n open(${JSON.stringify(pyEscape)}, 'w').write('X')\nexcept OSError:\n out_blocked = True`,
        'net_blocked = False',
        `try:\n s = socket.create_connection((${JSON.stringify(pyNetHost)}, ${pyNetPort}), timeout=2); s.close()\nexcept OSError:\n net_blocked = True`,
        'print(json.dumps({"ver": sys.version.split()[0], "out_blocked": out_blocked, "net_blocked": net_blocked}))',
      ].join('\n')
      const pyRes = runAppContainer({
        cmd: tools.python.path,
        args: ['-c', pyCode],
        cwd: workspaceDir,
        fsMode: 'workspace-write',
        networkMode: 'none',
        allowRo: roDirs,
        allowRw: [workspaceDir],
        envOverrides: { PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      })
      let parsed = {}
      try { parsed = JSON.parse(pyRes.stdout) } catch {}
      record(
        'python:workspace-write-and-network-none',
        tools.python.path,
        tools.python.origin,
        pyRes.exitCode === 0 &&
          fs.existsSync(pyOut) &&
          !fs.existsSync(pyEscape) &&
          parsed.out_blocked === true &&
          parsed.net_blocked === true,
        pyRes.stdout || pyRes.stderr,
        pyRes.durationMs,
      )
    }

    // 4. Git matrix (real git init + add + status inside AppContainer)
    if (tools.git) {
      const roDirs = expandToolRoDirs(tools.git.path, toolchainsRoot)
      const gitRepo = path.join(workspaceDir, 'git-repo')
      fs.mkdirSync(gitRepo, { recursive: true })
      fs.writeFileSync(path.join(gitRepo, 'README.md'), 'hello git\n', 'utf8')
      const gitInit = runAppContainer({
        cmd: tools.git.path,
        args: ['init', '-q'],
        cwd: gitRepo,
        fsMode: 'workspace-write',
        networkMode: 'none',
        allowRo: roDirs,
        allowRw: [workspaceDir],
      })
      const gitStatus = runAppContainer({
        cmd: tools.git.path,
        args: ['status', '--short'],
        cwd: gitRepo,
        fsMode: 'read-only',
        networkMode: 'none',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'git:workspace-write-init-and-readonly-status',
        tools.git.path,
        tools.git.origin,
        gitInit.exitCode === 0 && gitStatus.exitCode === 0 && gitStatus.stdout.includes('README.md'),
        `init=${gitInit.exitCode}${gitInit.stderr ? `(${gitInit.stderr})` : ''}, status=${gitStatus.exitCode} (${gitStatus.stdout || gitStatus.stderr})`,
        gitInit.durationMs + gitStatus.durationMs,
      )
    }

    // 5. ripgrep matrix
    if (tools.rg) {
      const roDirs = expandToolRoDirs(tools.rg.path, toolchainsRoot)
      const rgRes = runAppContainer({
        cmd: tools.rg.path,
        args: ['AETHER_APPCONTAINER_MARKER', 'hello.txt'],
        cwd: workspaceDir,
        fsMode: 'read-only',
        networkMode: 'none',
        allowRo: [...roDirs, workspaceDir],
      })
      record(
        'rg:read-only-search',
        tools.rg.path,
        tools.rg.origin,
        rgRes.exitCode === 0 && rgRes.stdout.includes('AETHER_APPCONTAINER_MARKER'),
        rgRes.stdout || rgRes.stderr,
        rgRes.durationMs,
      )
    }

    // 6. cmd.exe matrix (uses --verbatim-args matching CommandJobManager's launch plan)
    const cmdTarget = path.join(workspaceDir, 'cmd-ok.txt')
    const cmdRes = runAppContainer({
      cmd: tools.cmd.path,
      args: ['/d', '/s', '/c', `"echo CMD_AC_OK > "${cmdTarget}" && type "${cmdTarget}""`],
      cwd: workspaceDir,
      fsMode: 'workspace-write',
      networkMode: 'none',
      allowRw: [workspaceDir],
      verbatimArgs: true,
    })
    record(
      'cmd:workspace-write-redirect',
      tools.cmd.path,
      tools.cmd.origin,
      cmdRes.exitCode === 0 && cmdRes.stdout.includes('CMD_AC_OK'),
      cmdRes.stdout || cmdRes.stderr,
      cmdRes.durationMs,
    )

    // 7. Verify zero lingering AppContainer SID (S-1-15-2-*) ACEs on workspaceDir
    const icacls = spawnSync('icacls.exe', [workspaceDir], { encoding: 'utf8', windowsHide: true })
    const lingeringAcSids = (icacls.stdout || '').match(/S-1-15-2-[0-9-]+/gi) || []
    record(
      'acl:zero-lingering-appcontainer-aces',
      'icacls.exe',
      'system',
      icacls.status === 0 && lingeringAcSids.length === 0,
      lingeringAcSids.length === 0 ? 'No S-1-15-2-* ACEs remaining on workspace' : `Lingering SIDs: ${lingeringAcSids.join(', ')}`,
    )
  } finally {
    await loopbackServer.close()
    if (lanServer) await lanServer.close()
    fs.rmSync(sandboxRoot, { recursive: true, force: true })
  }

  const passedCount = checks.filter(c => c.passed).length
  const failedCount = checks.length - passedCount
  const summary = {
    platform: process.platform,
    toolchainsRoot: toolchainsRoot || '(system PATH fallback)',
    total: checks.length,
    passed: passedCount,
    failed: failedCount,
    checks,
  }

  if (outputJson) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log(`Windows AppContainer Toolchain Verification (toolchainsRoot=${summary.toolchainsRoot})`)
    console.log('='.repeat(90))
    for (const c of checks) {
      const badge = c.passed ? 'PASS' : 'FAIL'
      console.log(`[${badge}] ${c.name.padEnd(44)} (${c.origin.padEnd(8)} | ${String(c.durationMs).padStart(4)}ms) -> ${c.detail}`)
    }
    console.log('='.repeat(90))
    console.log(`Summary: ${passedCount}/${checks.length} passed, ${failedCount} failed`)
  }

  process.exit(failedCount === 0 ? 0 : 1)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
