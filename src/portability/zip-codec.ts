import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import { validateSafeArchiveEntryPath } from './path-mapper.js'
import {
  BUNDLE_FORMAT,
  BUNDLE_SCHEMA_VERSION,
  PortabilityError,
  type BundleEncryptionKdf,
  type BundleEntry,
  type SessionBundleManifest,
} from './types.js'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 100_000
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB

export type BundleInput = string | Buffer | Uint8Array

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1

function deriveAesKey(passphrase: string, salt: Buffer, n = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, { N: n, r, p })
}

function validateManifestShape(raw: unknown): SessionBundleManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle manifest.json is not a valid JSON object', 400)
  }
  const m = raw as Partial<SessionBundleManifest>
  if (m.format !== BUNDLE_FORMAT) {
    throw new PortabilityError('INVALID_BUNDLE', `Not an Aether session bundle (unexpected format: ${String(m.format)})`, 400)
  }
  if (m.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw new PortabilityError(
      'UNSUPPORTED_SCHEMA',
      `Unsupported session bundle schemaVersion: ${String(m.schemaVersion)} (supported: ${BUNDLE_SCHEMA_VERSION})`,
      400,
    )
  }
  if (!m.session?.sessionId || !m.source?.machineFingerprint || !m.workspace) {
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle manifest.json is missing required session/source/workspace fields', 400)
  }
  return m as SessionBundleManifest
}

/**
 * Ultra-fast (<20ms) ZIP Central Directory reader that extracts ONLY `manifest.json`
 * from a local file or buffer without reading or decompressing the rest of the archive.
 */
export async function readZipManifestFast(input: BundleInput): Promise<SessionBundleManifest> {
  if (typeof input === 'string') {
    const fd = await fs.promises.open(input, 'r')
    try {
      const stat = await fd.stat()
      if (!stat.isFile() || stat.size < 22) {
        throw new PortabilityError('INVALID_BUNDLE', 'Bundle file is too small or not a regular file', 400)
      }
      const manifestBytes = await readSingleEntryFromFd(fd, stat.size, 'manifest.json')
      if (!manifestBytes) {
        throw new PortabilityError('INVALID_BUNDLE', 'Bundle is missing manifest.json', 400)
      }
      try {
        return validateManifestShape(JSON.parse(manifestBytes.toString('utf8')))
      } catch (error) {
        if (error instanceof PortabilityError) throw error
        throw new PortabilityError('INVALID_BUNDLE', 'Bundle manifest.json contains invalid JSON', 400)
      }
    } finally {
      await fd.close()
    }
  }

  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  if (buf.length < 22) {
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle buffer is too small to be a valid ZIP archive', 400)
  }
  const manifestBytes = readSingleEntryFromBuffer(buf, 'manifest.json')
  if (!manifestBytes) {
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle is missing manifest.json', 400)
  }
  try {
    return validateManifestShape(JSON.parse(manifestBytes.toString('utf8')))
  } catch (error) {
    if (error instanceof PortabilityError) throw error
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle manifest.json contains invalid JSON', 400)
  }
}

async function readRange(fd: fs.promises.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length)
  let totalRead = 0
  while (totalRead < length) {
    const { bytesRead } = await fd.read(buf, totalRead, length - totalRead, offset + totalRead)
    if (bytesRead === 0) break
    totalRead += bytesRead
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead)
}

function findEocdOffset(tail: Buffer): number {
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = tail.readUInt16LE(i + 20)
      if (i + 22 + commentLen === tail.length) return i
    }
  }
  return -1
}

function inflateZipEntry(compressed: Buffer, method: number, expectedUncompressedSize: number): Buffer {
  if (expectedUncompressedSize > MAX_MANIFEST_BYTES) {
    throw new PortabilityError('QUOTA_EXCEEDED', 'manifest.json exceeds 16 MiB limit', 400)
  }
  if (method === 0) return compressed
  if (method === 8) {
    return zlib.inflateRawSync(compressed, { maxOutputLength: MAX_MANIFEST_BYTES })
  }
  throw new PortabilityError('INVALID_BUNDLE', `Unsupported ZIP compression method (${method}) for manifest.json`, 400)
}

