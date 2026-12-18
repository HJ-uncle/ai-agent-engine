import { v4 as uuidv4 } from 'uuid'
import type { InValue, Row, Transaction } from '@libsql/client'
import { z } from 'zod'
import { getDb } from '../sqlite/db.js'
import type { AgentContext } from '../../core/agent-context/types.js'
import { dependencyHookAuthority, ensureDependencyHookSchema, publishHookChanges, readPlanWakeConditions, requestDependencyWait, syncPlanDependencyHooks,
  type DependencyHookAuthority, type WakeWhen } from '../../core/subagent/dependency-hooks.js'

export type TodoStatus = 'pending' | 'in_progress' | 'done' | 'cancelled'
export type TodoPriority = 'low' | 'medium' | 'high'
export type PlanStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

interface PlanFields {
  kind?: 'goal' | 'step'
  parentId?: string
  progressText?: string
  resultText?: string
}
export interface Todo extends PlanFields {
  id: string
  tenantId: string
  sessionId?: string
  title: string
  description?: string
  status: TodoStatus
  priority: TodoPriority
  dueAt?: number
  createdAt: number
  updatedAt: number
}
export interface CreateTodoInput {
  title: string
  description?: string
  status?: TodoStatus
  priority?: TodoPriority
  dueAt?: number
  sessionId?: string
}
export interface UpdateTodoInput {
  title?: string
  description?: string
  status?: TodoStatus
  priority?: TodoPriority
  dueAt?: number
}
interface PlanEntry { step: string; status: PlanStatus; wakeWhen?: WakeWhen | null }
export type PlanStepInput = PlanEntry & { id?: string; parentIndex?: number } & {
  [K in keyof PlanFields]?: PlanFields[K] | null
}
export interface PlanUpdateInput { plan: PlanStepInput[]; explanation?: string; expectedRevision?: number; awaitDependencies?: boolean }
export interface TaskPlan {
  plan: Array<PlanEntry & PlanFields & { id: string }>
  explanation?: string
  revision: number
  updatedAt: number
}

/** Identity validation precedes every mutation; the snapshot belongs only to the rejected request's scope. */
export class TaskPlanIdentityError extends Error {
  readonly code = 'PLAN_ID_NOT_OWNED'
  constructor(message: string, readonly savedPlan: TaskPlan) {
    super(message)
    this.name = 'TaskPlanIdentityError'
  }
}
export class TaskPlanRevisionError extends Error {
  readonly code = 'PLAN_REVISION_CONFLICT'
  constructor(readonly savedPlan: TaskPlan) { super('计划已变化；请基于返回的 revision 和完整计划重试'); this.name = 'TaskPlanRevisionError' }
}

export const PlanUpdateSchema = z.object({
  plan: z.array(z.object({
    id: z.string().trim().min(1).max(128).optional(),
    step: z.string().trim().min(1).max(240),
    status: z.enum(['pending', 'in_progress', 'completed', 'cancelled']),
    kind: z.enum(['goal', 'step']).nullable().optional(),
    parentId: z.string().trim().min(1).max(128).nullable().optional(),
    parentIndex: z.number().int().min(0).max(99).optional(),
    progressText: z.string().trim().min(1).max(240).nullable().optional(),
    resultText: z.string().trim().min(1).max(240).nullable().optional(),
    wakeWhen: z.object({ allSucceeded: z.array(z.string().trim().min(1).max(200)
      .refine(value => !value.startsWith('task:') || /^task:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value), 'task 引用需要有效 taskKey'))
      .min(1).max(32).refine(refs => new Set(refs).size === refs.length, '依赖不能重复') }).strict().nullable().optional(),
  }).strict()).max(100),
  explanation: z.string().trim().max(4000).optional(),
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  awaitDependencies: z.boolean().optional(),
}).strict().superRefine((input, ctx) => {
  const ids = new Set<string>()
  const steps = new Set<string>()
  input.plan.forEach((item, index) => {
    if (item.parentIndex !== undefined && (item.parentId !== undefined || item.parentIndex >= input.plan.length)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['plan', index, 'parentIndex'], message: 'parentIndex 必须引用本次计划条目且不能与 parentId 并用' })
    }
    if (item.id && ids.has(item.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['plan', index, 'id'], message: '计划 id 不能重复' })
    if (steps.has(item.step)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['plan', index, 'step'], message: '计划步骤标题不能重复' })
    if (item.id) ids.add(item.id)
    steps.add(item.step)
  })
})

