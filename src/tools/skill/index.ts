/**
 * Skill 相关工具
 *
 * - list_skills：列出所有可用技能（名称 + 描述）
 * - get_skill：按名称获取技能的完整 SKILL.md 内容
 * - run_skill_script：执行技能目录中的 bash/shell 脚本
 */

import type { Tool } from '../../core/agent-context/index.js'
import type { ExternalSkill } from '../../skills/external-loader.js'
import { getSkillContent } from '../../skills/external-loader.js'
import { readSkillResource } from './skill-resource.js'

export { runSkillScriptTool } from './run-skill-script.js'

export type SkillTool = Tool & { source: 'skill' }

// Only suggest a unique spelling variant or a single typo; never resolve it implicitly.
function suggestName(input: string, names: string[]): string | undefined {
  const normalize = (value: string) => value.toLowerCase().replace(/[-_\s]+/g, '')
  const key = normalize(input)
  if (!key) return undefined
  const variants = names.filter(name => normalize(name) === key)
  if (variants.length) return variants.length === 1 ? variants[0] : undefined
  const prefixes = names.filter(name => input.startsWith(name) && /^[-_\s]+\S/.test(input.slice(name.length)))
  if (prefixes.length) return prefixes.length === 1 ? prefixes[0] : undefined
  if (key.length < 5) return undefined
  const near = names.filter(name => {
    const other = normalize(name)
    if (Math.abs(key.length - other.length) > 1) return false
    let i = 0
    while (i < key.length && key[i] === other[i]) i++
    if (key.length !== other.length) return key.slice(i + Number(key.length > other.length)) === other.slice(i + Number(other.length > key.length))
    return key.slice(i + 1) === other.slice(i + 1) ||
      (key[i] === other[i + 1] && key[i + 1] === other[i] && key.slice(i + 2) === other.slice(i + 2))
  })
  return near.length === 1 ? near[0] : undefined
}

/** OSM 模式上下文：用于在工具输出中说明被隐藏的方法论技能 */
export interface SkillToolOsmContext {
  /** 当前 OSM 档位（off | balanced | methodology | max） */
  osmMode?: string
  /** 因当前模式被隐藏的方法论技能名（os-* 系列） */
  hiddenSkills?: string[]
}

/**
 * 创建技能相关工具，注入已加载的 skills 列表
 */
export function createSkillTools(skills: ExternalSkill[], osm: SkillToolOsmContext = {}): SkillTool[] {
  const hiddenNote =
    osm.hiddenSkills && osm.hiddenSkills.length > 0
      ? `\n\n(${osm.hiddenSkills.length} methodology skill(s) hidden under current OSM mode "${osm.osmMode}" — e.g. ${osm.hiddenSkills.slice(0, 3).join(', ')}${osm.hiddenSkills.length > 3 ? ', …' : ''}. They are only visible in methodology/max mode.)`
      : ''

  const listSkills: SkillTool = {
    name: 'list_skills',
    displayName: '可用技能列表',
    description: '列出所有可用技能的名称和简短描述。',
    source: 'skill',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    async execute(_input, _ctx) {
      if (skills.length === 0) {
        return { success: true, output: `No skills available.${hiddenNote}` }
      }
      const lines = skills.map(
        (sk, i) => `${i + 1}. **${sk.name}** — ${sk.description}`,
      )
      return { success: true, output: `Available skills (${skills.length}):\n\n${lines.join('\n')}${hiddenNote}` }
    },
  }

  const names = [...new Set(skills.map(skill => skill.name))]
  const getSkill: SkillTool = {
    name: 'get_skill',
    displayName: '获取技能说明',
    description:
      '根据技能名称获取特定技能的完整使用说明（SKILL.md 内容）。在执行任何技能脚本之前调用此工具，以了解其确切用法。',
    source: 'skill',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          ...(names.length ? { enum: names } : {}),
          description: '想要查看的技能名称（须与 list_skills 中列出的名称一致）',
        },
        resource: {
          type: 'string', maxLength: 1024,
          description: '可选：所选技能中按需读取的 references/*.md 相对路径；不传、传空字符串或传 SKILL.md 时返回原 SKILL.md 正文。',
        },
      },
      required: ['name'],
    },
    async execute(input, _ctx) {
      const { name, resource } = (input ?? {}) as { name?: unknown; resource?: unknown }
      const skill = skills.find(candidate => candidate.name === name)
      if (!skill) {
        const hidden = typeof name === 'string' && osm.hiddenSkills?.includes(name)
        const suggestion = !hidden && typeof name === 'string' ? suggestName(name, names) : undefined
        const hint = hidden ? `Skill hidden under the current OSM mode "${osm.osmMode}".`
          : suggestion ? `Retry get_skill with ${JSON.stringify({ name: suggestion })}.`
          : 'Use list_skills to check the exact skill name.'
        return { success: false, output: `INVALID_SKILL_NAME: ${suggestion ?? '?'}\n${hint}` }
      }
      if (resource != null && typeof resource !== 'string') return { success: false, output: 'Expected a Markdown resource path.' }
      const trimmedResource = typeof resource === 'string' ? resource.trim() : ''
      if (trimmedResource !== '' && !/^(?:\.[\\/])?skill\.md$/i.test(trimmedResource)) {
        return readSkillResource([skill], skill.name, trimmedResource)
      }
      const content = getSkillContent([skill], skill.name)
      if (!content) return { success: false, output: `Cannot read SKILL.md for ${skill.name}.` }
      return { success: true, output: content }
    },
  }

  return [listSkills, getSkill]
}