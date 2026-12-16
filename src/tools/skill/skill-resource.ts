import fs from 'node:fs'
import path from 'node:path'
import type { ToolResult } from '../../core/agent-context/index.js'
import type { ExternalSkill } from '../../skills/external-loader.js'

const MAX_REFERENCE_BYTES = 128 * 1024
const MAX_LISTED_REFERENCES = 20
const MAX_LIST_DEPTH = 3

function denied(message: string): ToolResult { return { success: false, error: 'SKILL_RESOURCE_UNAVAILABLE', output: message } }
function contained(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate)
  return !!relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

function findSkill(skills: readonly ExternalSkill[], name: string): ExternalSkill | undefined {
  return skills.find(candidate => candidate.name.toLowerCase() === name.toLowerCase() ||
    !!candidate.skillMdPath && path.basename(path.dirname(candidate.skillMdPath)).toLowerCase() === name.toLowerCase())
}

/** Collect bounded relative references/*.md paths inside the selected skill directory for actionable error hints. */
export function listAvailableSkillReferences(skill: ExternalSkill | undefined): string[] {
  if (!skill || !skill.skillMdPath || skill.inlineContent !== undefined) return []
  try {
    const base = fs.realpathSync.native(path.dirname(skill.skillMdPath))
    const refsRoot = path.join(base, 'references')
    if (!fs.existsSync(refsRoot)) return []
    const refsReal = fs.realpathSync.native(refsRoot)
    if (!contained(base, refsReal) || !fs.statSync(refsReal).isDirectory()) return []
    const found: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_LIST_DEPTH || found.length >= MAX_LISTED_REFERENCES) return
      let entries: fs.Dirent[]
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (found.length >= MAX_LISTED_REFERENCES) break
        const full = path.join(dir, entry.name)
        let real: string
        try { real = fs.realpathSync.native(full) } catch { continue }
        if (!contained(base, real)) continue
        let stat: fs.Stats
        try { stat = fs.statSync(real) } catch { continue }
        if (stat.isDirectory()) {
          walk(real, depth + 1)
        } else if (stat.isFile() && /\.md$/i.test(entry.name)) {
          const rel = path.relative(base, real).replace(/\\/g, '/')
          if (/^references\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md$/.test(rel)) found.push(rel)
        }
      }
    }
    walk(refsReal, 0)
    return found
  } catch {
    return []
  }
}

function formatReferenceHint(skill: ExternalSkill | undefined): string {
  const available = listAvailableSkillReferences(skill)
  const listText = available.length > 0
    ? `Available references: ${available.join(', ')}.`
    : 'This skill has no references/*.md files.'
  return `${listText} To read the main SKILL.md, omit "resource" or pass "" / "SKILL.md".`
}

/** The selected registry skill, rather than a model-supplied filesystem root,
 * grants a bounded read of its Markdown references. read_file policy is unchanged. */
export function readSkillResource(skills: readonly ExternalSkill[], name: string, resource: string): ToolResult {
  const skill = findSkill(skills, name)
  if (!/^references\/[A-Za-z0-9][A-Za-z0-9._/-]*\.md$/.test(resource) || resource.includes('\\') || resource.split('/').some(part => part === '..' || part === '.')) {
    const hint = skill && skill.skillMdPath && skill.inlineContent === undefined ? ` ${formatReferenceHint(skill)}` : ''
    return denied(`Only relative references/*.md resources of the selected skill may be read.${hint}`)
  }
  if (!skill || !skill.skillMdPath || skill.inlineContent !== undefined) return denied('The selected skill has no local reference directory.')
  try {
    const base = fs.realpathSync.native(path.dirname(skill.skillMdPath))
    const requested = path.resolve(base, resource)
    const actual = fs.realpathSync.native(requested)
    if (!contained(base, actual)) return denied('Skill reference leaves the selected skill directory.')
    const fd = fs.openSync(actual, 'r')
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_REFERENCE_BYTES) return denied('Skill reference must be a regular Markdown file at most 128 KiB.')
      // Do not allocate according to mutable/untrusted metadata or read a file
      // that grows past the advertised limit into an unbounded buffer.
      const bounded = Buffer.alloc(MAX_REFERENCE_BYTES + 1)
      const length = fs.readSync(fd, bounded, 0, bounded.length, 0)
      if (length > MAX_REFERENCE_BYTES || fs.fstatSync(fd).size > MAX_REFERENCE_BYTES) return denied('Skill reference exceeds 128 KiB.')
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bounded.subarray(0, length))
      return { success: true, output: content, metadata: { skill: skill.name, resource, sizeBytes: length } }
    } finally { fs.closeSync(fd) }
  } catch (error) {
    return denied(`Skill reference cannot be read: ${error instanceof Error ? error.message : String(error)}. ${formatReferenceHint(skill)}`)
  }
}
