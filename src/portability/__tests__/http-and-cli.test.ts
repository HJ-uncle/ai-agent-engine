import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import multipart from '@fastify/multipart'
import { closeDb, getDb, initDb } from '../../storage/sqlite/db.js'
import { sessionPortabilityRoutes } from '../../api/http/routes/session-portability.js'
import { ensurePortabilityTargetSchemas } from '../db-helpers.js'
import { parseCliArgs } from '../../cli/args.js'

describe('session portability HTTP API & CLI args', () => {
  let tmpRoot: string
  let dbFile: string
  let app: FastifyInstance
  let prevEnv: Record<string, string | undefined>

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-portability-http-'))
    dbFile = path.join(tmpRoot, 'state', 'agent.db')
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })

    prevEnv = {
      DATA_DIR: process.env.DATA_DIR,
      AETHER_ASSOCIATED_DB: process.env.AETHER_ASSOCIATED_DB,
      AETHER_HISTORY_DATA_DIR: process.env.AETHER_HISTORY_DATA_DIR,
      AETHER_GLOBAL_DIR: process.env.AETHER_GLOBAL_DIR,
      AETHER_DESKTOP_OWNED: process.env.AETHER_DESKTOP_OWNED,
      AUTH_ENABLED: process.env.AUTH_ENABLED,
    }
    process.env.DATA_DIR = dbFile
    process.env.AETHER_ASSOCIATED_DB = dbFile
    process.env.AETHER_HISTORY_DATA_DIR = dbFile
    process.env.AETHER_GLOBAL_DIR = path.join(tmpRoot, 'global')
    process.env.AETHER_DESKTOP_OWNED = '1'
    process.env.AUTH_ENABLED = 'false'

    await closeDb()
    await initDb()
    await ensurePortabilityTargetSchemas(getDb())

    // Seed a lightweight session
    const sessDir = path.join(path.dirname(dbFile), 'sessions', 'default')
    fs.mkdirSync(sessDir, { recursive: true })
    fs.writeFileSync(
      path.join(sessDir, 'http-sess-1.jsonl'),
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        type: 'user',
        timestamp: new Date().toISOString(),
        sessionId: 'http-sess-1',
        tenantId: 'default',
        isSidechain: false,
        dbSeq: 1,
        payload: { id: 'u1', role: 'user', content: 'hello http', createdAt: Date.now() },
      }) + '\n',
    )

    app = Fastify()
    await app.register(multipart)
    await app.register(sessionPortabilityRoutes, { prefix: '/api/v1' })
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
    await closeDb()
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('serves estimate, export (binary & local outputPath), inspect, import, and rollback via HTTP API', async () => {
    // 1. Estimate
    const estRes = await app.inject({
      method: 'GET',
      url: '/api/v1/sessions/http-sess-1/export/estimate',
    })
    expect(estRes.statusCode).toBe(200)
    const estBody = estRes.json()
    expect(estBody.code).toBe(200)
    expect(estBody.data.sessionId).toBe('http-sess-1')

    // 2. Binary stream export
    const binRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/http-sess-1/export',
      payload: { title: 'HTTP Demo' },
    })
    expect(binRes.statusCode).toBe(200)
    expect(binRes.headers['x-aether-session-id']).toBe('http-sess-1')
    expect(binRes.rawPayload.byteLength).toBeGreaterThan(100)

    // 3. Zero-copy local outputPath export
    const outFile = path.join(tmpRoot, 'http-demo.aether-session')
    const diskRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/http-sess-1/export',
      payload: { title: 'HTTP Demo', outputPath: outFile },
    })
    expect(diskRes.statusCode).toBe(200)
    expect(diskRes.json().data.outputPath).toBe(outFile)
    expect(fs.existsSync(outFile)).toBe(true)

    // 4. Inspect via local filePath
    const inspectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/import/inspect',
      payload: { filePath: outFile },
    })
    expect(inspectRes.statusCode).toBe(200)
    expect(inspectRes.json().data.manifest.session.title).toBe('HTTP Demo')
    expect(inspectRes.json().data.conflict.exists).toBe(true)

    // 5. Import via base64 payload (overwrite same session) + rollback
    const importRes = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions/import',
      payload: { bundleBase64: binRes.rawPayload.toString('base64') },
    })
    expect(importRes.statusCode).toBe(200)
    const txId = importRes.json().data.txId as string
    expect(txId).toBeTruthy()
    expect(importRes.json().data.overwritten).toBe(true)

    const rbRes = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/import/${txId}/rollback`,
    })
    expect(rbRes.statusCode).toBe(200)
    expect(rbRes.json().data.restoredPreviousSession).toBe(true)
  })

  it('parses CLI session export/inspect/import/rollback arguments accurately', () => {
    const exp = parseCliArgs(['session', 'export', 'sess-1', '-o', 'out.aether-session', '--with-workspace', '--passphrase', 'pwd', '--json'])
    expect(exp.command).toBe('session-export')
    expect(exp.sessionId).toBe('sess-1')
    expect(exp.bundleFile).toBe('out.aether-session')
    expect(exp.withWorkspace).toBe(true)
    expect(exp.passphrase).toBe('pwd')
    expect(exp.json).toBe(true)

    const ins = parseCliArgs(['session', 'inspect', 'out.aether-session', '--workspace-dir', '/tmp/ws'])
    expect(ins.command).toBe('session-inspect')
    expect(ins.bundleFile).toBe('out.aether-session')
    expect(ins.workspaceDir).toBe('/tmp/ws')

    const imp = parseCliArgs(['session', 'import', 'out.aether-session', '--workspace-mode', 'materialize', '--overwrite-workspace', '--as-copy'])
    expect(imp.command).toBe('session-import')
    expect(imp.workspaceMode).toBe('materialize')
    expect(imp.overwriteWorkspace).toBe(true)
    expect(imp.asCopy).toBe(true)

    const rb = parseCliArgs(['session', 'rollback', 'tx-123'])
    expect(rb.command).toBe('session-rollback')
    expect(rb.rollbackTxId).toBe('tx-123')

    expect(() => parseCliArgs(['session'])).toThrow(/需要子命令/)
    expect(() => parseCliArgs(['session', 'export'])).toThrow(/<sessionId>/)
    expect(() => parseCliArgs(['session', 'import', 'a.bundle', '--workspace-mode', 'invalid'])).toThrow(/auto、direct-ref/)
  })
})
