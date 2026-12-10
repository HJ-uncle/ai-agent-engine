import { randomUUID } from 'node:crypto'
import { readBuildManifest } from './build-identity.js'
import { resolveDistPath } from './dist-paths.js'

const build = readBuildManifest(resolveDistPath(import.meta.url, 'runtime'))
const instanceId = randomUUID()

/** Stable for this process; a new process gets a new instance even when its build is unchanged. */
export function getRuntimeIdentity() {
  return { ...build, toolProfiles: [...build.toolProfiles], instanceId }
}
