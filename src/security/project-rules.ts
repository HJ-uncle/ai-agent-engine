import fs from 'node:fs'
import path from 'node:path'
import type { ProjectConfigMode } from '../core/runtime-profile.js'
import type { PolicyAction, PolicyRule } from './policy-engine.js'

const MAX_RULE_FILE_BYTES = 128 * 1024
const MAX_RULE_FILES = 128
const MAX_RULES = 512

export interface ProjectPolicyRule extends Omit<PolicyRule, 'createdAt' | 'updatedAt'> {
  sourceFile: string
  sourceIndex: number
}

export interface ProjectPolicySource {
  file: string
  ruleCount: number
  bytes: number
  ignored?: boolean
  warning?: string
}

export interface ProjectPolicyResult {
  mode: ProjectConfigMode
  directory: string
  rules: ProjectPolicyRule[]
  sources: ProjectPolicySource[]
}

interface RuleDocument {
  version?: unknown
  rules?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function projectMode(value: unknown): ProjectConfigMode {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return normalized === 'instructions-only' || normalized === 'disabled' ? normalized : 'trusted'
}

function readRuleAction(value: unknown): PolicyAction | undefined {
  return value === 'allow' || value === 'ask' || value === 'deny' ? value : undefined
}

function validCommand(value: unknown): value is string {
  return typeof value === 'string' && (value === '*' || /^[A-Za-z0-9_.-]{1,96}$/.test(value.trim()))
}

function validCommandPrefix(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(value.trim().toLowerCase())
}

function commandAlternatives(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((item): item is string => validCommand(item))
    .map(item => item.trim().toLowerCase()))].slice(0, 32)
}

type ParsedRuleResult =
  | { rule: ProjectPolicyRule }
  | { error: string }

function parseRule(value: unknown, sourceFile: string, sourceIndex: number): ParsedRuleResult {
  if (!isRecord(value)) return { error: `rule[${sourceIndex}]: expected an object` }
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  const label = name ? `rule "${name}"` : `rule[${sourceIndex}]`
  const command = typeof value.command === 'string' ? value.command.trim().toLowerCase() : '*'
  const commandPrefix = value.commandPrefix === undefined || value.commandPrefix === null ? null : String(value.commandPrefix).trim().toLowerCase()
  const commands = commandAlternatives(value.commands)
  const action = readRuleAction(value.action)
  const priority = value.priority === undefined ? 100 : Number(value.priority)
  const argPattern = value.argPattern === undefined || value.argPattern === null ? null : String(value.argPattern)
  const description = value.description === undefined || value.description === null ? null : String(value.description)
  const justification = value.justification === undefined || value.justification === null ? null : typeof value.justification === 'string' ? value.justification.trim() : ''
  const match = parseExamples(value.match)
  const notMatch = parseExamples(value.notMatch)
  if (!name || name.length > 128) return { error: `${label}: invalid name` }
  if (!validCommand(command) || commandPrefix !== null && !validCommandPrefix(commandPrefix) || value.commands !== undefined && commands.length === 0) {
    return { error: `${label}: invalid command matcher` }
  }
  if (!action) return { error: `${label}: invalid action` }
  if (!Number.isSafeInteger(priority) || priority < -10_000 || priority > 10_000) return { error: `${label}: invalid priority` }
  if (argPattern !== null && (argPattern.length > 2048 || !isValidRegExp(argPattern))) return { error: `${label}: invalid argPattern` }
  if (description !== null && description.length > 1024 || value.justification !== undefined && (!justification || justification.length > 1024)) {
    return { error: `${label}: invalid description or justification` }
  }
  if (match === undefined || notMatch === undefined) return { error: `${label}: invalid match/notMatch examples` }
  const candidate = { command, commandPrefix, commands, argPattern }
  if (match?.some(example => !matchesExample(candidate, example))) return { error: `${label}: match self-test failed` }
  if (notMatch?.some(example => matchesExample(candidate, example))) return { error: `${label}: notMatch self-test failed` }
  return {
    rule: {
      name,
      command,
      ...(commandPrefix ? { commandPrefix } : {}),
      ...(commands.length ? { commands } : {}),
      argPattern,
      ...(justification ? { justification } : {}),
      ...(match?.length ? { match } : {}),
      ...(notMatch?.length ? { notMatch } : {}),
      action,
      priority,
      enabled: value.enabled === undefined ? true : value.enabled === true,
      description,
      sourceFile,
      sourceIndex,
    },
  }
}

function parseExamples(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length > 32) return undefined
  const examples = value.map(item => typeof item === 'string' ? item.trim() : '')
  if (examples.some(example => !example || example.length > 2048)) return undefined
  return [...new Set(examples)]
}

