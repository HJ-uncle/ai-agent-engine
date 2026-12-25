import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'vitest'
import { runRecordedScenario } from '../../src/testing/session-replay/runner.js'

const replaysRoot = path.dirname(fileURLToPath(import.meta.url))

function discoverScenarios(): Array<{ name: string; dir: string }> {
  if (!fs.existsSync(replaysRoot)) return []
  return fs
    .readdirSync(replaysRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => ({
      name: entry.name,
      dir: path.join(replaysRoot, entry.name),
    }))
    .filter(item => fs.existsSync(path.join(item.dir, 'scenario.json')))
    .sort((a, b) => a.name.localeCompare(b.name))
}

describe('Keyless Recorded-Session Replay Corpus', () => {
  const scenarios = discoverScenarios()

  for (const scenario of scenarios) {
    it(scenario.name, async () => {
      await runRecordedScenario(scenario.dir)
    })
  }
})
