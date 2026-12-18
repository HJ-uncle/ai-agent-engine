import type { FastifyInstance } from 'fastify'
import { getRuntimeIdentity } from '../../../runtime/identity.js'
import { peekAppliedSchema, peekOpenDb } from '../../../storage/sqlite/db.js'
import { isOwnedDesktopInstanceRequest } from '../desktop-ownership.js'
import { fail, success } from '../response.js'

// One consistent read across all tenants. Unknown statuses, including missing JSON fields,
// must never qualify as terminal. Waiting roots include permission and user-input requests.
const jobsExist = "SELECT 1 FROM sqlite_schema WHERE name = 'jobs' COLLATE NOCASE"
const idleSql = (withoutJobs: boolean) => `SELECT NOT (
  EXISTS (SELECT 1 FROM root_runs WHERE COALESCE(json_extract(state,'$.status'),'') NOT IN ('succeeded','failed','cancelled','interrupted')) OR
  EXISTS (SELECT 1 FROM subagent_runs WHERE COALESCE(status,'') NOT IN ('succeeded','failed','cancelled','interrupted','blocked')) OR
  EXISTS (${withoutJobs ? jobsExist : "SELECT 1 FROM jobs WHERE COALESCE(status,'') NOT IN ('done','failed','cancelled')"}) OR
  EXISTS (SELECT 1 FROM cron_runs WHERE COALESCE(status,'') NOT IN ('succeeded','failed','cancelled','interrupted','skipped')) OR
  EXISTS (SELECT 1 FROM command_jobs WHERE COALESCE(status,'') NOT IN ('succeeded','failed','cancelled','timed_out','interrupted')) OR
  EXISTS (SELECT 1 FROM media_jobs WHERE COALESCE(status,'') NOT IN ('succeeded','failed','cancelled','needs_reconcile')) OR
  EXISTS (SELECT 1 FROM media_export_jobs WHERE COALESCE(status,'') NOT IN ('succeeded','failed'))
) AS idle`

export function registerUpdateReadiness(app: FastifyInstance, busy: () => boolean): void {
  app.get('/desktop/update-readiness', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!isOwnedDesktopInstanceRequest(request)) return reply.code(403).send()
    const unknown = { engineProfile: null, engineSchema: null }
    const unavailable = () => reply.code(503).send(fail(503, '无法核实当前数据库状态', { ...unknown, idle: false }))
    try {
      const db = peekOpenDb()
      if (!db) return unavailable()
      const applied = peekAppliedSchema(db)
      // Fresh coordination-only profiles omit the legacy jobs table. Recheck
      // absence inside the same snapshot; existing legacy jobs still count.
      const withoutJobs = applied?.engineProfile === 'coordination-only'
        && (await db.execute(jobsExist)).rows.length === 0
      const idle = !busy() && (await db.execute(idleSql(withoutJobs))).rows[0]?.idle === 1 && peekOpenDb() === db && !busy()
      const schema = applied && peekAppliedSchema(db) === applied ? applied : unknown
      return reply.send(success({ version: 1, instanceId: getRuntimeIdentity().instanceId, idle, ...schema }))
    } catch {
      return unavailable()
    }
  })
}
