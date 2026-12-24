import type { OsSandboxCapabilities } from '../../security/tool-policy.js'
import type { WindowsSandboxResolveOptions } from '../command-jobs/windows-sandbox-runner.js'
import { LinuxBwrapAdapter } from './linux-bwrap.js'
import { LinuxLandlockAdapter } from './linux-landlock.js'
import { MacosSeatbeltAdapter } from './macos-seatbelt.js'
import type { ProcessSandboxAdapter } from './types.js'
import { WindowsSandboxAdapter } from './windows-adapter.js'

export interface ResolvedSandboxAdapter {
  adapter: ProcessSandboxAdapter | null
  capabilities: OsSandboxCapabilities
}

let cachedResolution: ResolvedSandboxAdapter | undefined
let cachedPlatform: NodeJS.Platform | undefined
let overrideResolution: ResolvedSandboxAdapter | undefined

function unavailableCapabilities(platform: NodeJS.Platform): OsSandboxCapabilities {
  return {
    platform,
    mechanism: 'none',
    readOnlyFsEnforced: false,
    processAndUiIsolated: false,
    workspaceWriteFsEnforced: false,
    networkIsolated: false,
  }
}

export function resetSandboxRegistryCache(): void {
  cachedResolution = undefined
  cachedPlatform = undefined
  overrideResolution = undefined
}

/** Test hook to inject a deterministic sandbox adapter / capability profile. */
export function setSandboxRegistryOverrideForTests(resolution: ResolvedSandboxAdapter | undefined): void {
  overrideResolution = resolution
}

/** Return synchronously cached probe capabilities if available (never blocks event loop). */
export function getCachedDetectedOsSandboxCapabilities(platform: NodeJS.Platform = process.platform): OsSandboxCapabilities | undefined {
  if (overrideResolution && overrideResolution.capabilities.platform === platform) {
    return overrideResolution.capabilities
  }
  if (cachedResolution && cachedPlatform === platform) {
    return cachedResolution.capabilities
  }
  return undefined
}

/**
 * Probe and select the active OS sandbox adapter for the current host platform:
 * - win32:  WindowsSandboxAdapter (`aether-sandbox-runner.exe`, Low IL v1; AppContainer v2 slot)
 * - darwin: MacosSeatbeltAdapter (`sandbox-exec` dynamic SBPL)
 * - linux:  LinuxBwrapAdapter (`bwrap`) -> fallback LinuxLandlockAdapter (Landlock + seccomp)
 */
export async function resolveActiveSandboxAdapter(options?: {
  platform?: NodeJS.Platform
  windowsSandbox?: WindowsSandboxResolveOptions
  forceReprobe?: boolean
}): Promise<ResolvedSandboxAdapter> {
  const platform = options?.platform ?? process.platform
  if (overrideResolution && overrideResolution.capabilities.platform === platform) {
    return overrideResolution
  }
  if (platform === 'win32') {
    // Windows runner already maintains its own integrity-verified cache that honors
    // AETHER_SANDBOX_RUNNER_PATH and resetWindowsSandboxRunnerCache(); do not double-cache.
    const adapter = new WindowsSandboxAdapter(options?.windowsSandbox)
    const capabilities = await adapter.probe()
    return {
      adapter: capabilities.mechanism === 'none' ? null : adapter,
      capabilities,
    }
  }
  if (!options?.forceReprobe && cachedResolution && cachedPlatform === platform) {
    return cachedResolution
  }

  let resolved: ResolvedSandboxAdapter
  if (platform === 'darwin') {
    const adapter = new MacosSeatbeltAdapter()
    const capabilities = await adapter.probe()
    resolved = {
      adapter: capabilities.mechanism === 'none' ? null : adapter,
      capabilities,
    }
  } else if (platform === 'linux') {
    const bwrap = new LinuxBwrapAdapter()
    const bwrapCaps = await bwrap.probe()
    if (bwrapCaps.mechanism !== 'none') {
      resolved = { adapter: bwrap, capabilities: bwrapCaps }
    } else {
      const landlock = new LinuxLandlockAdapter()
      const llCaps = await landlock.probe()
      resolved = {
        adapter: llCaps.mechanism === 'none' ? null : landlock,
        capabilities: llCaps,
      }
    }
  } else {
    resolved = {
      adapter: null,
      capabilities: unavailableCapabilities(platform),
    }
  }

  if (!options?.windowsSandbox) {
    cachedResolution = resolved
    cachedPlatform = platform
  }
  return resolved
}
