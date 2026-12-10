#!/usr/bin/env node
/**
 * create-cdn-package.js
 *
 * 将 sdk-package/bin/ 目录打包为平台 .tgz，供上传到 CDN 或客户端离线导入。
 *
 * 使用方式：
 *   node scripts/create-cdn-package.js [version] [platform]
 *
 * 示例：
 *   node scripts/create-cdn-package.js 2.0.0 win32-x64
 *   node scripts/create-cdn-package.js 2.0.0           # 自动检测当前平台
 *
 * 产出：
 *   release/agent-engine-<version>-<platform>.tgz
 *
 * 前置条件：
 *   1. 主包已执行 npm run build:bundle（或 npm run build）
 *   2. sdk-package 已执行 npm run build:full（产出 bin/）
 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const { createTgzSync } = require('./tar-helper')

// ==================== 参数解析 ====================

const sdkPackageDir = path.resolve(__dirname, '..')
const agentEngineRoot = path.resolve(sdkPackageDir, '..')
const binDir = path.join(sdkPackageDir, 'bin')
const releaseDir = path.join(agentEngineRoot, 'release')

const version = process.argv[2] || require(path.join(agentEngineRoot, 'package.json')).version
const platform = process.argv[3] || `${process.platform}-${process.arch}`

console.log(`\n[create-cdn-package] 打包版本: ${version}，平台: ${platform}`)

// ==================== 前置检查与完整性门禁 ====================

function fail(message) {
  console.error(`[create-cdn-package] 错误：${message}`)
  process.exit(1)
}

if (!fs.existsSync(binDir)) {
  fail(`bin/ 目录不存在: ${binDir}\n请先执行：npm run build:full`)
}

const requiredFiles = [
  'dist/main.js',
  'dist/runtime/build-manifest.json',
  'dist/terminal/workspace-shell.mjs',
  'package.json',
  'SKILLs/skills.config.json',
  'scripts/apply-node-pty-patch.mjs',
  'node_modules/node-pty/.aether-node-pty-patch.json',
  'node_modules/typescript/package.json',
]
for (const rel of requiredFiles) {
  if (!fs.existsSync(path.join(binDir, rel))) {
    fail(`bin/ 缺少必需文件：${rel}\n请先执行：npm run build:full`)
  }
}

const buildManifest = JSON.parse(fs.readFileSync(path.join(binDir, 'dist/runtime/build-manifest.json'), 'utf8'))
if (!/^sha256:[a-f0-9]{64}$/.test(buildManifest.buildId || '') || buildManifest.protocolVersion !== 1) {
  fail('bin/dist/runtime/build-manifest.json 无效')
}

const bundleManifestPath = path.join(binDir, 'dist/runtime/bundle-manifest.json')
const isBundleFormat = fs.existsSync(bundleManifestPath)
const distFormat = isBundleFormat ? 'bundle' : 'tsc'
if (isBundleFormat) {
  const bundleManifest = JSON.parse(fs.readFileSync(bundleManifestPath, 'utf8'))
  if (bundleManifest.schemaVersion !== 1 || bundleManifest.format !== 'bundle') {
    fail('bin/dist/runtime/bundle-manifest.json 格式无效')
  }
  if (bundleManifest.buildId !== buildManifest.buildId) {
    fail(`bundle-manifest buildId (${bundleManifest.buildId}) 与 build-manifest (${buildManifest.buildId}) 不一致`)
  }
  for (const [name, rel] of Object.entries(bundleManifest.entrypoints ?? {})) {
    const entryPath = path.join(binDir, 'dist', rel)
    const stat = fs.lstatSync(entryPath, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size === 0) {
      fail(`缺少 bundle 入口 (${name}): dist/${rel}`)
    }
  }
  const externalSet = new Set(bundleManifest.externalDependencies ?? [])
  const leaked = (bundleManifest.bundledDependencies ?? []).filter(dep =>
    !externalSet.has(dep) && fs.existsSync(path.join(binDir, 'node_modules', dep, 'package.json'))
  )
  if (leaked.length > 0) {
    fail(`bundle 形态 bin/node_modules 中残留已内联依赖：${leaked.join(', ')}`)
  }
}

// ==================== 创建输出目录 ====================

fs.mkdirSync(releaseDir, { recursive: true })

const outputFile = path.join(releaseDir, `agent-engine-${version}-${platform}.tgz`)

// ==================== 打包 ====================

console.log(`[create-cdn-package] 正在打包（格式: ${distFormat}），请稍候...`)
console.log(`  源目录：${binDir}`)
console.log(`  输出：${outputFile}`)

let lastPercent = -1
let totalFiles = 0
function onProgress({ done, total, percent, stage }) {
  totalFiles = total
  if (stage === 'compressing') {
    process.stdout.write('\r[create-cdn-package] 压缩中...                      ')
    return
  }
  if (percent === lastPercent) return
  lastPercent = percent
  const filled = Math.floor(percent / 5)
  const bar = '█'.repeat(filled) + '░'.repeat(20 - filled)
  process.stdout.write(`\r[create-cdn-package] [${bar}] ${percent}%  (${done}/${total} 文件)`)
}

createTgzSync(binDir, outputFile, 'package', onProgress)
process.stdout.write('\n')

const stats = fs.statSync(outputFile)
const sizeMB = (stats.size / 1024 / 1024).toFixed(1)
const sha256 = `sha256:${crypto.createHash('sha256').update(fs.readFileSync(outputFile)).digest('hex')}`
const cdnBase = 'https://fyav-pipe.s3.netease.com/static/wuzu-client/agent-engine'
const cdnUrl = `${cdnBase}/${version}/${path.basename(outputFile)}`

console.log('\n✓ 打包完成！')
console.log(`  格式：${distFormat}  buildId：${buildManifest.buildId}`)
console.log(`  文件数：${totalFiles}  压缩大小：${sizeMB} MB`)
console.log(`  SHA-256：${sha256}`)
console.log('\n  上传到 S3 的路径：')
console.log(`  ${version}/${path.basename(outputFile)}`)

// ==================== 更新 versions.json ====================

const versionsFile = path.join(releaseDir, 'versions.json')

let versionsJson = { latest: version, versions: [] }
if (fs.existsSync(versionsFile)) {
  try {
    versionsJson = JSON.parse(fs.readFileSync(versionsFile, 'utf8'))
  } catch (e) {
    console.warn(`[create-cdn-package] versions.json 解析失败，将重建：${e.message}`)
  }
}

let versionEntry = versionsJson.versions.find(v => v.version === version)
if (!versionEntry) {
  versionEntry = {
    version,
    releaseDate: new Date().toISOString().slice(0, 10),
    changelog: '',
    platforms: {},
  }
  versionsJson.versions.push(versionEntry)
  versionsJson.versions.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
}

if (!versionEntry.platforms) versionEntry.platforms = {}
versionEntry.releaseDate = new Date().toISOString().slice(0, 10)
versionEntry.platforms[platform] = {
  url: cdnUrl,
  size: stats.size,
  sha256,
  format: distFormat,
  buildId: buildManifest.buildId,
  fileCount: totalFiles,
}

versionsJson.latest = versionsJson.versions[0].version

fs.writeFileSync(versionsFile, JSON.stringify(versionsJson, null, 2) + '\n', 'utf8')
console.log('\n  versions.json 已更新：')
console.log(`    平台: ${platform}  格式: ${distFormat}  url: ${cdnUrl}  size: ${stats.size}`)
console.log(`  文件路径：${versionsFile}`)
