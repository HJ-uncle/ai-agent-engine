import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants, open, mkdir, lstat, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import os from 'node:os'
import { provisionOfflineAdmin } from './api/http/admin/rbac-storage.js'

// chmod on Windows does not establish a private ACL. Restrict the empty new file before writing a key.
async function privateWindowsFile(file: string): Promise<void> {
  if (process.platform !== 'win32') return
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32'), run = promisify(execFile)
  const who = await run(join(system,'whoami.exe'), ['/user','/fo','csv','/nh'], {windowsHide:true,timeout:5000})
  const sid = who.stdout.match(/"(S-1-[0-9]+(?:-[0-9]+)+)"\s*$/im)?.[1]
  if (!sid) throw new Error('Cannot identify the operating account')
  await run(join(system,'icacls.exe'), [file,'/inheritance:r','/grant:r','*'+sid+':(F)'], {windowsHide:true,timeout:5000})
}

const DEFAULT_ADMIN_NAME = '运维后台管理员'
const DEFAULT_KEY_DIR_NAME = 'secrets'

/** This command uses local filesystem authority. It does not load service or desktop secrets. */
export async function createManagementOwner(args: readonly string[]): Promise<number> {
  const options = parseOptions(args)
  if (!options) return usage()
  try {
    await loadRuntimeEnvironment()
    const db = resolveDatabasePath(options.data)
    const output = options.out ? resolve(options.out) : await chooseDefaultKeyPath('admin.key')
    await assertSqliteFile(db)
    if (await exists(output)) {
      process.stderr.write('输出文件已存在，本次不会覆盖。请删除无效文件后重试，或使用 --out 指定新的私有文件。\n')
      return 1
    }
    let owned: { dev: bigint; ino: bigint } | undefined
    try {
      await provisionOfflineAdmin(db, options.name || DEFAULT_ADMIN_NAME, async key => {
        await mkdir(dirname(output), {recursive:true, mode:0o700})
        const file = await open(output,'wx',0o600)
        try { owned = await file.stat({bigint:true}); await file.chmod(0o600); await privateWindowsFile(output); await file.writeFile(key+'\n','utf8'); await file.sync() } finally { await file.close() }
      })
      process.stdout.write(`后台主管理员已创建。\n密钥文件：${output}\n请打开该私有文件，将其中整行内容粘贴到后台登录页；密钥不会显示在终端，也不会覆盖既有凭据。\n`)
      return 0
    } catch {
      if (owned) { // The store never throws after confirming commit. Only clean up our own unsuccessful file.
        try { const actual=await lstat(output,{bigint:true}); if(actual.isFile()&&actual.dev===owned.dev&&actual.ino===owned.ino) await unlink(output) } catch { /* the operator may already have moved it */ }
      }
      throw new Error('provisioning failed')
    }
  } catch (error) {
    const message = error instanceof Error && error.message === 'provisioning failed'
      ? '未能确认后台管理员创建成功。请检查管理员文件、数据库与目录权限；不要覆盖已有的密钥文件。'
      : error instanceof Error && error.message === 'memory database'
        ? '当前引擎使用内存数据库，无法离线创建后台管理员；请切换到持久化部署后重试。'
        : '请先启动引擎，并确保当前终端使用与引擎相同的启动目录和配置。若数据库路径不是默认值，请用 --data 指定实际主数据库。'
    process.stderr.write(message + '\n')
    return 1
  }
}

function parseOptions(args: readonly string[]): { data?: string; out?: string; name?: string } | null {
  if (args.length === 1 && ['-h', '--help', 'help'].includes(args[0])) return null
  if (args.length % 2 !== 0) return null
  const options: { data?: string; out?: string; name?: string } = {}
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i], value = args[i + 1]
    if (!['--data','--out','--name'].includes(name) || !value || value.startsWith('--')) return null
    if (name === '--data') { if (options.data) return null; options.data = value }
    else if (name === '--out') { if (options.out) return null; options.out = value }
    else { if (options.name) return null; options.name = value }
  }
  return options
}

async function loadRuntimeEnvironment(): Promise<void> {
  // Keep CLI, direct Engine and desktop-owned Engine on the same ~/.aether/.ae
  // startup contract. The dynamic import also keeps token-only CLI commands fast.
  await import('./env.js')
  const { resolveRuntimeLaunchConfig, resolveRuntimeWorkspaceRoot } = await import('./core/runtime-profile.js')
  resolveRuntimeLaunchConfig({ workspaceRoot: resolveRuntimeWorkspaceRoot() })
}

function resolveDatabasePath(explicit: string | undefined): string {
  const configured = explicit?.trim() || process.env.DATA_DIR?.trim() || process.env.AETHER_ASSOCIATED_DB?.trim() || './data/agent.db'
  if (configured === ':memory:' || configured.startsWith('file::memory:')) throw new Error('memory database')
  return resolve(configured)
}

function defaultKeyDirectory(): string {
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() ? resolve(process.env.AETHER_GLOBAL_DIR) : join(os.homedir(), '.aether')
  return join(globalDir, DEFAULT_KEY_DIR_NAME)
}

async function chooseDefaultKeyPath(fileName: string): Promise<string> {
  const dir = defaultKeyDirectory()
  const extension = fileName.endsWith('.key') ? '.key' : ''
  const base = extension ? fileName.slice(0, -extension.length) : fileName
  for (let index = 0; index < 1000; index++) {
    const suffix = index === 0 ? '' : `-${Date.now()}${index > 1 ? `-${index}` : ''}`
    const candidate = join(dir, `${base}${suffix}${extension}`)
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('key path unavailable')
}

async function exists(file: string): Promise<boolean> {
  try { await lstat(file); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

async function assertSqliteFile(db: string): Promise<void> {
  try {
    const check = await open(db, constants.O_RDONLY)
    try {
      const header = Buffer.alloc(16)
      if ((await check.read(header, 0, 16, 0)).bytesRead !== 16 || header.toString('latin1') !== 'SQLite format 3\0') throw new Error()
    } finally { await check.close() }
  } catch { throw new Error('database unavailable') }
}

function usage(): number {
  process.stderr.write('用法：node dist/admin-cli.js admin create [--data <主数据库>] [--out <私有文件>] [--name <管理员姓名>]\n不填写参数时，会自动读取当前引擎配置，并将密钥保存到 ~/.aether/secrets/admin.key（已有文件会自动使用新的文件名）。\n')
  return 2
}
