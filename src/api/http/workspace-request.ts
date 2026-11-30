import type { FastifyRequest } from 'fastify'
import { workspaceManager } from '../../workspace/index.js'
import type { WorkspaceBindingGuard, WorkspaceBindingSnapshot } from '../../workspace/manager.js'

export interface WorkspaceRouteBinding {
  tenantId: string
  sessionId?: string
  projectRoot?: string
  guard?: WorkspaceBindingGuard
  snapshot?: Readonly<WorkspaceBindingSnapshot>
}

interface WorkspaceRouteValues {
  path?: unknown
  projectRoot?: unknown
  sessionId?: unknown
  workspaceRoot?: unknown
  expectedRoot?: unknown
  bindingEpoch?: unknown
}

function invalid(message: string, statusCode = 400): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode })
}

export function requestTenantId(request: FastifyRequest): string {
  return (request as FastifyRequest & { authContext?: { tenantId?: string } }).authContext?.tenantId ?? 'default'
}

function readValues(request: FastifyRequest, values?: Partial<WorkspaceRouteValues>): WorkspaceRouteValues {
  const query = (request.query && typeof request.query === 'object' ? request.query : {}) as Record<string, unknown>
  const body = (request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body) ? request.body : {}) as Record<string, unknown>
  return {
    path: values?.path ?? values?.projectRoot ?? query.path ?? query.projectRoot ?? body.path ?? body.projectRoot,
    sessionId: values?.sessionId ?? query.sessionId ?? body.sessionId,
    workspaceRoot: values?.workspaceRoot ?? query.workspaceRoot ?? body.workspaceRoot,
    expectedRoot: values?.expectedRoot ?? query.expectedRoot ?? body.expectedRoot,
    bindingEpoch: values?.bindingEpoch ?? query.bindingEpoch ?? body.bindingEpoch,
  }
}

function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw invalid(`${label} 必须是有效字符串`)
  return value
}

/**
 * Resolve a project catalogue request through the same session binding used by
 * chat, terminal, files and Git. A legacy explicit `path` remains available for
 * settings/administration, but it is always checked against the Engine's
 * workspace boundary before reaching a storage or registry layer.
 */
export function captureWorkspaceRouteBinding(
  request: FastifyRequest,
  values?: Partial<WorkspaceRouteValues>,
  options: { requireSession?: boolean; allowMissingPath?: boolean } = {},
): WorkspaceRouteBinding {
  const tenantId = requestTenantId(request)
  const input = readValues(request, values)
  const sessionId = asOptionalString(input.sessionId, 'sessionId')
  const suppliedRoot = asOptionalString(input.workspaceRoot ?? input.expectedRoot, 'workspaceRoot')
  const suppliedEpoch = asOptionalString(input.bindingEpoch, 'bindingEpoch')
  if ((suppliedRoot && !suppliedEpoch) || (!suppliedRoot && suppliedEpoch)) {
    throw invalid('workspaceRoot and bindingEpoch must be provided together')
  }

  if (sessionId) {
    const expected = suppliedRoot && suppliedEpoch ? { root: suppliedRoot, epoch: suppliedEpoch } : undefined
    const guard = workspaceManager.bindingReadGuard({ tenantId, sessionId }, expected)
    return { tenantId, sessionId, projectRoot: guard.snapshot.root, guard, snapshot: guard.snapshot }
  }
  if (options.requireSession) throw invalid('sessionId is required')

  const rawPath = asOptionalString(input.path, 'path')
  if (!rawPath) return { tenantId }
  let projectRoot: string
  try {
    projectRoot = workspaceManager.resolveProjectDirectory(tenantId, rawPath, options.allowMissingPath === true)
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : 'Workspace directory is not available', 403)
  }
  return { tenantId, projectRoot }
}

export function assertWorkspaceRouteBinding(binding: WorkspaceRouteBinding): void {
  binding.guard?.assertCurrent()
}