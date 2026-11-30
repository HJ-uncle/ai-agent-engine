import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliCommandJobsClient, commandReceiptFromEnvelope, formatCommandReceipt } from '../command-jobs.js'

const connection = {
  rootUrl: 'http://engine.test',
  apiUrl: 'http://engine.test/api/v1',
  headers: { 'x-aether-instance-token': 'token' },
  async close() {},
}

const job = { jobId: 'job-1', status: 'running', exitCode: null, signal: null, cwd: 'D:/workspace', command: 'node', args: ['script.js'] }

afterEach(() => vi.unstubAllGlobals())

describe('CLI command jobs client', () => {
  it('reads all retained output pages without starting the command again', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/command-jobs/job-1/output')) {
        const cursor = url.searchParams.get('cursor')
        if (cursor === '0') return new Response(JSON.stringify({ code: 200, data: {
          job, entries: [{ seq: 1, stream: 'stdout', text: 'one\n' }], nextCursor: 1, nextOffset: 0,
          earliestCursor: 0, truncated: false, hasMore: true,
        } }), { status: 200 })
        if (cursor === '1') return new Response(JSON.stringify({ code: 200, data: {
          job: { ...job, status: 'succeeded', exitCode: 0 }, entries: [{ seq: 2, stream: 'stderr', text: 'warn\n' }], nextCursor: 2, nextOffset: 0,
          earliestCursor: 0, truncated: false, hasMore: false,
        } }), { status: 200 })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await new CliCommandJobsClient(connection, 'session-1', 'default').readAllOutput('job-1')
    expect(result.entries).toEqual([
      { seq: 1, stream: 'stdout', text: 'one\n' },
      { seq: 2, stream: 'stderr', text: 'warn\n' },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/restart'))).toBe(true)
  })

  it('uses the session-bound cancel endpoint and returns the new snapshot', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain('/command-jobs/job-1/cancel')
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({ sessionId: 'session-1' })
      return new Response(JSON.stringify({ code: 200, data: { ...job, status: 'cancelled' } }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(new CliCommandJobsClient(connection, 'session-1', 'default').cancel('job-1')).resolves.toMatchObject({ status: 'cancelled' })
  })
})

describe('CLI command receipts', () => {
  it('extracts structured output and cwd from a tool result envelope', () => {
    const receipt = commandReceiptFromEnvelope({ toolResult: {
      toolName: 'execute_cmd', toolCallId: 'tool-1', output: JSON.stringify({
        type: 'command_result', version: 1, jobId: 'job-1', status: 'succeeded', exitCode: 0, signal: null,
        entries: [{ seq: 1, stream: 'stdout', text: 'OK\n' }], nextCursor: 1, nextOffset: 0, earliestCursor: 0,
        truncated: false, hasMore: false,
      }), metadata: { commandJob: { cwd: 'D:/workspace', command: 'node', args: ['script.js'] } },
    } })
    expect(receipt).toMatchObject({ jobId: 'job-1', cwd: 'D:/workspace', command: 'node', status: 'succeeded' })
    expect(formatCommandReceipt(receipt!)).toContain('stdout:\nOK\n')
    expect(formatCommandReceipt(receipt!)).toContain('cwd: D:/workspace')
  })
})