// Input-only indexes never leave this transaction. Resolve after assigning all
// engine IDs so a goal can also follow its steps in the submitted snapshot.
function resolveHierarchy(items: PlanStepInput[], entries: TaskPlan['plan'], existing: Map<string, TaskPlan['plan'][number]>): void {
  const goals = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    const raw = items[index]!
    const old = existing.get(entry.id)
    const kind = raw.kind === undefined ? old?.kind : raw.kind
    const parentId = raw.parentIndex !== undefined ? entries[raw.parentIndex]!.id
      : raw.parentId === undefined ? old?.parentId : raw.parentId
    const progressText = raw.progressText === undefined ? old?.progressText : raw.progressText
    const resultText = raw.resultText === undefined ? old?.resultText : raw.resultText
    if (kind) entry.kind = kind
    if (parentId) entry.parentId = parentId
    if (progressText) entry.progressText = progressText
    if (resultText) entry.resultText = resultText
    if (kind === 'goal') goals.add(entry.id)
  }
  for (const entry of entries) {
    if (entry.kind === 'step' ? !entry.parentId || !goals.has(entry.parentId) : entry.parentId) {
      throw new Error('计划步骤必须且只能引用本次计划中的一级目标，其他条目不能设置父级')
    }
  }
}

function rowToTodo(row: Row): Todo {
  return {
    ...(row.plan_kind === 'goal' || row.plan_kind === 'step' ? { kind: row.plan_kind } : {}),
    ...(row.parent_id ? { parentId: String(row.parent_id) } : {}),
    ...(row.progress_text ? { progressText: String(row.progress_text) } : {}),
    ...(row.result_text ? { resultText: String(row.result_text) } : {}),
    id: String(row.id), tenantId: String(row.tenant_id),
    sessionId: row.session_id == null ? undefined : String(row.session_id),
    title: String(row.title), description: row.description == null ? undefined : String(row.description),
    status: String(row.status) as TodoStatus, priority: String(row.priority) as TodoPriority,
    dueAt: row.due_at == null ? undefined : Number(row.due_at),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  }
}
function planStatus(status: TodoStatus): PlanStatus { return status === 'done' ? 'completed' : status }
function todoStatus(status: PlanStatus): TodoStatus { return status === 'completed' ? 'done' : status }
function requireScope(tenantId: string, sessionId: string): void {
  if (!tenantId.trim() || !sessionId.trim()) throw new Error('计划必须绑定有效的租户和会话')
}
async function scopedRows(db: Pick<Transaction, 'execute'>, tenantId: string, sessionId: string): Promise<Todo[]> {
  let result: { rows: Row[] }
  const ordered = (fields: string) => db.execute({
    sql: `SELECT t.*${fields} FROM todos t LEFT JOIN task_plan_items p
      ON p.todo_id=t.id AND p.tenant_id=t.tenant_id AND p.session_id=t.session_id
      WHERE t.tenant_id=? AND t.session_id=?
      ORDER BY CASE WHEN p.position IS NULL THEN 1 ELSE 0 END, p.position, t.created_at DESC, t.id`,
    args: [tenantId, sessionId],
  })
  try {
    result = await ordered(', p.plan_kind, p.parent_id, p.progress_text, p.result_text')
  } catch (error) {
    if (/no such column: p\.(plan_kind|parent_id|progress_text|result_text)/i.test(String(error))) {
      return (await ordered('')).rows.map(rowToTodo)
    }
    // A legacy database can be opened by a lightweight route before the full
    // migration runner has completed. The ordinary todo table is still a
    // valid fallback; plan ordering becomes available after migration.
    if (!/no such table:\s*task_plan_items/i.test(String(error instanceof Error ? error.message : error))) throw error
    result = await db.execute({
      sql: 'SELECT * FROM todos WHERE tenant_id=? AND session_id=? ORDER BY created_at DESC, id',
      args: [tenantId, sessionId],
    })
  }
  return result.rows.map(rowToTodo)
}
async function readPlan(db: Pick<Transaction, 'execute'>, tenantId: string, sessionId: string): Promise<TaskPlan> {
  const todos = await scopedRows(db, tenantId, sessionId)
  const conditions = await readPlanWakeConditions(db, tenantId, sessionId)
  let metadata: Row | undefined
  try {
    const result = await db.execute({ sql: 'SELECT * FROM task_plans WHERE tenant_id=? AND session_id=?', args: [tenantId, sessionId] })
    metadata = result.rows[0]
  } catch (error) {
    if (!/no such table:\s*task_plans/i.test(String(error instanceof Error ? error.message : error))) throw error
  }
  return {
    plan: todos.map(({ id, title, status, kind, parentId, progressText, resultText }) => ({
      id, step: title, status: planStatus(status), ...(conditions.has(id) ? { wakeWhen: conditions.get(id)! } : {}),
      ...(kind ? { kind } : {}), ...(parentId ? { parentId } : {}),
      ...(progressText ? { progressText } : {}), ...(resultText ? { resultText } : {}),
    })),
    explanation: metadata?.explanation == null ? undefined : String(metadata.explanation),
    revision: Number(metadata?.revision ?? 0), updatedAt: Number(metadata?.updated_at ?? 0),
  }
}

