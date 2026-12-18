import type { Client } from '@libsql/client'
import type { AgentContext } from '../agent-context/index.js'
import { serviceForOwner } from '../collaboration/execution-owner.js'
import type { SteerItem } from './steer-queue.js'

const schema = new WeakMap<Client, Promise<void>>()
function ensure(db: Client) {
  let ready = schema.get(db)
  if (!ready) {
    ready = db.execute(`CREATE TABLE IF NOT EXISTS steer_journal (
      seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, message_key TEXT NOT NULL,
      payload TEXT, UNIQUE(scope, message_key)
    )`).then(() => undefined, error => { schema.delete(db); throw error })
    schema.set(db, ready)
  }
  return ready
}

function messageKey(item: SteerItem) {
  return JSON.stringify([item.source ?? 'user', item.senderParticipantId, item.clientMessageId])
}

export class SteerJournal {
  private constructor(private readonly db: Client, private readonly scope: string) {}

  static async open(ctx: AgentContext, db: Client | undefined = ctx.executionOwner
    ? serviceForOwner(ctx.executionOwner).db : undefined): Promise<SteerJournal | undefined> {
    const current = ctx.runId ?? ctx.rootRunId
    if (!db || !current || !ctx.tenantId || !ctx.sessionId) return undefined
    await ensure(db)
    const identity = (id: string) => JSON.stringify([ctx.tenantId, ctx.sessionId, ctx.runId ? 'child' : 'root', id])
    const scope = identity(current)
    const prior = ctx.runId && ctx.executionContinuation?.kind === 'child' ? ctx.executionContinuation.previousRunId : undefined
    if (prior && prior !== current) {
      // Move both pending bodies and receipts atomically, including across chained continuations.
      await db.execute({ sql: 'UPDATE steer_journal SET scope=? WHERE scope=?', args: [scope, identity(prior)] })
    }
    return new SteerJournal(db, scope)
  }

  async pending(): Promise<SteerItem[]> {
    const { rows } = await this.db.execute({
      sql: 'SELECT payload FROM steer_journal WHERE scope=? AND payload IS NOT NULL ORDER BY seq',
      args: [this.scope],
    })
    return rows.map(row => JSON.parse(String(row.payload)))
  }

  async put(item: SteerItem): Promise<boolean> {
    const result = await this.db.execute({
      sql: `INSERT INTO steer_journal (scope, message_key, payload) VALUES (?, ?, ?)
            ON CONFLICT(scope, message_key) DO NOTHING`,
      args: [this.scope, messageKey(item), JSON.stringify(item)],
    })
    return result.rowsAffected === 1
  }

  async ack(item: SteerItem): Promise<void> {
    await this.db.execute({
      sql: 'UPDATE steer_journal SET payload=NULL WHERE scope=? AND message_key=?',
      args: [this.scope, messageKey(item)],
    })
  }
}
