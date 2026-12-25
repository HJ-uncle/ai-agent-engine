import type { Message } from '../agent-context/types.js'

/**
 * Calibration anchor captured from the last completed model request that
 * returned a real upstream `promptTokens` reading.
 *
 * `estimatedAtAnchor` MUST be the uncalibrated `estimateRequestInput(...)`
 * value for that same request, never an already-calibrated estimate, so
 * successive turns compute `delta = currentRawEstimate - estimatedAtAnchor`
 * on a consistent scale without compounding drift.
 */
export interface PromptCalibrationAnchor {
  model: string
  observedPromptTokens: number
  estimatedAtAnchor: number
}

/**
 * Minimum observed/estimated ratio accepted for downward calibration.
 * Real tokenizer overestimation (e.g. CJK 1.5x + 1.2x envelope) typically lands
 * in 0.60–0.95. Readings far below 0.40 usually come from non-standard gateways
 * that report only uncached prompt tokens (or synthetic test mocks) and must
 * not weaken local context-window admission.
 */
export const MIN_CALIBRATION_RATIO = 0.4

/** Minimum uncalibrated anchor estimate before downward calibration is allowed. */
export const MIN_CALIBRATION_ANCHOR_TOKENS = 512

/** Hard floor for calibrated downward results relative to `currentRawEstimate`. */
export const MIN_CALIBRATED_FLOOR_RATIO = 0.5

export function createCalibrationAnchor(
  model: string | undefined,
  observedPromptTokens: number | undefined,
  estimatedAtAnchor: number | undefined,
): PromptCalibrationAnchor | undefined {
  if (!model || !Number.isFinite(observedPromptTokens) || !Number.isFinite(estimatedAtAnchor)) return undefined
  const observed = Math.floor(observedPromptTokens!)
  const estimated = Math.floor(estimatedAtAnchor!)
  if (observed <= 0 || estimated <= 0) return undefined
  return { model, observedPromptTokens: observed, estimatedAtAnchor: estimated }
}

export function isValidCalibrationAnchor(
  anchor: PromptCalibrationAnchor | undefined,
  currentModel: string | undefined,
): anchor is PromptCalibrationAnchor {
  if (!anchor || !currentModel || anchor.model !== currentModel) return false
  if (!Number.isFinite(anchor.observedPromptTokens) || anchor.observedPromptTokens <= 0) return false
  if (!Number.isFinite(anchor.estimatedAtAnchor) || anchor.estimatedAtAnchor <= 0) return false
  return true
}

/**
 * Calibrate an uncalibrated local input estimate (`currentRawEstimate`) using
 * the previous turn's real upstream `promptTokens` reading.
 *
 * - Same model required; switching models (e.g. fallback) falls back to raw.
 * - Upward correction (`observed > estimatedAtAnchor`) is always honored so we
 *   never under-estimate when an upstream tokenizer counts more tokens than our
 *   heuristic.
 * - Downward correction (`observed < estimatedAtAnchor`) requires a trustworthy
 *   sample (`estimatedAtAnchor >= 512` and `observed / estimatedAtAnchor >= 0.4`)
 *   and never drops below `0.5 * currentRawEstimate`.
 * - Positive `delta` (newly appended messages/tools/context) keeps its full
 *   uncalibrated conservative estimate so sudden large tool outputs or base64
 *   payloads are never diluted by historical ratios.
 */
export function calibrateInputTokens(
  currentRawEstimate: number,
  anchor: PromptCalibrationAnchor | undefined,
  currentModel: string | undefined,
): number {
  if (!Number.isFinite(currentRawEstimate) || currentRawEstimate < 0) return 0
  const raw = Math.ceil(currentRawEstimate)
  if (!isValidCalibrationAnchor(anchor, currentModel)) return raw

  const ratio = anchor.observedPromptTokens / anchor.estimatedAtAnchor
  const isUpward = anchor.observedPromptTokens > anchor.estimatedAtAnchor
  if (!isUpward) {
    if (anchor.estimatedAtAnchor < MIN_CALIBRATION_ANCHOR_TOKENS || ratio < MIN_CALIBRATION_RATIO) {
      return raw
    }
  }

  const delta = raw - anchor.estimatedAtAnchor
  if (delta >= 0) {
    const calibrated = Math.ceil(anchor.observedPromptTokens + delta)
    return isUpward
      ? Math.max(raw, calibrated)
      : Math.max(calibrated, Math.ceil(raw * MIN_CALIBRATED_FLOOR_RATIO))
  }

  // History shrank (e.g. write-arg projection, 413 image downscale, finalization):
  // scale proportionally instead of subtracting past a smaller baseline.
  if (isUpward) {
    return Math.ceil(raw * ratio)
  }
  const scaled = Math.ceil(raw * Math.max(MIN_CALIBRATED_FLOOR_RATIO, Math.min(1, ratio)))
  return Math.max(scaled, Math.ceil(raw * MIN_CALIBRATED_FLOOR_RATIO))
}

/**
 * Restore the latest trustworthy calibration anchor from durable conversation
 * history so a new user turn does not bounce back to uncalibrated estimates on
 * its first iteration. Ignores assistant messages persisted before the latest
 * compaction summary because their estimates belonged to pre-compaction history.
 */
export function restoreCalibrationAnchor(
  messages: readonly Message[],
  currentModel: string | undefined,
): PromptCalibrationAnchor | undefined {
  if (!currentModel) return undefined
  let latestCompactionAt = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'system' && msg.metadata?.isCompactSummary) {
      if (typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) && msg.createdAt > latestCompactionAt) {
        latestCompactionAt = msg.createdAt
      }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'system' && msg.metadata?.isCompactSummary) return undefined
    if (msg.role !== 'assistant') continue
    if (latestCompactionAt > 0 && typeof msg.createdAt === 'number' && msg.createdAt < latestCompactionAt) {
      return undefined
    }
    const meta = msg.metadata
    if (!meta || meta.contextUsageEstimated !== false || meta.contextUsageProvisional === true) continue
    const usage = msg.usage
    if (!usage || typeof usage !== 'object') continue
    const observed = typeof usage.currentPromptTokens === 'number' && Number.isFinite(usage.currentPromptTokens)
      ? usage.currentPromptTokens
      : typeof usage.promptTokens === 'number' && Number.isFinite(usage.promptTokens)
        ? usage.promptTokens
        : undefined
    // Prefer explicit uncalibrated raw estimate; fall back to legacy
    // `requestInputTokenEstimate` for sessions persisted before the split.
    const estimated = typeof meta.rawRequestInputTokenEstimate === 'number' && Number.isFinite(meta.rawRequestInputTokenEstimate)
      ? meta.rawRequestInputTokenEstimate
      : typeof meta.requestInputTokenEstimate === 'number' && Number.isFinite(meta.requestInputTokenEstimate)
        ? meta.requestInputTokenEstimate
        : undefined
    const msgModel = typeof msg.modelId === 'string' && msg.modelId ? msg.modelId : undefined
    if (msgModel !== currentModel) return undefined
    const anchor = createCalibrationAnchor(msgModel, observed, estimated)
    if (anchor) return anchor
  }
  return undefined
}
