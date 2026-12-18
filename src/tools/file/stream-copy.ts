import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** Backpressure bounds memory for staging, verification and rollback snapshots. */
export async function streamBytes(file: string, destination?: string, signal?: AbortSignal) {
  const digest = createHash('sha256')
  let byteLength = 0
  const meter = new Transform({ transform(chunk, _encoding, done) {
    digest.update(chunk)
    byteLength += chunk.length
    done(null, chunk)
  } })
  const sink = destination ? fs.createWriteStream(destination, { flags: 'wx' })
    : new Writable({ write(_chunk, _encoding, done) { done() } })
  await pipeline(fs.createReadStream(file), meter, sink, { signal })
  return { hash: 'sha256:' + digest.digest('hex'), byteLength }
}

export async function copyVersion(file: string, signal?: AbortSignal) {
  try {
    const before = fs.statSync(file)
    if (!before.isFile()) throw new Error('Copy requires a regular file')
    const version = await streamBytes(file, undefined, signal)
    return { ...version, stat: before }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { hash: 'missing', byteLength: 0, stat: undefined }
  }
}
