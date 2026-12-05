import type { TimelineAudioTrack, TimelineClipSlot } from '../media-export/exporter.js'
import type { MediaOperation } from '../media-models.js'
import type { TranscriptSegment } from '../media-jobs/types.js'

export type MediaNodeKind = 'storyboard' | 'image' | 'video' | 'narration' | 'transcription' | 'film'
export type MediaPortDataType = 'text' | 'image' | 'video' | 'audio'

export interface MediaPortDef {
  name: string
  direction: 'in' | 'out'
  dataType: MediaPortDataType
  required?: boolean
  multiple?: boolean
}

export const MEDIA_NODE_PORTS: Record<MediaNodeKind, MediaPortDef[]> = {
  storyboard: [
    { name: 'storyboard_text', direction: 'out', dataType: 'text' },
  ],
  image: [
    { name: 'prompt', direction: 'in', dataType: 'text' },
    { name: 'base_image', direction: 'in', dataType: 'image' },
    { name: 'reference_images', direction: 'in', dataType: 'image', multiple: true },
    { name: 'still_frame', direction: 'out', dataType: 'image' },
  ],
  video: [
    { name: 'prompt', direction: 'in', dataType: 'text' },
    { name: 'first_frame', direction: 'in', dataType: 'image' },
    { name: 'last_frame', direction: 'in', dataType: 'image' },
    { name: 'video_clip', direction: 'out', dataType: 'video' },
  ],
  narration: [
    { name: 'script', direction: 'in', dataType: 'text' },
    { name: 'audio_track', direction: 'out', dataType: 'audio' },
  ],
  transcription: [
    { name: 'audio_source', direction: 'in', dataType: 'audio' },
    { name: 'transcript_text', direction: 'out', dataType: 'text' },
  ],
  film: [
    { name: 'video_clips', direction: 'in', dataType: 'video', multiple: true },
    { name: 'audio_tracks', direction: 'in', dataType: 'audio', multiple: true },
    { name: 'final_film', direction: 'out', dataType: 'video' },
  ],
}

export interface StoryboardSceneItem {
  index: number
  title?: string
  prompt: string
  narration?: string
}

export interface StructuredStoryboardOutput {
  title?: string
  scenes: StoryboardSceneItem[]
}

export interface MediaGraphNode {
  id: string
  kind: MediaNodeKind
  label: string
  /** Optional model record ID for execution (video / audio / image / storyboard / transcription). */
  modelRecordId?: string
  operation?: MediaOperation
  /** Local text content (storyboard text/topic, prompt override, narration script, or transcript). */
  text?: string
  /** Bound immutable session media asset ID (produced or imported). */
  assetId?: string
  /** Bound model parameters (duration, aspectRatio, resolution, voiceId, speed, sceneIndex, etc.). */
  params?: Record<string, unknown>
  /** Validated structured storyboard output produced by a chat model. */
  structuredOutput?: StructuredStoryboardOutput
  /** Produced transcription text / timed segments / SRT subtitles. */
  outputText?: string
  outputSegments?: TranscriptSegment[]
  outputSubtitles?: string
  /** Execution receipt metadata managed by the engine. */
  lastJobId?: string
  lastInputDigest?: string
  stale?: boolean
  status?: 'idle' | 'running' | 'succeeded' | 'failed' | 'needs_reconcile' | 'cancelled'
  errorMessage?: string
}

export interface MediaGraphEdge {
  id: string
  fromNodeId: string
  fromPort: string
  toNodeId: string
  toPort: string
}

export interface MediaTimelineState {
  width: number
  height: number
  fps: number
  includeClipAudio: boolean
  outputName?: string
  clips: TimelineClipSlot[]
  audioTracks: TimelineAudioTrack[]
}

export interface SessionMediaGraph {
  tenantId: string
  sessionId: string
  revision: number
  nodes: MediaGraphNode[]
  edges: MediaGraphEdge[]
  timeline: MediaTimelineState
  updatedAt: number
}

export class MediaGraphError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message)
    this.name = 'MediaGraphError'
  }
}
