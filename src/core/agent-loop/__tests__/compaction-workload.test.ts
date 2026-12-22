import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../../../core/agent-context/types.js'
import { estimateModelHistoryTokens } from '../../../core/utils/model-context.js'
import * as database from '../../../storage/sqlite/db.js'
import { up as initialSchema } from '../../../storage/sqlite/migrations/001_initial.js'
import { up as messageIds } from '../../../storage/sqlite/migrations/002_add_message_id.js'
import { up as sessionSchema } from '../../../storage/sqlite/migrations/009_add_sessions.js'
import { up as modelIds } from '../../../storage/sqlite/migrations/012_add_message_model_id.js'
import { up as metadataSchema } from '../../../storage/sqlite/migrations/015_add_metadata.js'
import { SQLiteConversationHistory } from '../../../storage/conversation/history.js'

let fixture: string
let db: Client
const ctx = { tenantId: 'context-budget-tenant', sessionId: 'context-budget-session' }

beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp/pr4', { recursive: true })
  fixture = fs.mkdtempSync(path.join(path.resolve('.e2e-tmp/pr4'), 'aether-context-budget-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  db = createClient({ url: `file:${path.join(fixture, 'agent.db').replace(/\\/g, '/')}` })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await initialSchema(db); await messageIds(db); await sessionSchema(db); await modelIds(db); await metadataSchema(db)
  await db.execute('ALTER TABLE conversations ADD COLUMN reasoning_content TEXT')
})

afterEach(() => {
  db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve(path.resolve('.e2e-tmp/pr4')) || !path.basename(fixture).startsWith('aether-context-budget-')) throw new Error('Unsafe fixture cleanup')
  try { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) }
  catch (error) { if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
})

import { ReActStrategy } from '../react.js'
import { CompactionScheduler } from '../compaction-scheduler.js'
import type { AgentContext } from '../../agent-context/types.js'
import type { LLMAdapter } from '../../llm-adapter/index.js'

it.skipIf(process.env.PR4 !== '1')('compaction workload replay', async () => {
  const file = 'src/core/agent-loop/react.ts'
  const code = fs.readFileSync(file, 'utf8')
  const quantile = (a: number[]) => a.sort((a,b) => a-b)[Math.ceil(a.length * .95)-1]
  for (const mode of (process.env.PR4_MODES ?? 'ABC')) {
    vi.stubEnv('AETHER_SESSION_COMPACTION', ['C', 'D'].includes(mode) ? '1' : '0')
    vi.stubEnv('AETHER_PRECOMPACT_RATIO', mode === 'D' ? '0.80' : '0.68')
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', mode === 'B' ? '0' : '1')
    const compactionScheduler = new CompactionScheduler()
    const history = new SQLiteConversationHistory()
    const events: any[] = [], durations: number[] = []
    let calls = 0, estimated = 0, tools = 0, peak = 0
    const rounds = Number(process.env.PR4_ROUNDS ?? 100)
    for (let i = 0; i < rounds; i++) {
      const group = Math.floor(i / 5), turn = i % 5
      const scope = { ...ctx, sessionId: mode + group }
      if (!turn) for (let j = 0; j < 12; j++) await history.append({ id: scope.sessionId+'-'+j,
        role: j%2 ? 'assistant' : 'user', content: code.slice(j*3000,j*3000+(group%5 ? 2300 : 100)) }, scope)
      let step = 0
      const llm: LLMAdapter = { provider: 'openai', model: 'gpt-test', countTokens: vi.fn(),
        complete: vi.fn(async (messages: Message[]) => {
          calls++; estimated += estimateModelHistoryTokens(messages)
          return { content: 'Review continued. Preserve all corrections.', promptTokens: 0, completionTokens: 10, finishReason: 'stop' as const }
        }),
        stream: vi.fn().mockImplementation(async function* (messages: Message[]) {
          const promptTokens = estimateModelHistoryTokens(messages)
          if (step++ < (group%5 === 3 ? 3 : 1)) yield { toolCalls: [{ id: scope.sessionId+'-'+turn+'-'+step, name: 'read_file',
            args: JSON.stringify({ path: file, start_line: i*4+step }), index: 0 }], done: true, promptTokens, completionTokens: 20 }
          else yield { content: 'review complete', done: true, promptTokens, completionTokens: 10 }
        }) }
      const context = { ...scope, workspaceDir: process.cwd(), history, tokenBudget: 16000,
        managementPrincipal: { tenantId: ctx.tenantId, method: 'none' },
        tools: { list: () => [], has: () => true, execute: async () => {
          tools++
          const data = await fs.promises.readFile(file, 'utf8')
          const width = [200,800,5600,1100,3200][group%5]
          return { success: true, output: data.slice(i*700, i*700+width) }
        } }, logger: { info: (e: any) => { if (e?.compactionEvent) events.push(e) }, warn: vi.fn(), debug: vi.fn(), error: vi.fn() } } as unknown as AgentContext
      const start = performance.now()
      let answer = ''
      for await (const frame of new ReActStrategy(llm, { compactionScheduler, maxIterations: 6 }).run('Review changes '+turn, context)) answer += frame
      expect(answer).toContain('review complete')
      durations.push(performance.now()-start)
      peak = Math.max(peak, process.memoryUsage().rss)
    }
    const commits = events.filter(e => e.compactionEvent === 'commit')
    expect(commits.every(e => e.outcome === 'committed')).toBe(true)
    console.log('PR4', JSON.stringify({mode, rounds, tools, calls, estimated, commits: commits.length,
      reused: commits.filter(e => e.candidateId).length, background: events.filter(e => e.compactionEvent === 'pre_start').length,
      p95: quantile(durations), commitP95: quantile(commits.map(e => e.elapsedMs)), peak}))
    compactionScheduler.close()
  }
}, 300000)
