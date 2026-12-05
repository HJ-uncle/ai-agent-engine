/**
 * Explicit FFmpeg / FFprobe resolution, codec capability probing, and media inspection.
 * Never spawns a shell and never downloads third-party binaries automatically.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SupportedH264Encoder = 'libx264' | 'h264_mf'

export interface FfmpegCapabilityReport {
  available: boolean
  ffmpegPath: string | null
  ffprobePath: string | null
  ffmpegVersion?: string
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

function resolveBinary(envVar: string, defaultName: string, override?: string): string {
  const explicit = (override ?? process.env[envVar] ?? '').trim()
  if (explicit) {
    return path.resolve(explicit)
  }
  return defaultName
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

export async function probeFfmpegCapabilities(overrides?: {
  ffmpegPath?: string
  ffprobePath?: string
}): Promise<FfmpegCapabilityReport> {
  const ffmpegBin = resolveBinary('AETHER_FFMPEG_PATH', 'ffmpeg', overrides?.ffmpegPath)
  const ffprobeBin = resolveBinary('AETHER_FFPROBE_PATH', 'ffprobe', overrides?.ffprobePath)
  const missingReasons: string[] = []

  let ffmpegResolved: string | null = null
  let ffmpegVersion: string | undefined
  let videoEncoder: SupportedH264Encoder | null = null
  let hasLibx264 = false
  let hasH264 = false
  let hasAac = false
  let hasMp4Muxer = false

  if (isAbsoluteMissing(ffmpegBin)) {
    missingReasons.push(`配置的 FFmpeg 路径不存在：${ffmpegBin}`)
  } else {
    try {
      const ver = await runBinary(ffmpegBin, ['-version'])
      const firstLine = ver.stdout.split(/\r?\n/, 1)[0]?.trim()
      ffmpegVersion = firstLine || 'unknown'
      ffmpegResolved = ffmpegBin

      const [encodersRes, muxersRes] = await Promise.all([
        runBinary(ffmpegBin, ['-hide_banner', '-encoders']),
        runBinary(ffmpegBin, ['-hide_banner', '-muxers']),
      ])
      hasLibx264 = /\blibx264\b/.test(encodersRes.stdout)
      const hasH264Mf = /\bh264_mf\b/.test(encodersRes.stdout)
      videoEncoder = hasLibx264 ? 'libx264' : hasH264Mf ? 'h264_mf' : null
      hasH264 = videoEncoder !== null
      hasAac = /\baac\b/.test(encodersRes.stdout)
      hasMp4Muxer = /\bmp4\b/.test(muxersRes.stdout)

      if (!hasH264) missingReasons.push('当前 FFmpeg 缺少 H.264 编码器（libx264 或 h264_mf），无法导出标准 MP4。')
      if (!hasAac) missingReasons.push('当前 FFmpeg 缺少 AAC 音频编码器（aac），无法导出标准 MP4 音轨。')
      if (!hasMp4Muxer) missingReasons.push('当前 FFmpeg 缺少 MP4 封装器（mp4）。')
    } catch {
      missingReasons.push('未检测到可用的 FFmpeg。请安装带 H.264/AAC 支持的 FFmpeg 或设置 AETHER_FFMPEG_PATH 环境变量。')
    }
  }

  let ffprobeResolved: string | null = null
  if (isAbsoluteMissing(ffprobeBin)) {
    missingReasons.push(`配置的 FFprobe 路径不存在：${ffprobeBin}`)
  } else {
    try {
      await runBinary(ffprobeBin, ['-version'])
      ffprobeResolved = ffprobeBin
    } catch {
      missingReasons.push('未检测到可用的 FFprobe。请安装 FFprobe 或设置 AETHER_FFPROBE_PATH 环境变量。')
    }
  }

  const available = Boolean(ffmpegResolved && ffprobeResolved && hasH264 && hasAac && hasMp4Muxer)
  return {
    available,
    ffmpegPath: ffmpegResolved,
    ffprobePath: ffprobeResolved,
    ...(ffmpegVersion ? { ffmpegVersion } : {}),
    videoEncoder,
    hasLibx264,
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

export async function inspectMediaFile(
  filePath: string,
  ffprobePath?: string,
): Promise<ProbedMediaMetadata> {
  const bin = resolveBinary('AETHER_FFPROBE_PATH', 'ffprobe', ffprobePath)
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
