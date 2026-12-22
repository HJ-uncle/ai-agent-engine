import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as esbuild } from 'esbuild'
import { createBuildManifest } from '../src/runtime/build-identity.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = path.join(root, 'dist-bundle')
const runtimeDir = path.join(outDir, 'runtime')

const ENTRYPOINTS = {
  main: 'src/main.ts',
  cli: 'src/cli.ts',
  'admin-cli': 'src/admin-cli.ts',
  'storage/dev-migration': 'src/storage/dev-migration.ts',
  'tools/office/recalculate': 'src/tools/office/recalculate.ts',
  'workspace/search/worker': 'src/workspace/search/worker.ts',
  'runtime/verify-probes': 'src/runtime/verify-probes.ts',
  'runtime/build-identity': 'src/runtime/build-identity.ts',
  'tools/codegraph/codegraph-module': 'src/tools/codegraph/codegraph-module.ts',
}

// Runtime external packages kept in node_modules (native addons, WASM/fonts, worker/transport paths, or dynamic resolvers).
const EXTERNAL_RUNTIME_DEPENDENCIES = [
  '@libsql/client',
  '@napi-rs/canvas',
  'node-pty',
  '@colbymchenry/codegraph',
  'typescript',
  'pdfkit',
  'pdf-parse',
  'pdfjs-dist',
  'pino',
  'pino-pretty',
]

// Optional or dev-only imports that must remain external to esbuild without being required in production node_modules.
const OPTIONAL_EXTERNAL_IMPORTS = [
  'trash',
  'tsx',
  'bufferutil',
  'utf-8-validate',
  'encoding',
]

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(name => name.replace(/^node:/, '')),
])

const patched = spawnSync(process.execPath, [path.join(root, 'scripts/apply-node-pty-patch.mjs'), '--root', root], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
})
if (patched.error) throw patched.error
if (patched.status !== 0) process.exit(patched.status ?? 1)

const before = createBuildManifest(root)

// Rebuild into a clean output directory so stale chunks or manifests never linger.
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const esbuildResult = await esbuild({
  absWorkingDir: root,
  entryPoints: ENTRYPOINTS,
  outdir: outDir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  minifySyntax: true,
  minifyWhitespace: false,
  minifyIdentifiers: false,
  keepNames: true,
  sourcemap: false,
  metafile: true,
  logLevel: 'warning',
  external: [...EXTERNAL_RUNTIME_DEPENDENCIES, ...OPTIONAL_EXTERNAL_IMPORTS],
  banner: {
    js: "import { createRequire as __aetherCreateRequire } from 'node:module'; const require = __aetherCreateRequire(import.meta.url);",
  },
})

// Copy non-JS runtime assets preserving the exact relative layout expected by dist-paths.ts.
const shellAsset = path.join(outDir, 'terminal/workspace-shell.mjs')
mkdirSync(path.dirname(shellAsset), { recursive: true })
copyFileSync(path.join(root, 'src/terminal/workspace-shell.mjs'), shellAsset)

const adminIcon = path.join(outDir, 'api/http/admin/icon.png')
mkdirSync(path.dirname(adminIcon), { recursive: true })
copyFileSync(path.join(root, 'src/api/http/admin/icon.png'), adminIcon)

const supervisorAssets = path.join(outDir, 'workspace/assets')
mkdirSync(supervisorAssets, { recursive: true })
for (const name of ['repository-supervisor.exe', 'repository-supervisor.sha256', 'repository-supervisor.cs', 'repository-supervisor-linux-amd64', 'repository-supervisor-linux-amd64.sha256', 'repository-supervisor-linux.go']) {
  const source = path.join(root, 'src/workspace', name.endsWith('.go') ? name : `assets/${name}`)
  const destination = path.join(supervisorAssets, name)
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) {
    copyFileSync(source, destination)
  }
  if (name === 'repository-supervisor-linux-amd64') {
    chmodSync(destination, 0o755)
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(`${source}.sha256`, 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error('Linux Git supervisor integrity check failed during bundle')
  }
}

const commandSupervisorAssets = path.join(outDir, 'core/command-jobs/assets')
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
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) {
    copyFileSync(source, destination)
  }
  if (name === 'command-supervisor.exe' || name === 'aether-sandbox-runner.exe') {
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(path.join(root, 'src/core/command-jobs/assets', name.replace(/\.exe$/, '.sha256')), 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error(`Windows command asset integrity check failed during bundle: ${name}`)
  }
}

const desktopCuaAssets = path.join(outDir, 'tools/desktop/assets')
mkdirSync(desktopCuaAssets, { recursive: true })
for (const name of [
  'aether-desktop-cua.exe',
  'aether-desktop-cua.sha256',
  'aether-desktop-cua.cs',
]) {
  const source = path.join(root, 'src/tools/desktop/assets', name)
  const destination = path.join(desktopCuaAssets, name)
  if (!existsSync(destination) || !readFileSync(destination).equals(readFileSync(source))) {
    copyFileSync(source, destination)
  }
  if (name === 'aether-desktop-cua.exe') {
    const actual = createHash('sha256').update(readFileSync(destination)).digest('hex')
    const expected = readFileSync(path.join(root, 'src/tools/desktop/assets', 'aether-desktop-cua.sha256'), 'utf8').trim().split(/\s+/, 1)[0]
    if (actual !== expected) throw new Error(`Windows desktop CUA asset integrity check failed during bundle: ${name}`)
  }
}

cpSync(path.join(root, 'src/skills/builtin'), path.join(outDir, 'skills/builtin'), { recursive: true })

