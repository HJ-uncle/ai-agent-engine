// Adaptive includes stable's same-turn protections. Unknown overrides stay conservative.
function imagePolicy() {
  const value = process.env.AETHER_IMAGE_CONTEXT_POLICY?.trim().toLowerCase()
  if (!value || value === 'adaptive') return 'adaptive'
  return value === 'legacy' ? 'legacy' : 'stable'
}

export function stableImages(): boolean {
  return imagePolicy() !== 'legacy'
}

export function adaptiveImages(): boolean {
  return imagePolicy() === 'adaptive'
}

export function imageLimits(window: number) {
  const tokens = Number.isFinite(window) && window > 0 ? window : 131072
  return {
    softTokens: Math.min(32768, Math.floor(tokens * 0.2)),
    hardTokens: Math.min(49152, Math.floor(tokens * 0.3)),
    softBytes: 6 * 1024 * 1024,
    hardBytes: 9 * 1024 * 1024,
    softCount: 8,
  }
}
