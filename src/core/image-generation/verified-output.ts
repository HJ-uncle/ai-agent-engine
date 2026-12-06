import { Readable } from 'node:stream'
import { crc32, createInflate } from 'node:zlib'
import { MAX_RESULT_ASSET_BYTES } from '../final-result.js'

type Format = 'png' | 'jpg' | 'webp'
type Size = { width: number; height: number }
export type ImageVerificationFailureReason = 'corrupt' | 'dimensions' | 'decoder_unavailable'
export class ImageOutputVerificationError extends Error {
  readonly reason: ImageVerificationFailureReason
  readonly width?: number
  readonly height?: number
  constructor(
    message: string,
    reason: ImageVerificationFailureReason = 'corrupt',
    size?: { width?: number; height?: number },
  ) {
    super(message)
    this.name = 'ImageOutputVerificationError'
    this.reason = reason
    this.width = size?.width
    this.height = size?.height
  }
}
export const MAX_IMAGE_PIXELS = 16_777_216
export const MAX_IMAGE_EDGE = 16384
const bad = (): never => { throw new ImageOutputVerificationError('网关返回的图像像素数据无效或不完整，请重新生成。', 'corrupt') }
const dimensions = (width: number, height: number): Size => {
  if (!width || !height) return bad()
  if (width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || width * height > MAX_IMAGE_PIXELS) {
    throw new ImageOutputVerificationError(
      '网关返回的图片尺寸过大，最多支持 1677 万像素，单边不超过 16384 像素。',
      'dimensions',
      { width, height },
    )
  }
  return { width, height }
}
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const adam7 = [[0,0,8,8], [4,0,8,8], [0,4,4,8], [2,0,4,4], [0,2,2,4], [1,0,2,2], [0,1,1,2]]
const depths: Record<number, number[]> = { 0:[1,2,4,8,16], 2:[8,16], 3:[1,2,4,8], 4:[8,16], 6:[8,16] }
const samples: Record<number, number> = { 0:1, 2:3, 3:1, 4:2, 6:4 }

async function pngRaster(bytes: Buffer): Promise<Size> {
  if (bytes.length < 45 || !bytes.subarray(0,8).equals(pngMagic) || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') return bad()
  const size = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20)), depth = bytes[24], color = bytes[25], interlaced = bytes[28]
  if (!depths[color]?.includes(depth) || bytes[26] || bytes[27] || interlaced > 1) return bad()
  const chunks: Buffer[] = []; let compressed = 0, ended = false, pastData = false, palette = false, count = 0
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos), name = bytes.toString('ascii',pos+4,pos+8), end = pos+8+length
    if (++count > 65536 || end + 4 > bytes.length || crc32(bytes.subarray(pos+4,end)) !== bytes.readUInt32BE(end)) return bad()
    if ((name === 'IHDR' && pos !== 8) || ['acTL','fcTL','fdAT'].includes(name)) return bad()
    if (name === 'PLTE') {
      if (palette || chunks.length || !length || length % 3 || length > 768 || color === 0 || color === 4 || (color === 3 && length / 3 > 2 ** depth)) return bad()
      palette = true
    }
    if (name === 'IDAT') {
      if (pastData || (color === 3 && !palette)) return bad()
      chunks.push(bytes.subarray(pos+8,end)); compressed += length
    } else if (chunks.length) pastData = true
    if ((bytes[pos+4] & 32) === 0 && !['IHDR','IDAT','PLTE','IEND'].includes(name)) return bad()
    pos = end+4
    if (name === 'IEND') { if (length || pos !== bytes.length) return bad(); ended = true; break }
  }
  if (!ended || !compressed) return bad()
  // Some rasterizers paint transparent pixels when IDAT is corrupt. Check every scanline,
  // including Adam7 passes. Streaming avoids allocating the entire decompressed image here.
  const passes = (interlaced ? adam7 : [[0,0,1,1]]).map(([x,y,dx,dy]) => {
    const w = Math.ceil((size.width-x)/dx), h = Math.ceil((size.height-y)/dy)
    return { rows: w > 0 ? Math.max(0,h) : 0, stride: 1 + Math.ceil(w * samples[color] * depth / 8) }
  }).filter(pass => pass.rows)
  const maxBytes = passes.reduce((sum,p) => sum + p.rows * p.stride,0)
  const input = Readable.from(chunks), inflate = createInflate()
  let written = 0, nextRow = 0, i = 0, rows = 0
  try {
    input.pipe(inflate)
    for await (const value of inflate) {
      const part: Buffer = value, end = written + part.length
      if (end > maxBytes) return bad()
      while (i < passes.length && nextRow < end) {
        if (part[nextRow-written] > 4) return bad()
        nextRow += passes[i].stride
        if (++rows === passes[i].rows) { i++; rows = 0 }
      }
      written = end
    }
    if (written !== maxBytes || i !== passes.length || inflate.bytesWritten !== compressed) return bad()
  } catch { return bad() } finally { input.destroy(); inflate.destroy() }
  return size
}

