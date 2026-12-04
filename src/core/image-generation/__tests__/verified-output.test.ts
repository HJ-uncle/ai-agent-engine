import { describe, expect, it } from 'vitest'
import { crc32, deflateSync } from 'node:zlib'
import { createCanvas } from '@napi-rs/canvas'
import { ImageOutputVerificationError, verifyGeneratedImage, verifyImageDecoderRuntime } from '../verified-output.js'

function chunk(name: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(name), data]), n = Buffer.alloc(4), sum = Buffer.alloc(4)
  n.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body)); return Buffer.concat([n, body, sum])
}
function png(raster: Buffer, width = 2, height = 2, adam7 = false) {
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height,4)
  header[8] = 8; header[9] = 6; header[12] = Number(adam7)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR',header), chunk('IDAT',raster), chunk('IEND',Buffer.alloc(0))])
}
const twoByTwo = deflateSync(Buffer.alloc(18))

describe('generated image pixel validation', () => {
  it('passes the release pixel probe using the actual image decoder', async () => {
    await expect(verifyImageDecoderRuntime()).resolves.toBeUndefined()
  })
  for (const [ext, mime] of [['png','image/png'], ['jpg','image/jpeg'], ['webp','image/webp']] as const) {
    it('decodes and draws original '+ext+' pixels with exact dimensions', async () => {
      const canvas = createCanvas(41,27), ctx = canvas.getContext('2d')
      ctx.fillStyle = '#e8af42'; ctx.fillRect(1,1,32,23)
      const image = mime === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer(mime)
      await expect(verifyGeneratedImage(image,ext)).resolves.toEqual({ width: 41, height: 27 })
    })
  }
  it('accepts packed Adam7 passes even when a small image has empty passes', async () => {
    // Adam7 for 2×2 RGBA8: one pixel each on passes 1 and 6, two on pass 7.
    await expect(verifyGeneratedImage(png(deflateSync(Buffer.alloc(5+5+9)),2,2,true),'png')).resolves.toEqual({ width: 2, height: 2 })
  })
  it.each([
    ['broken deflate', Buffer.from('corrupt bytes')], ['missing pixels', deflateSync(Buffer.alloc(4))],
    ['extra pixels', deflateSync(Buffer.alloc(19))], ['invalid scanline filter', deflateSync(Buffer.from([0,...Array(8).fill(0),7,...Array(8).fill(0)]))],
    ['unexpected bytes after zlib end', Buffer.concat([twoByTwo, Buffer.from('x')])]
  ] as const)('fails a complete CRC-valid PNG container with %s', async (_, compressed) => {
    await expect(verifyGeneratedImage(png(compressed),'png')).rejects.toThrow(ImageOutputVerificationError)
  })
  it('rejects a bad CRC or excessive dimensions before native decoding', async () => {
    const damaged = png(twoByTwo); damaged[29] ^= 1
    await expect(verifyGeneratedImage(damaged,'png')).rejects.toThrow(/像素数据无效/)
    await expect(verifyGeneratedImage(png(twoByTwo,8192,8192),'png')).rejects.toThrow(/尺寸过大/)
    const c = createCanvas(10,9), ctx = c.getContext('2d'); ctx.fillRect(0,0,8,8)
    const jpg = c.toBuffer('image/jpeg'), marker = jpg.indexOf(Buffer.from([0xff,0xc0])); expect(marker).toBeGreaterThan(0)
    jpg.writeUInt16BE(9000,marker+5); jpg.writeUInt16BE(9000,marker+7)
    await expect(verifyGeneratedImage(jpg,'jpg')).rejects.toThrow(/尺寸过大/)
    const webp = c.toBuffer('image/webp'), vp = webp.indexOf('VP8 '); expect(vp).toBeGreaterThan(0)
    webp.writeUInt16LE(9000,vp+14); webp.writeUInt16LE(9000,vp+16)
    await expect(verifyGeneratedImage(webp,'webp')).rejects.toThrow(/尺寸过大/)
  })
})
