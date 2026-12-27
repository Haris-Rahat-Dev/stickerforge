import { spawn } from 'node:child_process'
import { SAFE_INPUT } from './probe.js'
import type { ColorKey, ConvertSettings, FitMode, MediaKind } from './types.js'

/** How soft the edge of a removed colour is. The editor's live preview uses the same figure. */
const KEY_BLEND = 0.08

/** Whether these settings make a see-through sticker. */
export const wantsAlpha = (s: Pick<ConvertSettings, 'transparent' | 'key'>): boolean => !!(s.transparent || s.key)

/** The sticker's framing: buildFilters, or its see-through twin. */
export function framingFilters(s: Pick<ConvertSettings, 'fit' | 'padColor' | 'cropPos' | 'border' | 'transparent' | 'key'>): string {
  return wantsAlpha(s) ? alphaFilters(s.fit, s.cropPos, s.border, s.key) : buildFilters(s.fit, s.padColor, s.cropPos, s.border)
}

function alphaFilters(fit: FitMode, cropPos: number, border: boolean, key?: ColorKey): string {
  const pos = Math.min(1, Math.max(0, cropPos ?? 0.5))
  const S = border ? 460 : 512
  const keyed = key ? `format=rgba,colorkey=0x${key.color.replace('#', '')}:${key.similarity}:${KEY_BLEND},` : ''
  // Scaling straight alpha mixes the hidden colour of see-through pixels into the edge, a
  // coloured halo. Premultiplied, those pixels weigh nothing.
  const scale = (how: string): string =>
    `${keyed}format=gbrap,premultiply=inplace=1,scale=${S}:${S}${how}:flags=lanczos,unpremultiply=inplace=1,format=rgba`
  const inset = border ? ',pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0' : ''
  switch (fit) {
    case 'contain':
      return `${scale(':force_original_aspect_ratio=decrease')},pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0`
    case 'stretch':
      return `${scale('')}${inset}`
    case 'cover':
    default:
      return `${scale(':force_original_aspect_ratio=increase')},crop=${S}:${S}:(iw-${S})*${pos}:(ih-${S})*${pos}${inset}`
  }
}

/** Lays the caption over the framed picture; see-through stickers must stay so. */
export const overlayFilter = (alpha: boolean): string => alpha ? 'overlay=0:0:format=rgb,format=rgba' : 'overlay=0:0'

export function buildFilters(fit: FitMode, padColor = '#000000', cropPos = 0.5, border = false): string {
  const pos = Math.min(1, Math.max(0, cropPos ?? 0.5))
  const S = border ? 460 : 512
  const whitePad = border ? ',pad=512:512:(ow-iw)/2:(oh-ih)/2:color=white' : ''
  switch (fit) {
    case 'contain': {
      const c = (padColor || '#000000').replace('#', '')
      return `scale=${S}:${S}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=0x${c}${whitePad},format=yuv420p`
    }
    case 'stretch':
      return `scale=${S}:${S}:flags=lanczos${whitePad},format=yuv420p`
    case 'cover':
    default:
      return `scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos,crop=${S}:${S}:(iw-${S})*${pos}:(ih-${S})*${pos}${whitePad},format=yuv420p`
  }
}

/**
 * WhatsApp's tray icon: a 96×96 PNG (24–512px, ≤50KB) of the sticker as it ships —
 * same crop, fit and border. ffmpeg's `thumbnail` picks the most representative of the
 * opening frames, so a fade-in or a black first frame doesn't become the pack's icon.
 * A still has no timeline for `fps` to sample, so it is framed as-is.
 */
export function extractTray(inputPath: string, trayPath: string, s: ConvertSettings, kind: MediaKind, overlayPath: string | null = null): Promise<void> {
  const first = s.spans[0] ?? { start: s.start, end: s.end }
  const look = Math.max(0.1, Math.min(3, first.end - first.start))
  const pick = kind === 'video' ? 'fps=10,thumbnail=30,' : ''
  const cropF = s.crop ? `crop=${s.crop.w}:${s.crop.h}:${s.crop.x}:${s.crop.y},` : ''
  const framed = `${pick}${cropF}${framingFilters(s)}`
  // The tray is the sticker as it ships, so the caption is on it too.
  const filter = overlayPath
    ? [...SAFE_INPUT, '-i', overlayPath, '-filter_complex', `[0:v]${framed}[s];[s][1:v]${overlayFilter(wantsAlpha(s))},scale=96:96:flags=lanczos[out]`, '-map', '[out]']
    : ['-vf', `${framed},scale=96:96:flags=lanczos`]
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', [
      '-ss', String(Math.max(0, first.start)), '-t', String(look),
      ...SAFE_INPUT,
      '-i', inputPath,
      ...filter,
      '-frames:v', '1', '-y', trayPath,
    ], { timeout: 60_000, killSignal: 'SIGKILL' })
    p.on('close', () => resolve())
    p.on('error', () => resolve())
  })
}
