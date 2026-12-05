import {
  MEDIA_NODE_PORTS,
  MediaGraphError,
  type MediaGraphEdge,
  type MediaGraphNode,
  type MediaNodeKind,
  type MediaPortDef,
  type MediaTimelineState,
} from './types.js'

const VALID_NODE_KINDS = new Set<MediaNodeKind>(['storyboard', 'image', 'video', 'narration', 'transcription', 'film'])

function findPort(kind: MediaNodeKind, direction: 'in' | 'out', portName: string): MediaPortDef | undefined {
  return MEDIA_NODE_PORTS[kind].find(p => p.direction === direction && p.name === portName)
}

export interface ValidatedGraphStructure {
  nodeMap: Map<string, MediaGraphNode>
  incomingByNode: Map<string, MediaGraphEdge[]>
  outgoingByNode: Map<string, MediaGraphEdge[]>
  topoOrder: string[]
}

/**
 * Validate nodes, ports, edge types, single-input cardinality, and DAG acyclicity.
 */
export function validateMediaGraph(nodes: MediaGraphNode[], edges: MediaGraphEdge[]): ValidatedGraphStructure {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) {
    throw new MediaGraphError('INVALID_GRAPH', '执行图的 nodes 和 edges 必须是数组。', 400)
  }
  if (nodes.length > 200) {
    throw new MediaGraphError('GRAPH_TOO_LARGE', '单个会话的执行图最多包含 200 个节点。', 400)
  }
  if (edges.length > 400) {
    throw new MediaGraphError('GRAPH_TOO_LARGE', '单个会话的执行图最多包含 400 条执行边。', 400)
  }

  const nodeMap = new Map<string, MediaGraphNode>()
  const incomingByNode = new Map<string, MediaGraphEdge[]>()
  const outgoingByNode = new Map<string, MediaGraphEdge[]>()

  for (const node of nodes) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) {
      throw new MediaGraphError('INVALID_NODE', '执行图节点缺少有效的 id。', 400)
    }
    if (!VALID_NODE_KINDS.has(node.kind)) {
      throw new MediaGraphError('INVALID_NODE_KIND', `不支持的节点类型：${String(node.kind)}`, 400)
    }
    if (nodeMap.has(node.id)) {
      throw new MediaGraphError('DUPLICATE_NODE_ID', `存在重复的节点 ID：${node.id}`, 400)
    }
    nodeMap.set(node.id, node)
    incomingByNode.set(node.id, [])
    outgoingByNode.set(node.id, [])
  }

  const edgeIds = new Set<string>()
  const singlePortOccupied = new Set<string>()

  for (const edge of edges) {
    if (!edge || typeof edge.id !== 'string' || !edge.id.trim()) {
      throw new MediaGraphError('INVALID_EDGE', '执行边缺少有效的 id。', 400)
    }
    if (edgeIds.has(edge.id)) {
      throw new MediaGraphError('DUPLICATE_EDGE_ID', `存在重复的执行边 ID：${edge.id}`, 400)
    }
    edgeIds.add(edge.id)

    const fromNode = nodeMap.get(edge.fromNodeId)
    const toNode = nodeMap.get(edge.toNodeId)
    if (!fromNode || !toNode) {
      throw new MediaGraphError('EDGE_NODE_NOT_FOUND', `执行边 ${edge.id} 引用了不存在的节点。`, 400)
    }
    if (edge.fromNodeId === edge.toNodeId) {
      throw new MediaGraphError('GRAPH_CYCLE', `节点 ${edge.fromNodeId} 不能连接到自身。`, 400)
    }

    const fromPort = findPort(fromNode.kind, 'out', edge.fromPort)
    const toPort = findPort(toNode.kind, 'in', edge.toPort)
    if (!fromPort) {
      throw new MediaGraphError('UNKNOWN_PORT', `节点 ${fromNode.label}（${fromNode.kind}）没有输出端口 ${edge.fromPort}。`, 400)
    }
    if (!toPort) {
      throw new MediaGraphError('UNKNOWN_PORT', `节点 ${toNode.label}（${toNode.kind}）没有输入端口 ${edge.toPort}。`, 400)
    }
    if (fromPort.dataType !== toPort.dataType) {
      throw new MediaGraphError(
        'PORT_TYPE_MISMATCH',
        `端口类型不匹配：${fromNode.label}.${fromPort.name}（${fromPort.dataType}）不能连接到 ${toNode.label}.${toPort.name}（${toPort.dataType}）。`,
        400,
      )
    }
    if (!toPort.multiple) {
      const key = `${toNode.id}:${toPort.name}`
      if (singlePortOccupied.has(key)) {
        throw new MediaGraphError(
          'PORT_ALREADY_CONNECTED',
          `节点 ${toNode.label} 的输入端口 ${toPort.name} 只接受单条连线。`,
          400,
        )
      }
      singlePortOccupied.add(key)
    }

    incomingByNode.get(toNode.id)!.push(edge)
    outgoingByNode.get(fromNode.id)!.push(edge)
  }

  // Kahn's topological sort to detect cycles deterministically
  const inDegree = new Map<string, number>()
  for (const id of nodeMap.keys()) {
    inDegree.set(id, incomingByNode.get(id)!.length)
  }
  const queue: string[] = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }

  const topoOrder: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    topoOrder.push(id)
    for (const edge of outgoingByNode.get(id)!) {
      const nextDeg = (inDegree.get(edge.toNodeId) ?? 1) - 1
      inDegree.set(edge.toNodeId, nextDeg)
      if (nextDeg === 0) queue.push(edge.toNodeId)
    }
  }

  if (topoOrder.length !== nodeMap.size) {
    throw new MediaGraphError('GRAPH_CYCLE', '执行图包含循环依赖，无法执行。', 400)
  }

  return { nodeMap, incomingByNode, outgoingByNode, topoOrder }
}

