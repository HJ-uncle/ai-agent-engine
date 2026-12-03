/** Real early bootstrap and workspace manager in fresh processes; no service or personal configuration is loaded. */
import { expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const requireFromProject = createRequire(import.meta.url)
const loader = pathToFileURL(requireFromProject.resolve('tsx/esm')).href
const src = (module: string) => JSON.stringify(new URL('../' + module, import.meta.url).href)
const script = `
  import { join, dirname } from 'node:path';
  await import(${src('env.ts')});
  const runtime = await import(${src('core/runtime-profile.ts')});
  const { WorkspaceManager } = await import(${src('workspace/manager.ts')});
  const { systemConfigStore } = await import(${src('storage/sqlite/system-config.ts')});
  const [phase, projectA, other] = process.argv.slice(2), workspaceRoot = runtime.resolveRuntimeWorkspaceRoot();
  const before = { dot: process.env.TEST_PROJECT_MARKER, limit: Number(process.env.AETHER_PROJECT_DOC_MAX_BYTES), owner: process.env.AETHER_DESKTOP_OWNED || '', root: workspaceRoot };
  const projectConfigRoot = runtime.resolveStartupProjectConfigRoot(workspaceRoot);
  const launch = runtime.resolveRuntimeLaunchConfig({ workspaceRoot, projectConfigRoot });
  if (phase === 'standalone') { console.log(JSON.stringify({ before, file: launch.configFiles.project })); }
  else {
    const metrics = runtime.resolveRuntimeLaunchConfig();
    const session = runtime.resolveRuntimeLaunchConfig({ workspaceRoot: other, env: runtime.prepareRuntimeEnvironment(process.env) });
    const manager = new WorkspaceManager(), ctx = {tenantId:'default', sessionId:'persisted'};
    const binding = phase === 'first' ? manager.bindSnapshot(ctx, projectA) : manager.getBindingSnapshot(ctx);
    const rejected = candidate => { try { manager.bind({tenantId:'default',sessionId:'denied'}, candidate); return false; } catch (error) { return /private workspace root|another tenant/.test(error.message); } };
    // An old DB value must neither hide the effective root in settings nor allow a write.
    await systemConfigStore.set('WORKSPACE_ROOT', projectA);
    const { default: Fastify } = await import(${JSON.stringify(pathToFileURL(requireFromProject.resolve('fastify')).href)});
    const { settingsRoutes } = await import(${src('api/http/routes/settings.ts')});
    const server = Fastify(); await server.register(settingsRoutes);
    const readRoot = (await server.inject({ method: 'GET', url: '/settings' })).json().data.WORKSPACE_ROOT;
    const writes = [];
    for (const key of ['workspace_root', 'aether_desktop_project_config_root']) writes.push((await server.inject({ method: 'PUT', url: '/settings', payload: { [key]: other } })).statusCode);
    await server.close();
    console.log(JSON.stringify({ before, binding, scratch: manager.getPath(ctx), root: process.env.WORKSPACE_ROOT,
      bound: manager.getBoundDirectory(ctx), file: launch.configFiles.project, home: launch.globalDir,
      launchRoot: launch.environment.WORKSPACE_ROOT, metricsRoot: metrics.workspaceRoot, metricsFile: metrics.configFiles.project,
      scopedFile: session.configFiles.project, scopedLimit: session.instructionPolicy.maxBytes,
      rejects: [workspaceRoot, dirname(workspaceRoot), join(workspaceRoot,'unrelated-tenant')].map(rejected),
      readRoot, writes }));
  }`

it('restores the selected project settings and existing binding without exposing the private root, including after changing projects', () => {
  const fixtures = resolve('.e2e-tmp', 'desktop-project-startup'); mkdirSync(fixtures, { recursive: true })
  const fixture = realpathSync(mkdtempSync(join(fixtures, 'run-')))
  const globalDir = join(fixture, 'global'), home = join(fixture, 'home'), scratch = join(fixture, 'profile', 'engine', 'state', 'workspace')
  const a = join(fixture, 'project-a'), b = join(fixture, 'project-b'), cwd = join(fixture, 'runtime'), tmp = join(fixture, 'tmp')
  const configFile = (project: string) => join(project, '.ae', 'aether.json')
  try {
    for (const dir of [home, join(globalDir,'state'), join(scratch,'unrelated-tenant'), cwd, tmp]) mkdirSync(dir, { recursive: true })
    for (const [project, limit, marker] of [[a, 45678, 'A'], [b, 56789, 'B'], [scratch, 34567, 'scratch']] as const) {
      mkdirSync(join(project, '.ae'), { recursive:true })
      writeFileSync(configFile(project), JSON.stringify({ projectDocMaxBytes: limit, env: { AETHER_DESKTOP_PROJECT_CONFIG_ROOT: cwd, WORKSPACE_ROOT: cwd } }))
      writeFileSync(join(project, '.env'), [`TEST_PROJECT_MARKER=${marker}`, `WORKSPACE_ROOT=${cwd}`, 'AETHER_DESKTOP_OWNED=1', `AETHER_DESKTOP_PROJECT_CONFIG_ROOT=${cwd}`].join('\n'))
    }
    const probeFile = join(fixture, 'probe.mjs'); writeFileSync(probeFile, script)
    const encryptionKey = randomBytes(32).toString('hex')
    const invoke = (phase: string, project: string, other: string, owned: boolean) => {
      const os = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(key)))
      const child = spawnSync(process.execPath, ['--import', loader, probeFile, phase, a, other], { cwd, encoding:'utf8', timeout:20_000, windowsHide:true,
        env:{ ...os, HOME: home, USERPROFILE: home, PROGRAMDATA: join(home,'managed'), TMP:tmp, TEMP:tmp, TMPDIR:tmp, TSX_DISABLE_CACHE:'1',
          AETHER_GLOBAL_DIR: globalDir, DATA_DIR: join(globalDir,'state','associations.db'), WORKSPACE_ROOT: scratch, AETHER_DESKTOP_PROJECT_CONFIG_ROOT: project,
          ...(owned ? { AETHER_DESKTOP_OWNED:'1' } : {}), AUTH_ENABLED:'false', LOG_LEVEL:'silent', QA_LOG_ENABLED:'false', NODE_ENV:'test', ENCRYPTION_KEY:encryptionKey } })
      expect(child.error ?? child.stderr).toBe(''); expect(child.status).toBe(0)
      return JSON.parse(child.stdout.trim())
    }
    const first = invoke('first', a, b, true), second = invoke('restart', b, a, true)
    for (const [result, project, other, dot, limit, otherLimit] of [[first,a,b,'A',45678,56789], [second,b,a,'B',56789,45678]] as const) {
      expect(result).toMatchObject({ before:{ dot,limit,owner:'1',root:scratch }, root:scratch, scratch:join(scratch,'default','persisted'),
        bound:a, file:configFile(project), home:globalDir, launchRoot:scratch, metricsRoot:scratch, metricsFile:configFile(project),
        scopedFile:configFile(other), scopedLimit:otherLimit, rejects:[true,true,true], readRoot:scratch, writes:[400,400] })
    }
    expect(first.binding).toEqual({root:a,epoch:expect.any(String)}); expect(second.binding).toEqual(first.binding)
    // A stale desktop hint in a standalone launch is not a project selection; .env cannot manufacture ownership.
    expect(invoke('standalone', a, b, false)).toEqual({ before:{dot:'scratch',limit:34567,owner:'',root:scratch}, file:configFile(scratch) })
  } finally {
    if (lstatSync(fixture).isSymbolicLink() || dirname(fixture)!==realpathSync(fixtures) || !basename(fixture).startsWith('run-')) throw new Error('Unexpected fixture location')
    rmSync(fixture, { recursive:true, force:true })
  }
}, 65_000)
