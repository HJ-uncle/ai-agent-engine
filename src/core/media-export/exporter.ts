/**
 * Timeline MP4 exporter powered by explicitly validated FFmpeg/FFprobe.
 * Enforces strict parameter templates, zero shell execution, authorized session blobs only,
 * video normalization (aspect-preserving pad + fps + yuv420p), hard cuts in explicit slot order,
 * and audio timeline alignment + mixing.
 */
import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { Client, Row } from '@libsql/client'
import { getDb } from '../../storage/sqlite/db.js'
import { sessionMediaAssets, type MediaAssetRecord, type SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { inspectMediaFile, probeFfmpegCapabilities, type SupportedH264Encoder } from './ffmpeg.js'
import { logger } from '../../observability/index.js'

const execFileAsync = promisify(execFile)

export const MAX_TIMELINE_CLIPS = 32
export const MAX_TIMELINE_AUDIO_TRACKS = 8
export const MAX_EXPORT_DURATION_MS = 600_000 // 10 min
export const MAX_EXPORT_WIDTH = 1920
export const MAX_EXPORT_HEIGHT = 1080
export const MAX_EXPORT_FPS = 60

export interface TimelineClipSlot {
  slotId: string
  nodeId?: string
  assetId: string
  /** Source in-point in milliseconds (>= 0). */
  trimStartMs?: number
  /** Source out-point in milliseconds (optional; defaults to full clip duration). */
  trimEndMs?: number
}

export interface TimelineAudioTrack {
  trackId: string
  nodeId?: string
  assetId: string
  role: 'narration' | 'bgm'
  /** Placement offset on the output timeline in milliseconds (>= 0). */
  offsetMs?: number
  /** Linear gain multiplier (0.0 to 2.0, default 1.0). */
  volume?: number
  trimStartMs?: number
  trimEndMs?: number
}

export interface TimelineExportSpec {
  width?: number
  height?: number
  fps?: number
  /** Default false: do not mix raw generated video audio unless explicitly enabled. */
  includeClipAudio?: boolean
  outputName?: string
  clips: TimelineClipSlot[]
  audioTracks?: TimelineAudioTrack[]
}

export interface ExportJobRecord {
  exportId: string
  tenantId: string
  sessionId: string
  status: 'running' | 'succeeded' | 'failed'
  spec: TimelineExportSpec
  outputAssetId?: string
  errorCode?: string
  errorMessage?: string
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

export class MediaExportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message)
    this.name = 'MediaExportError'
  }
}

export interface ResolvedClipPlan {
  slotId: string
  filePath: string
  trimStartSec: number
  trimEndSec: number
  durationSec: number
  hasAudio: boolean
}

export interface ResolvedAudioPlan {
  trackId: string
  filePath: string
  offsetMs: number
  volume: number
  trimStartSec: number
  trimEndSec?: number
}

export interface BuiltFfmpegPlan {
  args: string[]
  totalDurationSec: number
  width: number
  height: number
  fps: number
}

function fmtSec(seconds: number): string {
  return Math.max(0, seconds).toFixed(6).replace(/\.?0+$/, '') || '0'
}

/**
 * Pure deterministic builder for FFmpeg CLI arguments (never uses a shell).
 */
