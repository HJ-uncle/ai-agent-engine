import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isAdminKey } from './auth/admin-key-format.js'

export type KeyFileName = 'admin' | 'default-tenant-admin'
export interface KeyFile { path: string; key: string }
interface NewKeyFile extends KeyFile { discard(): Promise<void> }
export const operatorHome = () => resolve(process.env.AETHER_GLOBAL_DIR?.trim() || join(homedir(), '.aether'))
const keyDirectory = () => join(operatorHome(), 'secrets')

// chmod alone does not establish a private Windows ACL. Restrict the empty file before writing.
export async function protectWindowsPath(path: string, directory = false) {
  if (process.platform !== 'win32') return
  const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32'), run = promisify(execFile)
  const who = await run(join(system, 'whoami.exe'), ['/user','/fo','csv','/nh'], { windowsHide:true, timeout:5000 })
  const sid = who.stdout.match(/"(S-1-[0-9]+(?:-[0-9]+)+)"\s*$/im)?.[1]
  if (!sid) throw new Error('Cannot identify the operating account')
  await run(join(system, 'icacls.exe'), [path,'/inheritance:r','/grant:r','*'+sid+(directory ? ':(OI)(CI)(F)' : ':(F)')], { windowsHide:true, timeout:5000 })
}

export async function saveNewKey(kind: KeyFileName, key: string, explicit?: string): Promise<NewKeyFile> {
  const dir = explicit ? dirname(explicit) : keyDirectory()
  await mkdir(dir, {recursive:true, mode:0o700})
  for (let attempt = 0; attempt < 4; attempt++) {
    const suffix = attempt ? `-${Date.now()}-${randomBytes(4).toString('hex')}` : ''
    const path = explicit ?? join(dir, kind+suffix+'.key')
    const handle = await open(path, 'wx', 0o600).catch(error => {
      if (!explicit && error.code === 'EEXIST') return null
      throw error
    })
    if (!handle) continue
    let owned: {dev: bigint; ino: bigint} | undefined
    const discard = async () => {
      const current = await lstat(path, {bigint:true}).catch(() => null)
      if (owned && current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) await unlink(path)
    }
    try {
      try {
        owned = await handle.stat({bigint:true}); await handle.chmod(0o600); await protectWindowsPath(path)
        await handle.writeFile(key+'\n', 'utf8'); await handle.sync()
      } finally { await handle.close() }
      return { path, key, discard }
    } catch (error) { await discard(); throw error }
  }
  throw new Error('No private file available')
}

/** Only redisplay one of our local backups if it still authenticates for THIS database and role. */
export async function findSavedKey(kind: KeyFileName, hashes: readonly string[]): Promise<KeyFile | undefined> {
  if (!hashes.length) return
  const dir = keyDirectory(), wanted = new Set(hashes)
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return
  const names = (await readdir(dir, {withFileTypes:true}).catch(() => []))
    .filter(f => f.isFile() && new RegExp(`^${kind}(?:-\\d+(?:-[a-f0-9]+)?)?\\.key$`).test(f.name)).map(f => f.name).sort()
  for (const name of names) {
    const path = join(dir, name)
    try {
      const original = await lstat(path, {bigint:true})
      if (!original.isFile() || original.size > 128n) continue
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const stat = await file.stat({bigint:true})
        if (!stat.isFile() || original.dev !== stat.dev || original.ino !== stat.ino || stat.size > 128n) continue
        const data = Buffer.alloc(129), {bytesRead} = await file.read(data, 0, data.length, 0)
        const key = data.toString('utf8', 0, bytesRead).replace(/\r?\n$/, '')
        if ((kind === 'admin' ? isAdminKey(key) : /^[A-Za-z0-9_-]{43}$/.test(key)) && wanted.has(createHash('sha256').update(key).digest('hex'))) return {path, key}
      } finally { await file.close() }
    } catch { /* An unreadable or moved backup is not a reason to rotate an existing credential. */ }
  }
}
