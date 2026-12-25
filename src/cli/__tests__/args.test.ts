import { describe, expect, it } from 'vitest'
import { CLI_INTERACTIVE_COMMANDS, CLI_USAGE, isRemoteAbsolutePath, parseCliArgs } from '../args.js'

describe('CLI argument parser', () => {
  it('parses a one-shot prompt and local engine settings', () => {
    const result = parseCliArgs(['--data', '.e2e-tmp/cli/agent.db', '--cwd', '.', '--model', 'm', '--profile', 'general', '--no-tools', 'hello', 'world'])
    expect(result).toMatchObject({ command: 'chat', prompt: 'hello world', model: 'm', profile: 'general', noTools: true })
    expect(result.dataDir).toMatch(/agent\.db$/)
  })

  it('defaults chat to general and accepts the legacy profile only as an explicit compatibility setting', () => {
    expect(parseCliArgs(['chat']).profile).toBe('general')
    expect(parseCliArgs(['hello']).profile).toBe('general')
    expect(parseCliArgs(['chat', '--profile', 'code']).profile).toBe('code')
    expect(() => parseCliArgs(['chat', '--profile', 'developer'])).toThrow('--profile')
    expect(CLI_USAGE).toMatch(/--profile <类型>[^\n]*默认 general/)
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

  it('preserves remote --cwd verbatim regardless of flag ordering when --url is supplied', () => {
    const cwdBeforeUrl = parseCliArgs(['--cwd', '/srv/aether/project', '--url', 'http://10.0.0.2:12323'])
    const urlBeforeCwd = parseCliArgs(['--url', 'http://10.0.0.2:12323', '--cwd', '/srv/aether/project'])
    expect(cwdBeforeUrl.cwd).toBe('/srv/aether/project')
    expect(urlBeforeCwd.cwd).toBe('/srv/aether/project')
    expect(isRemoteAbsolutePath('/srv/aether/project')).toBe(true)
    expect(isRemoteAbsolutePath('C:\\work\\repo')).toBe(true)
    expect(isRemoteAbsolutePath('\\\\server\\share\\repo')).toBe(true)
    expect(isRemoteAbsolutePath('relative/path')).toBe(false)
  })

  it('keeps --help interactive command list aligned with shared interactive help text', () => {
    expect(CLI_USAGE).toContain(CLI_INTERACTIVE_COMMANDS)
    for (const cmd of ['/help', '/config', '/models', '/model', '/jobs', '/job ', '/job-output', '/job-cancel', '/workspace', '/engine', '/session', '/cancel', '/exit']) {
      expect(CLI_INTERACTIVE_COMMANDS).toContain(cmd)
    }
  })
})