function jpegSize(bytes: Buffer): Size {
  if (bytes.length < 10 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length-2) !== 0xffd9) return bad()
  let size: Size | undefined
  for (let pos = 2; pos + 1 < bytes.length && bytes[pos++] === 255;) {
    while (bytes[pos] === 255) pos++
    const tag = bytes[pos++]; if (pos + 2 > bytes.length) return bad()
    const n = bytes.readUInt16BE(pos); if (n < 2 || pos + n > bytes.length) return bad()
    if ([0xc0,0xc1,0xc2].includes(tag)) {
      if (n < 8 || size) return bad()
      size = dimensions(bytes.readUInt16BE(pos+5), bytes.readUInt16BE(pos+3))
    }
    if (tag === 0xda) return size && n >= 6 && pos + n < bytes.length - 2 ? size : bad()
    pos += n
  }
  return bad()
}

function webpSize(bytes: Buffer): Size {
  if (bytes.length < 25 || bytes.toString('ascii',0,4) !== 'RIFF' || bytes.toString('ascii',8,12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length-8) return bad()
  let canvas: Size | undefined, pixels: Size | undefined, pos=12
  for (;pos+8 <= bytes.length;) {
    const n = bytes.readUInt32LE(pos+4), kind = bytes.toString('ascii',pos,pos+4), at=pos+8
    pos = at+n+(n%2); if (pos > bytes.length) return bad()
    if (kind === 'VP8X') {
      if (n !== 10 || canvas || at !== 20 || (bytes[at]&2)) return bad()
      canvas = dimensions(1+bytes.readUIntLE(at+4,3), 1+bytes.readUIntLE(at+7,3))
    } else if (kind === 'VP8 ') {
      if (n <= 10 || pixels || (bytes[at]&1) || bytes.readUIntBE(at+3,3) !== 0x9d012a) return bad()
      pixels = dimensions(bytes.readUInt16LE(at+6)&0x3fff, bytes.readUInt16LE(at+8)&0x3fff)
    } else if (kind === 'VP8L') {
      if (n <= 5 || pixels || bytes[at] !== 0x2f || (bytes[at+4]&0xe0)) return bad()
      const bits = bytes.readUInt32LE(at+1)
      pixels = dimensions((bits&0x3fff)+1, ((bits>>>14)&0x3fff)+1)
    } else if (kind === 'ANIM' || kind === 'ANMF') return bad()
  }
  if (pos !== bytes.length || !pixels || (canvas && (canvas.width !== pixels.width || canvas.height !== pixels.height))) return bad()
  return pixels
}

async function inspectGeneratedImage(bytes: Buffer, extension: Format): Promise<Size & { lastPixel: Uint8ClampedArray }> {
  if (!bytes.length || bytes.length > MAX_RESULT_ASSET_BYTES) return bad()
  const size = extension === 'png' ? await pngRaster(bytes) : extension === 'jpg' ? jpegSize(bytes) : webpSize(bytes)
  // The PDF runtime already ships this rasterizer and platform binding in the production engine.
  // Only initiate native decoding after the dimensions of the single raster have been bounded.
  const { loadImage, createCanvas } = await import('@napi-rs/canvas').catch(() => { throw new ImageOutputVerificationError('图片解码组件不可用，请检查引擎安装。', 'decoder_unavailable') })
  try {
    const img = await loadImage(bytes)
    // EXIF orientation can swap dimensions on a 90 degree rotation.
    if (!(img.width === size.width && img.height === size.height || img.width === size.height && img.height === size.width)) return bad()
    const canvas = createCanvas(img.width,img.height)
    try {
      const ctx = canvas.getContext('2d'); ctx.drawImage(img,0,0)
      return { width: img.width, height: img.height, lastPixel: ctx.getImageData(img.width-1,img.height-1,1,1).data }
    } finally { canvas.width = canvas.height = 1 }
  } catch { return bad() }
}

/** Validate bounded bytes before publishing; callers retain the original encoded file. */
export async function verifyGeneratedImage(bytes: Buffer, extension: Format): Promise<Size> {
  const { width, height } = await inspectGeneratedImage(bytes, extension)
  return { width, height }
}

/** Build and staging exercise the same decoder as Work, with a known opaque pixel and no gateway request. */
export async function verifyImageDecoderRuntime(): Promise<void> {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGMQDD3z/4WS3X8AEigEecq/u88AAAAASUVORK5CYII=', 'base64')
  const { width, height, lastPixel } = await inspectGeneratedImage(png, 'png')
  if (width !== 2 || height !== 1 || !Buffer.from(lastPixel).equals(Buffer.from([232, 34, 62, 255]))) {
    throw new Error('图像解码组件没有还原校验图片的原始像素，请重新安装引擎依赖。')
  }
}
