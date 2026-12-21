import type { FastifyRequest } from 'fastify'
import type { ToolProfile } from '../../tools/tool-profile.js'

/** All requests use the unified general profile; legacy header values are ignored for compatibility. */
export function getRequestToolProfile(_request: Pick<FastifyRequest, 'headers'>): ToolProfile {
  return 'general'
}

export type RunLifetime = 'durable' | 'attached'

/** Execution ownership is independent of tool capabilities; runs are durable by default. */
export function getRequestRunLifetime(request: Pick<FastifyRequest, 'headers'>): RunLifetime {
  const lifetime = request.headers['x-aether-run-lifetime']
  if (lifetime === undefined) return 'durable'
  if (lifetime === 'durable' || lifetime === 'attached') return lifetime
  throw Object.assign(new Error('X-Aether-Run-Lifetime must be durable or attached'), { statusCode: 400 })
}
