import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileSystemConfigStore } from '../file-store.js'

describe('FileSystemConfigStore', () => {
  it('stores ordinary values and encrypted secrets without SQLite', async () => {
    const root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'file-config-'))
    try {
      const store = new FileSystemConfigStore(root)
      await store.set('LLM_PRIMARY_MODEL', 'deterministic-test', false)
      await store.set('OPENAI_API_KEY', 'secret-value', true)

      expect(await store.get('LLM_PRIMARY_MODEL')).toBe('deterministic-test')
      expect(await store.get('OPENAI_API_KEY')).toBe('secret-value')
      expect(await store.getAll()).toMatchObject({ LLM_PRIMARY_MODEL: 'deterministic-test', OPENAI_API_KEY: 'secret-value' })
      expect(fs.existsSync(path.join(root, 'settings.json'))).toBe(true)
      const secretFile = fs.readFileSync(path.join(root, 'secrets', 'settings.json'), 'utf8')
      expect(secretFile).not.toContain('secret-value')
      expect(secretFile).toContain('OPENAI_API_KEY')

      await store.delete('OPENAI_API_KEY')
      expect(await store.get('OPENAI_API_KEY')).toBeNull()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