export function buildTimelineFfmpegArgs(options: {
  clips: ResolvedClipPlan[]
  audioTracks: ResolvedAudioPlan[]
  width: number
  height: number
  fps: number
  includeClipAudio: boolean
  outputPath: string
  videoEncoder?: SupportedH264Encoder
}): BuiltFfmpegPlan {
  const { clips, audioTracks, width, height, fps, includeClipAudio, outputPath, videoEncoder = 'libx264' } = options
  if (!clips.length) {
    throw new MediaExportError('EMPTY_TIMELINE', '时间线至少需要一个视频镜头才能导出。', 400)
  }

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error']
  for (const clip of clips) {
    args.push('-i', clip.filePath)
  }
  for (const track of audioTracks) {
    args.push('-i', track.filePath)
  }

  const filters: string[] = []
  const videoLabels: string[] = []
  let totalDurationSec = 0

  clips.forEach((clip, idx) => {
    totalDurationSec += clip.durationSec
    const label = `[v${idx}]`
    // Normalize each clip: trim -> reset pts -> constant fps -> scale preserving aspect + letterbox/pillarbox pad -> square SAR -> yuv420p
    filters.push(
      `[${idx}:v]trim=start=${fmtSec(clip.trimStartSec)}:end=${fmtSec(clip.trimEndSec)},` +
      `setpts=PTS-STARTPTS,fps=${fps},` +
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,` +
      `setsar=1,format=yuv420p${label}`,
    )
    videoLabels.push(label)
  })

  filters.push(`${videoLabels.join('')}concat=n=${clips.length}:v=1:a=0[vout]`)

  // Base silent audio bed spanning the exact video duration so timing and sample format are strictly normalized
  filters.push(`anullsrc=r=48000:cl=stereo:d=${fmtSec(totalDurationSec)}[abase]`)
  const mixInputs: string[] = ['[abase]']

  if (includeClipAudio) {
    const clipAudioLabels: string[] = []
    clips.forEach((clip, idx) => {
      const label = `[ca${idx}]`
      if (clip.hasAudio) {
        filters.push(
          `[${idx}:a]atrim=start=${fmtSec(clip.trimStartSec)}:end=${fmtSec(clip.trimEndSec)},` +
          `asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,` +
          `apad=whole_dur=${fmtSec(clip.durationSec)},atrim=0:${fmtSec(clip.durationSec)},asetpts=PTS-STARTPTS${label}`,
        )
      } else {
        filters.push(`anullsrc=r=48000:cl=stereo:d=${fmtSec(clip.durationSec)}${label}`)
      }
      clipAudioLabels.push(label)
    })
    filters.push(`${clipAudioLabels.join('')}concat=n=${clips.length}:v=0:a=1[clipaudio]`)
    mixInputs.push('[clipaudio]')
  }

  audioTracks.forEach((track, idx) => {
    const inputIdx = clips.length + idx
    const label = `[at${idx}]`
    const chain: string[] = []
    if (track.trimEndSec !== undefined) {
      chain.push(`atrim=start=${fmtSec(track.trimStartSec)}:end=${fmtSec(track.trimEndSec)}`)
    } else if (track.trimStartSec > 0) {
      chain.push(`atrim=start=${fmtSec(track.trimStartSec)}`)
    }
    chain.push('asetpts=PTS-STARTPTS')
    chain.push('aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo')
    chain.push(`volume=${track.volume.toFixed(3)}`)
    if (track.offsetMs > 0) {
      chain.push(`adelay=${Math.round(track.offsetMs)}|${Math.round(track.offsetMs)}`)
    }
    chain.push(`apad=whole_dur=${fmtSec(totalDurationSec)}`)
    filters.push(`[${inputIdx}:a]${chain.join(',')}${label}`)
    mixInputs.push(label)
  })

  if (mixInputs.length === 1) {
    filters.push(`[abase]atrim=0:${fmtSec(totalDurationSec)},asetpts=PTS-STARTPTS[aout]`)
  } else {
    filters.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,` +
      `atrim=0:${fmtSec(totalDurationSec)},asetpts=PTS-STARTPTS[aout]`,
    )
  }

  const videoCodecArgs = videoEncoder === 'h264_mf'
    ? ['-c:v', 'h264_mf', '-b:v', '4000k']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20']

  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[vout]',
    '-map', '[aout]',
    ...videoCodecArgs,
    '-pix_fmt', 'yuv420p',
    '-r', String(fps),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-movflags', '+faststart',
    '-t', fmtSec(totalDurationSec),
    outputPath,
  )

  return { args, totalDurationSec, width, height, fps }
}

const schemas = new WeakMap<Client, Promise<void>>()

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = db.batch([
      `CREATE TABLE IF NOT EXISTS media_export_jobs (
        export_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        spec TEXT NOT NULL,
        output_asset_id TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_media_exports_session ON media_export_jobs(tenant_id, session_id, created_at DESC)`,
    ], 'write').then(() => {})
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

