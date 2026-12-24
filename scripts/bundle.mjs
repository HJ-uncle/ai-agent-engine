import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as esbuild } from 'esbuild'
import { createBuildManifest } from '../src/runtime/build-identity.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const outDir = path.join(root, 'dist-bundle')
const runtimeDir = path.join(outDir, 'runtime')

const SHA256_HEX = /^[a-f0-9]{64}$/
const THUMBPRINT_HEX = /^[A-F0-9]{40}$/

const NATIVE_WINDOWS_HELPERS = [
  {
    id: 'command-supervisor',
    relDir: 'core/command-jobs/assets',
    exeName: 'command-supervisor.exe',
    shaName: 'command-supervisor.sha256',
    sourceName: 'command-supervisor.cs',
    defineSymbol: '__AETHER_PACKAGED_COMMAND_SUPERVISOR_SHA256__',
  },
  {
    id: 'aether-sandbox-runner',
    relDir: 'core/command-jobs/assets',
    exeName: 'aether-sandbox-runner.exe',
    shaName: 'aether-sandbox-runner.sha256',
    sourceName: 'aether-sandbox-runner.cs',
    defineSymbol: '__AETHER_PACKAGED_SANDBOX_RUNNER_SHA256__',
  },
  {
    id: 'aether-desktop-cua',
    relDir: 'tools/desktop/assets',
    exeName: 'aether-desktop-cua.exe',
    shaName: 'aether-desktop-cua.sha256',
    sourceName: 'aether-desktop-cua.cs',
    defineSymbol: '__AETHER_PACKAGED_DESKTOP_CUA_SHA256__',
  },
]

function readVerifiedRegularFile(filePath, label) {
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
    throw new Error(`Native helper file must be a non-empty regular file (${label}): ${filePath}`)
  }
  return readFileSync(filePath)
}

function readSha256DigestFile(filePath, label) {
  const raw = readVerifiedRegularFile(filePath, label).toString('utf8')
  const digest = raw.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
  if (!SHA256_HEX.test(digest)) {
    throw new Error(`Malformed SHA-256 digest file (${label}): ${filePath}`)
  }
  return digest
}

function resolveNativeWindowsHelpers() {
  const signedDirRaw = process.env.AETHER_SIGNED_NATIVE_ASSETS_DIR?.trim() || ''
  if (!signedDirRaw) {
    const resolved = NATIVE_WINDOWS_HELPERS.map(helper => {
      const srcDir = path.join(root, 'src', helper.relDir)
      const exePath = path.join(srcDir, helper.exeName)
      const shaPath = path.join(srcDir, helper.shaName)
      const sourcePath = path.join(srcDir, helper.sourceName)
      const exeBytes = readVerifiedRegularFile(exePath, helper.exeName)
      const actual = createHash('sha256').update(exeBytes).digest('hex')
      const expected = readSha256DigestFile(shaPath, helper.shaName)
      if (actual !== expected) {
        throw new Error(`Windows native asset integrity check failed before bundle: ${helper.exeName} (expected ${expected}, got ${actual})`)
      }
      return { ...helper, relExe: `${helper.relDir}/${helper.exeName}`, exePath, shaPath, sourcePath, sha256: actual }
    })
    return { signed: false, publisher: null, helpers: resolved }
  }

  const signedDir = path.resolve(signedDirRaw)
  const dirStat = lstatSync(signedDir, { throwIfNoEntry: false })
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`AETHER_SIGNED_NATIVE_ASSETS_DIR must be a real directory: ${signedDir}`)
  }
  const canonicalSignedDir = realpathSync(signedDir)
  const manifestPath = path.join(canonicalSignedDir, 'native-signing-manifest.json')
  const manifest = JSON.parse(readVerifiedRegularFile(manifestPath, 'native-signing-manifest.json').toString('utf8'))
  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    manifest.signed !== true ||
    !manifest.publisher ||
    typeof manifest.publisher.subject !== 'string' ||
    !manifest.publisher.subject.trim() ||
    typeof manifest.publisher.thumbprint !== 'string' ||
    !THUMBPRINT_HEX.test(manifest.publisher.thumbprint.trim().toUpperCase()) ||
    !manifest.assets ||
    typeof manifest.assets !== 'object'
  ) {
    throw new Error(`Invalid native-signing-manifest.json in ${canonicalSignedDir}`)
  }
  const publisher = {
    subject: manifest.publisher.subject.trim(),
    thumbprint: manifest.publisher.thumbprint.trim().toUpperCase(),
  }

  const resolved = NATIVE_WINDOWS_HELPERS.map(helper => {
    const relExe = `${helper.relDir}/${helper.exeName}`
    const assetDir = path.join(canonicalSignedDir, helper.relDir)
    const exePath = path.join(assetDir, helper.exeName)
    const shaPath = path.join(assetDir, helper.shaName)
    const sourcePath = path.join(root, 'src', helper.relDir, helper.sourceName)
    const entry = manifest.assets[relExe]
    const manifestSha = typeof entry?.sha256 === 'string'
      ? entry.sha256.trim().toLowerCase().replace(/^sha256:/, '')
      : ''
    if (!SHA256_HEX.test(manifestSha)) {
      throw new Error(`Signed native manifest missing valid SHA-256 for ${relExe}`)
    }
    const exeBytes = readVerifiedRegularFile(exePath, `signed ${helper.exeName}`)
    const actual = createHash('sha256').update(exeBytes).digest('hex')
    const fileSha = readSha256DigestFile(shaPath, `signed ${helper.shaName}`)
    if (actual !== fileSha || actual !== manifestSha) {
      throw new Error(
        `Signed native asset SHA-256 mismatch for ${relExe}: binary=${actual}, sha256File=${fileSha}, manifest=${manifestSha}`,
      )
    }
    return { ...helper, relExe, exePath, shaPath, sourcePath, sha256: actual }
  })
  console.log(`[bundle] Using signed Windows native helpers from ${canonicalSignedDir} (thumbprint=${publisher.thumbprint})`)
  return { signed: true, publisher, helpers: resolved }
}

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
const nativeHelperSelection = resolveNativeWindowsHelpers()
const esbuildDefine = Object.fromEntries(
  nativeHelperSelection.helpers.map(helper => [helper.defineSymbol, JSON.stringify(helper.sha256)]),
)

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
  define: esbuildDefine,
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

for (const helper of nativeHelperSelection.helpers) {
  const destDir = path.join(outDir, helper.relDir)
  mkdirSync(destDir, { recursive: true })
  const destExe = path.join(destDir, helper.exeName)
  const destSha = path.join(destDir, helper.shaName)
  const destSrc = path.join(destDir, helper.sourceName)
  copyFileSync(helper.exePath, destExe)
  copyFileSync(helper.shaPath, destSha)
  copyFileSync(helper.sourcePath, destSrc)
  const copiedExeSha = createHash('sha256').update(readFileSync(destExe)).digest('hex')
  const copiedFileSha = readSha256DigestFile(destSha, helper.shaName)
  if (copiedExeSha !== helper.sha256 || copiedFileSha !== helper.sha256) {
    throw new Error(`Windows native asset integrity check failed during bundle copy: ${helper.exeName}`)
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
  nativeAssets: {
    signed: nativeHelperSelection.signed,
    ...(nativeHelperSelection.publisher ? { publisher: nativeHelperSelection.publisher } : {}),
    files: Object.fromEntries(
      nativeHelperSelection.helpers.map(helper => [helper.relExe, { sha256: `sha256:${helper.sha256}` }]),
    ),
  },
  assets: [
    'terminal/workspace-shell.mjs',
    'api/http/admin/icon.png',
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
