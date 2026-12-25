import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Test processes can switch cwd and override TEMP; keep their fixtures in this repository.
const parent = fileURLToPath(new URL('../../.e2e-tmp', import.meta.url))
const owned = new Set<string>()

export function createFixtureDirectory(label: string): string {
  if (!/^[a-z0-9-]+$/.test(label)) throw new Error('Invalid fixture label')
  fs.mkdirSync(parent, { recursive: true })
  if (fs.lstatSync(parent).isSymbolicLink()) throw new Error('Refusing linked test directory')
  const directory = fs.mkdtempSync(path.join(parent, label + '-'))
  owned.add(directory)
  return directory
}

export function removeFixtureDirectory(directory: string): void {
  if (!owned.has(directory) || path.dirname(directory) !== parent || fs.lstatSync(parent).isSymbolicLink()
    || fs.lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  owned.delete(directory)
}
