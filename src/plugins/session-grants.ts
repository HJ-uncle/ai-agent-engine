import type { PluginCapabilityId } from './capabilities.js'

/**
 * In-memory per-session JIT capability grants.
 * Never persisted to disk: automatically cleared on restart, disable, publish,
 * permission revocation, or plugin removal.
 */
const sessionGrants = new Map<string, Set<PluginCapabilityId>>()

const keyOf = (tenantId: string, sessionId: string, pluginId: string, revision: number): string =>
  `${tenantId}\0${sessionId}\0${pluginId}\0${revision}`

export function grantPluginSessionPermission(
  tenantId: string,
  sessionId: string,
  pluginId: string,
  revision: number,
  capability: PluginCapabilityId,
): void {
  const key = keyOf(tenantId, sessionId, pluginId, revision)
  let set = sessionGrants.get(key)
  if (!set) {
    set = new Set()
    sessionGrants.set(key, set)
  }
  set.add(capability)
}

export function getPluginSessionPermissions(
  tenantId: string,
  sessionId: string | undefined,
  pluginId: string,
  revision: number,
): readonly PluginCapabilityId[] {
  if (!sessionId) return []
  const set = sessionGrants.get(keyOf(tenantId, sessionId, pluginId, revision))
  return set ? [...set] : []
}

export function revokePluginSessionPermissions(
  tenantId: string,
  pluginId: string,
  capabilities?: readonly PluginCapabilityId[],
): void {
  const tenantPrefix = `${tenantId}\0`
  const pluginMarker = `\0${pluginId}\0`
  for (const [key, set] of sessionGrants.entries()) {
    if (!key.startsWith(tenantPrefix) || !key.includes(pluginMarker)) continue
    if (!capabilities) {
      sessionGrants.delete(key)
    } else {
      for (const cap of capabilities) set.delete(cap)
      if (set.size === 0) sessionGrants.delete(key)
    }
  }
}

export function clearAllPluginSessionPermissions(): void {
  sessionGrants.clear()
}