export class TodoStore {
  private get db() { return getDb() }

  async create(tenantId: string, input: CreateTodoInput): Promise<Todo> {
    const id = uuidv4()
    const now = Date.now()
    await this.db.execute({
      sql: `INSERT INTO todos (id, tenant_id, session_id, title, description, status, priority, due_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, tenantId, input.sessionId ?? null, input.title, input.description ?? null,
             input.status ?? 'pending', input.priority ?? 'medium', input.dueAt ?? null, now, now],
    })
    return (await this.getById(id, tenantId, input.sessionId))!
  }

  async getById(id: string, tenantId: string, sessionId?: string): Promise<Todo | null> {
    const args: InValue[] = [id, tenantId]
    const scope = sessionId === undefined ? '' : ' AND session_id=?'
    if (sessionId !== undefined) args.push(sessionId)
    const res = await this.db.execute({ sql: `SELECT * FROM todos WHERE id=? AND tenant_id=?${scope}`, args })
    return res.rows[0] ? rowToTodo(res.rows[0]) : null
  }

  async list(tenantId: string, sessionId?: string): Promise<Todo[]> {
    if (sessionId !== undefined) return scopedRows(this.db, tenantId, sessionId)
    const res = await this.db.execute({ sql: 'SELECT * FROM todos WHERE tenant_id=? ORDER BY created_at DESC, id', args: [tenantId] })
    return res.rows.map(rowToTodo)
  }

  /** Prefixes remain compatible, but never select an arbitrary sibling or another conversation. */
  async resolveSessionId(id: string, tenantId: string, sessionId: string): Promise<Todo | null> {
    requireScope(tenantId, sessionId)
    const exact = await this.getById(id, tenantId, sessionId)
    if (exact) return exact
    const matches = (await this.list(tenantId, sessionId)).filter(todo => todo.id.startsWith(id))
    if (matches.length > 1) throw new Error(`待办 id 前缀「${id}」匹配多项，请提供完整 id`)
    return matches[0] ?? null
  }

  async update(id: string, tenantId: string, input: UpdateTodoInput, sessionId?: string): Promise<Todo | null> {
    const todo = await this.getById(id, tenantId, sessionId)
    if (!todo) return null
    const args: InValue[] = [
      input.title ?? todo.title, input.description !== undefined ? input.description : todo.description ?? null,
      input.status ?? todo.status, input.priority ?? todo.priority,
      input.dueAt !== undefined ? input.dueAt : todo.dueAt ?? null, Date.now(), id, tenantId,
    ]
    if (sessionId !== undefined) args.push(sessionId)
    await this.db.execute({
      sql: `UPDATE todos SET title=?, description=?, status=?, priority=?, due_at=?, updated_at=? WHERE id=? AND tenant_id=?${sessionId === undefined ? '' : ' AND session_id=?'}`,
      args,
    })
    return this.getById(id, tenantId, sessionId)
  }

  async delete(id: string, tenantId: string, sessionId?: string): Promise<boolean> {
    const args: InValue[] = [id, tenantId]
    if (sessionId !== undefined) args.push(sessionId)
    const sql = `DELETE FROM todos WHERE id=? AND tenant_id=?${sessionId === undefined ? '' : ' AND session_id=?'}`
    // Legacy todo_delete must not leave steps orphaned. Full plan replacements
    // remove the old associations first, in the same write transaction.
    let res
    try {
      res = await this.db.execute({ sql: `${sql} AND NOT EXISTS (
        SELECT 1 FROM task_plan_items p WHERE p.parent_id=todos.id
          AND p.tenant_id=todos.tenant_id AND p.session_id=todos.session_id)`, args })
    } catch (error) {
      if (!/no such (?:table: task_plan_items|column: p\.parent_id)/i.test(String(error))) throw error
      res = await this.db.execute({ sql, args })
    }
    return (res.rowsAffected ?? 0) > 0
  }

  async getPlan(tenantId: string, sessionId: string): Promise<TaskPlan> {
    requireScope(tenantId, sessionId)
    const tx = await this.db.transaction('read')
    try {
      const plan = await readPlan(tx, tenantId, sessionId)
      await tx.commit()
      return plan
    } catch (error) { await tx.rollback(); throw error }
  }

  async updatePlan(tenantId: string, sessionId: string, rawInput: unknown, ctx?: AgentContext): Promise<TaskPlan> {
    requireScope(tenantId, sessionId)
    // Parse the whole snapshot before opening a write transaction. Never accept tenant/session from model arguments.
    const input = PlanUpdateSchema.parse(rawInput)
    const db = this.db
    await ensureDependencyHookSchema(db)
    const declaresHooks = input.plan.some(item => item.wakeWhen !== undefined)
    let authority: DependencyHookAuthority | undefined
    if (declaresHooks || input.awaitDependencies) {
      if (!ctx || ctx.tenantId !== tenantId || ctx.sessionId !== sessionId) throw new Error('DEPENDENCY_HOOK_CANONICAL_OWNER_REQUIRED')
      authority = await dependencyHookAuthority(ctx, db)
    }
    const tx = await db.transaction('write')
    try {
      const previous = await readPlan(tx, tenantId, sessionId)
      if (input.expectedRevision !== undefined && input.expectedRevision !== previous.revision) throw new TaskPlanRevisionError(previous)
      if (!authority && previous.plan.some(item => item.wakeWhen)) {
        if (!ctx || ctx.tenantId !== tenantId || ctx.sessionId !== sessionId) throw new Error('DEPENDENCY_HOOK_CANONICAL_OWNER_REQUIRED')
        authority = await dependencyHookAuthority(ctx, db, tx)
      }
      const existing = new Map(previous.plan.map(item => [item.id, item]))
      const retained = new Set<string>()
      const explicit = new Set<string>()
      const plan: TaskPlan['plan'] = input.plan.map(item => {
        let id = item.id
        if (id && !existing.has(id)) throw new TaskPlanIdentityError(`计划步骤「${id}」不属于当前会话或不存在`, previous)
        if (!id) {
          const matches = previous.plan.filter(candidate => candidate.step === item.step && !retained.has(candidate.id))
          if (matches.length > 1) throw new Error(`计划步骤「${item.step}」匹配多项，请提供完整 id`)
          id = matches[0]?.id ?? uuidv4()
        }
        if (retained.has(id)) throw new Error('同一计划 id 不能重复引用')
        retained.add(id)
        if (item.wakeWhen !== undefined) explicit.add(id)
        const wakeWhen = item.status === 'cancelled' ? undefined : item.wakeWhen === undefined ? existing.get(id)?.wakeWhen : item.wakeWhen
        return { id, step: item.step, status: item.status, ...(wakeWhen ? { wakeWhen } : {}) }
      })
      resolveHierarchy(input.plan, plan, existing)
      const explanation = input.explanation ?? previous.explanation
      if (JSON.stringify(plan) === JSON.stringify(previous.plan) && explanation === previous.explanation) {
        if (authority) {
          const hooks = await syncPlanDependencyHooks(tx, authority, plan, explicit)
          if (input.awaitDependencies && !hooks.activeHookCount) throw new Error('DEPENDENCY_WAIT_REQUIRES_ACTIVE_HOOK')
        }
        await tx.commit()
        if (authority) publishHookChanges(authority)
        if (input.awaitDependencies) requestDependencyWait(ctx!)
        return previous
      }
      const now = Date.now()
      // A full plan snapshot replaces only its own session. Read/identity validation and all writes share one lock.
      await tx.execute({ sql: 'DELETE FROM task_plan_items WHERE tenant_id=? AND session_id=?', args: [tenantId, sessionId] })
      for (const item of previous.plan) if (!retained.has(item.id)) {
        await tx.execute({ sql: 'DELETE FROM todos WHERE id=? AND tenant_id=? AND session_id=?', args: [item.id, tenantId, sessionId] })
      }
      for (const [position, item] of plan.entries()) {
        if (existing.has(item.id)) {
          const before = existing.get(item.id)!
          if (before.step !== item.step || before.status !== item.status) await tx.execute({
            sql: 'UPDATE todos SET title=?, status=?, updated_at=? WHERE id=? AND tenant_id=? AND session_id=?',
            args: [item.step, todoStatus(item.status), now, item.id, tenantId, sessionId],
          })
        } else await tx.execute({
          sql: `INSERT INTO todos (id, tenant_id, session_id, title, status, priority, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'medium', ?, ?)`,
          args: [item.id, tenantId, sessionId, item.step, todoStatus(item.status), now, now],
        })
        const key = [tenantId, sessionId, item.id, position]
        // Lightweight callers can still write flat plans on a pre-046 database.
        if (item.kind || item.progressText || item.resultText) await tx.execute({
          sql: 'INSERT INTO task_plan_items (tenant_id, session_id, todo_id, position, plan_kind, parent_id, progress_text, result_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          args: [...key, item.kind ?? null, item.parentId ?? null, item.progressText ?? null, item.resultText ?? null],
        })
        else await tx.execute({ sql: 'INSERT INTO task_plan_items (tenant_id, session_id, todo_id, position) VALUES (?, ?, ?, ?)', args: key })
      }
      const revision = previous.revision + 1
      await tx.execute({
        sql: `INSERT INTO task_plans (tenant_id, session_id, explanation, revision, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (tenant_id, session_id) DO UPDATE SET explanation=excluded.explanation, revision=excluded.revision, updated_at=excluded.updated_at`,
        args: [tenantId, sessionId, explanation ?? null, revision, now],
      })
      if (authority) {
        const hooks = await syncPlanDependencyHooks(tx, authority, plan, explicit)
        if (input.awaitDependencies && !hooks.activeHookCount) throw new Error('DEPENDENCY_WAIT_REQUIRES_ACTIVE_HOOK')
      }
      await tx.commit()
      if (authority) publishHookChanges(authority)
      if (input.awaitDependencies) requestDependencyWait(ctx!)
      return { plan, explanation, revision, updatedAt: now }
    } catch (error) { await tx.rollback(); throw error }
  }
}
