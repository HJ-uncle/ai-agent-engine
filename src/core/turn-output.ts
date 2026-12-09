export interface RootRunOutputMetrics {
  schemaVersion: 1
  reporter: 'aether-renderer'
  firstOutputMs?: number
  /** Estimated visible-output tokens, not an exact provider usage count. */
  sampleTokens?: number
  sampleDurationMs?: number
  measuredAt: number
}

export interface RootRunOutputMetricsInput {
  firstOutputMs?: number
  sampleTokens?: number
  sampleDurationMs?: number
  measuredAt: number
}

export class OutputMetricsError extends Error {
  constructor(readonly code: 'OUTPUT_METRICS_INVALID' | 'OUTPUT_METRICS_CONFLICT', message: string) {
    super(message)
    this.name = 'OutputMetricsError'
  }
}

function invalid(message: string): never {
  throw new OutputMetricsError('OUTPUT_METRICS_INVALID', message)
}

function finite(value: unknown, minimum: number, exclusive = false): value is number {
  return typeof value === 'number' && Number.isFinite(value) && (exclusive ? value > minimum : value >= minimum)
}

/** Client identity is server-owned; only this narrow measurement payload is accepted. */
export function parseRootRunOutputMetricsInput(raw: unknown): RootRunOutputMetricsInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('Output metrics must be an object')
  const value = raw as Record<string, unknown>
  const allowed = new Set(['firstOutputMs', 'sampleTokens', 'sampleDurationMs', 'measuredAt'])
  if (Object.keys(value).some(key => !allowed.has(key))) return invalid('Output metrics contain unsupported fields')
  if (!finite(value.measuredAt, 0)) return invalid('measuredAt must be finite and non-negative')
  if (value.firstOutputMs !== undefined && !finite(value.firstOutputMs, 0)) return invalid('firstOutputMs must be finite and non-negative')
  if (value.sampleTokens !== undefined && (!Number.isSafeInteger(value.sampleTokens) || !finite(value.sampleTokens, 0, true)))
    return invalid('sampleTokens must be a positive safe integer')
  if (value.sampleDurationMs !== undefined && !finite(value.sampleDurationMs, 0, true)) return invalid('sampleDurationMs must be finite and positive')
  if ((value.sampleTokens === undefined) !== (value.sampleDurationMs === undefined)) return invalid('sampleTokens and sampleDurationMs must be provided together')
  if (value.firstOutputMs === undefined && value.sampleTokens === undefined) return invalid('At least one output measurement is required')
  return {
    ...(value.firstOutputMs !== undefined ? { firstOutputMs: value.firstOutputMs } : {}),
    ...(value.sampleTokens !== undefined && value.sampleDurationMs !== undefined
      ? { sampleTokens: value.sampleTokens, sampleDurationMs: value.sampleDurationMs } : {}),
    measuredAt: value.measuredAt,
  }
}

function sameMeasurement(current: RootRunOutputMetrics, input: RootRunOutputMetricsInput): boolean {
  return (input.firstOutputMs === undefined || input.firstOutputMs === current.firstOutputMs)
    && (input.sampleTokens === undefined || input.sampleTokens === current.sampleTokens)
    && (input.sampleDurationMs === undefined || input.sampleDurationMs === current.sampleDurationMs)
}

/** First output arrives before the terminal sample; neither can retract a completed observation. */
export function mergeRootRunOutputMetrics(current: RootRunOutputMetrics | undefined, input: RootRunOutputMetricsInput): RootRunOutputMetrics {
  if (current?.sampleTokens !== undefined) {
    const lateFirstOutput = input.sampleTokens === undefined && input.firstOutputMs === current.firstOutputMs
    const exactTerminalRetry = input.firstOutputMs === current.firstOutputMs
      && input.sampleTokens === current.sampleTokens && input.sampleDurationMs === current.sampleDurationMs
      && input.measuredAt === current.measuredAt
    if (!lateFirstOutput && !exactTerminalRetry)
      throw new OutputMetricsError('OUTPUT_METRICS_CONFLICT', 'Completed output metrics cannot be overwritten')
    // An incomplete late request, including a different measuredAt, is not a new observation.
    return current
  }
  if (current?.firstOutputMs !== undefined && input.firstOutputMs !== undefined && input.firstOutputMs !== current.firstOutputMs)
    throw new OutputMetricsError('OUTPUT_METRICS_CONFLICT', 'firstOutputMs cannot be overwritten')
  if (current && input.sampleTokens === undefined && sameMeasurement(current, input)) return current
  return {
    schemaVersion: 1,
    reporter: 'aether-renderer',
    ...(current?.firstOutputMs !== undefined || input.firstOutputMs !== undefined
      ? { firstOutputMs: input.firstOutputMs ?? current!.firstOutputMs } : {}),
    ...(input.sampleTokens !== undefined && input.sampleDurationMs !== undefined
      ? { sampleTokens: input.sampleTokens, sampleDurationMs: input.sampleDurationMs } : {}),
    measuredAt: input.measuredAt,
  }
}
