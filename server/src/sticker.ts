import fs from 'node:fs'
import type { FileRecord, Job, MediaKind, Pack, StickerSpec } from './types.js'

export interface StickerView {
  jobId: string
  fileId: string
  kind: MediaKind
  name: string
  sizeBytes?: number
  /** True while the original upload is still on disk. Re-cropping needs it. */
  editable: boolean
  emojis: string[]
  /** Measured from the encoded WebP once it exists; absent for a sticker never encoded. */
  spec?: StickerSpec
}

// Editability is derived, never stored. Building a pack deletes its sources, which is
// what locks its stickers; uploads made afterwards stay editable until the next build.
export function isEditable(job: Job, source: FileRecord | undefined): boolean {
  return !!source && fs.existsSync(source.path)
}

export const DEFAULT_EMOJI = '😂'

// One emoji: a short string with a pictograph or flag in it ("❤️", "👍🏽", "🇵🇰"), never words.
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u

// WhatsApp accepts 1–3 emojis per sticker and rejects a manifest that breaks that.
// Enforced here rather than only in the picker, because the route accepts arbitrary JSON
// and the editor now takes typed emojis.
export function normaliseEmojis(input: unknown): string[] {
  const list = Array.isArray(input) ? input : []
  const clean = [...new Set(list
    .filter((e): e is string => typeof e === 'string')
    .map(e => e.trim())
    .filter(e => e.length > 0 && e.length <= 16 && EMOJI.test(e)))]
    .slice(0, 3)
  return clean.length > 0 ? clean : [DEFAULT_EMOJI]
}

/**
 * Everything a build writes into the manifest WhatsApp reads. A built pack whose current
 * signature differs from the one stored at build time is stale: the phone has an older copy.
 */
export function packSignature(pack: Pick<Pack, 'name' | 'publisher' | 'trayJobId' | 'jobIds'>, emojisOf: (jobId: string) => unknown): string {
  return JSON.stringify({
    n: pack.name,
    p: pack.publisher,
    t: pack.trayJobId,
    s: pack.jobIds.map(id => [id, normaliseEmojis(emojisOf(id))]),
  })
}

export function stickerView(job: Job, source: FileRecord | undefined): StickerView {
  return {
    jobId: job.id,
    fileId: job.fileId,
    kind: job.kind,
    name: source?.originalName ?? job.name ?? `sticker-${job.id.slice(0, 8)}`,
    sizeBytes: job.webpBytes ?? job.sizeBytes,
    editable: isEditable(job, source),
    emojis: normaliseEmojis(job.emojis),
    ...(job.spec ? { spec: job.spec } : {}),
  }
}

/**
 * Whether another sticker was cut from the same source. Two trims of one clip share an
 * upload, so deleting it for one would lock the other (and leave a pack rebuild nothing
 * to re-encode from if its cached WebP is ever missing).
 */
export const sourceSharedBy = (jobs: Iterable<Pick<Job, 'id' | 'fileId'> & { status?: Job['status'] }>, fileId: string, exceptJobIds: Iterable<string>): boolean => {
  const except = new Set(exceptJobIds)
  for (const j of jobs) {
    // A failed or cancelled encode made no sticker. It stays in memory until restart, and
    // counting it kept the clip (and its sticker's "editable") after the pack was built.
    if (j.status === 'error' || j.status === 'cancelled') continue
    if (j.fileId === fileId && !except.has(j.id)) return true
  }
  return false
}

// Membership is deduped by jobId, not fileId. The old fileId dedupe existed to heal
// packs where fine-tuning left a stale job behind; replace-in-place now handles that
// explicitly, and keying on fileId wrongly collapses two legitimate trims of one source.
export const dedupeMembership = (jobIds: string[]): string[] => [...new Set(jobIds)]
