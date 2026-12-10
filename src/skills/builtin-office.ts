import { resolveDistPath } from '../runtime/dist-paths.js'
import { loadExternalSkills, type ExternalSkill } from './external-loader.js'

// Source, dist, and bundled builds keep the same runtime-root asset layout.
// Discovery does not depend on cwd, user home, or an untracked .aether directory.
const root = resolveDistPath(import.meta.url, 'skills/builtin')
let loaded: ExternalSkill[] | undefined
export function loadBuiltinOfficeSkills(): ExternalSkill[] {
  loaded ??= loadExternalSkills(root, { includeDisabled: true }).map(skill => ({ ...skill, builtin: true }))
  return loaded.map(skill => ({ ...skill }))
}
