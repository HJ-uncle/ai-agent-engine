import { describe, expect, it } from 'vitest'
import { parseCliArgs } from '../args.js'

describe('CLI argument parser', () => {
  it('parses a one-shot prompt and local engine settings', () => {
    const result = parseCliArgs(['--data', '.e2e-tmp/cli/agent.db', '--cwd', '.', '--model', 'm', '--profile', 'general', '--no-tools', 'hello', 'world'])
    expect(result).toMatchObject({ command: 'chat', prompt: 'hello world', model: 'm', profile: 'general', noTools: true })
    expect(result.dataDir).toMatch(/agent\.db$/)
  })

  it('supports models and attached engine options', () => {
    expect(parseCliArgs(['models', '--url', 'http://127.0.0.1:12323', '--json'])).toMatchObject({ command: 'models', url: 'http://127.0.0.1:12323', json: true })
  })

  it('parses the file model store option', () => {
    expect(parseCliArgs(['--model-store', 'file']).modelStore).toBe('file')
    expect(() => parseCliArgs(['--model-store', 'bad'])).toThrow('只能是 sqlite、file 或 file-fallback')
  })

  it('rejects an unknown option', () => {
    expect(() => parseCliArgs(['--unknown'])).toThrow('未知选项')
  })

  it('parses a safe SQLite-to-file model migration preview', () => {
    const result = parseCliArgs(['models', 'export', '--from-sqlite', '.e2e-tmp/source/agent.db', '--global-dir', '.e2e-tmp/target'])
    expect(result).toMatchObject({ command: 'models-export', apply: false, globalDir: expect.stringMatching(/target$/), sourceSqlite: expect.stringMatching(/agent\.db$/) })
    expect(parseCliArgs(['models', 'export', '--from-sqlite', 'source.db', '--apply']).apply).toBe(true)
    expect(() => parseCliArgs(['models', 'export', '--apply', '--dry-run', '--from-sqlite', 'source.db'])).toThrow('不能同时使用')
    expect(() => parseCliArgs(['models', 'export'])).toThrow('必须提供 --from-sqlite')
  })

})