async function readSingleEntryFromFd(
  fd: fs.promises.FileHandle,
  fileSize: number,
  targetName: string,
): Promise<Buffer | null> {
  const tailLen = Math.min(fileSize, 65557)
  const tail = await readRange(fd, fileSize - tailLen, tailLen)
  const eocdPos = findEocdOffset(tail)
  if (eocdPos < 0) {
    throw new PortabilityError('INVALID_BUNDLE', 'File is not a valid ZIP archive (EOCD not found)', 400)
  }

  const cdSize = tail.readUInt32LE(eocdPos + 12)
  const cdOffset = tail.readUInt32LE(eocdPos + 16)
  // ZIP64 sentinel fallback
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > fileSize) {
    if (fileSize > 256 * 1024 * 1024) {
      throw new PortabilityError('INVALID_BUNDLE', 'ZIP64 archive exceeds fast-read fallback bound', 400)
    }
    const all = await readRange(fd, 0, fileSize)
    const files = unzipSync(all, { filter: info => info.name === targetName })
    return files[targetName] ? Buffer.from(files[targetName]) : null
  }

  const cdBuf = await readRange(fd, cdOffset, cdSize)
  let ptr = 0
  while (ptr + 46 <= cdBuf.length) {
    if (cdBuf.readUInt32LE(ptr) !== CD_SIG) break
    const method = cdBuf.readUInt16LE(ptr + 10)
    const compressedSize = cdBuf.readUInt32LE(ptr + 20)
    const uncompressedSize = cdBuf.readUInt32LE(ptr + 24)
    const nameLen = cdBuf.readUInt16LE(ptr + 28)
    const extraLen = cdBuf.readUInt16LE(ptr + 30)
    const commentLen = cdBuf.readUInt16LE(ptr + 32)
    const localHeaderOffset = cdBuf.readUInt32LE(ptr + 42)
    const name = cdBuf.toString('utf8', ptr + 46, ptr + 46 + nameLen)

    if (name === targetName) {
      const lfh = await readRange(fd, localHeaderOffset, 30)
      if (lfh.length < 30 || lfh.readUInt32LE(0) !== LFH_SIG) {
        throw new PortabilityError('INVALID_BUNDLE', 'Corrupted ZIP local file header', 400)
      }
      const lfhNameLen = lfh.readUInt16LE(26)
      const lfhExtraLen = lfh.readUInt16LE(28)
      const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
      const compressed = await readRange(fd, dataOffset, compressedSize)
      return inflateZipEntry(compressed, method, uncompressedSize)
    }

    ptr += 46 + nameLen + extraLen + commentLen
  }
  return null
}

function readSingleEntryFromBuffer(buf: Buffer, targetName: string): Buffer | null {
  const tailStart = Math.max(0, buf.length - 65557)
  const tail = buf.subarray(tailStart)
  const eocdPos = findEocdOffset(tail)
  if (eocdPos < 0) {
    throw new PortabilityError('INVALID_BUNDLE', 'Buffer is not a valid ZIP archive (EOCD not found)', 400)
  }
  const cdSize = tail.readUInt32LE(eocdPos + 12)
  const cdOffset = tail.readUInt32LE(eocdPos + 16)
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > buf.length) {
    const files = unzipSync(buf, { filter: info => info.name === targetName })
    return files[targetName] ? Buffer.from(files[targetName]) : null
  }
  let ptr = cdOffset
  const end = cdOffset + cdSize
  while (ptr + 46 <= end) {
    if (buf.readUInt32LE(ptr) !== CD_SIG) break
    const method = buf.readUInt16LE(ptr + 10)
    const compressedSize = buf.readUInt32LE(ptr + 20)
    const uncompressedSize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const localHeaderOffset = buf.readUInt32LE(ptr + 42)
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen)

    if (name === targetName) {
      if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
        throw new PortabilityError('INVALID_BUNDLE', 'Corrupted ZIP local file header', 400)
      }
      const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26)
      const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
      const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
      const compressed = buf.subarray(dataOffset, dataOffset + compressedSize)
      return inflateZipEntry(compressed, method, uncompressedSize)
    }

    ptr += 46 + nameLen + extraLen + commentLen
  }
  return null
}

