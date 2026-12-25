export type PluginChangeReason = 'lifecycle' | 'settings'

export interface PluginChangeEvent {
  root: string
  tenantId: string
  pluginId: string
  reason?: PluginChangeReason
  settingsVersion?: number
  changedKeys?: string[]
  hotReload?: boolean
}

type Listener = (change: PluginChangeEvent) => void
const listeners = new Set<Listener>()
export function onPluginChanged(listener: Listener): () => void { listeners.add(listener); return () => { listeners.delete(listener) } }
export function notifyPluginChanged(
  root: string,
  tenantId: string,
  pluginId: string,
  details?: Omit<PluginChangeEvent, 'root' | 'tenantId' | 'pluginId'>,
): void {
  const event: PluginChangeEvent = { root, tenantId, pluginId, reason: details?.reason ?? 'lifecycle', ...details }
  for (const listener of listeners) listener(event)
}