function rowToExportJob(row: Row): ExportJobRecord {
  return {
    exportId: String(row['export_id']),
    tenantId: String(row['tenant_id']),
    sessionId: String(row['session_id']),
    status: String(row['status']) as ExportJobRecord['status'],
    spec: JSON.parse(String(row['spec'])) as TimelineExportSpec,
    ...(row['output_asset_id'] != null ? { outputAssetId: String(row['output_asset_id']) } : {}),
    ...(row['error_code'] != null ? { errorCode: String(row['error_code']) } : {}),
    ...(row['error_message'] != null ? { errorMessage: String(row['error_message']) } : {}),
    createdAt: Number(row['created_at']),
    updatedAt: Number(row['updated_at']),
    ...(row['finished_at'] != null ? { finishedAt: Number(row['finished_at']) } : {}),
  }
}

export interface TimelineExporterOptions {
  db?: Client
  assets?: SessionMediaAssetStore
  ffmpegPath?: string
  ffprobePath?: string
  maxConcurrent?: number
  timeoutMs?: number
  minFreeDiskBytes?: number
}

const DEFAULT_MIN_FREE_DISK_BYTES = 128 * 1024 * 1024

export class TimelineExporter {
  private runningCount = 0

  constructor(private readonly options: TimelineExporterOptions = {}) {}

  private get db(): Client { return this.options.db ?? getDb() }
  private get assets(): SessionMediaAssetStore { return this.options.assets ?? sessionMediaAssets }
  private get maxConcurrent(): number { return this.options.maxConcurrent ?? 2 }
  private get timeoutMs(): number { return this.options.timeoutMs ?? 300_000 }
  private get minFreeDiskBytes(): number { return this.options.minFreeDiskBytes ?? DEFAULT_MIN_FREE_DISK_BYTES }