/**
 * Return the minimal ancestor subgraph leading to `targetNodeId`, ordered topologically.
 */
export function ancestorExecutionOrder(structure: ValidatedGraphStructure, targetNodeId: string): string[] {
  if (!structure.nodeMap.has(targetNodeId)) {
    throw new MediaGraphError('NODE_NOT_FOUND', `目标节点不存在：${targetNodeId}`, 404)
  }
  const needed = new Set<string>()
  const stack = [targetNodeId]
  while (stack.length) {
    const current = stack.pop()!
    if (needed.has(current)) continue
    needed.add(current)
    for (const edge of structure.incomingByNode.get(current) ?? []) {
      if (!needed.has(edge.fromNodeId)) stack.push(edge.fromNodeId)
    }
  }
  return structure.topoOrder.filter(id => needed.has(id))
}

/**
 * Group the minimal ancestor subgraph into dependency levels so independent nodes
 * (e.g. parallel video shots & narration) can execute concurrently.
 */
export function ancestorExecutionLevels(structure: ValidatedGraphStructure, targetNodeId: string): string[][] {
  const order = ancestorExecutionOrder(structure, targetNodeId)
  const needed = new Set(order)
  const depth = new Map<string, number>()
  const levels: string[][] = []
  for (const id of order) {
    let maxParentDepth = -1
    for (const edge of structure.incomingByNode.get(id) ?? []) {
      if (needed.has(edge.fromNodeId)) {
        maxParentDepth = Math.max(maxParentDepth, depth.get(edge.fromNodeId) ?? 0)
      }
    }
    const d = maxParentDepth + 1
    depth.set(id, d)
    while (levels.length <= d) levels.push([])
    levels[d].push(id)
  }
  return levels
}

/**
 * Return all strict downstream node IDs reachable from any changed source node IDs.
 */
export function downstreamNodes(structure: ValidatedGraphStructure, changedNodeIds: Iterable<string>): Set<string> {
  const result = new Set<string>()
  const stack = [...changedNodeIds]
  while (stack.length) {
    const current = stack.pop()!
    for (const edge of structure.outgoingByNode.get(current) ?? []) {
      if (!result.has(edge.toNodeId)) {
        result.add(edge.toNodeId)
        stack.push(edge.toNodeId)
      }
    }
  }
  return result
}

export function defaultTimelineState(): MediaTimelineState {
  return {
    width: 1280,
    height: 720,
    fps: 30,
    includeClipAudio: false,
    clips: [],
    audioTracks: [],
  }
}

export function normalizeTimelineState(raw: Partial<MediaTimelineState> | undefined): MediaTimelineState {
  const base = defaultTimelineState()
  if (!raw || typeof raw !== 'object') return base
  return {
    width: typeof raw.width === 'number' && Number.isInteger(raw.width) ? raw.width : base.width,
    height: typeof raw.height === 'number' && Number.isInteger(raw.height) ? raw.height : base.height,
    fps: typeof raw.fps === 'number' && Number.isInteger(raw.fps) ? raw.fps : base.fps,
    includeClipAudio: raw.includeClipAudio === true,
    ...(typeof raw.outputName === 'string' && raw.outputName.trim() ? { outputName: raw.outputName.trim() } : {}),
    clips: Array.isArray(raw.clips) ? raw.clips : [],
    audioTracks: Array.isArray(raw.audioTracks) ? raw.audioTracks : [],
  }
}