/**
 * Create a `.aether-session` ZIP archive.
 * - Already-compressed entries (`store: true`, e.g., `.gz` CAS blobs & video/images) use level 0 (zero CPU waste).
 * - When `passphrase` is provided, packs all payload entries into an inner ZIP encrypted with AES-256-GCM
 *   (`payload.enc`), while leaving a safe plaintext `manifest.json` header so fast pre-flight inspection works.
 */
export function buildBundleArchiveBytes(
  manifest: SessionBundleManifest,
  entries: readonly BundleEntry[],
  passphrase?: string,
): Buffer {
  const buildZippable = (list: readonly BundleEntry[]): Zippable => {
    const map: Zippable = {}
    for (const entry of list) {
      const safeName = validateSafeArchiveEntryPath(entry.name)
      map[safeName] = entry.store ? [entry.data, { level: 0 }] : [entry.data, { level: 6 }]
    }
    return map
  }

  if (!passphrase) {
    const manifestBytes = strToU8(JSON.stringify(manifest, null, 2))
    const zippable = buildZippable([
      { name: 'manifest.json', data: manifestBytes, store: false },
      ...entries,
    ])
    return Buffer.from(zipSync(zippable))
  }

  // Encrypt inner bundle with AES-256-GCM
  const innerManifestBytes = strToU8(JSON.stringify(manifest, null, 2))
  const innerZip = Buffer.from(zipSync(buildZippable([
    { name: 'manifest.json', data: innerManifestBytes, store: false },
    ...entries,
  ])))

  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = deriveAesKey(passphrase, salt)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(innerZip), cipher.final()])
  const authTag = cipher.getAuthTag()

  const kdf: BundleEncryptionKdf = {
    algorithm: 'scrypt',
    saltHex: salt.toString('hex'),
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  }

  // Public outer manifest keeps minimal pre-flight header + encryption parameters.
  const outerManifest: SessionBundleManifest = {
    ...manifest,
    security: {
      sanitized: true,
      encrypted: true,
      payloadCipher: 'aes-256-gcm',
      kdf,
    },
    integrity: {
      casCount: manifest.integrity.casCount,
      filesSha256: {},
    },
  }

  return Buffer.from(zipSync({
    'manifest.json': [strToU8(JSON.stringify(outerManifest, null, 2)), { level: 6 }],
    'payload.enc': [encrypted, { level: 0 }],
  }))
}

export interface UnpackedBundle {
  manifest: SessionBundleManifest
  files: Record<string, Uint8Array>
}

export interface UnpackBundleOptions {
  passphrase?: string
  maxEntries?: number
  maxUncompressedBytes?: number
}

/**
 * Safely unpack a `.aether-session` archive with Zip Slip defense,
 * entry count & total uncompressed byte quotas, and optional AES-256-GCM decryption.
 */
