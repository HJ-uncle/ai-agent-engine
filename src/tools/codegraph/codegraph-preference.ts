import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { projectDataPath } from '../../core/project-storage.js'

// A presence flag needs no read/modify/write and survives replacement of SQLite files.
const marker = (root: string) => projectDataPath(root, 'codegraph-auto-sync.disabled')

const disabled = new Set<string>()
const preferenceKey = (root: string) => process.platform === 'win32' ? marker(root).toLowerCase() : marker(root)

function remember(root: string, confirmedDisabled: boolean) {
  const id = preferenceKey(root)
  disabled.delete(id)
  if (!confirmedDisabled) return
  disabled.add(id)
  if (disabled.size > 256) disabled.delete(disabled.values().next().value!)
}

export function knownGraphDisabled(root: string): boolean {
  return disabled.has(preferenceKey(root))
}

export function graphEnabled(root: string): boolean {
  if (!root) return true
  try {
    const enabled = !lstatSync(marker(root), { throwIfNoEntry: false })
    remember(root, !enabled)
    return enabled
  } catch {
    remember(root, false)
    return false
  }
}

export function saveGraphEnabled(root: string, enabled: boolean): void {
  if (!root) throw new Error('缺少项目目录')
  const directory = projectDataPath(root)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Error('项目数据目录不可用')
  if (!stat && !enabled) mkdirSync(directory)
  try {
    if (enabled) unlinkSync(marker(root))
    else writeFileSync(marker(root), '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== (enabled ? 'ENOENT' : 'EEXIST')) throw error
  }
  remember(root, !enabled)
}
