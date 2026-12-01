#!/usr/bin/env node

/**
 * Provision the first local default tenant administrator without exposing the
 * API key in process output. This is intentionally offline: it does not start
 * the HTTP server and it never updates an existing user.
 *
 * Zero-configuration usage from the engine installation directory:
 *   node scripts/provision-default-admin.mjs
 *
 * Advanced usage (only when an operator deliberately uses a non-default store):
 *   node scripts/provision-default-admin.mjs --out <0600-file> [--data <db>]
 */
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync, openSync, closeSync, fchmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createClient } from '@libsql/client'

const scriptRoot = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_KEY_DIR = 'secrets'

function parseArguments() {
  const options = { data: undefined, out: undefined }
  for (let index = 0; index < process.argv.length - 2; index += 2) {
    const name = process.argv[index + 2], value = process.argv[index + 3]
    if (name === '--help' || name === '-h') return { help: true }
    if (!['--data', '--out'].includes(name) || !value || value.startsWith('--') || options[name.slice(2)] !== undefined) return null
    options[name.slice(2)] = value
  }
  return options
}

async function loadEngineEnvironment() {
  // The packaged script shares the compiled Engine bootstrap, so DATA_DIR,
  // .env and the selected ~/.aether workspace resolve exactly like the server.
  const compiledEnv = path.join(scriptRoot, '..', 'dist', 'env.js')
  if (existsSync(compiledEnv)) {
    await import(pathToFileURL(compiledEnv).href)
    return
  }
  const envFile = path.join(process.cwd(), '.env')
  if (!existsSync(envFile)) return
  try {
    for (const line of (await import('node:fs/promises')).readFile(envFile, 'utf8').then(String).then(value => value.split(/\r?\n/))) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const separator = trimmed.indexOf('=')
      if (separator < 1) continue
      const key = trimmed.slice(0, separator).trim(), value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, '')
      if (key && process.env[key] === undefined) process.env[key] = value
    }
  } catch { /* the normal argument and file checks below provide the safe error */ }
}

function databasePath(explicit) {
  const configured = explicit?.trim() || process.env.DATA_DIR?.trim() || process.env.AETHER_ASSOCIATED_DB?.trim() || './data/agent.db'
  if (configured === ':memory:' || configured.startsWith('file::memory:')) throw new Error('memory database')
  return path.resolve(configured)
}

function defaultKeyDirectory() {
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() ? path.resolve(process.env.AETHER_GLOBAL_DIR) : path.join(os.homedir(), '.aether')
  return path.join(globalDir, DEFAULT_KEY_DIR)
}

function defaultOutputPath() {
  const directory = defaultKeyDirectory(), base = 'default-tenant-admin', extension = '.key'
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (let index = 0; index < 1000; index += 1) {
    const suffix = index === 0 ? '' : `-${Date.now()}${index > 1 ? `-${index}` : ''}`
    const candidate = path.join(directory, `${base}${suffix}${extension}`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('key path unavailable')
}

function protectWindowsFile(file) {
  if (process.platform !== 'win32') return
  const system = process.env.SystemRoot || 'C:\\Windows'
  const who = execFileSync(path.join(system, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
  const sid = who.match(/"(S-1-[0-9]+(?:-[0-9]+)+)"\s*$/im)?.[1]
  if (!sid) throw new Error('Cannot identify the operating account')
  execFileSync(path.join(system, 'System32', 'icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { windowsHide: true, stdio: 'ignore' })
}

function usage() {
  console.error('用法：node scripts/provision-default-admin.mjs')
  console.error('高级：node scripts/provision-default-admin.mjs [--data <主数据库>] [--out <私有文件>]')
}

const options = parseArguments()
if (!options) {
  usage()
  process.exit(2)
}
if (options.help) {
  usage()
  process.exit(0)
}

await loadEngineEnvironment()
let output = ''
let db
let keyFileWritten = false
try {
  output = path.resolve(options.out || defaultOutputPath())
  const database = databasePath(options.data)
  if (existsSync(output)) {
    console.error(`输出文件已存在，本次不会覆盖：${output}`)
    process.exitCode = 2
  } else if (!existsSync(database)) {
    console.error(`没有找到引擎主数据库：${database}`)
    console.error('请先启动一次引擎；如果该实例使用了自定义数据库，再用 --data 指向实际文件。')
    process.exitCode = 2
  } else {
    db = createClient({ url: `file:${database}` })
    const existing = await db.execute({
      sql: 'SELECT id FROM users WHERE tenant_id = ?',
      args: ['default'],
    })
    if (existing.rows.length > 0) {
      console.log('默认租户管理员已经存在，本次没有修改账号或密钥。若忘记凭据，请使用“创建后台管理员”命令恢复后台访问。')
    } else {
      const apiKey = randomBytes(32).toString('base64url')
      const hash = createHash('sha256').update(apiKey).digest('hex')
      mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 })
      const fd = openSync(output, 'wx', 0o600)
      keyFileWritten = true
      try {
        fchmodSync(fd, 0o600)
        protectWindowsFile(output)
        writeFileSync(fd, `${apiKey}\n`, 'utf8')
      } finally { closeSync(fd) }
      const id = randomBytes(16).toString('hex')
      await db.execute({
        sql: `INSERT INTO users (id, tenant_id, api_key_hash, external_id, created_at)
              VALUES (?, ?, ?, ?, unixepoch())`,
        args: [id, 'default', hash, 'default'],
      })
      console.log(`默认租户管理员已创建。密钥文件：${output}`)
      console.log('请打开该私有文件，将其中整行内容保存到安全位置；密钥不会显示在终端，也不会覆盖既有账号。')
    }
  }
} catch (error) {
  if (keyFileWritten) {
    try { unlinkSync(output) } catch { /* preserve the original failure */ }
  }
  console.error(error instanceof Error && error.message === 'memory database'
    ? '当前引擎使用内存数据库，无法初始化默认租户管理员；请切换到持久化部署后重试。'
    : '初始化默认租户管理员失败。请确认当前终端与引擎使用同一安装目录、启动配置和主数据库。')
  process.exitCode = 1
} finally {
  db?.close()
}
