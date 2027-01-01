import { convert, estimate, findMoments, suggestArtwork, watchJob, EncodeError, discardDraft, type JobEvent, type Moment } from './api.js'
import { capFps, MAX_STICKER_SEC, nextFitLength } from './budget.js'
import type { ConvertRequest, CropRect, FileRecord } from './types.js'

/** Long trades smoothness for seconds: busy footage keeps ~60–90% more at 15fps. */
export const LONG_FPS = 15
/** Budget failures shrink the preset window to what the encoder measured would fit. */
export const FIT_ATTEMPTS = 3

export function squareCrop(w: number, h: number): CropRect {
  const s = Math.min(w, h)
  return { w: s, h: s, x: Math.round((w - s) / 2), y: Math.round((h - s) / 2) }
}

export const needsFraming = (file: FileRecord): boolean =>
  Math.abs(file.meta.width / file.meta.height - 1) > 0.02

/** The upload may have see-through parts: a PNG, a GIF, a palette image. */
export const hasAlpha = (file: FileRecord): boolean => /^(rgba|bgra|argb|abgr|ya\d|yuva|gbrap|pal8)/.test(file.meta.pixFmt)

/**
 * A preset's request: the whole frame (letterboxed when not square), 1×, one window.
 * Presets trim rather than crush: q30 turned smooth skin into visible blocks, so they
 * ask for q50 as the floor and fit the length instead.
 */
export function presetRequest(file: FileRecord, fps: number, start: number, len: number): ConvertRequest {
  const framed = needsFraming(file)
  return {
    fileId: file.id, start, end: start + len, spans: [{ start, end: start + len }],
    speed: 1, fps, fit: framed ? 'contain' : 'cover', padColor: '#000000',
    crop: framed ? null : squareCrop(file.meta.width, file.meta.height), cropPos: 0.5, border: false,
    minQ: 50,
    ...(hasAlpha(file) ? { transparent: true } : {}),
  }
}

/**
 * Size a preset's window with the sampled estimate before the real encode: a full encode
 * that fails on the byte budget costs minutes on a small VM. No estimate → as is.
 */
export async function fitPresetLength(
  request: (len: number) => ConvertRequest,
  len: number,
  alive: () => boolean = () => true,
  tries = 3,
): Promise<number> {
  for (let tried = 0, waits = 0; tried < tries && alive();) {
    const e = await estimate(request(len)).catch(() => null)
    // One estimate per user at a time: an abandoned one takes a few seconds to clear.
    if (e?.busy && ++waits <= 20) { await new Promise(r => setTimeout(r, 500)); continue }
    tried++
    if (!e || e.fits !== false || e.maxSeconds == null) return len
    const next = nextFitLength(len, e.maxSeconds)
    if (next == null) return len
    len = next
  }
  return len
}

/**
 * Where a preset should start, and how long it can run there. How much fits depends on the
 * footage, and the lively part of a clip costs more than its opening: so size the opening
 * once, roughly (each estimate takes seconds), find the best window of that length, size
 * that, and look once more if it had to shrink.
 */
export async function fitBestMoment(
  request: (start: number, len: number) => ConvertRequest,
  duration: number,
  alive: () => boolean = () => true,
): Promise<{ start: number; len: number; moments: Moment[] }> {
  let start = 0
  let moments: Moment[] = []
  let len = await fitPresetLength(l => request(0, l), Math.max(0.5, Math.min(MAX_STICKER_SEC, duration)), alive, 1)
  for (let i = 0; i < 2 && alive(); i++) {
    const found = await findMoments(request(0, len))
    if (!found.length) {
      if (i === 0) len = await fitPresetLength(l => request(0, l), len, alive)
      break
    }
    moments = found
    start = found[0].start
    const want = found[0].end - found[0].start
    const at = start
    len = await fitPresetLength(l => request(at, l), want, alive)
    if (len >= want * 0.9) break
  }
  return { start, len, moments }
}

/** Apply artwork switches to a ConvertRequest, keeping transparency consistent with Editor. */
export function applyArtworkOptions(
  req: ConvertRequest,
  art?: { cutOut?: boolean; cleanUp?: boolean },
): ConvertRequest {
  if (!art?.cutOut && !art?.cleanUp) return req
  const next: ConvertRequest = { ...req }
  if (art.cutOut) {
    next.cutOut = true
    next.transparent = true
    delete next.key
  }
  if (art.cleanUp) next.cleanUp = true
  return next
}

/**
 * The Short preset with no editor open: fit, encode, and refit on a budget miss, exactly
 * as the editor does. Resolves the finished draft job; it becomes a sticker when it joins
 * a pack.
 */
export async function encodeShort(
  file: FileRecord,
  onProgress: (e: Pick<JobEvent, 'progress' | 'stage'>) => void,
  opts?: { autoArtwork?: boolean; suggest?: (id: string) => Promise<{ cutOut: boolean; cleanUp: boolean }> },
): Promise<string> {
  const fps = capFps(file.meta.fps)
  const duration = Math.max(file.meta.duration, 0.5)
  let art: { cutOut: boolean; cleanUp: boolean } = { cutOut: false, cleanUp: false }
  if (opts?.autoArtwork) {
    onProgress({ progress: 0, stage: 'checking artwork' })
    art = await (opts.suggest ?? suggestArtwork)(file.id).catch(() => ({ cutOut: false, cleanUp: false }))
  }
  const makeReq = (start: number, len: number): ConvertRequest =>
    applyArtworkOptions(presetRequest(file, fps, start, len), art)
  const best = file.kind === 'image'
    ? { start: 0, len: 1 }
    : await fitBestMoment((start, len) => makeReq(start, len), duration)
  const request = (len: number): ConvertRequest => makeReq(best.start, len)
  let len = best.len
  for (let attempt = 1; ; attempt++) {
    const jobId = await convert(request(len), true)
    try {
      await watchJob(jobId, onProgress)
      return jobId
    } catch (err) {
      void discardDraft(jobId)
      const next = err instanceof EncodeError && err.fitSeconds != null && attempt < FIT_ATTEMPTS
        ? nextFitLength(len, err.fitSeconds)
        : null
      if (next == null) throw err
      len = next
      onProgress({ progress: 0, stage: `too big — trying ${len.toFixed(1)}s` })
    }
  }
}
