import type { EngineConnection } from './engine.js'

export interface WorkspaceBinding {
  workspaceRoot: string
  bindingEpoch: string
  contractVersion?: number
}

interface ApiEnvelope<T> {
  code?: number
  message?: string
  data?: T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function readApi<T>(response: Response): Promise<T> {
  const text = await response.text()
  let parsed: ApiEnvelope<T> | undefined
  try { parsed = JSON.parse(text) as ApiEnvelope<T> } catch { /* handled below */ }
  if (!response.ok || !parsed || parsed.code !== undefined && parsed.code !== 200) {
    const message = parsed?.message || text.slice(0, 500) || `HTTP ${response.status}`
    throw new Error(`引擎工作区请求失败：${message}`)
  }
  if (parsed.data === undefined || parsed.data === null) throw new Error('引擎工作区响应缺少 data')
  return parsed.data
}

function normalizeBinding(value: unknown): WorkspaceBinding {
  if (!isRecord(value) || typeof value.workspaceRoot !== 'string' || typeof value.bindingEpoch !== 'string') {
    throw new Error('引擎返回了无效的工作区绑定')
  }
  return {
    workspaceRoot: value.workspaceRoot,
    bindingEpoch: value.bindingEpoch,
    ...(typeof value.contractVersion === 'number' ? { contractVersion: value.contractVersion } : {}),
  }
}

/** Bind one session to one canonical server-side workspace. */
export async function bindWorkspace(
  connection: Pick<EngineConnection, 'apiUrl' | 'headers'>,
  sessionId: string,
  workspaceRoot: string,
): Promise<WorkspaceBinding> {
  const response = await fetch(`${connection.apiUrl}/workspace/bind`, {
    method: 'POST',
    headers: { ...connection.headers, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, workspaceRoot }),
  })
  return normalizeBinding(await readApi(response))
}

/** Read a session's current binding without changing it. */
export async function readWorkspace(
  connection: Pick<EngineConnection, 'apiUrl' | 'headers'>,
  sessionId: string,
): Promise<WorkspaceBinding> {
  const response = await fetch(`${connection.apiUrl}/workspace/current?sessionId=${encodeURIComponent(sessionId)}`, {
    headers: { ...connection.headers, accept: 'application/json' },
  })
  return normalizeBinding(await readApi(response))
}
