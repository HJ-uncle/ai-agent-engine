#!/usr/bin/env node
/**
 * copy-bin.js
 *
 * 将 agent-engine 编译产物复制到 sdk-package/bin/，供 SDK 与 CDN .tgz 打包使用。
 *
 * 支持双轨产物形态（--mode=auto|bundle|tsc 或环境变量 AETHER_ENGINE_DIST_MODE，默认 auto）：
 * - bundle（默认优先）：复制 dist-bundle/ → bin/dist/，并按 bundle-manifest.json 的
 *   externalDependencies 求解 package-lock.json 传递闭包，仅携带运行时外部依赖并做确定性裁剪。
 * - tsc（回退/兼容）：复制 dist/ → bin/dist/，并按 package-lock.json 携带全部生产依赖与 typescript。
 *
 * 执行：node scripts/copy-bin.js [--mode=auto|bundle|tsc]
 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { pathToFileURL } = require('url')

// ==================== 路径与模式解析 ====================

const sdkPackageDir = path.resolve(__dirname, '..')
const agentEngineRoot = path.resolve(sdkPackageDir, '..')
const srcNodeModules = path.join(agentEngineRoot, 'node_modules')
const binDir = path.join(sdkPackageDir, 'bin')
const binMainJs = path.join(binDir, 'main.js')
const binDistDir = path.join(binDir, 'dist')
const binNodeModules = path.join(binDir, 'node_modules')

function parseDistMode() {
  const modeArg = process.argv.slice(2).find(arg => arg.startsWith('--mode='))
  const raw = (modeArg ? modeArg.slice('--mode='.length) : process.env.AETHER_ENGINE_DIST_MODE || 'auto')
    .trim()
    .toLowerCase()
  if (!['auto', 'bundle', 'tsc'].includes(raw)) {
    throw new Error(`[copy-bin] 无效模式 "${raw}"，仅支持 auto / bundle / tsc`)
  }
  return raw
}

// ==================== 确定性 node_modules 裁剪规则（与客户端四条红线对齐） ====================

const CODEGRAPH_EXTRA_WASMS = new Set([
  'tree-sitter-objc.wasm',
  'tree-sitter-solidity.wasm',
])

const NODE_PTY_DROP_TOP_DIRS = new Set([
  'third_party',
  'build',
  'deps',
  'src',
  'scripts',
])

const TESSERACT_JS_DROP_TOP = new Set([
  'dist',
  'docs',
  'examples',
  'scripts',
  'karma.conf.js',
])

const TYPESCRIPT_DROP_LOCALES = new Set([
  'cs',
  'de',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'pl',
  'pt-br',
  'ru',
  'tr',
  'zh-tw',
])

const GENERIC_DROP_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'docs',
  'examples',
  'example',
  'benchmark',
  'benchmarks',
  '.github',
  '.vscode',
])

const LICENSE_BASENAME_RE = /^(?:license|licence|notice|copying|thirdpartynoticetext)(?:\.[^/]+)?$/i
const SOURCE_TS_RE = /\.(?:ts|mts|cts)$/i
const DECL_TS_RE = /\.d\.(?:ts|mts|cts)$/i
const TEST_JS_RE = /\.(?:test|spec)\.(?:js|mjs|cjs)$/i
const MARKDOWN_RE = /\.(?:md|markdown)$/i

const CURRENT_PLATFORM_ARCH = `${process.platform}-${process.arch}`

function normalizePosix(relPath) {
  return relPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
}

function splitPackageAndInner(relPosix) {
  const parts = relPosix.split('/')
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    return { pkg: `${parts[0]}/${parts[1]}`, inner: parts.slice(2).join('/') }
  }
  return { pkg: parts[0] || '', inner: parts.slice(1).join('/') }
}

function isLicenseFile(basename) {
  return LICENSE_BASENAME_RE.test(basename)
}

function dropByGenericRules(inner, isDirectory) {
  if (!inner) return false
  const parts = inner.split('/')
  const base = parts.at(-1) || ''
  if (isDirectory) {
    return parts.some(part => GENERIC_DROP_DIRS.has(part.toLowerCase()))
  }
  if (parts.slice(0, -1).some(part => GENERIC_DROP_DIRS.has(part.toLowerCase()))) return true
  if (isLicenseFile(base) || base === 'package.json') return false
  if (base.endsWith('.map') || base.endsWith('.pdb')) return true
  if (DECL_TS_RE.test(base) || SOURCE_TS_RE.test(base)) return true
  if (MARKDOWN_RE.test(base)) return true
  if (TEST_JS_RE.test(base)) return true
  return false
}

function shouldKeepNodeModuleEntry(relPath, isDirectory) {
  const relPosix = normalizePosix(relPath)
  if (!relPosix) return true
  const { pkg, inner } = splitPackageAndInner(relPosix)
  if (!inner) return true
  const parts = inner.split('/')
  const top = parts[0]
  const base = parts.at(-1) || ''

  // 1. node-pty：保留受保护的补丁文件（含 typings/node-pty.d.ts）与当前平台 prebuilds。
  if (pkg === 'node-pty') {
    if (inner === 'package.json' || inner === '.aether-node-pty-patch.json' || isLicenseFile(inner)) return true
    if (inner === 'typings' || inner === 'typings/node-pty.d.ts') return true
    if (top === 'typings') return false
    if (NODE_PTY_DROP_TOP_DIRS.has(top) || inner === 'binding.gyp' || MARKDOWN_RE.test(inner)) return false
    if (top === 'prebuilds') {
      if (parts.length === 1) return true
      if (parts[1] !== CURRENT_PLATFORM_ARCH) return false
      if (!isDirectory && base.endsWith('.pdb')) return false
      return true
    }
    if (top === 'lib') {
      if (isDirectory) return !parts.includes('__tests__')
      if (base.endsWith('.map') || TEST_JS_RE.test(base) || DECL_TS_RE.test(base)) return false
      return true
    }
    return false
  }

  // 2. @colbymchenry/codegraph-*：移除重复 node 可执行文件、CLI 垫片和多余 tree-sitter WASM，
  //    保留内置 extraction/wasm、kernel 原生模块以及 2 个非内置 WASM（objc、solidity）。
  if (pkg.startsWith('@colbymchenry/codegraph-')) {
    if (inner === 'node.exe' || inner === 'node' || top === 'bin') return false
    if (inner.startsWith('lib/node_modules/tree-sitter-wasms/out/')) {
      if (isDirectory) return true
      if (base.endsWith('.wasm')) return CODEGRAPH_EXTRA_WASMS.has(base)
      return !dropByGenericRules(inner, false)
    }
    if (inner.startsWith('lib/dist/extraction/wasm')) return true
    if (inner === 'lib/kernel' || inner.startsWith('lib/kernel/')) return true
    return !dropByGenericRules(inner, isDirectory)
  }

  // 3. tesseract.js-core：移除浏览器 base64 *.wasm.js；保留 Node 所需 .wasm/.js。
  if (pkg === 'tesseract.js-core') {
    if (!isDirectory && base.endsWith('.wasm.js')) return false
    if (!isDirectory && (base.endsWith('.wasm') || base.endsWith('.js'))) return true
    return !dropByGenericRules(inner, isDirectory)
  }

  // 4. tesseract.js：移除浏览器 UMD dist/文档/示例；保留 Node src/。
  if (pkg === 'tesseract.js') {
    if (TESSERACT_JS_DROP_TOP.has(top)) return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 5. typescript：保留 lib.d.ts / lib.*.d.ts、zh-cn 本地化及运行时 JS；移除其他 locale 与 API .d.ts。
  if (pkg === 'typescript') {
    if (top === 'lib') {
      if (parts.length === 1) return true
      if (TYPESCRIPT_DROP_LOCALES.has(parts[1])) return false
      if (parts[1] === 'zh-cn') return true
      if (!isDirectory && (base === 'lib.d.ts' || (base.startsWith('lib.') && base.endsWith('.d.ts')))) return true
      if (!isDirectory && (base === 'typescript.d.ts' || base === 'tsserverlibrary.d.ts')) return false
    }
    return !dropByGenericRules(inner, isDirectory)
  }

  // 6. exceljs（仅 tsc 回退模式存在）：移除浏览器 dist/。
  if (pkg === 'exceljs') {
    if (top === 'dist') return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 7. pdfkit：移除上游 .yarn 缓存。
  if (pkg === 'pdfkit') {
    if (top === '.yarn') return false
    return !dropByGenericRules(inner, isDirectory)
  }

  // 8. @napi-rs/canvas-*：显式保护 Skia 原生模块与 icudtl.dat。
  if (pkg.startsWith('@napi-rs/canvas-')) {
    if (!isDirectory && (base.endsWith('.node') || base === 'icudtl.dat')) return true
    return !dropByGenericRules(inner, isDirectory)
  }

  return !dropByGenericRules(inner, isDirectory)
}

// ==================== package-lock 传递闭包求解 ====================

function platformAllows(values, current) {
  if (!values?.length) return true
  return !values.includes(`!${current}`) && (values.every(value => value.startsWith('!')) || values.includes(current))
}

function resolveLockfilePackageKey(lockPackages, parentKey, depName) {
  let current = parentKey
  while (current) {
    const candidate = `${current}/node_modules/${depName}`
    if (lockPackages[candidate]) return candidate
    const idx = current.lastIndexOf('/node_modules/')
    current = idx >= 0 ? current.slice(0, idx) : ''
  }
  const top = `node_modules/${depName}`
  return lockPackages[top] ? top : null
}

function resolveExternalDependencyClosure(lockPackages, externalDependencies, sourceRoot) {
  const visited = new Set()
  const queue = []
  for (const seed of externalDependencies) {
    const key = resolveLockfilePackageKey(lockPackages, '', seed)
    if (!key) throw new Error(`[copy-bin] bundle-manifest 外部依赖未出现在 package-lock.json：${seed}`)
    if (!visited.has(key)) {
      visited.add(key)
      queue.push(key)
    }
  }
  while (queue.length > 0) {
    const key = queue.shift()
    const locked = lockPackages[key]
    if (!locked) continue
    if (locked.link) throw new Error(`[copy-bin] 不允许打包链接依赖：${key}`)
    if (!platformAllows(locked.os, process.platform) || !platformAllows(locked.cpu, process.arch)) continue
    for (const dep of Object.keys(locked.dependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) throw new Error(`[copy-bin] 缺少传递依赖 ${dep}（来自 ${key}）`)
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
    for (const dep of Object.keys(locked.optionalDependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) continue
      const targetLocked = lockPackages[target]
      if (!targetLocked || !platformAllows(targetLocked.os, process.platform) || !platformAllows(targetLocked.cpu, process.arch)) continue
      if (!fs.existsSync(path.join(sourceRoot, target, 'package.json'))) continue
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
    for (const dep of Object.keys(locked.peerDependencies ?? {})) {
      const target = resolveLockfilePackageKey(lockPackages, key, dep)
      if (!target) continue
      const targetLocked = lockPackages[target]
      if (!targetLocked || targetLocked.dev) continue
      if (!platformAllows(targetLocked.os, process.platform) || !platformAllows(targetLocked.cpu, process.arch)) continue
      if (!fs.existsSync(path.join(sourceRoot, target, 'package.json'))) continue
      if (!visited.has(target)) {
        visited.add(target)
        queue.push(target)
      }
    }
  }
  return [...visited].sort((a, b) => a.localeCompare(b))
}

function validateBundleManifest(bundleManifest, buildManifest, sourceDistDir) {
  if (!bundleManifest || bundleManifest.schemaVersion !== 1 || bundleManifest.format !== 'bundle') {
    throw new Error('[copy-bin] dist-bundle/runtime/bundle-manifest.json 格式无效')
  }
  if (bundleManifest.buildId !== buildManifest.buildId) {
    throw new Error(`[copy-bin] bundle-manifest buildId (${bundleManifest.buildId}) 与 build-manifest (${buildManifest.buildId}) 不一致`)
  }
  if (bundleManifest.engineVersion !== buildManifest.version) {
    throw new Error(`[copy-bin] bundle-manifest engineVersion (${bundleManifest.engineVersion}) 与 build-manifest (${buildManifest.version}) 不一致`)
  }
  if (!Array.isArray(bundleManifest.externalDependencies) || bundleManifest.externalDependencies.length === 0) {
    throw new Error('[copy-bin] bundle-manifest.json 缺少 externalDependencies')
  }
  if (!Array.isArray(bundleManifest.bundledDependencies)) {
    throw new Error('[copy-bin] bundle-manifest.json 缺少 bundledDependencies')
  }
  if (!bundleManifest.entrypoints || typeof bundleManifest.entrypoints !== 'object') {
    throw new Error('[copy-bin] bundle-manifest.json 缺少 entrypoints')
  }
  for (const [name, rel] of Object.entries(bundleManifest.entrypoints)) {
    if (typeof rel !== 'string' || !rel || rel.split('/').includes('..') || path.isAbsolute(rel)) {
      throw new Error(`[copy-bin] bundle-manifest.json 包含无效入口：${name} -> ${rel}`)
    }
    const full = path.join(sourceDistDir, rel)
    const stat = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`[copy-bin] 缺少 bundle-manifest.json 声明的入口文件：${rel}`)
    }
  }
}

function copyTree(source, destination, keep = () => true) {
  fs.cpSync(source, destination, {
    recursive: true,
    filter(file) {
      const rel = path.relative(source, file)
      const stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) {
        throw new Error(`[copy-bin] 禁止打包符号链接：${file}`)
      }
      if (rel.split(path.sep).at(-1) === '.gitkeep' && stat.isFile() && stat.size === 0) return false
      if (rel.split(path.sep).some(part => part === '.git' || part === '.env' || part.startsWith('.env.'))) return false
      return keep(file, rel, stat)
    },
  })
}

function checkPatch(packageDir) {
  const result = spawnSync(
    process.execPath,
    [path.join(agentEngineRoot, 'scripts/apply-node-pty-patch.mjs'), '--package-dir', packageDir, '--check'],
    { encoding: 'utf8', windowsHide: true },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`SDK node-pty patch verification failed: ${result.stderr || result.stdout}`)
  }
}

async function main() {
  const distMode = parseDistMode()
  const hasDistBundle = fs.existsSync(path.join(agentEngineRoot, 'dist-bundle', 'runtime', 'bundle-manifest.json'))

  let sourceDistRel = 'dist'
  let distFormat = 'tsc'
  if (distMode === 'bundle') {
    if (!hasDistBundle) {
      throw new Error(
        `[copy-bin] 错误：未找到 dist-bundle/runtime/bundle-manifest.json\n` +
        `请先在 agent-engine 根目录执行：\n` +
        `  npm run build:bundle`
      )
    }
    sourceDistRel = 'dist-bundle'
    distFormat = 'bundle'
  } else if (distMode === 'auto' && hasDistBundle) {
    sourceDistRel = 'dist-bundle'
    distFormat = 'bundle'
  }

  const sourceDistDir = path.join(agentEngineRoot, sourceDistRel)
  const sourceMainJs = path.join(sourceDistDir, 'main.js')
  if (!fs.existsSync(sourceMainJs)) {
    throw new Error(
      `[copy-bin] 错误：${sourceDistRel}/main.js 不存在 (${sourceMainJs})\n` +
      `请先在 agent-engine 根目录执行：\n` +
      `  ${distFormat === 'bundle' ? 'npm run build:bundle' : 'npm run build'}`
    )
  }

  if (!fs.existsSync(srcNodeModules)) {
    throw new Error(
      `[copy-bin] 错误：node_modules 不存在 (${srcNodeModules})\n` +
      `请先在 agent-engine 根目录执行：npm install`
    )
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(agentEngineRoot, 'package.json'), 'utf8'))
  const lockPath = path.join(agentEngineRoot, 'package-lock.json')
  if (!fs.existsSync(lockPath)) {
    throw new Error('[copy-bin] 错误：缺少 package-lock.json，无法确定性求解运行时依赖')
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  if (lock.lockfileVersion < 2 || !lock.packages) {
    throw new Error('[copy-bin] 错误：需要 package-lock v2/v3')
  }

  const buildManifestPath = path.join(sourceDistDir, 'runtime', 'build-manifest.json')
  if (!fs.existsSync(buildManifestPath)) {
    throw new Error(`[copy-bin] 错误：缺少 ${sourceDistRel}/runtime/build-manifest.json`)
  }
  const buildManifest = JSON.parse(fs.readFileSync(buildManifestPath, 'utf8'))
  if (!/^sha256:[a-f0-9]{64}$/.test(buildManifest.buildId || '') || buildManifest.protocolVersion !== 1) {
    throw new Error(`[copy-bin] 错误：${sourceDistRel}/runtime/build-manifest.json 无效`)
  }

  if (process.env.AETHER_SKIP_BUILD_FRESHNESS_CHECK !== '1') {
    const identityPath = path.join(sourceDistDir, 'runtime', 'build-identity.js')
    if (fs.existsSync(identityPath)) {
      const { createBuildManifest } = await import(pathToFileURL(identityPath).href)
      const current = createBuildManifest(agentEngineRoot)
      if (current.buildId !== buildManifest.buildId) {
        throw new Error(
          `[copy-bin] ${sourceDistRel} 构建产物已过期（buildId 不匹配源码），请先执行 ` +
          `${distFormat === 'bundle' ? 'npm run build:bundle' : 'npm run build'}`
        )
      }
    }
  }

  let bundleManifest = null
  if (distFormat === 'bundle') {
    bundleManifest = JSON.parse(fs.readFileSync(path.join(sourceDistDir, 'runtime', 'bundle-manifest.json'), 'utf8'))
    validateBundleManifest(bundleManifest, buildManifest, sourceDistDir)
  }

  checkPatch(path.join(agentEngineRoot, 'node_modules/node-pty'))

  if (fs.existsSync(binDir)) {
    console.log('[copy-bin] 清理旧 bin/ 目录...')
    fs.rmSync(binDir, { recursive: true, force: true })
  }
  fs.mkdirSync(binDir, { recursive: true })

  // ==================== 复制 dist（dist-bundle 或 dist） → bin/dist/ ====================

  console.log(`[copy-bin] 模式: ${distFormat}，复制 ${sourceDistRel}/ → bin/dist/`)
  copyTree(sourceDistDir, binDistDir, (_file, rel) =>
    !rel.split(path.sep).includes('__tests__') &&
    !/\.(?:test|spec)\./.test(rel) &&
    !/\.map$|\.d\.ts$/.test(rel)
  )
  // 保持历史 bin/main.js 入口可用，同时不破坏相对 ESM 路径解析。
  fs.writeFileSync(binMainJs, "import './dist/main.js'\n", 'utf8')

  const shellAssetSrc = path.join(agentEngineRoot, 'src', 'terminal', 'workspace-shell.mjs')
  if (fs.existsSync(shellAssetSrc)) {
    const shellAssetDst = path.join(binDistDir, 'terminal', 'workspace-shell.mjs')
    fs.mkdirSync(path.dirname(shellAssetDst), { recursive: true })
    fs.copyFileSync(shellAssetSrc, shellAssetDst)
  }

  // Preserve already-built (including signed) native helpers copied from dist-bundle/ or dist/.
  // Only fall back to src/ when an asset is missing, and verify every packaged helper against its .sha256 and bundle-manifest.
  const nativeHelperSpecs = [
    { relDir: 'core/command-jobs/assets', exeName: 'command-supervisor.exe', shaName: 'command-supervisor.sha256', srcName: 'command-supervisor.cs' },
    { relDir: 'core/command-jobs/assets', exeName: 'aether-sandbox-runner.exe', shaName: 'aether-sandbox-runner.sha256', srcName: 'aether-sandbox-runner.cs' },
    { relDir: 'tools/desktop/assets', exeName: 'aether-desktop-cua.exe', shaName: 'aether-desktop-cua.sha256', srcName: 'aether-desktop-cua.cs' },
  ]
  for (const spec of nativeHelperSpecs) {
    const dstDir = path.join(binDistDir, ...spec.relDir.split('/'))
    fs.mkdirSync(dstDir, { recursive: true })
    for (const assetName of [spec.exeName, spec.shaName, spec.srcName]) {
      const dstPath = path.join(dstDir, assetName)
      if (!fs.existsSync(dstPath)) {
        const srcPath = path.join(agentEngineRoot, 'src', ...spec.relDir.split('/'), assetName)
        if (fs.existsSync(srcPath)) {
          fs.copyFileSync(srcPath, dstPath)
        }
      }
    }
    const exePath = path.join(dstDir, spec.exeName)
    const shaPath = path.join(dstDir, spec.shaName)
    if (!fs.existsSync(exePath) || !fs.existsSync(shaPath)) {
      throw new Error(`[copy-bin] 缺少原生辅助程序或校验文件：${spec.relDir}/${spec.exeName}`)
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest('hex')
    const fileSha = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
    if (actualSha !== fileSha) {
      throw new Error(`[copy-bin] 原生辅助程序 SHA-256 校验失败：${spec.relDir}/${spec.exeName} (expected ${fileSha}, got ${actualSha})`)
    }
    const manifestEntry = bundleManifest?.nativeAssets?.files?.[`${spec.relDir}/${spec.exeName}`]
    if (manifestEntry?.sha256 && manifestEntry.sha256 !== `sha256:${actualSha}`) {
      throw new Error(`[copy-bin] 原生辅助程序与 bundle-manifest.json 摘要不一致：${spec.relDir}/${spec.exeName}`)
    }
  }

  // ==================== 复制并裁剪 node_modules → bin/node_modules ====================

  fs.mkdirSync(binNodeModules, { recursive: true })
  const copiedPackages = new Set()

  function copyPackage(packagePath, locked) {
    if (copiedPackages.has(packagePath)) return
    if (!packagePath.startsWith('node_modules/') || packagePath.split('/').includes('..')) {
      throw new Error(`[copy-bin] 无效锁文件包路径：${packagePath}`)
    }
    if (!platformAllows(locked.os, process.platform) || !platformAllows(locked.cpu, process.arch)) return
    const source = path.join(agentEngineRoot, packagePath)
    if (!fs.existsSync(path.join(source, 'package.json'))) {
      if (locked.optional) return
      throw new Error(`[copy-bin] 缺少已安装依赖：${packagePath}`)
    }
    const installed = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'))
    if (installed.version !== locked.version) {
      throw new Error(`[copy-bin] 已安装版本与 package-lock.json 不一致：${packagePath}`)
    }
    const destination = path.join(binDir, packagePath)
    const relPkgRoot = packagePath.slice('node_modules/'.length)
    copyTree(source, destination, (_file, rel, stat) => {
      if (!rel) return true
      if (rel.split(path.sep).includes('node_modules')) return false
      const fullRel = `${relPkgRoot}/${rel.replaceAll('\\', '/')}`
      return shouldKeepNodeModuleEntry(fullRel, stat.isDirectory())
    })
    copiedPackages.add(packagePath)
  }

  if (distFormat === 'bundle') {
    const closure = resolveExternalDependencyClosure(lock.packages, bundleManifest.externalDependencies, agentEngineRoot)
    for (const packagePath of closure) {
      copyPackage(packagePath, lock.packages[packagePath])
    }
    console.log(
      `[copy-bin] 按 bundle-manifest 闭包裁剪 node_modules：保留 ${copiedPackages.size} 个包` +
      `（${bundleManifest.externalDependencies.length} 个外部根依赖，移除 ${bundleManifest.bundledDependencies.length} 个已内联纯 JS 依赖）`
    )
  } else {
    for (const [packagePath, locked] of Object.entries(lock.packages).sort(([a], [b]) => a.localeCompare(b))) {
      if (!packagePath || locked.dev) continue
      if (locked.link) throw new Error(`[copy-bin] 不允许打包链接依赖：${packagePath}`)
      copyPackage(packagePath, locked)
    }
    console.log(`[copy-bin] tsc 模式复制 node_modules：保留 ${copiedPackages.size} 个生产包`)
  }

  // typescript 在引擎诊断和解耦 LSP fallbackPath 中需要，确保始终存在于运行时依赖中。
  if (lock.packages['node_modules/typescript']) {
    copyPackage('node_modules/typescript', lock.packages['node_modules/typescript'])
  }

  // codegraph 的平台原生包将自身运行时依赖封装在 lib/node_modules 中（不在根 lockfile 中），必须随包复制。
  const codegraphPlatformPkg = `@colbymchenry/codegraph-${CURRENT_PLATFORM_ARCH}`
  const codegraphBundleDeps = path.join(agentEngineRoot, 'node_modules', codegraphPlatformPkg, 'lib', 'node_modules')
  if (
    fs.existsSync(codegraphBundleDeps) &&
    fs.existsSync(path.join(binNodeModules, codegraphPlatformPkg, 'package.json'))
  ) {
    copyTree(
      codegraphBundleDeps,
      path.join(binNodeModules, codegraphPlatformPkg, 'lib', 'node_modules'),
      (_file, rel, stat) => {
        if (!rel) return true
        const fullRel = `${codegraphPlatformPkg}/lib/node_modules/${rel.replaceAll('\\', '/')}`
        return shouldKeepNodeModuleEntry(fullRel, stat.isDirectory())
      },
    )
  }

  // 在裁剪后校验受保护的 node-pty 补丁文件（含 typings/node-pty.d.ts）字节级完整。
  checkPatch(path.join(binNodeModules, 'node-pty'))

  fs.mkdirSync(path.join(binDir, 'scripts'), { recursive: true })
  fs.copyFileSync(path.join(agentEngineRoot, 'scripts/apply-node-pty-patch.mjs'), path.join(binDir, 'scripts/apply-node-pty-patch.mjs'))
  fs.copyFileSync(path.join(agentEngineRoot, 'scripts/provision-default-admin.mjs'), path.join(binDir, 'scripts/provision-default-admin.mjs'))
  fs.cpSync(path.join(agentEngineRoot, 'scripts/patches'), path.join(binDir, 'scripts/patches'), { recursive: true })

  // ==================== 复制技能目录 ====================

  const skillsCandidates = [
    path.join(agentEngineRoot, '.aether', 'skills'),
    path.join(agentEngineRoot, 'SKILLs'),
  ]
  const skillsSrc = skillsCandidates.find(p => fs.existsSync(p))
  const skillsDst = path.join(binDir, 'SKILLs')
  if (skillsSrc) {
    console.log(`[copy-bin] 复制 ${skillsSrc} → bin/SKILLs/`)
    copyTree(skillsSrc, skillsDst)
  } else {
    console.warn('[copy-bin] 警告：技能目录不存在（.aether/skills 与 SKILLs 均未找到），跳过')
  }

  // ==================== 复制配置文件（.env.example 等） ====================

  for (const f of ['.env.example', 'config']) {
    const src = path.join(agentEngineRoot, f)
    if (fs.existsSync(src)) {
      const dst = path.join(binDir, f)
      if (fs.statSync(src).isDirectory()) copyTree(src, dst)
      else fs.copyFileSync(src, dst)
      console.log(`[copy-bin] 复制 ${f} → bin/${f}`)
    }
  }

  // ==================== 写入运行时 package.json ====================

  const declaredDependencyNames = distFormat === 'bundle'
    ? [...new Set([...bundleManifest.externalDependencies, 'typescript'])].sort((a, b) => a.localeCompare(b))
    : [...new Set([...Object.keys(rootPkg.dependencies ?? {}), 'typescript'])].sort((a, b) => a.localeCompare(b))

  const runtimeDependencies = Object.fromEntries(
    declaredDependencyNames.map(name => {
      const depPkgPath = path.join(binNodeModules, name, 'package.json')
      if (!fs.existsSync(depPkgPath)) {
        throw new Error(`[copy-bin] 声明的运行时依赖缺失：${name}`)
      }
      return [name, JSON.parse(fs.readFileSync(depPkgPath, 'utf8')).version]
    }),
  )

  const runtimePkg = {
    name: rootPkg.name,
    version: rootPkg.version,
    type: rootPkg.type ?? 'module',
    private: true,
    dependencies: runtimeDependencies,
  }
  fs.writeFileSync(path.join(binDir, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8')
  console.log(`[copy-bin] 写入 bin/package.json (type: ${runtimePkg.type}, dependencies: ${declaredDependencyNames.length})`)
  console.log(`\n[copy-bin] ✓ bin/ 构建完成（格式: ${distFormat}，buildId: ${buildManifest.buildId}）`)
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
