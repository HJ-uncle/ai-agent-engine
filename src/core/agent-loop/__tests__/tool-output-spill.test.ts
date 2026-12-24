import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  attachSpillNotice,
  isSpillExemptTool,
  pruneSessionSpillDir,
  spillToolOutput,
} from '../tool-output-spill.js'
import { truncateToolOutput } from '../react.js'
import type { AgentContext } from '../../agent-context/index.js'

function makeTestContext(sessionId: string): AgentContext {
  return {
    tenantId: 'test-tenant-spill',
    sessionId,
    conversationId: sessionId,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  } as unknown as AgentContext
}

describe('tool-output-spill', () => {
  const originalEnv = process.env.AETHER_TOOL_SPILL_ENABLED
  const cleanupPaths: string[] = []

  beforeEach(() => {
    delete process.env.AETHER_TOOL_SPILL_ENABLED
  })

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.AETHER_TOOL_SPILL_ENABLED
    else process.env.AETHER_TOOL_SPILL_ENABLED = originalEnv
    for (const p of cleanupPaths.splice(0)) {
      try { fs.rmSync(p, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  it('spills oversized plain text output and attaches notice within outputLimit', () => {
    const sessionId = `spill-text-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const ctx = makeTestContext(sessionId)
    const rawOutput = Array.from({ length: 400 }, (_, i) => `line-${i}: ${'x'.repeat(40)}`).join('\n')
    const outputLimit = 1024

    const receipt = spillToolOutput({
      ctx,
      toolName: 'web_fetch',
      toolCallId: 'call_text_1',
      rawOutput,
      outputLimit,
    })

    expect(receipt).toBeDefined()
    cleanupPaths.push(path.dirname(path.dirname(receipt!.path)))
    expect(receipt!.path.endsWith('.txt')).toBe(true)
    expect(receipt!.bytes).toBe(Buffer.byteLength(rawOutput, 'utf8'))
    expect(receipt!.lines).toBe(400)
    expect(receipt!.partial).toBe(false)
    expect(fs.readFileSync(receipt!.path, 'utf8')).toBe(rawOutput)

    const baseTruncated = truncateToolOutput(rawOutput, outputLimit)
    const finalOutput = attachSpillNotice(rawOutput, baseTruncated, receipt!, outputLimit, truncateToolOutput)
    expect(finalOutput.length).toBeLessThanOrEqual(outputLimit)
    expect(finalOutput).toContain(receipt!.path)
    expect(finalOutput).toContain('read_file')
  })

  it('spills oversized JSON output as .json and preserves valid JSON with _spill metadata', () => {
    const sessionId = `spill-json-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const ctx = makeTestContext(sessionId)
    const rawOutput = JSON.stringify({
      ok: true,
      content: 'A'.repeat(6000),
      source: 'mcp_search',
    })
    const outputLimit = 1200

    const receipt = spillToolOutput({
      ctx,
      toolName: 'mcp__github__search',
      toolCallId: 'call_json_1',
      rawOutput,
      outputLimit,
    })

    expect(receipt).toBeDefined()
    cleanupPaths.push(path.dirname(path.dirname(receipt!.path)))
    expect(receipt!.path.endsWith('.json')).toBe(true)
    expect(fs.readFileSync(receipt!.path, 'utf8')).toBe(rawOutput)

    const baseTruncated = truncateToolOutput(rawOutput, outputLimit)
    const finalOutput = attachSpillNotice(rawOutput, baseTruncated, receipt!, outputLimit, truncateToolOutput)
    expect(finalOutput.length).toBeLessThanOrEqual(outputLimit)
    const parsed = JSON.parse(finalOutput) as { _spill?: { path?: string; bytes?: number } }
    expect(parsed._spill?.path).toBe(receipt!.path)
    expect(parsed._spill?.bytes).toBe(receipt!.bytes)
  })

  it('exempts read_file, search_history, execute_cmd, and image payloads from spilling', () => {
    const ctx = makeTestContext(`spill-exempt-${Date.now()}`)
    const bigText = 'Z'.repeat(5000)

    expect(isSpillExemptTool('read_file')).toBe(true)
    expect(isSpillExemptTool('execute_cmd')).toBe(true)
    expect(isSpillExemptTool('search_history')).toBe(true)
    expect(isSpillExemptTool('browser_screenshot')).toBe(true)

    expect(spillToolOutput({ ctx, toolName: 'read_file', toolCallId: 'c1', rawOutput: bigText, outputLimit: 500 })).toBeUndefined()
    expect(spillToolOutput({ ctx, toolName: 'execute_cmd', toolCallId: 'c2', rawOutput: bigText, outputLimit: 500 })).toBeUndefined()

    const imageJson = JSON.stringify({
      filename: 'shot.png',
      mimeType: 'image/png',
      dataUrl: `data:image/png;base64,${'AAAA'.repeat(500)}`,
      hasDataUrl: true,
    })
    expect(spillToolOutput({ ctx, toolName: 'custom_tool', toolCallId: 'c3', rawOutput: imageJson, outputLimit: 200 })).toBeUndefined()
  })

  it('respects AETHER_TOOL_SPILL_ENABLED=false kill switch', () => {
    process.env.AETHER_TOOL_SPILL_ENABLED = 'false'
    const ctx = makeTestContext(`spill-disabled-${Date.now()}`)
    const receipt = spillToolOutput({
      ctx,
      toolName: 'web_fetch',
      toolCallId: 'c_off',
      rawOutput: 'x'.repeat(5000),
      outputLimit: 500,
    })
    expect(receipt).toBeUndefined()
  })

  it('prunes oldest and expired spill files when quota is exceeded', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-spill-prune-'))
    cleanupPaths.push(tmpDir)
    const oldFile = path.join(tmpDir, 'a-old.txt')
    const midFile = path.join(tmpDir, 'b-mid.txt')
    const newFile = path.join(tmpDir, 'c-new.txt')
    fs.writeFileSync(oldFile, '1'.repeat(600))
    fs.writeFileSync(midFile, '2'.repeat(600))
    fs.writeFileSync(newFile, '3'.repeat(600))
    const now = Date.now()
    fs.utimesSync(oldFile, (now - 30_000) / 1000, (now - 30_000) / 1000)
    fs.utimesSync(midFile, (now - 20_000) / 1000, (now - 20_000) / 1000)
    fs.utimesSync(newFile, (now - 10_000) / 1000, (now - 10_000) / 1000)

    await pruneSessionSpillDir(tmpDir, 1000, 60_000, 10)
    expect(fs.existsSync(oldFile)).toBe(false)
    expect(fs.existsSync(midFile)).toBe(false)
    expect(fs.existsSync(newFile)).toBe(true)
  })
})
