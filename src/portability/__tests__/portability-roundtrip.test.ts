import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { closeDb, getDb, initDb } from '../../storage/sqlite/db.js'
import { workspaceManager } from '../../workspace/index.js'
import { getExplicitSecurityMode, setSecurityMode } from '../../security/policy-engine.js'
import { ensurePortabilityTargetSchemas } from '../db-helpers.js'
import { sha256Hex } from '../storage-paths.js'
import {
  PortabilityError,
  estimateSessionExport,
  exportSessionBundle,
  importSessionBundle,
  inspectSessionBundle,
  rollbackImportedSession,
} from '../index.js'

describe('session portability end-to-end roundtrip', () => {
  let tmpRoot: string
  let dbFile: string
  let globalDir: string
  let projectDir: string
  let linkedRepoDir: string
  let prevEnv: Record<string, string | undefined>

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-portability-test-'))
    dbFile = path.join(tmpRoot, 'state', 'agent.db')
    globalDir = path.join(tmpRoot, 'global')
    projectDir = path.join(tmpRoot, 'my-project')
    linkedRepoDir = path.join(tmpRoot, 'cloned-project')
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    fs.mkdirSync(globalDir, { recursive: true })
    fs.mkdirSync(projectDir, { recursive: true })
    fs.mkdirSync(linkedRepoDir, { recursive: true })

    prevEnv = {
      DATA_DIR: process.env.DATA_DIR,
      AETHER_ASSOCIATED_DB: process.env.AETHER_ASSOCIATED_DB,
      AETHER_HISTORY_DATA_DIR: process.env.AETHER_HISTORY_DATA_DIR,
      AETHER_GLOBAL_DIR: process.env.AETHER_GLOBAL_DIR,
      AETHER_DESKTOP_OWNED: process.env.AETHER_DESKTOP_OWNED,
      AUTH_ENABLED: process.env.AUTH_ENABLED,
      AETHER_WORKSPACE_BINDINGS_FILE: process.env.AETHER_WORKSPACE_BINDINGS_FILE,
    }

    process.env.DATA_DIR = dbFile
    process.env.AETHER_ASSOCIATED_DB = dbFile
    process.env.AETHER_HISTORY_DATA_DIR = dbFile
    process.env.AETHER_GLOBAL_DIR = globalDir
    process.env.AETHER_DESKTOP_OWNED = '1'
    process.env.AUTH_ENABLED = 'false'
    process.env.AETHER_WORKSPACE_BINDINGS_FILE = path.join(tmpRoot, 'state', 'workspace-bindings.json')

    await closeDb()
    await initDb()
    await ensurePortabilityTargetSchemas(getDb())
  })

  afterAll(async () => {
    await closeDb()
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  async function seedRichSession(tenantId: string, sessionId: string) {
    const db = getDb()
    const stateDir = path.dirname(dbFile)
    const tenantHash = sha256Hex(tenantId)
    const childSessionId = `subagent-child-${sessionId}`
    const runId = `run-${sessionId}`
    const childRunId = `subrun-${sessionId}`

    // Project workspace with .git, normal code, sensitive .env (must be excluded!), node_modules (must be excluded!)
    fs.mkdirSync(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(projectDir, '.git', 'refs', 'heads', 'main'), 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n')
    fs.writeFileSync(path.join(projectDir, '.git', 'config'), '[remote "origin"]\n\turl = https://user:secret@github.com/aether/demo-repo.git\n')
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const hello = "world"\n')
    fs.writeFileSync(path.join(projectDir, '.env'), 'OPENAI_API_KEY=sk-secret-must-not-export\n')
    fs.mkdirSync(path.join(projectDir, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')

    // Cloned repo with matching git remote for L2 smart-relink
    fs.mkdirSync(path.join(linkedRepoDir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(linkedRepoDir, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:aether/demo-repo.git\n')

    workspaceManager.bindSnapshot({ tenantId, sessionId }, projectDir)

    // Scratch & attachment & child scratch
    const scratchDir = workspaceManager.getPath({ tenantId, sessionId })
    fs.mkdirSync(path.join(scratchDir, '.ae', 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(scratchDir, '.ae', 'attachments', 'spec.txt'), 'attachment-body-v1')
    fs.writeFileSync(path.join(scratchDir, 'notes.md'), '# Scratch notes v1')

    const childScratch = workspaceManager.getPath({ tenantId, sessionId: childSessionId })
    fs.mkdirSync(childScratch, { recursive: true })
    fs.writeFileSync(path.join(childScratch, 'research.md'), 'child findings')

    // Large CAS blob referenced by JSONL history
    const bigText = JSON.stringify('X'.repeat(24_000))
    const blobHash = sha256Hex(bigText)
    const blobPath = path.join(stateDir, 'blobs', tenantHash, blobHash.slice(0, 2), `${blobHash}.gz`)
    fs.mkdirSync(path.dirname(blobPath), { recursive: true })
    fs.writeFileSync(blobPath, zlib.gzipSync(Buffer.from(bigText, 'utf8')))

    // Root JSONL with providerReasoning + thoughtSignature (both MUST be stripped!) + attachment link
    const sessionsDir = path.join(stateDir, 'sessions', tenantId)
    fs.mkdirSync(sessionsDir, { recursive: true })
    const rootRows = [
      {
        uuid: 'msg-u1',
        parentUuid: null,
        type: 'user',
        timestamp: new Date(1700000001000).toISOString(),
        sessionId,
        tenantId,
        isSidechain: false,
        cwd: projectDir,
        dbSeq: 1,
        conversationId: 'turn-1',
        payload: {
          id: 'msg-u1',
          role: 'user',
          content: `Check [spec](/api/v1/workspace/file/download?sessionId=${sessionId}&path=.ae%2Fattachments%2Fspec.txt)`,
          createdAt: 1700000001000,
        },
      },
      {
        uuid: 'msg-a1',
        parentUuid: 'msg-u1',
        type: 'assistant',
        timestamp: new Date(1700000002000).toISOString(),
        sessionId,
        tenantId,
        isSidechain: false,
        cwd: projectDir,
        dbSeq: 2,
        conversationId: 'turn-1',
        payload: {
          id: 'msg-a1',
          role: 'assistant',
          content: '',
          modelId: 'gpt-5',
          providerReasoning: { encrypted: 'SHOULD_BE_STRIPPED' },
          toolCall: { id: 'tc-1', name: 'read_file', args: { path: 'src/index.ts' }, thoughtSignature: 'SECRET_SIG' },
          createdAt: 1700000002000,
        },
        storageBlobs: {
          version: 1,
          tenant: tenantHash,
          refs: [{ path: ['content'], hash: blobHash, bytes: Buffer.byteLength(bigText), codec: 'gzip-json' }],
        },
      },
    ]
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.jsonl`), rootRows.map(r => JSON.stringify(r)).join('\n') + '\n')

    // Child subagent JSONL + subagent external payload .gz
    const childRow = {
      uuid: 'c-msg-1',
      parentUuid: null,
      type: 'assistant',
      timestamp: new Date(1700000003000).toISOString(),
      sessionId: childSessionId,
      tenantId,
      isSidechain: true,
      cwd: childScratch,
      dbSeq: 1,
      payload: { id: 'c-msg-1', role: 'assistant', content: 'Child complete', createdAt: 1700000003000 },
    }
    fs.writeFileSync(path.join(sessionsDir, `${childSessionId}.jsonl`), JSON.stringify(childRow) + '\n')

    const subPayloadText = JSON.stringify({ resultText: 'Huge subagent output '.repeat(200) })
    const subPayloadHash = sha256Hex(subPayloadText)
    const subPayloadsRoot = `${path.resolve(dbFile)}.subagent-payloads`
    const subPayloadFile = path.join(subPayloadsRoot, tenantHash, subPayloadHash.slice(0, 2), `${subPayloadHash}.gz`)
    fs.mkdirSync(path.dirname(subPayloadFile), { recursive: true })
    fs.writeFileSync(subPayloadFile, zlib.gzipSync(Buffer.from(subPayloadText, 'utf8')))

    // Result asset & Media asset & Change snapshot
    const resultBytes = Buffer.from('FAKE_PDF_BYTES_V1')
    const resultHash = sha256Hex(resultBytes)
    const resultFile = path.join(stateDir, 'result-assets', tenantHash, resultHash.slice(0, 2), resultHash)
    fs.mkdirSync(path.dirname(resultFile), { recursive: true })
    fs.writeFileSync(resultFile, resultBytes)

    const mediaBytes = Buffer.from('FAKE_PNG_BYTES_V1')
    const mediaHash = sha256Hex(mediaBytes)
    const mediaFile = path.join(globalDir, 'media-assets', 'blobs', mediaHash.slice(0, 2), mediaHash)
    fs.mkdirSync(path.dirname(mediaFile), { recursive: true })
    fs.writeFileSync(mediaFile, mediaBytes)

    const snapBytes = Buffer.from('export const old = 0\n')
    const snapRef = `snap-${sessionId}.bin`
    const snapFile = path.join(stateDir, 'change-snapshots', snapRef)
    fs.mkdirSync(path.dirname(snapFile), { recursive: true })
    fs.writeFileSync(snapFile, snapBytes)

    setSecurityMode(tenantId, sessionId, 'full-access')

    // Populate SQLite tables
    await db.batch([
      {
        sql: 'INSERT OR REPLACE INTO sessions (session_id, tenant_id, agent_id, metadata, created_at) VALUES (?, ?, ?, ?, ?)',
        args: [sessionId, tenantId, 'agent-pro', JSON.stringify({ tag: 'v1' }), 1700000000],
      },
      {
        sql: 'INSERT OR REPLACE INTO session_toolkits (tenant_id, session_id, toolkits) VALUES (?, ?, ?)',
        args: [tenantId, sessionId, JSON.stringify(['files', 'code'])],
      },
      {
        sql: 'INSERT OR REPLACE INTO root_runs (tenant_id, session_id, run_id, turn_id, state) VALUES (?, ?, ?, ?, ?)',
        args: [
          tenantId, sessionId, runId, 'turn-1',
          JSON.stringify({
            runId, turnId: 'turn-1', tenantId, sessionId, status: 'succeeded',
            createdAt: 1700000001000, updatedAt: 1700000002000, pending: [],
            request: { secretBearerToken: 'MUST_NEVER_EXPORT' },
          }),
        ],
      },
      {
        sql: 'INSERT OR REPLACE INTO todos (id, tenant_id, session_id, title, status, priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        args: [`todo-${sessionId}`, tenantId, sessionId, 'Ship Phase 1', 'completed', 'high', 1700000001000, 1700000002000],
      },
      {
        sql: 'INSERT OR REPLACE INTO task_plans (tenant_id, session_id, explanation, revision, updated_at) VALUES (?, ?, ?, ?, ?)',
        args: [tenantId, sessionId, 'Initial plan', 2, 1700000002000],
      },
      {
        sql: 'INSERT OR REPLACE INTO task_plan_items (tenant_id, session_id, todo_id, position, plan_kind) VALUES (?, ?, ?, ?, ?)',
        args: [tenantId, sessionId, `todo-${sessionId}`, 0, 'goal'],
      },
      {
        sql: `INSERT OR REPLACE INTO subagent_runs
          (tenant_id, run_id, parent_session_id, parent_tool_call_id, child_session_id, status, seq, created_at, updated_at, snapshot)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          tenantId, childRunId, sessionId, `tc-sub-${sessionId}`, childSessionId, 'succeeded', 1, 1700000002500, 1700000003000,
          JSON.stringify({
            runId: childRunId,
            tenantId,
            rootSessionId: sessionId,
            parentSessionId: sessionId,
            childSessionId,
            status: 'succeeded',
            continuation: {
              cwd: projectDir,
              projectRoot: projectDir,
              workspacePaths: [projectDir, childScratch],
            },
            resultRef: {
              format: 'aether-subagent-payload',
              version: 1,
              tenantHash,
              hash: subPayloadHash,
              bytes: Buffer.byteLength(subPayloadText),
              codec: 'gzip',
            },
          }),
        ],
      },
      {
        sql: `INSERT OR REPLACE INTO final_result_manifests
          (tenant_id, session_id, run_id, turn_id, attempt_id, items, final_result)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [
          tenantId, sessionId, runId, 'turn-1', 'att-1',
          JSON.stringify([{ assetId: 'a1', path: path.join(projectDir, 'src', 'index.ts'), sha256: resultHash }]),
          JSON.stringify({ sessionId, runId, items: [{ assetId: 'a1', path: path.join(projectDir, 'src', 'index.ts'), sha256: resultHash }] }),
        ],
      },
      {
        sql: `INSERT OR REPLACE INTO session_media_assets
          (asset_id, tenant_id, session_id, kind, role, name, mime_type, size_bytes, sha256, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [`media-${sessionId}`, tenantId, sessionId, 'image', 'generated', 'hero.png', 'image/png', mediaBytes.byteLength, mediaHash, 1700000002000],
      },
      {
        sql: `INSERT OR REPLACE INTO file_changes
          (id, tenant_id, session_id, turn_id, run_id, path, kind, old_content, new_content, old_snapshot_ref, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [`chg-${sessionId}`, tenantId, sessionId, 'turn-1', runId, path.join(projectDir, 'src', 'index.ts'), 'edit', 'old', 'new', snapRef, 'pending', 1700000002000],
      },
    ], 'write')

    return { childSessionId, runId, childRunId, blobHash, subPayloadHash, resultHash, mediaHash, snapRef }
  }

  it('exports allowlisted bundle, strips secrets/sensitive files, and supports fast inspect', async () => {
    const seeded = await seedRichSession('default', 'sess-alpha')

    const estimate = await estimateSessionExport('default', 'sess-alpha')
    expect(estimate.mode).toBe('bound-project')
    expect(estimate.projectFileCount).toBe(1) // only src/index.ts; .env & node_modules excluded!
    expect(estimate.scratchFileCount).toBeGreaterThanOrEqual(2)

    const bundlePath = path.join(tmpRoot, 'alpha.aether-session')
    const exported = await exportSessionBundle('default', 'sess-alpha', {
      includeWorkspace: true,
      title: 'Alpha Session',
      clientMeta: { pinned: true, draft: 'continue later' },
      outputPath: bundlePath,
    })

    expect(fs.existsSync(bundlePath)).toBe(true)
    expect(exported.manifest.session.messageCount).toBe(2)
    expect(exported.manifest.session.subagentCount).toBe(1)
    expect(exported.manifest.workspace.included).toBe(true)
    expect(exported.manifest.workspace.reference?.gitRemote).toBe('https://github.com/aether/demo-repo.git') // credentials stripped!
    expect(exported.manifest.workspace.reference?.gitHeadCommit).toBe('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2')

    // Verify raw archive contents never leak secrets, .env, node_modules, providerReasoning, thoughtSignature, or root_runs.request
    const unpacked = unzipSync(fs.readFileSync(bundlePath))
    expect(unpacked['workspace/project/src/index.ts']).toBeDefined()
    expect(unpacked['workspace/project/.env']).toBeUndefined()
    expect(unpacked['workspace/project/node_modules/pkg/index.js']).toBeUndefined()

    const historyText = Buffer.from(unpacked['engine/history.jsonl']).toString('utf8')
    expect(historyText).not.toContain('SHOULD_BE_STRIPPED')
    expect(historyText).not.toContain('SECRET_SIG')
    expect(historyText).toContain('"cwd":"${WS}"')

    const rootRunsText = Buffer.from(unpacked['engine/root-runs.json']).toString('utf8')
    expect(rootRunsText).not.toContain('MUST_NEVER_EXPORT')

    // Verify CAS objects exist
    expect(unpacked[`cas/sha256/${seeded.blobHash.slice(0, 2)}/${seeded.blobHash}.gz`]).toBeDefined()
    expect(unpacked[`cas/sha256/${seeded.subPayloadHash.slice(0, 2)}/${seeded.subPayloadHash}.gz`]).toBeDefined()
    expect(unpacked[`cas/sha256/${seeded.resultHash.slice(0, 2)}/${seeded.resultHash}`]).toBeDefined()
    expect(unpacked[`cas/sha256/${seeded.mediaHash.slice(0, 2)}/${seeded.mediaHash}`]).toBeDefined()

    // Fast inspect (<20ms central directory read) detects same-machine L1 local-direct-ref!
    const inspect = await inspectSessionBundle('default', bundlePath)
    expect(inspect.conflict.exists).toBe(true)
    expect(inspect.workspacePlan.kind).toBe('local-direct-ref')
    expect(inspect.workspacePlan.sameMachine).toBe(true)
    expect(inspect.workspacePlan.willOverwriteWorkspaceFiles).toBe(false)
  })

  it('overwrites same sessionId atomically with L1 zero-copy local ref and supports one-click rollback', async () => {
    const bundlePath = path.join(tmpRoot, 'alpha.aether-session')
    const stateDir = path.dirname(dbFile)
    const jsonlFile = path.join(stateDir, 'sessions', 'default', 'sess-alpha.jsonl')
    const scratchDir = workspaceManager.getPath({ tenantId: 'default', sessionId: 'sess-alpha' })

    // Mutate live session (simulate newer/diverged state) + add a local edit in bound project dir
    fs.writeFileSync(jsonlFile, JSON.stringify({ uuid: 'mutated-1', type: 'user', sessionId: 'sess-alpha', tenantId: 'default', payload: { id: 'mutated-1', role: 'user', content: 'MUTATED' } }) + '\n')
    fs.writeFileSync(path.join(scratchDir, 'notes.md'), '# MUTATED NOTES')
    fs.writeFileSync(path.join(scratchDir, 'stale-extra.txt'), 'SHOULD_BE_REMOVED_ON_OVERWRITE')
    fs.writeFileSync(path.join(projectDir, 'src', 'index.ts'), 'export const hello = "local-uncommitted"\n')
    await getDb().execute({ sql: "UPDATE todos SET title = 'MUTATED TODO' WHERE id = ?", args: ['todo-sess-alpha'] })

    // Import same sessionId on same machine -> L1 zero-copy direct-ref!
    const imported = await importSessionBundle('default', bundlePath)
    expect(imported.overwritten).toBe(true)
    expect(imported.workspaceResolution).toBe('local-direct-ref')
    expect(imported.restored.projectFilesWritten).toBe(0) // ZERO COPY on local project!
    expect(imported.restored.messages).toBe(2)
    expect(imported.clientMeta).toEqual({ pinned: true, draft: 'continue later' })

    // Verify context & scratch were overwritten cleanly while local project file was untouched (direct-ref!)
    expect(fs.readFileSync(jsonlFile, 'utf8')).not.toContain('MUTATED')
    expect(fs.readFileSync(path.join(scratchDir, 'notes.md'), 'utf8')).toBe('# Scratch notes v1')
    expect(fs.existsSync(path.join(scratchDir, 'stale-extra.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(projectDir, 'src', 'index.ts'), 'utf8')).toContain('local-uncommitted')
    const todoRow = (await getDb().execute({ sql: 'SELECT title FROM todos WHERE id = ?', args: ['todo-sess-alpha'] })).rows[0]
    expect(todoRow.title).toBe('Ship Phase 1')
    expect(getExplicitSecurityMode('default', 'sess-alpha')).toBe('full-access')

    // One-click rollback restores exact pre-overwrite state (messages, todo, scratch, stale-extra.txt)!
    const rolled = await rollbackImportedSession('default', imported.txId)
    expect(rolled.restoredPreviousSession).toBe(true)
    expect(fs.readFileSync(jsonlFile, 'utf8')).toContain('MUTATED')
    expect(fs.readFileSync(path.join(scratchDir, 'notes.md'), 'utf8')).toBe('# MUTATED NOTES')
    expect(fs.readFileSync(path.join(scratchDir, 'stale-extra.txt'), 'utf8')).toBe('SHOULD_BE_REMOVED_ON_OVERWRITE')
    const todoAfterRollback = (await getDb().execute({ sql: 'SELECT title FROM todos WHERE id = ?', args: ['todo-sess-alpha'] })).rows[0]
    expect(todoAfterRollback.title).toBe('MUTATED TODO')
  })

  it('supports cross-machine L3 materialize, L2 git smart-relink, cross-tenant CAS re-sharding, and asCopy', async () => {
    const bundlePath = path.join(tmpRoot, 'alpha.aether-session')

    // 1. L2 smart-relink when bundle came from a different machine whose originalPath doesn't exist here,
    //    but a registered local repo shares the same gitRemote
    const rawZipForL2 = unzipSync(fs.readFileSync(bundlePath))
    const l2Manifest = JSON.parse(Buffer.from(rawZipForL2['manifest.json']).toString('utf8'))
    l2Manifest.source.machineFingerprint = 'sha256:other-machine-fingerprint'
    l2Manifest.workspace.reference.originalPath = '/nonexistent/other-machine/demo-repo'
    rawZipForL2['manifest.json'] = strToU8(JSON.stringify(l2Manifest))
    const l2BundleBuf = Buffer.from(zipSync(rawZipForL2))

    const inspectL2 = await inspectSessionBundle('tenant-b', l2BundleBuf, {
      registeredProjectPaths: [linkedRepoDir],
      workspaceMode: 'auto',
    })
    expect(inspectL2.workspacePlan.kind).toBe('smart-relink')
    expect(inspectL2.workspacePlan.targetPath).toBe(path.resolve(linkedRepoDir))

    // Cross-machine remote target without matching repo resolves to L3 materialize
    const inspectL3 = await inspectSessionBundle('tenant-b', bundlePath, {
      workspaceMode: 'auto',
      isRemoteTarget: true,
    })
    expect(inspectL3.workspacePlan.kind).toBe('materialize')

    // 2. Cross-tenant + cross-machine materialize into dedicated directory
    const remoteDest = path.join(tmpRoot, 'remote-machine-ws')
    const res = await importSessionBundle('tenant-b', bundlePath, {
      isRemoteTarget: true,
      targetWorkspaceDir: remoteDest,
    })
    expect(res.workspaceResolution).toBe('materialize')
    expect(res.restored.projectFilesWritten).toBe(1)
    expect(fs.readFileSync(path.join(remoteDest, 'src', 'index.ts'), 'utf8')).toContain('export const hello = "world"')

    // Verify CAS re-sharded under sha256('tenant-b')!
    const tenantBHash = sha256Hex('tenant-b')
    const stateDir = path.dirname(dbFile)
    const tenantBJsonl = fs.readFileSync(path.join(stateDir, 'sessions', 'tenant-b', 'sess-alpha.jsonl'), 'utf8')
    expect(tenantBJsonl).toContain(`"tenant":"${tenantBHash}"`)
    expect(fs.readdirSync(path.join(stateDir, 'blobs', tenantBHash)).length).toBeGreaterThan(0)
    expect(fs.readdirSync(path.join(`${path.resolve(dbFile)}.subagent-payloads`, tenantBHash)).length).toBeGreaterThan(0)
    expect(fs.readdirSync(path.join(stateDir, 'result-assets', tenantBHash)).length).toBeGreaterThan(0)

    // Verify file_changes path was remapped to remoteDest!
    const fcRows = (await getDb().execute({
      sql: 'SELECT path FROM file_changes WHERE tenant_id = ? AND session_id = ?',
      args: ['tenant-b', 'sess-alpha'],
    })).rows
    expect(String(fcRows[0].path).toLowerCase()).toBe(fs.realpathSync.native(path.join(remoteDest, 'src', 'index.ts')).toLowerCase())

    // 3. asCopy generates new sessionId & rewrites attachment download links without touching original
    const copyRes = await importSessionBundle('tenant-b', bundlePath, {
      asCopy: true,
      workspaceMode: 'skip',
    })
    expect(copyRes.sessionId).not.toBe('sess-alpha')
    expect(copyRes.overwritten).toBe(false)
    const copyJsonl = fs.readFileSync(path.join(stateDir, 'sessions', 'tenant-b', `${copyRes.sessionId}.jsonl`), 'utf8')
    expect(copyJsonl).toContain(`sessionId=${encodeURIComponent(copyRes.sessionId)}`)
  })

  it('supports AES-256-GCM encrypted bundles and rejects missing/wrong passphrase or tampered files', async () => {
    const encPath = path.join(tmpRoot, 'alpha-secret.aether-session')
    await exportSessionBundle('default', 'sess-alpha', {
      includeWorkspace: false,
      passphrase: 'correct-horse-battery-staple',
      outputPath: encPath,
    })

    // Fast inspect succeeds without passphrase and reports encrypted=true
    const info = await inspectSessionBundle('default', encPath)
    expect(info.encrypted).toBe(true)
    expect(info.requiresPassphrase).toBe(true)

    await expect(importSessionBundle('tenant-enc', encPath)).rejects.toMatchObject({
      code: 'PASSPHRASE_REQUIRED',
    } satisfies Partial<PortabilityError>)

    await expect(importSessionBundle('tenant-enc', encPath, { passphrase: 'wrong' })).rejects.toMatchObject({
      code: 'DECRYPTION_FAILED',
    } satisfies Partial<PortabilityError>)

    const ok = await importSessionBundle('tenant-enc', encPath, {
      passphrase: 'correct-horse-battery-staple',
      workspaceMode: 'skip',
    })
    expect(ok.sessionId).toBe('sess-alpha')

    // Tampered bundle integrity failure leaves existing session untouched
    const rawZip = unzipSync(fs.readFileSync(path.join(tmpRoot, 'alpha.aether-session')))
    rawZip['engine/history.jsonl'] = strToU8('{"tampered":true}\n')
    const tamperedBuf = Buffer.from(zipSync(rawZip))
    await expect(importSessionBundle('tenant-enc', tamperedBuf, { workspaceMode: 'skip' })).rejects.toMatchObject({
      code: 'INTEGRITY_FAILED',
    } satisfies Partial<PortabilityError>)
  })
})