function matchesExample(rule: Pick<ProjectPolicyRule, 'command' | 'commandPrefix' | 'commands' | 'argPattern'>, example: string): boolean {
  const tokens = tokenizeExample(example)
  if (!tokens?.length) return false
  const command = (tokens[0].split(/[/\\]/).pop() ?? tokens[0]).toLowerCase()
  const commandMatches = rule.commands?.length
    ? rule.commands.some(candidate => candidate === '*' || candidate === command)
    : rule.commandPrefix
      ? command === rule.commandPrefix || command.startsWith(`${rule.commandPrefix}.`)
      : rule.command === '*' || rule.command === command
  if (!commandMatches) return false
  if (!rule.argPattern) return true
  try { return new RegExp(rule.argPattern).test(tokens.slice(1).join(' ')) } catch { return false }
}

function tokenizeExample(value: string): string[] | undefined {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (const char of value.trim()) {
    if (escaped) { current += char; escaped = false; continue }
    if (char === '\\' && quote !== "'") { escaped = true; continue }
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (/\s/.test(char)) {
      if (current) { tokens.push(current); current = '' }
      continue
    }
    current += char
  }
  if (escaped || quote) return undefined
  if (current) tokens.push(current)
  return tokens
}
function isValidRegExp(value: string): boolean {
  try { new RegExp(value); return true } catch { return false }
}

function safeRulesDirectory(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), '.ae', 'rules')
}

/**
 * Load project command policy as a trusted, bounded overlay.  Invalid files are
 * ignored with provenance instead of turning a malformed repository file into
 * an engine startup failure. Hard security boundaries in PolicyEngine still run
 * before these rules, so a project rule can never re-enable delete primitives.
 */
export function loadProjectPolicyRules(options: {
  workspaceRoot?: string
  projectConfigMode?: ProjectConfigMode
} = {}): ProjectPolicyResult {
  const workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd())
  const directory = safeRulesDirectory(workspaceRoot)
  const mode = projectMode(options.projectConfigMode ?? process.env.AETHER_PROJECT_CONFIG_MODE)
  if (mode !== 'trusted') return { mode, directory, rules: [], sources: [{ file: directory, ruleCount: 0, bytes: 0, ignored: true }] }
  if (!fs.existsSync(directory)) return { mode, directory, rules: [], sources: [] }
  try { if (fs.lstatSync(directory).isSymbolicLink()) return { mode, directory, rules: [], sources: [{ file: directory, ruleCount: 0, bytes: 0, ignored: true, warning: 'symbolic links are not allowed' }] } } catch { return { mode, directory, rules: [], sources: [{ file: directory, ruleCount: 0, bytes: 0, warning: 'rule directory is unreadable' }] } }
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch (error) {
    return { mode, directory, rules: [], sources: [{ file: directory, ruleCount: 0, bytes: 0, warning: error instanceof Error ? error.message : String(error) }] }
  }
  const files = entries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.json')).sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_RULE_FILES)
  const sources: ProjectPolicySource[] = []
  const rules: ProjectPolicyRule[] = []
  for (const entry of files) {
    const file = path.join(directory, entry.name)
    let stat: fs.Stats
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('symbolic links are not allowed')
      stat = fs.statSync(file)
      if (stat.size > MAX_RULE_FILE_BYTES) throw new Error(`file exceeds ${MAX_RULE_FILE_BYTES} bytes`)
      const document = JSON.parse(fs.readFileSync(file, 'utf8')) as RuleDocument
      if (!isRecord(document) || (document.version !== undefined && document.version !== 1) || !Array.isArray(document.rules)) throw new Error('expected {version:1,rules:[]}')
      const start = rules.length
      const warnings: string[] = []
      let truncatedByLimit = false
      for (let index = 0; index < document.rules.length; index += 1) {
        if (rules.length >= MAX_RULES) {
          truncatedByLimit = true
          break
        }
        const parsed = parseRule(document.rules[index], file, index)
        if ('rule' in parsed) rules.push(parsed.rule)
        else warnings.push(parsed.error)
      }
      if (truncatedByLimit) warnings.push(`truncated after reaching workspace limit of ${MAX_RULES} rules`)
      sources.push({
        file,
        ruleCount: rules.length - start,
        bytes: stat.size,
        ...(warnings.length ? { warning: warnings.join('; ') } : {}),
      })
    } catch (error) {
      sources.push({ file, ruleCount: 0, bytes: 0, warning: error instanceof Error ? error.message : String(error) })
    }
    if (rules.length >= MAX_RULES) break
  }
  rules.sort((left, right) => left.priority - right.priority || left.sourceFile.localeCompare(right.sourceFile) || left.sourceIndex - right.sourceIndex)
  return { mode, directory, rules, sources }
}
