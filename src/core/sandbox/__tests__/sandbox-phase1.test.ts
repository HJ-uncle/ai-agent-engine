import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { initDb } from '../../../storage/sqlite/db.js'
import { setSecurityMode } from '../../../security/policy-engine.js'
import { extensionPolicy, getOsSandboxCapabilities } from '../../../security/tool-policy.js'
import { CommandJobManager } from '../../command-jobs/manager.js'
import { runPlugin } from '../../../plugins/runtime.js'
import type { PluginSnapshot } from '../../../plugins/types.js'
import {
  buildBwrapArgs,
  buildLandlockRunnerArgs,
  buildSandboxedExtensionEnv,
  buildSeatbeltProfile,
  collectWindowsAppContainerRoDirs,
  escapeSbplString,
  expandWindowsToolchainRoot,
  isForbiddenSandboxEnvKey,
  resetSandboxRegistryCache,
  resolveExtensionNetworkPolicy,
  resolveWorkspaceSandboxCache,
  setSandboxRegistryOverrideForTests,
} from '../index.js'

describe('Phase 1 unified OS sandbox & extension safe-mode guardrails', () => {
  let tmpDir: string

  beforeAll(async () => {
    await initDb()
  })

  beforeEach(() => {
    resetSandboxRegistryCache()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sandbox-phase1-'))
  })

  afterEach(() => {
    resetSandboxRegistryCache()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('macOS Seatbelt SBPL generator', () => {
    it('generates default-deny read-only and workspace-write profiles with sensitive path denies and .git/hooks protection', () => {
      const ws = '/Users/alice/project'
      const scratch = '/tmp/aether-scratch'
      const cache = '/Users/alice/project/.ae/sandbox-cache'

      const roProfile = buildSeatbeltProfile(
        {
          fsMode: 'read-only',
          networkMode: 'none',
          writableRoots: [ws],
          readableRoots: [ws],
          denyReadPaths: ['/Users/alice/.ssh', '/Users/alice/.aws'],
          cacheDir: cache,
        },
        { scratchDir: scratch, cwd: ws },
      )
      expect(roProfile).toContain('(version 1)')
      expect(roProfile).toContain('(deny default)')
      expect(roProfile).not.toContain(`(allow file-write* (subpath "${ws}"))`)
      expect(roProfile).toContain('(deny file-read* file-write* (subpath "/Users/alice/.ssh"))')
      expect(roProfile).toContain('(deny file-read* file-write* (subpath "/Users/alice/.aws"))')
      expect(roProfile).not.toContain('(allow network*)')

      const rwProfile = buildSeatbeltProfile(
        {
          fsMode: 'workspace-write',
          networkMode: 'proxy-only',
          writableRoots: [ws],
          readableRoots: [ws],
          denyReadPaths: ['/Users/alice/.ssh'],
          cacheDir: cache,
          proxyEndpoint: { kind: 'uds', path: '/tmp/aether-cap.sock' },
        },
        { scratchDir: scratch, cwd: ws },
      )
      expect(rwProfile).toContain(`(allow file-write* (subpath "${ws}"))`)
      expect(rwProfile).toContain(`(allow file-write* (subpath "${cache}"))`)
      expect(rwProfile).toContain(`(deny file-write* (subpath "${path.posix.join(ws, '.git', 'hooks')}"))`)
      expect(rwProfile).toContain('(allow network-outbound (local unix-socket (literal "/private/tmp/aether-cap.sock")))')
    })

    it('escapes quotes/backslashes and rejects NUL bytes in SBPL strings', () => {
      expect(escapeSbplString('/tmp/a"b\\c')).toBe('/tmp/a\\"b\\\\c')
      expect(() => escapeSbplString('/tmp/bad\0path')).toThrow(/NUL/)
    })
  })

  describe('Linux bwrap & Landlock argument builders', () => {
    it('builds minimal bwrap mount namespace without --ro-bind / / and masks sensitive subpaths', () => {
      const existing = new Set([
        '/usr', '/bin', '/lib', '/etc/ssl',
        '/workspace/app', '/workspace/app/.git/hooks',
        '/workspace/app/.ae/sandbox-cache',
        '/tmp/scratch', '/home/dev/.ssh',
      ])
      const args = buildBwrapArgs(
        {
          fsMode: 'workspace-write',
          networkMode: 'proxy-only',
          writableRoots: ['/workspace/app'],
          readableRoots: ['/workspace/app'],
          denyReadPaths: ['/home/dev/.ssh'],
          cacheDir: '/workspace/app/.ae/sandbox-cache',
          proxyEndpoint: { kind: 'uds', path: '/tmp/aether-plug.sock' },
        },
        {
          cwd: '/workspace/app',
          scratchDir: '/tmp/scratch',
          command: '/usr/bin/node',
          args: ['index.mjs'],
          exists: p => existing.has(p),
        },
      )

      // Must never bind entire root filesystem
      for (let i = 0; i < args.length - 2; i++) {
        expect(!(args[i] === '--ro-bind' && args[i + 1] === '/' && args[i + 2] === '/')).toBe(true)
      }
      expect(args).toContain('--unshare-user')
      expect(args).toContain('--unshare-pid')
      expect(args).toContain('--unshare-net')
      expect(args).toContain('--die-with-parent')
      expect(args).toContain('--new-session')
      expect(args.join(' ')).toContain('--bind /workspace/app /workspace/app')
      expect(args.join(' ')).toContain('--ro-bind /workspace/app/.git/hooks /workspace/app/.git/hooks')
      expect(args.join(' ')).toContain('--tmpfs /home/dev/.ssh')
      expect(args.join(' ')).toContain('--bind /tmp/aether-plug.sock /tmp/aether-plug.sock')
    })

    it('builds Landlock runner args for read-only and workspace-write', () => {
      const args = buildLandlockRunnerArgs(
        {
          fsMode: 'workspace-write',
          networkMode: 'none',
          writableRoots: ['/workspace/app'],
          readableRoots: ['/opt/skills'],
          cacheDir: '/workspace/app/.ae/sandbox-cache',
        },
        {
          cwd: '/workspace/app',
          scratchDir: '/tmp/ll-scratch',
          command: 'node',
          args: ['-v'],
        },
      )
      expect(args).toEqual([
        '--fs-mode', 'workspace-write',
        '--network-mode', 'none',
        '--cwd', '/workspace/app',
        '--rw-path', '/tmp/ll-scratch',
        '--ro-path', '/opt/skills',
        '--rw-path', '/workspace/app',
        '--rw-path', '/workspace/app/.ae/sandbox-cache',
        '--', 'node', '-v',
      ])
    })
  })

  describe('Safe-mode env passthrough, workspace cache reuse & network policy', () => {
    it('strips secrets and injection variables even when requested in envAllowlist or envOverrides', () => {
      expect(isForbiddenSandboxEnvKey('AETHER_INSTANCE_TOKEN')).toBe(true)
      expect(isForbiddenSandboxEnvKey('ENCRYPTION_KEY')).toBe(true)
      expect(isForbiddenSandboxEnvKey('OPENAI_API_KEY')).toBe(true)
      expect(isForbiddenSandboxEnvKey('NODE_OPTIONS')).toBe(true)
      expect(isForbiddenSandboxEnvKey('LD_PRELOAD')).toBe(true)
      expect(isForbiddenSandboxEnvKey('DYLD_INSERT_LIBRARIES')).toBe(true)
      expect(isForbiddenSandboxEnvKey('CUSTOM_BUILD_FLAG')).toBe(false)

      const cache = resolveWorkspaceSandboxCache({ kind: 'skill', workspaceRoot: tmpDir })
      const built = buildSandboxedExtensionEnv({
        kind: 'skill',
        mode: 'safe',
        source: {
          PATH: '/usr/bin',
          AETHER_INSTANCE_TOKEN: 'secret-token',
          OPENAI_API_KEY: 'sk-secret',
          NODE_OPTIONS: '--require /evil.js',
          CUSTOM_BUILD_FLAG: 'enabled',
          UNLISTED_SECRET: 'must-not-pass',
        },
        platform: 'linux',
        scratchDir: cache.tmpDir,
        cacheLayout: cache,
        envAllowlist: ['CUSTOM_BUILD_FLAG', 'AETHER_INSTANCE_TOKEN', 'OPENAI_API_KEY', 'NODE_OPTIONS'],
        envOverrides: {
          SKILLS_ROOT: '/skills',
          LD_PRELOAD: '/evil.so',
        },
      })

      expect(built.env.CUSTOM_BUILD_FLAG).toBe('enabled')
      expect(built.env.SKILLS_ROOT).toBe('/skills')
      expect(built.env.NPM_CONFIG_CACHE).toBe(cache.npmCacheDir)
      expect(built.env.PIP_CACHE_DIR).toBe(cache.pipCacheDir)
      expect(built.env.XDG_CACHE_HOME).toBe(cache.xdgCacheDir)
      expect(built.env.AETHER_INSTANCE_TOKEN).toBeUndefined()
      expect(built.env.OPENAI_API_KEY).toBeUndefined()
      expect(built.env.NODE_OPTIONS).toBeUndefined()
      expect(built.env.LD_PRELOAD).toBeUndefined()
      expect(built.env.UNLISTED_SECRET).toBeUndefined()
      expect(built.forwardedHostKeys).toEqual(['CUSTOM_BUILD_FLAG'])
      expect(built.rejectedKeys).toEqual(
        expect.arrayContaining(['AETHER_INSTANCE_TOKEN', 'OPENAI_API_KEY', 'NODE_OPTIONS', 'LD_PRELOAD']),
      )

      // Reusing the same workspace returns the exact same persistent cache root
      const second = resolveWorkspaceSandboxCache({ kind: 'skill', workspaceRoot: tmpDir })
      expect(second.rootDir).toBe(cache.rootDir)
      expect(fs.existsSync(second.npmCacheDir)).toBe(true)
    })

    it('enforces safe-mode network policy (none default, proxy-only requires endpoint, full requires opt-in + approval)', () => {
      const def = resolveExtensionNetworkPolicy({ kind: 'mcp', securityMode: 'safe' })
      expect(def.allowed).toBe(true)
      expect(def.effectiveNetworkMode).toBe('none')

      const proxyMissing = resolveExtensionNetworkPolicy({
        kind: 'mcp',
        securityMode: 'safe',
        config: { networkMode: 'proxy-only' },
      })
      expect(proxyMissing.allowed).toBe(false)

      const proxyOk = resolveExtensionNetworkPolicy({
        kind: 'mcp',
        securityMode: 'safe',
        config: { networkMode: 'proxy-only' },
        proxyEndpoint: { kind: 'uds', path: '/tmp/proxy.sock' },
      })
      expect(proxyOk.allowed).toBe(true)
      expect(proxyOk.effectiveNetworkMode).toBe('proxy-only')

      const fullNoOptIn = resolveExtensionNetworkPolicy({
        kind: 'skill',
        securityMode: 'safe',
        config: { networkMode: 'full' },
        networkApproved: true,
      })
      expect(fullNoOptIn.allowed).toBe(false)

      const fullNoApproval = resolveExtensionNetworkPolicy({
        kind: 'skill',
        securityMode: 'safe',
        config: { networkMode: 'full', allowNetworkInSafeMode: true },
        networkApproved: false,
      })
      expect(fullNoApproval.allowed).toBe(false)
      expect(fullNoApproval.requiresApproval).toBe(true)

      const fullApproved = resolveExtensionNetworkPolicy({
        kind: 'skill',
        securityMode: 'safe',
        config: { networkMode: 'full', allowNetworkInSafeMode: true },
        networkApproved: true,
      })
      expect(fullApproved.allowed).toBe(true)
      expect(fullApproved.effectiveNetworkMode).toBe('full')
    })

    it('gates extensionPolicy in safe mode based on live OS sandbox capabilities', () => {
      const sessionId = 'sess-safe-ext-gate'
      setSecurityMode('default', sessionId, 'safe')

      // Without full FS+network containment, even containedInOsSandbox fails closed
      setSandboxRegistryOverrideForTests({
        adapter: null,
        capabilities: {
          platform: process.platform,
          mechanism: 'windows-restricted-token-low-il-job',
          readOnlyFsEnforced: true,
          processAndUiIsolated: true,
          workspaceWriteFsEnforced: false,
          networkIsolated: false,
        },
      })
      const blockedWin = extensionPolicy({ tenantId: 'default', sessionId }, {
        kind: 'skill',
        containedInOsSandbox: true,
      })
      expect(blockedWin?.success).toBe(false)

      // With full FS+process+network containment (e.g. macOS Seatbelt / Linux bwrap), offline extension is permitted
      setSandboxRegistryOverrideForTests({
        adapter: null,
        capabilities: {
          platform: process.platform,
          mechanism: 'macos-seatbelt',
          readOnlyFsEnforced: true,
          processAndUiIsolated: true,
          workspaceWriteFsEnforced: true,
          networkIsolated: true,
        },
      })
      expect(getOsSandboxCapabilities().mechanism).toBe('macos-seatbelt')
      const allowedOffline = extensionPolicy({ tenantId: 'default', sessionId }, {
        kind: 'skill',
        containedInOsSandbox: true,
      })
      expect(allowedOffline).toBeUndefined()

      // Unapproved full network is still blocked even when OS sandbox is capable
      const blockedNet = extensionPolicy({ tenantId: 'default', sessionId }, {
        kind: 'skill',
        containedInOsSandbox: true,
        config: { networkMode: 'full' },
      })
      expect(blockedNet?.success).toBe(false)
      expect(blockedNet?.metadata?.policy).toBe('extension_network_denied')
    })
  })

  describe('Plugin one-time-token socket capability transport & env isolation', () => {
    it('executes $AE capability & streaming over UDS/Named Pipe without Node IPC and strips secrets', async () => {
      const pluginDir = path.join(tmpDir, 'plugin-socket-test')
      fs.mkdirSync(pluginDir, { recursive: true })
      const entrySource = `
        const chunks = [];
        const res = await $AE.call('workspace.read', 'list', { dir: '.' }, {
          onEvent: async (ev) => { chunks.push(ev.seq); }
        });
        console.log(JSON.stringify({
          result: {
            res,
            chunks,
            hasCapTokenAfterInit: Boolean(process.env.AETHER_PLUGIN_CAP_TOKEN),
            hasCapEndpointAfterInit: Boolean(process.env.AETHER_PLUGIN_CAP_ENDPOINT),
            leakedEngineToken: process.env.AETHER_INSTANCE_TOKEN ?? null,
            allowedFlag: process.env.CUSTOM_PLUGIN_FLAG ?? null,
            npmCache: process.env.NPM_CONFIG_CACHE ?? null,
          }
        }));
      `
      fs.writeFileSync(path.join(pluginDir, 'index.mjs'), entrySource, 'utf8')

      const snapshot: PluginSnapshot = {
        id: 'test-socket-plugin',
        tenantId: 'default',
        directory: pluginDir,
        hash: 'deadbeef',
        revision: 1,
        files: { 'index.mjs': entrySource },
        manifest: {
          apiVersion: 1,
          id: 'test-socket-plugin',
          name: 'Socket Plugin',
          version: '1.0.0',
          description: 'Tests socket capability transport',
          runtime: 'node',
          tools: [{
            name: 'probe',
            description: 'probe',
            entry: 'index.mjs',
            inputSchema: { type: 'object', properties: {} },
          }],
        },
      }

      const prevToken = process.env.AETHER_INSTANCE_TOKEN
      const prevFlag = process.env.CUSTOM_PLUGIN_FLAG
      process.env.AETHER_INSTANCE_TOKEN = 'host-super-secret'
      process.env.CUSTOM_PLUGIN_FLAG = 'pass-me-through'
      try {
        const runRes = await runPlugin(snapshot, 'probe', {}, {
          capabilityTransport: 'socket',
          hostContext: { workspacePath: tmpDir, sessionId: 'sess-plug-sock' },
          sandbox: {
            fsMode: 'none',
            envAllowlist: ['CUSTOM_PLUGIN_FLAG', 'AETHER_INSTANCE_TOKEN'],
            reuseWorkspaceCache: true,
          },
          capability: async (call, _signal, onEvent) => {
            expect(call).toEqual({ capability: 'workspace.read', method: 'list', args: { dir: '.' } })
            await onEvent?.({ seq: 1 } as never)
            await onEvent?.({ seq: 2 } as never)
            return { ok: true }
          },
        })

        expect(runRes.result).toMatchObject({
          res: { ok: true },
          chunks: [1, 2],
          hasCapTokenAfterInit: false,
          hasCapEndpointAfterInit: false,
          leakedEngineToken: null,
          allowedFlag: 'pass-me-through',
        })
        expect((runRes.result as { npmCache: string }).npmCache).toContain('.ae')
      } finally {
        if (prevToken === undefined) delete process.env.AETHER_INSTANCE_TOKEN
        else process.env.AETHER_INSTANCE_TOKEN = prevToken
        if (prevFlag === undefined) delete process.env.CUSTOM_PLUGIN_FLAG
        else process.env.CUSTOM_PLUGIN_FLAG = prevFlag
      }
    }, 15_000)
  })

  describe('CommandJobManager PTY + OS sandbox enforcement', () => {
    it('runs pty=true inside the OS sandbox without stripping isolation when the adapter supports PTY', async () => {
      const manager = new CommandJobManager()
      try {
        const started = await manager.start({
          tenantId: 'default',
          sessionId: 'sess-pty-sandboxed',
          ownerSessionId: 'sess-pty-sandboxed',
          command: 'echo',
          args: ['hi'],
          cwd: tmpDir,
          env: process.env,
          background: false,
          pty: true,
          sandbox: { mode: 'read-only', allowFallback: false },
        })
        expect(started.pty).toBe(true)
        expect(started.sandbox?.enforced).toBe(true)
        expect(started.sandbox?.mechanism).not.toBe('none')
        const done = await manager.wait({ tenantId: 'default', sessionId: 'sess-pty-sandboxed' }, started.jobId)
        expect(done?.status).toBe('succeeded')
        expect(done?.sandbox?.enforced).toBe(true)
      } finally {
        await manager.shutdown()
      }
    })
  })

  describe('Windows AppContainer toolchain RO root discovery', () => {
    it('expands bundled toolchains, MinGit (mingw64/ucrt64), and Python Scripts roots while excluding broad host directories', () => {
      const fakeToolchains = path.join(tmpDir, 'resources', 'toolchains', 'win32-x64')
      const fakeNodeDir = path.join(fakeToolchains, 'node')
      const fakeGitRoot = path.join(tmpDir, 'custom-git')
      const fakeGitCmd = path.join(fakeGitRoot, 'cmd')
      const fakePyRoot = path.join(tmpDir, 'custom-py')
      const fakePyScripts = path.join(fakePyRoot, 'Scripts')
      fs.mkdirSync(fakeNodeDir, { recursive: true })
      fs.mkdirSync(fakeGitCmd, { recursive: true })
      fs.mkdirSync(path.join(fakeGitRoot, 'ucrt64'), { recursive: true })
      fs.mkdirSync(fakePyScripts, { recursive: true })
      fs.writeFileSync(path.join(fakePyRoot, 'python.exe'), '')

      expect(expandWindowsToolchainRoot(fakeNodeDir).toLowerCase()).toBe(path.win32.resolve(fakeToolchains).toLowerCase())
      expect(expandWindowsToolchainRoot(fakeGitCmd).toLowerCase()).toBe(path.win32.resolve(fakeGitRoot).toLowerCase())
      expect(expandWindowsToolchainRoot(fakePyScripts).toLowerCase()).toBe(path.win32.resolve(fakePyRoot).toLowerCase())

      const roDirs = collectWindowsAppContainerRoDirs({
        cwd: tmpDir,
        command: path.join(fakeNodeDir, 'node.exe'),
        env: {
          PATH: [fakeGitCmd, fakePyScripts, 'C:\\Windows\\System32', os.homedir(), 'C:\\'].join(';'),
        },
        readableRoots: [tmpDir],
      })
      const lowerSet = new Set(roDirs.map(d => d.toLowerCase()))
      expect(lowerSet.has(path.win32.resolve(fakeToolchains).toLowerCase())).toBe(true)
      expect(lowerSet.has(path.win32.resolve(fakeGitRoot).toLowerCase())).toBe(true)
      expect(lowerSet.has(path.win32.resolve(fakePyRoot).toLowerCase())).toBe(true)
      expect(lowerSet.has(os.homedir().toLowerCase())).toBe(false)
      expect(lowerSet.has('c:\\windows\\system32')).toBe(false)
      expect(lowerSet.has('c:')).toBe(false)
    })
  })
})