export async function unpackBundleArchive(
  input: BundleInput,
  options: UnpackBundleOptions = {},
): Promise<UnpackedBundle> {
  const rawBytes = typeof input === 'string'
    ? await fs.promises.readFile(input)
    : (Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength))

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES

  const safeUnzip = (zipBytes: Uint8Array): Record<string, Uint8Array> => {
    let entryCount = 0
    let totalBytes = 0
    let rawFiles: Record<string, Uint8Array>
    try {
      rawFiles = unzipSync(zipBytes, {
        filter: info => {
          if (info.name.endsWith('/')) return false
          validateSafeArchiveEntryPath(info.name)
          entryCount += 1
          if (entryCount > maxEntries) {
            throw new PortabilityError('QUOTA_EXCEEDED', `Bundle exceeds maximum entry count (${maxEntries})`, 400)
          }
          totalBytes += info.originalSize
          if (totalBytes > maxBytes) {
            throw new PortabilityError('QUOTA_EXCEEDED', `Bundle uncompressed size exceeds limit (${maxBytes} bytes)`, 400)
          }
          return true
        },
      })
    } catch (error) {
      if (error instanceof PortabilityError) throw error
      throw new PortabilityError('INVALID_BUNDLE', `Failed to unpack ZIP bundle: ${error instanceof Error ? error.message : String(error)}`, 400)
    }

    // Re-check actual inflated bytes to guard against spoofed headers.
    let actualTotal = 0
    const normalized: Record<string, Uint8Array> = {}
    for (const [name, data] of Object.entries(rawFiles)) {
      const safe = validateSafeArchiveEntryPath(name)
      actualTotal += data.byteLength
      if (actualTotal > maxBytes) {
        throw new PortabilityError('QUOTA_EXCEEDED', `Bundle actual uncompressed size exceeds limit (${maxBytes} bytes)`, 400)
      }
      normalized[safe] = data
    }
    return normalized
  }

  const outerFiles = safeUnzip(rawBytes)
  const manifestRaw = outerFiles['manifest.json']
  if (!manifestRaw) {
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle is missing manifest.json', 400)
  }
  let outerManifest: SessionBundleManifest
  try {
    outerManifest = validateManifestShape(JSON.parse(strFromU8(manifestRaw)))
  } catch (error) {
    if (error instanceof PortabilityError) throw error
    throw new PortabilityError('INVALID_BUNDLE', 'Bundle manifest.json contains invalid JSON', 400)
  }

  if (!outerManifest.security?.encrypted) {
    return { manifest: outerManifest, files: outerFiles }
  }

  if (!options.passphrase) {
    throw new PortabilityError('PASSPHRASE_REQUIRED', '此会话包已加密，请输入导出时设置的口令。', 401)
  }
  const kdf = outerManifest.security.kdf
  const payload = outerFiles['payload.enc']
  if (!kdf || kdf.algorithm !== 'scrypt' || !payload) {
    throw new PortabilityError('INVALID_BUNDLE', 'Encrypted bundle is missing encryption parameters or payload.enc', 400)
  }

  let decryptedZip: Buffer
  try {
    const key = deriveAesKey(options.passphrase, Buffer.from(kdf.saltHex, 'hex'), kdf.n, kdf.r, kdf.p)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(kdf.ivHex, 'hex'))
    decipher.setAuthTag(Buffer.from(kdf.authTagHex, 'hex'))
    decryptedZip = Buffer.concat([decipher.update(payload), decipher.final()])
  } catch {
    throw new PortabilityError('DECRYPTION_FAILED', '口令错误或加密会话包已损坏。', 401)
  }

  const innerFiles = safeUnzip(decryptedZip)
  const innerManifestRaw = innerFiles['manifest.json']
  if (!innerManifestRaw) {
    throw new PortabilityError('INVALID_BUNDLE', 'Decrypted bundle is missing inner manifest.json', 400)
  }
  const innerManifest = validateManifestShape(JSON.parse(strFromU8(innerManifestRaw)))
  return {
    manifest: { ...innerManifest, security: outerManifest.security },
    files: innerFiles,
  }
}

export async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  const resolved = path.resolve(targetPath)
  await fs.promises.mkdir(path.dirname(resolved), { recursive: true })
  const tmp = `${resolved}.${process.pid}.${crypto.randomUUID()}.tmp`
  const handle = await fs.promises.open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await fs.promises.rename(tmp, resolved)
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => undefined)
    throw error
  }
}
