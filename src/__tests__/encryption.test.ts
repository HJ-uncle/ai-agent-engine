import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { encrypt, decrypt } from '../utils/encryption.js'

describe('Encryption Utils', () => {
  it('should encrypt and decrypt a string correctly', () => {
    const plainText = 'sk-1234567890abcdef'
    const cipherText = encrypt(plainText)
    
    expect(cipherText).not.toBe(plainText)
    expect(cipherText).toContain(':') // Should have iv and auth tag

    const decrypted = decrypt(cipherText)
    expect(decrypted).toBe(plainText)
  })

  it('should throw error for invalid encrypted data', () => {
    expect(() => decrypt('invalid:format')).toThrow()
  })

  it('keeps the desktop credential key stable across separate engine launches', () => {
    const fixtureRoot = path.resolve('.e2e-tmp', 'desktop-credential-key')
    mkdirSync(fixtureRoot, { recursive: true })
    const root = mkdtempSync(path.join(fixtureRoot, 'case-'))
    const entry = pathToFileURL(fileURLToPath(new URL('../utils/encryption.ts', import.meta.url))).href
    const workspace = path.join(root, 'workspace')
    mkdirSync(workspace)
    const preservedKey = '11'.repeat(32)
    writeFileSync(path.join(workspace, '.env'), `ENCRYPTION_KEY=${'22'.repeat(32)}\n`)
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href
    const invoke = (owned: boolean) => spawnSync(process.execPath, ['--import', loader, '--input-type=module', '--eval',
      `const {encrypt,decrypt} = await import(${JSON.stringify(entry)}); console.log(decrypt(encrypt('synthetic-restart-key-1234')))`], {
      cwd: workspace,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: 'test',
        AETHER_GLOBAL_DIR: path.join(root, 'global'),
        WORKSPACE_ROOT: workspace,
        ENCRYPTION_KEY: preservedKey,
        ...(owned ? { AETHER_DESKTOP_OWNED: '1' } : {}),
      },
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    })
    try {
      // Separate OS processes model a full Engine restart, not a new store object.
      const first = invoke(true)
      const second = invoke(true)
      expect(first.stderr).toBe('')
      expect(first.stdout.trim()).toBe('synthetic-restart-key-1234')
      expect(second.stderr).toBe('')
      expect(second.stdout.trim()).toBe(first.stdout.trim())
      // The launch key is authoritative even without the desktop marker;
      // a workspace .env cannot change the meaning of existing ciphertext.
      const standalone = invoke(false)
      expect(standalone.stderr).toBe('')
      expect(standalone.stdout.trim()).toBe(first.stdout.trim())
    } finally {
      if (path.dirname(root) !== fixtureRoot) throw new Error('Unsafe credential fixture cleanup')
      rmSync(root, { recursive: true, force: true })
    }
  }, 50_000)
})