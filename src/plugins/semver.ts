export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease?: string
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(raw: string | undefined | null): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  return { major, minor, patch, ...(match[4] ? { prerelease: match[4] } : {}) }
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  if (!a.prerelease && !b.prerelease) return 0
  if (!a.prerelease) return 1
  if (!b.prerelease) return -1
  return a.prerelease === b.prerelease ? 0 : a.prerelease > b.prerelease ? 1 : -1
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseSemver(candidate)
  const prev = parseSemver(current)
  if (!next || !prev) return candidate.trim() !== current.trim()
  return compareSemver(next, prev) > 0
}

function matchComparator(version: ParsedSemver, token: string): boolean | null {
  const trimmed = token.trim()
  if (!trimmed || trimmed === '*') return true
  if (trimmed.startsWith('^')) {
    const base = parseSemver(trimmed.slice(1))
    if (!base) return null
    if (compareSemver(version, base) < 0) return false
    if (base.major > 0) return version.major === base.major
    if (base.minor > 0) return version.major === 0 && version.minor === base.minor
    return version.major === 0 && version.minor === 0 && version.patch === base.patch
  }
  if (trimmed.startsWith('~')) {
    const base = parseSemver(trimmed.slice(1))
    if (!base) return null
    return compareSemver(version, base) >= 0 && version.major === base.major && version.minor === base.minor
  }
  const opMatch = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed)
  if (!opMatch) return null
  const op = opMatch[1] ?? '='
  const base = parseSemver(opMatch[2])
  if (!base) return null
  const cmp = compareSemver(version, base)
  if (op === '>=') return cmp >= 0
  if (op === '<=') return cmp <= 0
  if (op === '>') return cmp > 0
  if (op === '<') return cmp < 0
  return cmp === 0
}

export interface EngineCompatibilityResult {
  compatible: boolean
  reason?: string
}

/** Check whether hostVersion satisfies a manifest engines.aether semver range. */
export function checkEngineCompatibility(
  requirement: string | undefined,
  hostVersion: string | undefined,
): EngineCompatibilityResult {
  if (!requirement || !requirement.trim()) return { compatible: true }
  const host = parseSemver(hostVersion)
  if (!host) return { compatible: true }
  const orGroups = requirement.split('||').map(part => part.trim()).filter(Boolean)
  if (!orGroups.length) return { compatible: false, reason: `版本要求格式无效：${requirement}` }
  let recognized = false
  for (const group of orGroups) {
    const tokens = group.split(/\s+/).filter(Boolean)
    let groupOk = true
    let groupValid = true
    for (const token of tokens) {
      const matched = matchComparator(host, token)
      if (matched === null) {
        groupValid = false
        groupOk = false
        break
      }
      if (!matched) {
        groupOk = false
      }
    }
    if (groupValid) recognized = true
    if (groupValid && groupOk) return { compatible: true }
  }
  if (!recognized) {
    return { compatible: false, reason: `无法识别的版本范围：${requirement}` }
  }
  return {
    compatible: false,
    reason: `需要 Aether ${requirement}，当前版本为 ${hostVersion}`,
  }
}