  async initialize(): Promise<void> {
    await ready(this.db)
    const now = Date.now()
    await this.db.execute({
      sql: `UPDATE media_export_jobs
            SET status = 'failed',
                error_code = 'INTERRUPTED_BY_RESTART',
                error_message = '引擎在成片导出过程中重启，原导出任务已中止，请重新导出。',
                updated_at = ?,
                finished_at = ?
            WHERE status = 'running'`,
      args: [now, now],
    })
    // Best-effort cleanup of stale temporary export workspaces from prior crashes
    try {
      const entries = await fsp.readdir(os.tmpdir(), { withFileTypes: true })
      const cutoff = now - 60_000
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('aether-export-')) continue
        const full = path.join(os.tmpdir(), entry.name)
        const stat = await fsp.stat(full).catch(() => null)
        if (stat && stat.mtimeMs < cutoff) {
          await fsp.rm(full, { recursive: true, force: true }).catch(() => {})
        }
      }
    } catch {
      // Non-critical startup cleanup
    }
  }

  private async ensureSufficientDiskSpace(targetDir: string): Promise<void> {
    if (this.minFreeDiskBytes <= 0 || typeof (fsp as any).statfs !== 'function') return
    try {
      const info = await fsp.statfs(targetDir)
      const freeBytes = Number(info.bavail) * Number(info.bsize)
      if (Number.isFinite(freeBytes) && freeBytes < this.minFreeDiskBytes) {
        throw new MediaExportError(
          'INSUFFICIENT_DISK_SPACE',
          `临时导出目录磁盘可用空间不足（剩余约 ${Math.floor(freeBytes / (1024 * 1024))} MiB，至少需要 ${Math.ceil(this.minFreeDiskBytes / (1024 * 1024))} MiB）。`,
          507,
        )
      }
    } catch (err) {
      if (err instanceof MediaExportError) throw err
    }
  }

  async checkCapabilities() {
    return probeFfmpegCapabilities({
      ffmpegPath: this.options.ffmpegPath,
      ffprobePath: this.options.ffprobePath,
    })
  }

  async listExports(tenantId: string, sessionId: string): Promise<ExportJobRecord[]> {
    await ready(this.db)
    const res = await this.db.execute({
      sql: `SELECT * FROM media_export_jobs WHERE tenant_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 50`,
      args: [tenantId, sessionId],
    })
    return res.rows.map(rowToExportJob)
  }

  async exportTimeline(
    tenantId: string,
    sessionId: string,
    spec: TimelineExportSpec,
  ): Promise<{ job: ExportJobRecord; asset: MediaAssetRecord }> {
    // 1. Validate spec bounds first
    if (!Array.isArray(spec.clips) || !spec.clips.length) {
      throw new MediaExportError('EMPTY_TIMELINE', '请至少添加一个视频镜头后再导出成片。', 400)
    }
    if (spec.clips.length > MAX_TIMELINE_CLIPS) {
      throw new MediaExportError('TOO_MANY_CLIPS', `单条时间线最多支持 ${MAX_TIMELINE_CLIPS} 个视频镜头。`, 400)
    }
    const audioTracks = spec.audioTracks ?? []
    if (audioTracks.length > MAX_TIMELINE_AUDIO_TRACKS) {
      throw new MediaExportError('TOO_MANY_AUDIO_TRACKS', `单条时间线最多支持 ${MAX_TIMELINE_AUDIO_TRACKS} 条音轨。`, 400)
    }

    const width = spec.width ?? 1280
    const height = spec.height ?? 720
    const fps = spec.fps ?? 30
    if (!Number.isInteger(width) || width < 160 || width > MAX_EXPORT_WIDTH || width % 2 !== 0) {
      throw new MediaExportError('INVALID_DIMENSIONS', `导出宽度必须为 160–${MAX_EXPORT_WIDTH} 的偶数。`, 400)
    }
    if (!Number.isInteger(height) || height < 160 || height > MAX_EXPORT_HEIGHT || height % 2 !== 0) {
      throw new MediaExportError('INVALID_DIMENSIONS', `导出高度必须为 160–${MAX_EXPORT_HEIGHT} 的偶数。`, 400)
    }
    if (!Number.isInteger(fps) || fps < 12 || fps > MAX_EXPORT_FPS) {
      throw new MediaExportError('INVALID_FPS', `导出帧率必须为 12–${MAX_EXPORT_FPS} 的整数。`, 400)
    }

    // 2. Verify FFmpeg/FFprobe availability and codecs before accepting work
    const caps = await this.checkCapabilities()
    if (!caps.available || !caps.ffmpegPath || !caps.ffprobePath) {
      throw new MediaExportError(
        'FFMPEG_UNAVAILABLE',
        caps.missingReasons.join(' ') || '当前主机缺少支持 H.264/AAC 的 FFmpeg/FFprobe，无法导出 MP4。',
        503,
      )
    }

    if (this.runningCount >= this.maxConcurrent) {
      throw new MediaExportError('EXPORT_BUSY', '当前已有导出任务正在运行，请等待完成后重试。', 429)
    }

    // Reserve concurrency slot synchronously before awaiting ffprobe / DB / mkdtemp
    this.runningCount++
    let workDir: string | null = null
    let exportId: string | null = null

    try {
      await this.ensureSufficientDiskSpace(os.tmpdir())
      // 3. Resolve & inspect every authorized session media asset
      const resolvedClips: ResolvedClipPlan[] = []
      let totalDurationMs = 0
      for (const clip of spec.clips) {
        const { record, filePath } = await this.assets.resolveLocalFile(tenantId, sessionId, clip.assetId)
        if (record.kind !== 'video') {
          throw new MediaExportError('CLIP_NOT_VIDEO', `槽位 ${clip.slotId} 引用的资产不是视频。`, 400)
        }
        const probed = await inspectMediaFile(filePath, caps.ffprobePath)
        if (!probed.hasVideo || probed.durationMs <= 0) {
          throw new MediaExportError('INVALID_VIDEO_SOURCE', `视频资产 ${record.name} 不包含有效视频流或时长为 0。`, 422)
        }
        const trimStartMs = clip.trimStartMs ?? 0
        const trimEndMs = clip.trimEndMs ?? probed.durationMs
        if (!Number.isFinite(trimStartMs) || trimStartMs < 0 || !Number.isFinite(trimEndMs) || trimEndMs <= trimStartMs) {
          throw new MediaExportError('INVALID_TRIM', `槽位 ${clip.slotId} 的裁剪入/出点无效（${trimStartMs}–${trimEndMs} ms）。`, 400)
        }
        if (trimStartMs >= probed.durationMs) {
          throw new MediaExportError('TRIM_OUT_OF_RANGE', `槽位 ${clip.slotId} 的入点 ${trimStartMs} ms 超过或等于素材时长 ${probed.durationMs} ms。`, 400)
        }
        if (trimEndMs > probed.durationMs + 50) {
          throw new MediaExportError('TRIM_OUT_OF_RANGE', `槽位 ${clip.slotId} 的出点 ${trimEndMs} ms 超过素材时长 ${probed.durationMs} ms。`, 400)
        }
        const clampedEndMs = Math.min(trimEndMs, probed.durationMs)
        const clipDurMs = clampedEndMs - trimStartMs
        if (clipDurMs <= 0) {
          throw new MediaExportError('INVALID_TRIM', `槽位 ${clip.slotId} 裁剪后的有效时长必须大于 0。`, 400)
        }
        totalDurationMs += clipDurMs
        if (totalDurationMs > MAX_EXPORT_DURATION_MS) {
          throw new MediaExportError('EXPORT_TOO_LONG', `成片总时长超过上限（${MAX_EXPORT_DURATION_MS / 1000} 秒）。`, 400)
        }
        resolvedClips.push({
          slotId: clip.slotId,
          filePath,
          trimStartSec: trimStartMs / 1000,
          trimEndSec: clampedEndMs / 1000,
          durationSec: clipDurMs / 1000,
          hasAudio: probed.hasAudio,
        })
      }

      const resolvedAudio: ResolvedAudioPlan[] = []
      for (const track of audioTracks) {
        const { record, filePath } = await this.assets.resolveLocalFile(tenantId, sessionId, track.assetId)
        if (record.kind !== 'audio') {
          throw new MediaExportError('TRACK_NOT_AUDIO', `音轨 ${track.trackId} 引用的资产不是音频。`, 400)
        }
        const probed = await inspectMediaFile(filePath, caps.ffprobePath)
        if (!probed.hasAudio || probed.durationMs <= 0) {
          throw new MediaExportError('INVALID_AUDIO_SOURCE', `音频资产 ${record.name} 不包含有效音频流。`, 422)
        }
        const offsetMs = track.offsetMs ?? 0
        if (!Number.isFinite(offsetMs) || offsetMs < 0 || offsetMs > MAX_EXPORT_DURATION_MS) {
          throw new MediaExportError('INVALID_OFFSET', `音轨 ${track.trackId} 偏移量无效。`, 400)
        }
        const volume = track.volume ?? 1.0
        if (!Number.isFinite(volume) || volume < 0 || volume > 2.0) {
          throw new MediaExportError('INVALID_VOLUME', `音轨 ${track.trackId} 音量必须在 0 至 2.0 之间。`, 400)
        }
        const trimStartMs = track.trimStartMs ?? 0
        if (!Number.isFinite(trimStartMs) || trimStartMs < 0 || trimStartMs >= probed.durationMs) {
          throw new MediaExportError('INVALID_TRIM', `音轨 ${track.trackId} 入点无效或超出音频时长。`, 400)
        }
        let trimEndSec: number | undefined
        if (track.trimEndMs !== undefined) {
          if (!Number.isFinite(track.trimEndMs) || track.trimEndMs <= trimStartMs) {
            throw new MediaExportError('INVALID_TRIM', `音轨 ${track.trackId} 出点无效。`, 400)
          }
          const clampedTrackEnd = Math.min(track.trimEndMs, probed.durationMs)
          if (clampedTrackEnd <= trimStartMs) {
            throw new MediaExportError('INVALID_TRIM', `音轨 ${track.trackId} 裁剪后的有效时长必须大于 0。`, 400)
          }
          trimEndSec = clampedTrackEnd / 1000
        }
        resolvedAudio.push({
          trackId: track.trackId,
          filePath,
          offsetMs,
          volume,
          trimStartSec: trimStartMs / 1000,
          trimEndSec,
        })
      }

      // 4. Create durable export job record
      await ready(this.db)
      const now = Date.now()
      exportId = `mx_${randomUUID().replace(/-/g, '')}`
      const job: ExportJobRecord = {
        exportId,
        tenantId,
        sessionId,
        status: 'running',
        spec,
        createdAt: now,
        updatedAt: now,
      }
      await this.db.execute({
        sql: `INSERT INTO media_export_jobs (export_id, tenant_id, session_id, status, spec, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [exportId, tenantId, sessionId, 'running', JSON.stringify(spec), now, now],
      })

      workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aether-export-'))
      const outputFile = path.join(workDir, `${exportId}.mp4`)

      const plan = buildTimelineFfmpegArgs({
        clips: resolvedClips,
        audioTracks: resolvedAudio,
        width,
        height,
        fps,
        includeClipAudio: spec.includeClipAudio === true,
        outputPath: outputFile,
        videoEncoder: caps.videoEncoder ?? 'libx264',
      })

      await execFileAsync(caps.ffmpegPath, plan.args, {
        timeout: this.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })

      const outMeta = await inspectMediaFile(outputFile, caps.ffprobePath)
      if (!outMeta.hasVideo || outMeta.durationMs <= 0) {
        throw new MediaExportError('EXPORT_VERIFICATION_FAILED', '导出的 MP4 缺少有效视频流。', 500)
      }

      const safeName = (spec.outputName?.trim() || `short-film-${exportId.slice(-6)}.mp4`).replace(/\.mp4$/i, '') + '.mp4'
      const asset = await this.assets.ingestFile(outputFile, {
        tenantId,
        sessionId,
        kind: 'video',
        role: 'export',
        name: safeName,
        mimeType: 'video/mp4',
        durationMs: outMeta.durationMs,
        width: outMeta.width ?? width,
        height: outMeta.height ?? height,
        fps: outMeta.fps ?? fps,
        hasAudio: outMeta.hasAudio,
        sourceJobId: exportId,
        metadata: {
          exportId,
          clipCount: resolvedClips.length,
          audioTrackCount: resolvedAudio.length,
          videoCodec: outMeta.videoCodec,
          audioCodec: outMeta.audioCodec,
          pixelFormat: outMeta.pixelFormat,
        },
      })

      const finishedAt = Date.now()
      await this.db.execute({
        sql: `UPDATE media_export_jobs SET status = 'succeeded', output_asset_id = ?, updated_at = ?, finished_at = ? WHERE export_id = ?`,
        args: [asset.assetId, finishedAt, finishedAt, exportId],
      })
      return {
        job: { ...job, status: 'succeeded', outputAssetId: asset.assetId, updatedAt: finishedAt, finishedAt },
        asset,
      }
    } catch (err) {
      if (exportId) {
        const finishedAt = Date.now()
        const code = err instanceof MediaExportError ? err.code : 'FFMPEG_EXEC_FAILED'
        const message = err instanceof MediaExportError
          ? err.message
          : `FFmpeg 合成失败：${(err as any)?.stderr?.toString()?.slice(0, 400) || (err instanceof Error ? err.message : String(err))}`
        await this.db.execute({
          sql: `UPDATE media_export_jobs SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE export_id = ?`,
          args: [code, message, finishedAt, finishedAt, exportId],
        })
        throw err instanceof MediaExportError ? err : new MediaExportError(code, message, 500)
      }
      throw err
    } finally {
      this.runningCount--
      if (workDir) {
        await fsp.rm(workDir, { recursive: true, force: true }).catch((rmErr) => {
          logger.warn({ workDir, err: rmErr instanceof Error ? rmErr.message : String(rmErr) }, 'Failed to clean temporary export workspace')
        })
      }
    }
  }
}

export const timelineExporter = new TimelineExporter()
