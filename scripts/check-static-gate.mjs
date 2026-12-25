#!/usr/bin/env node
/**
 * ai-agent-engine 增量静态门禁（棘轮基线校验）
 *
 * 用法：
 *   node scripts/check-static-gate.mjs                  # 全量扫描并与基线比对
 *   node scripts/check-static-gate.mjs --changed        # 仅扫描 git 改动/未跟踪的生产 TS 文件
 *   node scripts/check-static-gate.mjs --update-baseline # 全量扫描并刷新存量基线
 *   node scripts/check-static-gate.mjs --files a.ts b.ts # 定向扫描指定文件
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')
const baselinePath = path.join(scriptDir, 'static-gate.baseline.json')
const eslintBin = path.join(repoRoot, 'node_modules', 'eslint', 'bin', 'eslint.js')
const configPath = path.join(repoRoot, '.eslintrc.gate.cjs')

const GATE_RULES = new Set([
  '@typescript-eslint/no-floating-promises',
  '@typescript-eslint/no-misused-promises',
  '@typescript-eslint/await-thenable',
  'no-empty',
])

const argv = process.argv.slice(2)
const updateBaseline = argv.includes('--update-baseline')
const changedOnly = argv.includes('--changed')
const filesFlagIdx = argv.indexOf('--files')
const explicitFiles = filesFlagIdx >= 0 ? argv.slice(filesFlagIdx + 1).filter(a => !a.startsWith('--')) : []

if (updateBaseline && (changedOnly || explicitFiles.length > 0)) {
  console.error('[static-gate] --update-baseline 必须全量运行，不可与 --changed 或 --files 合用。')
  process.exit(2)
}

function toPosixRel(filePath) {
  return path.relative(repoRoot, path.resolve(repoRoot, filePath)).split(path.sep).join('/')
}

function isProductionTsFile(relPosix) {
  if (!relPosix.startsWith('src/')) return false
  if (!relPosix.endsWith('.ts') || relPosix.endsWith('.d.ts')) return false
  if (relPosix.includes('/__tests__/') || relPosix.endsWith('.test.ts') || relPosix.endsWith('.spec.ts')) return false
  return fs.existsSync(path.join(repoRoot, relPosix))
}

function getChangedTargetFiles() {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  const files = new Set()
  for (const rawLine of out.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    // porcelain v1: XY <path> or XY <old> -> <new>
    const payload = rawLine.slice(3).trim()
    const target = payload.includes(' -> ') ? payload.split(' -> ').pop().trim() : payload
    const unquoted = target.replace(/^"|"$/g, '')
    const rel = toPosixRel(unquoted)
    if (isProductionTsFile(rel)) files.add(rel)
  }
  return [...files].sort()
}

const targets = explicitFiles.length > 0
  ? explicitFiles.map(toPosixRel).filter(isProductionTsFile)
  : changedOnly
    ? getChangedTargetFiles()
    : ['src']

if (targets.length === 0) {
  console.log('[static-gate] 未发现待检查的生产 TS 改动文件，直接通过。')
  process.exit(0)
}

const eslintArgs = [
  eslintBin,
  '--no-eslintrc',
  '--config',
  configPath,
  '--ext',
  '.ts',
  '--format',
  'json',
  '--no-error-on-unmatched-pattern',
  ...targets,
]

const run = spawnSync(process.execPath, eslintArgs, {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})

if (run.error) {
  console.error('[static-gate] 执行 ESLint 失败:', run.error)
  process.exit(2)
}

if (run.status !== 0 && run.status !== 1) {
  console.error('[static-gate] ESLint 配置或运行异常 (exit=%d):', run.status)
  if (run.stderr) console.error(run.stderr)
  if (run.stdout) console.error(run.stdout)
  process.exit(2)
}

let results
try {
  results = JSON.parse(run.stdout || '[]')
} catch (err) {
  console.error('[static-gate] 无法解析 ESLint JSON 输出:', err)
  if (run.stderr) console.error(run.stderr)
  process.exit(2)
}

const currentCounts = {}
const currentDetails = {}
const fatalErrors = []
let totalViolations = 0

for (const fileResult of results) {
  const rel = toPosixRel(fileResult.filePath)
  for (const msg of fileResult.messages ?? []) {
    if (msg.fatal) {
      fatalErrors.push({ rel, line: msg.line ?? 0, col: msg.column ?? 0, message: msg.message })
      continue
    }
    if (!msg.ruleId || !GATE_RULES.has(msg.ruleId)) continue
    totalViolations++
    currentCounts[rel] ??= {}
    currentCounts[rel][msg.ruleId] = (currentCounts[rel][msg.ruleId] ?? 0) + 1
    currentDetails[rel] ??= {}
    currentDetails[rel][msg.ruleId] ??= []
    currentDetails[rel][msg.ruleId].push({
      line: msg.line ?? 0,
      column: msg.column ?? 0,
      message: msg.message,
    })
  }
}

if (fatalErrors.length > 0) {
  console.error('[static-gate] 存在解析/类型加载致命错误：')
  for (const f of fatalErrors) {
    console.error(`  ${f.rel}:${f.line}:${f.col} — ${f.message}`)
  }
  process.exit(2)
}

function buildSortedFileMap(map) {
  const sorted = {}
  for (const file of Object.keys(map).sort()) {
    const rules = {}
    for (const rule of Object.keys(map[file]).sort()) {
      if (map[file][rule] > 0) rules[rule] = map[file][rule]
    }
    if (Object.keys(rules).length > 0) sorted[file] = rules
  }
  return sorted
}

if (updateBaseline) {
  const payload = {
    version: 1,
    rules: [...GATE_RULES].sort(),
    totalViolations,
    files: buildSortedFileMap(currentCounts),
  }
  fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  console.log(
    `[static-gate] 已刷新基线: ${path.relative(repoRoot, baselinePath)} ` +
      `(${Object.keys(payload.files).length} 个文件, ${totalViolations} 处存量)`,
  )
  process.exit(0)
}

if (!fs.existsSync(baselinePath)) {
  console.error(`[static-gate] 缺少基线文件 ${baselinePath}，请先运行 npm run lint:gate:update`)
  process.exit(2)
}

const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
const baselineFiles = baseline.files ?? {}

const checkedFiles = new Set(results.map(r => toPosixRel(r.filePath)))
if (!changedOnly && explicitFiles.length === 0) {
  for (const f of Object.keys(baselineFiles)) checkedFiles.add(f)
}

const regressions = []
const improvements = []

for (const file of [...checkedFiles].sort()) {
  const curRules = currentCounts[file] ?? {}
  const baseRules = baselineFiles[file] ?? {}
  const allRules = new Set([...Object.keys(curRules), ...Object.keys(baseRules)])
  for (const rule of [...allRules].sort()) {
    const cur = curRules[rule] ?? 0
    const base = baseRules[rule] ?? 0
    if (cur > base) {
      regressions.push({
        file,
        rule,
        base,
        cur,
        details: currentDetails[file]?.[rule] ?? [],
      })
    } else if (cur < base) {
      improvements.push({ file, rule, base, cur })
    }
  }
}

if (regressions.length > 0) {
  console.error(`[static-gate] ✗ 发现 ${regressions.length} 项新增静态门禁违规（超出存量基线）：\n`)
  for (const reg of regressions) {
    console.error(`  ${reg.file} [${reg.rule}] 基线=${reg.base} -> 当前=${reg.cur} (+${reg.cur - reg.base})`)
    for (const d of reg.details) {
      console.error(`    L${d.line}:${d.column} ${d.message}`)
    }
  }
  console.error('\n请修复新增违规（显式后台 Promise 请加 `void`，有意忽略清理错误请在 catch 中注明原因注释）。')
  process.exit(1)
}

const modeLabel = explicitFiles.length > 0 ? 'files' : changedOnly ? 'changed' : 'full'
console.log(
  `[static-gate] ✓ 通过 (${modeLabel}，检查 ${results.length} 个文件，当前命中 ${totalViolations} 处，均未超出基线)`,
)
if (improvements.length > 0) {
  const reduced = improvements.reduce((sum, item) => sum + (item.base - item.cur), 0)
  console.log(
    `[static-gate] 提示：检测到存量旧债减少 ${reduced} 处（涉及 ${improvements.length} 项），` +
      `可运行 \`npm run lint:gate:update\` 收紧基线水位。`,
  )
}
