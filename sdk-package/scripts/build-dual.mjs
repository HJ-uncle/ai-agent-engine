#!/usr/bin/env node
/**
 * 双格式构建脚本（CommonJS + ESM，零额外打包依赖）
 *
 * 产出布局：
 * - dist/                 CommonJS 产物 + TypeScript .d.ts 声明（完全兼容既有脚本与 CJS 消费方）
 * - dist/esm/             纯 ESM 产物 + package.json { "type": "module" }
 * - dist/esm/client/      零 Node 内置依赖的纯 Fetch 入口（agent-engine-sdk/client）
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const packageDir = path.resolve(scriptDir, '..')
const distDir = path.join(packageDir, 'dist')
const esmDir = path.join(distDir, 'esm')

function resolveTscBin() {
  const candidates = [
    path.join(packageDir, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.resolve(packageDir, '..', 'node_modules', 'typescript', 'bin', 'tsc'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error('typescript compiler (tsc) not found in sdk-package or parent node_modules')
}

const tscBin = resolveTscBin()

// 1. 清理旧产物，确保不存在陈旧文件
fs.rmSync(distDir, { recursive: true, force: true })

// 2. 编译 CJS + .d.ts -> dist/
execFileSync(process.execPath, [tscBin, '-p', path.join(packageDir, 'tsconfig.json')], {
  cwd: packageDir,
  stdio: 'inherit',
})

// 3. 编译 ESM -> dist/esm/
execFileSync(process.execPath, [tscBin, '-p', path.join(packageDir, 'tsconfig.esm.json')], {
  cwd: packageDir,
  stdio: 'inherit',
})

// 4. 标记 dist/esm 为纯 ESM 子目录
fs.writeFileSync(
  path.join(esmDir, 'package.json'),
  `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
  'utf8',
)

// 5. 为 ESM 入口提供原生 import.meta.url 版包根目录解析（替代 CJS __dirname）
fs.writeFileSync(
  path.join(esmDir, 'embedded', 'packageRoot.js'),
  [
    "import path from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    '',
    'export function getSdkPackageRoot() {',
    '  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..")',
    '}',
    '',
  ].join('\n'),
  'utf8',
)

console.log('[sdk-package] Dual build (CJS + ESM + d.ts) complete.')
