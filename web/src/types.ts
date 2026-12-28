export interface VideoMeta {
  width: number
  height: number
  fps: number
  duration: number
  bitrate: number
  codec: string
  pixFmt: string
  hasAudio: boolean
  sizeBytes: number
}

export type QualityLevel = 'good' | 'ok' | 'warn'
export type NoteType = 'good' | 'info' | 'warn'

export interface QualityNote {
  type: NoteType
  msg: string
}

export interface QualityAssessment {
  level: QualityLevel
  notes: QualityNote[]
}

export interface CropRect {
  w: number
  h: number
  x: number
  y: number
}

export type FitMode = 'cover' | 'contain' | 'stretch'

import type { Span } from './spans.js'

export type MediaKind = 'video' | 'image'

export interface FileRecord {
  id: string
  kind: MediaKind
  originalName: string
  sizeBytes: number
  meta: VideoMeta
  quality: QualityAssessment
}

export interface ConvertSettings {
  start: number
  end: number
  /** Kept ranges of the clip; `start`/`end` mirror the first/last span for old readers. */
  spans: Span[]
  speed: number
  fps: number
  fit: FitMode
  padColor: string
  crop: CropRect | null
  cropPos: number
  border: boolean
  /** Lowest WebP quality the encoder may use (unset = 30). Presets send 50. */
  minQ?: number
  /** Play the cuts forward, then backward. */
  boomerang?: boolean
  /** Keep see-through pixels and leave the space around a fitted clip empty. */
  transparent?: boolean
  /** Make one background colour see-through. */
  key?: { color: string; similarity: number }
  /** Images: remove a plain background from the edges inwards and outline the drawing in white. */
  cutOut?: boolean
  /** Images: flatten compression noise and tighten blurry lines. */
  cleanUp?: boolean
}

export interface ConvertRequest extends ConvertSettings {
  fileId: string
  /** Burned-in caption; `png` is the 512×512 bitmap from renderCaption(). */
  caption?: { text: string; pos: 'top' | 'bottom'; png: string }
}

/** Live projection from /api/estimate. All fields optional — server may reply busy/unknown/image. */
export interface EstimateResult {
  fits?: boolean
  keptSeconds?: number
  fps?: number
  effectiveFps?: number
  projectedKB?: number
  qNeeded?: number
  quality?: 'crisp' | 'good' | 'soft' | 'very soft'
  maxSeconds?: number
  busy?: boolean
  unknown?: boolean
  image?: boolean
}

export type JobStatus = 'running' | 'done' | 'error' | 'cancelled'

/**
 * Measured out of the encoded WebP by the server, not the settings we asked for.
 * This is the only evidence the UI may present as "within WhatsApp limits".
 */
export interface StickerSpec {
  width: number
  height: number
  frames: number
  fps: number
  duration: number
  sizeBytes: number
  ssim: number | null
  /** The file really has see-through pixels. */
  alpha?: boolean
}

export interface Job {
  id: string
  fileId: string
  status: JobStatus
  progress: number
  stage: string
  settings: ConvertSettings
  sizeBytes?: number
  webpBytes?: number
  webpFps?: number
  spec?: StickerSpec
  outMeta?: VideoMeta | null
  trayPath?: string | null
  error?: string
  fitSeconds?: number
}

export interface UploadProgress {
  key: string
  name: string
  progress: number
}

export interface StickerView {
  jobId: string
  fileId: string
  kind: MediaKind
  name: string
  sizeBytes?: number
  editable: boolean
  emojis: string[]
  spec?: StickerSpec
}

