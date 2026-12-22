import type { FastifyInstance } from 'fastify'
import { LocalRpcServer, type LocalRpcServerOptions } from './server.js'

export * from './protocol.js'
export * from './ndjson-codec.js'
export * from './notifications.js'
export * from './handlers.js'
export * from './server.js'

export interface LocalRpcEnvConfig {
  pipePath: string
  token: string
}

/**
 * Resolve local JSON-RPC server configuration from environment variables.
 * Returns null unless both AETHER_RPC_PIPE and AETHER_RPC_TOKEN are non-empty
 * and AETHER_RPC_DISABLE !== '1'.
 */
export function resolveLocalRpcConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LocalRpcEnvConfig | null {
  if (env.AETHER_RPC_DISABLE === '1') return null
  const pipePath = env.AETHER_RPC_PIPE?.trim()
  const token = env.AETHER_RPC_TOKEN?.trim()
  if (!pipePath || !token) return null
  return { pipePath, token }
}

export async function startLocalRpcServerFromEnv(
  fastify: FastifyInstance,
  options?: Omit<LocalRpcServerOptions, 'pipePath' | 'token' | 'fastify'> & {
    env?: NodeJS.ProcessEnv
  },
): Promise<LocalRpcServer | null> {
  const config = resolveLocalRpcConfigFromEnv(options?.env)
  if (!config) return null
  const server = new LocalRpcServer({
    ...options,
    pipePath: config.pipePath,
    token: config.token,
    fastify,
  })
  await server.start()
  return server
}