// Verify source immutability during bundling before certifying manifests.
const after = createBuildManifest(root)
if (after.buildId !== before.buildId) {
  throw new Error('SOURCE_CHANGED_DURING_BUILD: engine sources changed during bundling; rebuild before using this artifact')
}

mkdirSync(runtimeDir, { recursive: true })
copyFileSync(
  path.join(root, 'node_modules/node-pty/.aether-node-pty-patch.json'),
  path.join(runtimeDir, 'dependency-patches.json'),
)

const buildManifestTmp = path.join(runtimeDir, `build-manifest.${process.pid}.tmp`)
writeFileSync(buildManifestTmp, JSON.stringify(after, null, 2) + '\n', 'utf8')
renameSync(buildManifestTmp, path.join(runtimeDir, 'build-manifest.json'))

// Verify bundled image decoder runtime against the emitted verify-probes entry.
const hasImageGeneration = existsSync(path.join(root, 'src/core/image-generation'))
if (hasImageGeneration) {
  const probes = await import(pathToFileURL(path.join(runtimeDir, 'verify-probes.js')).href)
  await probes.verifyImageDecoderRuntime()
}

// Compute bundle output inventory for bundle-manifest.json.
function collectStats(dir) {
  let fileCount = 0
  let jsFileCount = 0
  let totalBytes = 0
  let jsBytes = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = collectStats(full)
      fileCount += sub.fileCount
      jsFileCount += sub.jsFileCount
      totalBytes += sub.totalBytes
      jsBytes += sub.jsBytes
    } else if (entry.isFile()) {
      const size = statSync(full).size
      fileCount++
      totalBytes += size
      if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
        jsFileCount++
        jsBytes += size
      }
    }
  }
  return { fileCount, jsFileCount, totalBytes, jsBytes }
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const bundledDependencies = Object.keys(pkg.dependencies ?? {})
  .filter(dep => !EXTERNAL_RUNTIME_DEPENDENCIES.includes(dep))
  .sort()

// Collect external packages actually imported by esbuild outputs as a sanity check.
const referencedExternals = new Set()
for (const output of Object.values(esbuildResult.metafile.outputs)) {
  for (const imp of output.imports) {
    if (imp.external && !imp.path.startsWith('node:') && !NODE_BUILTINS.has(imp.path)) {
      const parts = imp.path.split('/')
      const pkgName = imp.path.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
      if (!NODE_BUILTINS.has(pkgName)) {
        referencedExternals.add(pkgName)
      }
    }
  }
}

const unexpectedExternals = [...referencedExternals].filter(
  name => !EXTERNAL_RUNTIME_DEPENDENCIES.includes(name) && !OPTIONAL_EXTERNAL_IMPORTS.includes(name),
)
if (unexpectedExternals.length > 0) {
  throw new Error(`Unexpected external imports in dist-bundle: ${unexpectedExternals.join(', ')}`)
}

const preManifestStats = collectStats(outDir)
const bundleManifest = {
  schemaVersion: 1,
  format: 'bundle',
  buildId: after.buildId,
  engineVersion: after.version,
  target: 'node24',
  moduleFormat: 'esm',
  entrypoints: Object.fromEntries(
    Object.keys(ENTRYPOINTS).map(name => [name, `${name}.js`]),
  ),
  externalDependencies: [...EXTERNAL_RUNTIME_DEPENDENCIES],
  bundledDependencies,
  capabilities: {
    imageDecoder: hasImageGeneration,
  },
  assets: [
    'terminal/workspace-shell.mjs',
    'api/http/admin/icon.png',
    'workspace/assets/repository-supervisor.exe',
    'workspace/assets/repository-supervisor.sha256',
    'workspace/assets/repository-supervisor.cs',
    'workspace/assets/repository-supervisor-linux-amd64',
    'workspace/assets/repository-supervisor-linux-amd64.sha256',
    'workspace/assets/repository-supervisor-linux.go',
    'core/command-jobs/assets/command-supervisor.exe',
    'core/command-jobs/assets/command-supervisor.sha256',
    'core/command-jobs/assets/command-supervisor.cs',
    'core/command-jobs/assets/aether-sandbox-runner.exe',
    'core/command-jobs/assets/aether-sandbox-runner.sha256',
    'core/command-jobs/assets/aether-sandbox-runner.cs',
    'tools/desktop/assets/aether-desktop-cua.exe',
    'tools/desktop/assets/aether-desktop-cua.sha256',
    'tools/desktop/assets/aether-desktop-cua.cs',
    'skills/builtin',
    'runtime/build-manifest.json',
    'runtime/dependency-patches.json',
    'runtime/bundle-manifest.json',
  ],
  stats: {
    jsFileCount: preManifestStats.jsFileCount,
    jsBytes: preManifestStats.jsBytes,
    totalFileCount: preManifestStats.fileCount + 1,
    totalBytes: preManifestStats.totalBytes,
  },
}

const bundleManifestTmp = path.join(runtimeDir, `bundle-manifest.${process.pid}.tmp`)
writeFileSync(bundleManifestTmp, JSON.stringify(bundleManifest, null, 2) + '\n', 'utf8')
renameSync(bundleManifestTmp, path.join(runtimeDir, 'bundle-manifest.json'))

console.log(
  `Engine bundle: ${after.version} ${after.buildId} ` +
  `(${preManifestStats.jsFileCount} JS files, ${(preManifestStats.jsBytes / (1024 * 1024)).toFixed(2)} MiB JS, ` +
  `${EXTERNAL_RUNTIME_DEPENDENCIES.length} external deps, ${bundledDependencies.length} bundled deps)`,
)
