import type { FastifyInstance } from 'fastify'
import type { ParentChannel } from '../api/http/admin/desktop-session.js'

// Shared by admission points in the one desktop-owned engine process. Never
// created by HTTP, and never persisted across process or parent lifetimes.
let lease: symbol | undefined
let producers = 0
export function updateFrozen(): boolean { return !!lease }
export function trackProducer<T>(run: () => Promise<T>): Promise<T> {
  if (lease) return Promise.reject(new Error('正在安装更新，请稍后重试。'))
  producers++
  return run().finally(() => { producers-- })
}

export function installUpdateGate(app: FastifyInstance, parent: ParentChannel, busy: () => boolean): void {
  if (!parent.connected || !parent.send) return
  const channel = 'aether:update-gate:1'
  let held: { id: string; key: symbol } | undefined
  let handlers = 0
  const release = (): void => {
    if (held && lease === held.key) lease = undefined
    held = undefined
  }
  const receive = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object' || !parent.connected) return
    const msg = raw as Record<string, unknown>, id = msg.id
    if (msg.channel !== channel || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return
    if (msg.action === 'release') { if (held?.id === id) release(); return }
    if (msg.action !== 'freeze') return
    let accepted = false
    if (!lease) {
      lease = Symbol()
      held = { id, key: lease }
      try { accepted = !handlers && !producers && !busy() } catch { /* fail closed */ }
      if (!accepted) release()
    }
    try {
      parent.send!({ channel, action: 'frozen', id, accepted }, error => {
        if (error && accepted && held?.id === id) release()
      })
    } catch { if (accepted) release() }
  }
  const detach = (): void => { release(); parent.off('message', receive); parent.off('disconnect', detach) }
  parent.on('message', receive); parent.once('disconnect', detach)
  app.addHook('onClose', async () => { detach() })
  // Check at handler entry, after async auth/body parsing. Track handler promises,
  // not response sockets: clients can disconnect before an admission commits.
  app.addHook('onRoute', route => {
    if (['/health', '/meta', '/desktop/update-readiness', '/api/v1/browser/clients/:clientId/commands',
      '/api/v1/workbench/clients/:clientId/poll'].includes(route.url)) return
    const original = route.handler
    route.handler = function (request, reply) {
      if (lease) return reply.code(503).send({ code: 503, message: '正在安装更新，请稍后重试。' })
      handlers++
      try {
        const result = original.call(this, request, reply)
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          return Promise.resolve(result).finally(() => { handlers-- })
        }
        handlers--
        return result
      } catch (error) { handlers--; throw error }
    }
  })
}
