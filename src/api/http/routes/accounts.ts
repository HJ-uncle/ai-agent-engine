import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AuthContext } from '../../../auth/types.js'
import { success, fail } from '../response.js'
import { hasOwnedInstanceToken } from '../../../auth/instance-token.js'
import { accountFamilyRoutes } from './account-family.js'
import { childPasswordRoutes, isPublicChildPasswordPath } from './child-password.js'
import {
  AccountAuthError, checkAccountRateLimit, registerAccount, bootstrapAccount, activateExistingPrimary, loginAccount, refreshAccountSession,
  getAccountUser, requireAccountAuth, updateAccountProfile, listAccountSessions,
  revokeAccountSession, rotateAccountRecovery, unlinkAccountIdentity, reauthenticateAccount,
} from '../../../auth/accounts.js'

export function isPublicAccountRoute(method: string, pathname: string): boolean {
  return method === 'POST' && (isPublicChildPasswordPath(pathname) || ['/auth/account/register', '/auth/account/bootstrap', '/auth/account/login', '/auth/account/refresh'].includes(pathname))
}
function context(request: FastifyRequest): AuthContext {
  const auth = (request as FastifyRequest & { authContext?: AuthContext }).authContext
  requireAccountAuth(auth); return auth
}
function body(request: FastifyRequest): Record<string, unknown> {
  if (!request.body) return {}
  if (typeof request.body !== 'object' || Array.isArray(request.body)) throw new AccountAuthError(400, '请求格式不正确')
  return request.body as Record<string, unknown>
}
function enrollmentInput(request: FastifyRequest): string | undefined {
  const input = body(request)
  if (Object.keys(input).some(key => key !== 'activationCode') || (input.activationCode !== undefined && typeof input.activationCode !== 'string')) {
    throw new AccountAuthError(400, '开通时只接受管理员签发的主账号开通码。')
  }
  return input.activationCode as string | undefined
}
function bootstrapInput(request: FastifyRequest): { name?: unknown; email?: unknown } {
  const input = body(request)
  if (Object.keys(input).some(key => key !== 'name' && key !== 'email')
    || (input.name !== undefined && typeof input.name !== 'string')
    || (input.email !== undefined && typeof input.email !== 'string')) {
    throw new AccountAuthError(400, '首次入住只接受可选的姓名和邮箱。')
  }
  return { name: input.name, email: input.email }
}
function requiredString(request: FastifyRequest, key: string): string {
  const value = body(request)[key]
  if (typeof value !== 'string' || !value) throw new AccountAuthError(400, `缺少 ${key}`)
  return value
}
async function run(reply: FastifyReply, operation: () => Promise<unknown>): Promise<unknown> {
  reply.header('Cache-Control', 'no-store')
  try { return reply.send(success(await operation())) }
  catch (error) {
    if (error instanceof AccountAuthError) return reply.code(error.statusCode).send(fail(error.statusCode * 100, error.message))
    throw error
  }
}
export async function accountRoutes(app: FastifyInstance): Promise<void> {
  await accountFamilyRoutes(app)
  await childPasswordRoutes(app)
  // Smaller than workspace uploads: credentials and profiles never need megabytes of input.
  const options = { bodyLimit: 32 * 1024 }
  app.post('/auth/account/register', { ...options, logLevel: 'silent' }, (request, reply) => run(reply, async () => {
    await checkAccountRateLimit(request.ip, 'register')
    if (request.headers.authorization?.startsWith('Bearer aether_session_')) throw new AccountAuthError(403, '请先退出当前账号，再开通独立的主账号。')
    return registerAccount(enrollmentInput(request))
  }))
  app.post('/auth/account/bootstrap', { ...options, logLevel: 'silent' }, (request, reply) => run(reply, async () => {
    await checkAccountRateLimit(request.ip, 'bootstrap')
    if (!hasOwnedInstanceToken(request.headers)) throw new AccountAuthError(403, '首次入住需要部署方提供的实例令牌，请先在服务端配置并在引擎管理中填写。')
    if (request.headers.authorization?.startsWith('Bearer aether_session_')) throw new AccountAuthError(403, '请先退出当前账号，再初始化此服务。')
    return bootstrapAccount(bootstrapInput(request))
  }))
  app.post('/auth/account/activation', { ...options, logLevel: 'silent' }, (request, reply) => run(reply, async () => {
    const auth=context(request); await checkAccountRateLimit(auth.userId!, 'primary-activation')
    return activateExistingPrimary(auth,enrollmentInput(request))
  }))
  app.post('/auth/account/login', options, (request, reply) => run(reply, async () => {
    await checkAccountRateLimit(request.ip, 'login'); return loginAccount(requiredString(request, 'recoveryKey'))
  }))
  app.post('/auth/account/refresh', options, (request, reply) => run(reply, async () => {
    await checkAccountRateLimit(request.ip, 'refresh')
    const requestId = body(request).requestId
    if (requestId !== undefined && typeof requestId !== 'string') throw new AccountAuthError(400, '刷新请求标识格式不正确')
    return refreshAccountSession(requiredString(request, 'refreshToken'), requestId)
  }))
  app.get('/auth/account/me', (request, reply) => run(reply, () => {
    const auth = context(request); return getAccountUser(auth.userId!, auth.sessionId)
  }))
  app.post('/auth/account/reauth', options, (request, reply) => run(reply, async () => {
    const auth = context(request)
    await checkAccountRateLimit(request.ip, 'reauth')
    return reauthenticateAccount(auth, requiredString(request, 'recoveryKey'))
  }))
  app.patch('/auth/account/profile', options, (request, reply) => run(reply, () => updateAccountProfile(context(request), body(request))))
  app.get('/auth/account/sessions', (request, reply) => run(reply, () => listAccountSessions(context(request))))
  app.post('/auth/account/logout', options, (request, reply) => run(reply, async () => {
    const auth = context(request); await revokeAccountSession(auth, auth.sessionId, body(request).all === true); return { loggedOut: true }
  }))
  app.delete<{ Params: { id: string } }>('/auth/account/sessions/:id', (request, reply) => run(reply, async () => {
    await revokeAccountSession(context(request), request.params.id); return { revoked: true }
  }))
  app.post('/auth/account/recovery', options, (request, reply) => run(reply, () => rotateAccountRecovery(context(request))))
  app.delete<{ Params: { providerId: string } }>('/auth/account/identities/:providerId', (request, reply) => run(reply, () => unlinkAccountIdentity(context(request), request.params.providerId)))
}
