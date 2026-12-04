/** Some compatible providers return a short-lived file URL. It must not turn the
 * model credential into a general download token or widen the configured origin. */
export async function readReturnedImage(address: unknown, endpoint: string, signal: AbortSignal, limit: number): Promise<Buffer> {
  if (typeof address !== 'string' || !address.trim() || address.length > 8192) throw new ReturnedImageError('出图服务没有返回有效的原图地址。')
  let url: URL
  try { url = new URL(address, endpoint) } catch { throw new ReturnedImageError('出图服务返回的原图地址无效。') }
  if (url.origin !== new URL(endpoint).origin || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new ReturnedImageError('原图地址不属于当前图像网关。请让网关返回 b64_json 或同一站点的原图地址。')
  let response: Response
  try { response = await fetch(url, { method: 'GET', credentials: 'omit', redirect: 'manual', signal, headers: { accept: 'image/png, image/jpeg, image/webp' } }) }
  catch { signal.throwIfAborted(); throw new ReturnedImageError('已收到出图响应，但无法读取原图；未重新生成。') }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel()
    throw new ReturnedImageError('网关返回了原图跳转地址，图片未保存，也没有重复生成。请让网关返回 Base64 图片（b64_json）或同一站点无需跳转的原图直链。')
  }
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel(); throw new ReturnedImageError('网关的原图无法读取或超过 32 MiB；未重新生成。')
  }
  const chunks: Buffer[] = [], reader = response.body.getReader(); let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > limit) { await reader.cancel(); throw new ReturnedImageError('网关的原图超过 32 MiB。') }
      chunks.push(Buffer.from(part.value))
    }
  } catch (error) {
    signal.throwIfAborted(); if (error instanceof ReturnedImageError) throw error
    throw new ReturnedImageError('读取原图时连接中断；未重新生成。')
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks, total)
}
export class ReturnedImageError extends Error {}
