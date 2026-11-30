import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { decrypt, encrypt } from '../../utils/encryption.js'
import { getUserAetherDir } from '../../core/aether-config.js'

const FILE_VERSION = 1
const VALUES_FILE = 'settings.json'
const SECRETS_FILE = path.join('secrets', 'settings.json')

interface ValuesDocument {
  version: number
  values: Record<string, string>
}

function defaultDocument(): ValuesDocument {
  return { version: FILE_VERSION, values: {} }
}

function readDocument(file: string, label: string): ValuesDocument {
  if (!fs.existsSync(file)) return defaultDocument()
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symbolic links are not allowed')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !((parsed as { values?: unknown }).values) || typeof (parsed as { values: unknown }).values !== 'object' ||
      Array.isArray((parsed as { values: unknown }).values)) {
      throw new Error('invalid values document')
    }
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries((parsed as { values: Record<string, unknown> }).values)) {
      if (typeof value !== 'string') throw new Error(`invalid value for ${key}`)
      values[key] = value
    }
    return { version: typeof (parsed as { version?: unknown }).version === 'number' ? (parsed as { version: number }).version : FILE_VERSION, values }
  } catch (error) {
    throw new Error(`${label} 无法解析：${error instanceof Error ? error.message : String(error)}`)
  }
}

function writeAtomic(file: string, document: ValuesDocument): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600)
    fs.writeFileSync(descriptor, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(temporary, file)
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor) } catch { /* best effort */ }
    }
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* best effort */ }
  }
}

let mutationQueue: Promise<void> = Promise.resolve()
function runSerialized<T>(operation: () => T | Promise<T>): Promise<T> {
  let release!: () => void
  const predecessor = mutationQueue
  mutationQueue = new Promise<void>(resolve => { release = resolve })
  return predecessor.catch(() => undefined).then(operation).finally(release)
}

/**
 * File-backed replacement for the legacy system_config key/value table.
 *
 * Non-secret values live in ~/.aether/settings.json. Secret values are kept in
 * ~/.aether/secrets/settings.json and use the same encryption contract as the
 * legacy store. The class intentionally resolves the global directory lazily,
 * so embedded hosts may inject AETHER_GLOBAL_DIR after module import.
 */
export class FileSystemConfigStore {
  constructor(private readonly rootOverride?: string) {}

  private root(): string {
    return path.resolve(this.rootOverride ?? process.env.AETHER_GLOBAL_DIR?.trim() ?? path.join(os.homedir(), '.aether'))
  }

  private valuesFile(): string { return path.join(this.root(), VALUES_FILE) }
  private secretsFile(): string { return path.join(this.root(), SECRETS_FILE) }

  async get(key: string): Promise<string | null> {
    const plain = readDocument(this.valuesFile(), '配置文件')
    if (Object.prototype.hasOwnProperty.call(plain.values, key)) return plain.values[key]
    const secrets = readDocument(this.secretsFile(), '配置密钥文件')
    const stored = secrets.values[key]
    if (stored === undefined) return null
    try { return decrypt(stored) } catch { return null }
  }

  async getAll(): Promise<Record<string, string | null>> {
    const plain = readDocument(this.valuesFile(), '配置文件')
    const secrets = readDocument(this.secretsFile(), '配置密钥文件')
    const out: Record<string, string | null> = { ...plain.values }
    for (const [key, stored] of Object.entries(secrets.values)) {
      try { out[key] = decrypt(stored) } catch { out[key] = null }
    }
    return out
  }

  async set(key: string, value: string, isSecret: boolean): Promise<void> {
    await runSerialized(() => {
      const plain = readDocument(this.valuesFile(), '配置文件')
      const secrets = readDocument(this.secretsFile(), '配置密钥文件')
      if (isSecret) {
        delete plain.values[key]
        secrets.values[key] = encrypt(value)
      } else {
        plain.values[key] = value
        delete secrets.values[key]
      }
      writeAtomic(this.valuesFile(), plain)
      if (Object.keys(secrets.values).length > 0 || fs.existsSync(this.secretsFile())) writeAtomic(this.secretsFile(), secrets)
    })
  }

  async delete(key: string): Promise<void> {
    await runSerialized(() => {
      const plain = readDocument(this.valuesFile(), '配置文件')
      const secrets = readDocument(this.secretsFile(), '配置密钥文件')
      delete plain.values[key]
      delete secrets.values[key]
      if (fs.existsSync(this.valuesFile()) || Object.keys(plain.values).length > 0) writeAtomic(this.valuesFile(), plain)
      if (fs.existsSync(this.secretsFile()) || Object.keys(secrets.values).length > 0) writeAtomic(this.secretsFile(), secrets)
    })
  }
}
