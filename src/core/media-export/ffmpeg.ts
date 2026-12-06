/**
 * FFmpeg / FFprobe resolution, codec capability probing, and media inspection.
 * Supports explicit overrides/env vars, desktop-managed installation directory
 * (~/.aether/tools/ffmpeg), user-selected directory config, PATH, and common
 * local installation paths. Never spawns a shell and never downloads binaries
 * automatically from the engine process.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SupportedH264Encoder = 'libx264' | 'h264_mf'
export type FfmpegResolutionSource = 'override' | 'env' | 'configured' | 'managed' | 'path' | 'discovered'

export interface FfmpegCapabilityReport {
  available: boolean
  ffmpegPath: string | null
  ffprobePath: string | null
  ffmpegVersion?: string
  source?: FfmpegResolutionSource
  videoEncoder: SupportedH264Encoder | null
  hasLibx264: boolean
  hasH264: boolean
  hasAac: boolean
  hasMp4Muxer: boolean
  missingReasons: string[]
}

export interface ProbedMediaMetadata {
  durationMs: number
  width?: number
  height?: number
  fps?: number
  hasVideo: boolean
  hasAudio: boolean
  videoCodec?: string
  audioCodec?: string
  pixelFormat?: string
  sampleRate?: number
}

interface BinaryCandidate {
  bin: string
  source: FfmpegResolutionSource
}

function exeName(base: 'ffmpeg' | 'ffprobe'): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}

export function managedFfmpegRoot(): string {
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() || path.join(os.homedir(), '.aether')
  return path.join(globalDir, 'tools', 'ffmpeg')
}

function readConfiguredPaths(): { ffmpegPath?: string; ffprobePath?: string } {
  const cfgPath = path.join(managedFfmpegRoot(), 'config.json')
  try {
    if (!fs.existsSync(cfgPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    const ffmpegPath = typeof parsed.ffmpegPath === 'string' && parsed.ffmpegPath.trim() ? path.resolve(parsed.ffmpegPath.trim()) : undefined
    const ffprobePath = typeof parsed.ffprobePath === 'string' && parsed.ffprobePath.trim() ? path.resolve(parsed.ffprobePath.trim()) : undefined
    return { ffmpegPath, ffprobePath }
  } catch {
    return {}
  }
}

function discoverHostBinaries(kind: 'ffmpeg' | 'ffprobe'): string[] {
  const file = exeName(kind)
  const found: string[] = []
  const pushIfExists = (candidate: string): void => {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        found.push(path.resolve(candidate))
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local')
    const programFiles = process.env.ProgramFiles?.trim() || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)'
    const programData = process.env.ProgramData?.trim() || 'C:\\ProgramData'
    const userProfile = process.env.USERPROFILE?.trim() || os.homedir()

    // Common direct locations
    for (const dir of [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(userProfile, 'scoop', 'shims'),
      path.join(programData, 'chocolatey', 'bin'),
      path.join(programFiles, 'ffmpeg', 'bin'),
      path.join(programFiles, 'FFmpeg', 'bin'),
      path.join(programFilesX86, 'ffmpeg', 'bin'),
      'C:\\ffmpeg\\bin',
    ]) {
      pushIfExists(path.join(dir, file))
    }

    // WinGet Gyan.FFmpeg / BtbN.FFmpeg packages (nested bin directory)
    const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages')
    try {
      if (fs.existsSync(wingetPkgs)) {
        for (const pkg of fs.readdirSync(wingetPkgs)) {
          if (!/ffmpeg/i.test(pkg)) continue
          const pkgRoot = path.join(wingetPkgs, pkg)
          pushIfExists(path.join(pkgRoot, 'bin', file))
          try {
            for (const sub of fs.readdirSync(pkgRoot)) {
              pushIfExists(path.join(pkgRoot, sub, 'bin', file))
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }

    // Known local media runtime caches
    const mhCache = path.join(localAppData, 'mh', 'cache-v2', 'runtime')
    try {
      if (fs.existsSync(mhCache)) {
        for (const entry of fs.readdirSync(mhCache)) {
          pushIfExists(path.join(mhCache, entry, 'media', file))
        }
      }
    } catch {
      // ignore
    }
  } else {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', path.join(os.homedir(), '.local', 'bin')]) {
      pushIfExists(path.join(dir, file))
    }
  }

  return found
}

function collectCandidates(kind: 'ffmpeg' | 'ffprobe', override?: string): BinaryCandidate[] {
  const explicitOverride = override?.trim()
  if (explicitOverride) {
    return [{ bin: path.resolve(explicitOverride), source: 'override' }]
  }
  const envKey = kind === 'ffmpeg' ? 'AETHER_FFMPEG_PATH' : 'AETHER_FFPROBE_PATH'
  const explicitEnv = process.env[envKey]?.trim()
  if (explicitEnv) {
    return [{ bin: path.resolve(explicitEnv), source: 'env' }]
  }

  const candidates: BinaryCandidate[] = []
  const seen = new Set<string>()
  const add = (bin: string, source: FfmpegResolutionSource): void => {
    const key = process.platform === 'win32' ? bin.toLowerCase() : bin
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ bin, source })
  }

  const configured = readConfiguredPaths()
  const configuredBin = kind === 'ffmpeg' ? configured.ffmpegPath : configured.ffprobePath
  if (configuredBin && fs.existsSync(configuredBin)) {
    add(configuredBin, 'configured')
  }

  const file = exeName(kind)
  const root = managedFfmpegRoot()
  for (const managedBin of [path.join(root, 'bin', file), path.join(root, file)]) {
    if (fs.existsSync(managedBin)) {
      add(managedBin, 'managed')
    }
  }

  if (process.env.AETHER_FFMPEG_DISABLE_HOST_DISCOVERY !== '1') {
    // System PATH
    add(kind, 'path')

    // Host common locations
    for (const discovered of discoverHostBinaries(kind)) {
      add(discovered, 'discovered')
    }
  }

  return candidates
}

function isAbsoluteMissing(bin: string): boolean {
  return path.isAbsolute(bin) && !fs.existsSync(bin)
}

async function runBinary(bin: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

interface ProbedFfmpegCandidate {
  bin: string
  source: FfmpegResolutionSource
  version: string
  videoEncoder: SupportedH264Encoder | null
  hasLibx264: boolean
  hasH264: boolean
  hasAac: boolean
  hasMp4Muxer: boolean
  reasons: string[]
}

async function probeSingleFfmpeg(candidate: BinaryCandidate): Promise<ProbedFfmpegCandidate | null> {
  if (isAbsoluteMissing(candidate.bin)) return null
  try {
    const ver = await runBinary(candidate.bin, ['-version'])
    const firstLine = ver.stdout.split(/\r?\n/, 1)[0]?.trim() || 'unknown'
    const [encodersRes, muxersRes] = await Promise.all([
      runBinary(candidate.bin, ['-hide_banner', '-encoders']),
      runBinary(candidate.bin, ['-hide_banner', '-muxers']),
    ])
    const hasLibx264 = /\blibx264\b/.test(encodersRes.stdout)
    const hasH264Mf = /\bh264_mf\b/.test(encodersRes.stdout)
    const videoEncoder: SupportedH264Encoder | null = hasLibx264 ? 'libx264' : hasH264Mf ? 'h264_mf' : null
    const hasH264 = videoEncoder !== null
    const hasAac = /\baac\b/.test(encodersRes.stdout)
    const hasMp4Muxer = /\bmp4\b/.test(muxersRes.stdout)
    const reasons: string[] = []
    if (!hasH264) reasons.push('当前 FFmpeg 缺少 H.264 编码器（libx264 或 h264_mf），无法导出标准 MP4。')
    if (!hasAac) reasons.push('当前 FFmpeg 缺少 AAC 音频编码器（aac），无法导出标准 MP4 音轨。')
    if (!hasMp4Muxer) reasons.push('当前 FFmpeg 缺少 MP4 封装器（mp4）。')
    return {
      bin: candidate.bin,
      source: candidate.source,
      version: firstLine,
      videoEncoder,
      hasLibx264,
      hasH264,
      hasAac,
      hasMp4Muxer,
      reasons,
    }
  } catch {
    return null
  }
}

export async function probeFfmpegCapabilities(overrides?: {
  ffmpegPath?: string
  ffprobePath?: string
}): Promise<FfmpegCapabilityReport> {
  const ffmpegCandidates = collectCandidates('ffmpeg', overrides?.ffmpegPath)
  const missingReasons: string[] = []

  let bestFfmpeg: ProbedFfmpegCandidate | null = null
  for (const candidate of ffmpegCandidates) {
    if ((candidate.source === 'override' || candidate.source === 'env') && isAbsoluteMissing(candidate.bin)) {
      missingReasons.push(`配置的 FFmpeg 路径不存在：${candidate.bin}`)
      break
    }
    const probed = await probeSingleFfmpeg(candidate)
    if (!probed) continue
    if (!bestFfmpeg) bestFfmpeg = probed
    if (probed.hasH264 && probed.hasAac && probed.hasMp4Muxer) {
      bestFfmpeg = probed
      break
    }
  }

  if (!bestFfmpeg && missingReasons.length === 0) {
    missingReasons.push('未检测到可用的 FFmpeg。可点击「一键安装」自动配置，或手动选择已有目录 / 设置 AETHER_FFMPEG_PATH。')
  } else if (bestFfmpeg && bestFfmpeg.reasons.length > 0) {
    missingReasons.push(...bestFfmpeg.reasons)
  }

  // Prefer a sibling ffprobe next to the resolved ffmpeg before scanning general candidates.
  const ffprobeCandidates = collectCandidates('ffprobe', overrides?.ffprobePath)
  if (!overrides?.ffprobePath?.trim() && !process.env.AETHER_FFPROBE_PATH?.trim() && bestFfmpeg && path.isAbsolute(bestFfmpeg.bin)) {
    const sibling = path.join(path.dirname(bestFfmpeg.bin), exeName('ffprobe'))
    if (fs.existsSync(sibling)) {
      ffprobeCandidates.unshift({ bin: sibling, source: bestFfmpeg.source })
    }
  }

  let ffprobeResolved: string | null = null
  for (const candidate of ffprobeCandidates) {
    if ((candidate.source === 'override' || candidate.source === 'env') && isAbsoluteMissing(candidate.bin)) {
      missingReasons.push(`配置的 FFprobe 路径不存在：${candidate.bin}`)
      break
    }
    try {
      await runBinary(candidate.bin, ['-version'])
      ffprobeResolved = candidate.bin
      break
    } catch {
      continue
    }
  }
  if (!ffprobeResolved && !missingReasons.some(r => r.includes('FFprobe'))) {
    missingReasons.push('未检测到可用的 FFprobe。可点击「一键安装」自动配置，或设置 AETHER_FFPROBE_PATH。')
  }

  const hasH264 = bestFfmpeg?.hasH264 ?? false
  const hasAac = bestFfmpeg?.hasAac ?? false
  const hasMp4Muxer = bestFfmpeg?.hasMp4Muxer ?? false
  const available = Boolean(bestFfmpeg && ffprobeResolved && hasH264 && hasAac && hasMp4Muxer)
  return {
    available,
    ffmpegPath: bestFfmpeg?.bin ?? null,
    ffprobePath: ffprobeResolved,
    ...(bestFfmpeg?.version ? { ffmpegVersion: bestFfmpeg.version } : {}),
    ...(bestFfmpeg?.source ? { source: bestFfmpeg.source } : {}),
    videoEncoder: bestFfmpeg?.videoEncoder ?? null,
    hasLibx264: bestFfmpeg?.hasLibx264 ?? false,
    hasH264,
    hasAac,
    hasMp4Muxer,
    missingReasons,
  }
}

function parseFrameRate(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.includes('/')) return undefined
  const [numStr, denStr] = raw.split('/')
  const num = Number(numStr)
  const den = Number(denStr)
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0 || num <= 0) return undefined
  return Math.round((num / den) * 1000) / 1000
}

async function resolveWorkingFfprobe(explicit?: string): Promise<string> {
  const candidates = collectCandidates('ffprobe', explicit)
  for (const candidate of candidates) {
    if (isAbsoluteMissing(candidate.bin)) continue
    try {
      await runBinary(candidate.bin, ['-version'])
      return candidate.bin
    } catch {
      continue
    }
  }
  return explicit?.trim() ? path.resolve(explicit.trim()) : 'ffprobe'
}

export async function inspectMediaFile(
  filePath: string,
  ffprobePath?: string,
): Promise<ProbedMediaMetadata> {
  const bin = ffprobePath?.trim() ? path.resolve(ffprobePath.trim()) : await resolveWorkingFfprobe()
  const { stdout } = await runBinary(bin, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ])
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string }
    streams?: Array<{
      codec_type?: string
      codec_name?: string
      width?: number
      height?: number
      pix_fmt?: string
      avg_frame_rate?: string
      r_frame_rate?: string
      sample_rate?: string
      duration?: string
    }>
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : []
  const videoStream = streams.find(s => s.codec_type === 'video')
  const audioStream = streams.find(s => s.codec_type === 'audio')

  const durationSecRaw = Number(parsed.format?.duration ?? videoStream?.duration ?? audioStream?.duration ?? 0)
  const durationMs = Number.isFinite(durationSecRaw) && durationSecRaw > 0 ? Math.round(durationSecRaw * 1000) : 0

  return {
    durationMs,
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    ...(videoStream?.width ? { width: Number(videoStream.width) } : {}),
    ...(videoStream?.height ? { height: Number(videoStream.height) } : {}),
    ...(videoStream ? { fps: parseFrameRate(videoStream.avg_frame_rate) ?? parseFrameRate(videoStream.r_frame_rate) } : {}),
    ...(videoStream?.codec_name ? { videoCodec: videoStream.codec_name } : {}),
    ...(videoStream?.pix_fmt ? { pixelFormat: videoStream.pix_fmt } : {}),
    ...(audioStream?.codec_name ? { audioCodec: audioStream.codec_name } : {}),
    ...(audioStream?.sample_rate ? { sampleRate: Number(audioStream.sample_rate) } : {}),
  }
}
