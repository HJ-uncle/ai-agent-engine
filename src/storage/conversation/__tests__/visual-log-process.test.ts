import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

// Pause one real writer just before atomic publication, leaving the other process
// free to race the read/modify/write. No storage implementation is mocked.
const script = `
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { once } from 'node:events'
const original = fs.rename
let pause = false
fs.rename = async (from, to) => {
  if (pause && to.endsWith('.jsonl') && to.includes('.visual-log')) {
    process.send('paused')
    await once(process, 'message')
  }
  return original(from, to)
}
syncBuiltinESMExports()
const { JSONLConversationHistory } = await import(${JSON.stringify(new URL('../jsonl-history.ts', import.meta.url).href)})
const history = new JSONLConversationHistory()
const ctx = { tenantId: 'synthetic', sessionId: 'same' }, key = 'a'.repeat(64)
for (;;) {
  process.send('ready')
  const [cmd] = await once(process, 'message')
  if (cmd === 'exit') break
  if (cmd === 'read') {
    process.send((await history.readVisual(ctx, key)).map(event => event.request[0]))
    await once(process, 'message')
  } else if (cmd === 'clear') {
    await history.clear(ctx, { tombstone: false })
  } else {
    pause = cmd.pause
    await history.appendVisual(ctx, key, { v: 1, stage: 'attempt', request: cmd.id.repeat(64),
      images: [{ source: key, original: key, variant: key, precision: 'standard', exact: false }] })
  }
}
process.exit(0)`

async function reply(child: ChildProcess, command?: unknown) {
  const control = new AbortController()
  try {
    const response = Promise.race(['message', 'exit'].map(async name => {
      const [value] = await once(child, name, { signal: control.signal })
      if (name === 'exit') throw new Error(`Writer exited early (${value})`)
      return value
    }))
    if (command !== undefined) child.send(command as object)
    return await response
  } finally { control.abort() }
}

it('serializes JSONL writers across processes and recovers after abrupt death before rename', async () => {
  const root = path.resolve('.e2e-tmp/visual-log-process')
  await mkdir(root, { recursive: true })
  const dir = await mkdtemp(path.join(root, 'pair-'))
  const db = path.join(dir, 'synthetic.db')
  const children: ChildProcess[] = []
  function writer() {
    const child = fork('synthetic', [], {
      cwd: dir, execArgv: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, '--input-type=module', '--eval', script],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir, TMPDIR: dir,
        DATA_DIR: db, AETHER_HISTORY_DATA_DIR: db, AETHER_ASSOCIATED_DB: db },
    })
    children.push(child)
    return child
  }
  try {
    const first = writer(), second = writer()
    await Promise.all([reply(first), reply(second)])
    expect(await reply(first, { id: '1', pause: true })).toBe('paused')
    const other = reply(second, { id: '2' })
    await delay(100)
    await Promise.all([reply(first, 'resume'), other])
    expect(await reply(second, 'read')).toEqual(['1', '2'])
    await reply(second, 'resume')
    expect(await reply(first, { id: '3', pause: true })).toBe('paused')
    const dead = once(first, 'exit')
    first.kill('SIGKILL')
    await dead
    await reply(second, { id: '4' })
    expect(await reply(second, 'read')).toEqual(['1', '2', '4'])
    await reply(second, 'resume')
    expect(await readdir(path.join(dir, '.visual-log'))).toHaveLength(1)
    await reply(second, 'clear')
    expect(await reply(second, 'read')).toEqual([])
    expect(await readdir(path.join(dir, '.visual-log'))).toEqual([])
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const dead = once(child, 'exit')
      child.kill('SIGKILL')
      await dead
    }))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}, 20_000)
