// Drawings on a plain background → stickers: "Clean up" and "Cut out", for still images.
// The rest of the encoder is ffmpeg filters, but ffmpeg cannot follow a background inwards
// from the picture's edges, so this works on raw pixels. The result is a PNG that takes the
// upload's place for the normal framing, caption and encode.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { framingFilters, overlayFilter, wantsAlpha } from './convert.js'
import { encodeSignal } from './webp.js'
import { SAFE_INPUT } from './probe.js'
import type { ConvertSettings, CropRect } from './types.js'

export interface Raw {
  width: number
  height: number
  /** RGBA, straight alpha. */
  data: Buffer
}

/** Twice the sticker's canvas for stills: room to sharpen, still quick on a small server. */
const WORK_SIZE = 1024
/** Animated clips run at the sticker's own 512px canvas so multi-frame cut-outs stay fast. */
export const ANIM_WORK_SIZE = 512
/** How far (RGB distance) a pixel may be from the backdrop and still be backdrop: JPEG noise. */
const TOLERANCE = 40
/** The white outline, in working pixels (at 1024px). */
const OUTLINE = 15
/** Outlines this close to each other (each side) join up: no slits between neighbouring lines. */
const JOIN = 6
/** See-through pockets smaller than this are leaks through a gap in a line, not background. */
const POCKET = 3000
/** Lone marks smaller than this are compression specks. */
const SPECK = 12
/** Share of the picture's border that must be one colour to call it a plain background. */
const PLAIN_BORDER = 0.7
/** Share of an edge's contrast its steepest step carries; blown-up small art measures 0.13–0.16. */
const SOFT_EDGE = 0.19

export interface Box { left: number; right: number; top: number; bottom: number }
export interface CutOutOpts {
  outline?: number
  join?: number
  pocket?: number
  speck?: number
  backdrop?: [number, number, number]
}

const ANIM_CUTOUT: CutOutOpts = { outline: 8, join: 3, pocket: 750, speck: 4 }

/** The server answers everyone from one thread, so long pixel loops let others in between. */
const breathe = (): Promise<void> => new Promise(resolve => {
  encodeSignal.getStore()?.throwIfAborted()
  setImmediate(resolve)
})
const ROWS_PER_TURN = 64

function ffmpeg(args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const signal = encodeSignal.getStore()
    const p = spawn('ffmpeg', ['-v', 'error', ...args], { ...(signal ? { signal } : {}), timeout: 60_000, killSignal: 'SIGKILL' })
    const out: Buffer[] = []
    let err = ''
    p.stdout.on('data', (d: Buffer) => out.push(d))
    p.stderr.on('data', d => { err += d })
    p.stdin.on('error', () => { /* ffmpeg's own exit code says what went wrong */ })
    p.on('error', reject)
    p.on('close', code => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-300)}`)))
    p.stdin.end(input)
  })
}

/** An image (or frame 1 of a clip, or its cropped part) with its long side at `workSize`. */
export async function readArtwork(inputPath: string, crop: CropRect | null, workSize = WORK_SIZE): Promise<Raw> {
  const cropF = crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : ''
  // Scaled premultiplied, as in convert.ts. PAM is raw pixels with the size in a header.
  const pam = await ffmpeg([...SAFE_INPUT, '-i', inputPath, '-vf',
    `${cropF}format=gbrap,premultiply=inplace=1,scale=${workSize}:${workSize}:force_original_aspect_ratio=decrease:flags=lanczos,unpremultiply=inplace=1,format=rgba`,
    '-frames:v', '1', '-c:v', 'pam', '-f', 'image2pipe', 'pipe:1'])
  const end = pam.indexOf('ENDHDR\n')
  const head = pam.subarray(0, Math.max(0, end)).toString('latin1')
  const width = Number(/WIDTH (\d+)/.exec(head)?.[1])
  const height = Number(/HEIGHT (\d+)/.exec(head)?.[1])
  const data = Buffer.from(pam.subarray(end + 7))
  if (end < 0 || !width || !height || data.length < width * height * 4) throw new Error('Could not read this image')
  return { width, height, data }
}

interface Backdrop { color: [number, number, number]; share: number }

/** The most common colour around the picture's border, and how much of the border it covers. */
function backdropOf({ width, height, data }: Raw): Backdrop {
  const border: number[] = []
  for (let x = 0; x < width; x++) border.push(x, (height - 1) * width + x)
  for (let y = 1; y < height - 1; y++) border.push(y * width, y * width + width - 1)
  const channel = (c: number): number => {
    const seen = border.filter(i => data[i * 4 + 3] >= 128).map(i => data[i * 4 + c]).sort((a, b) => a - b)
    return seen.length ? seen[seen.length >> 1] : 255
  }
  const color: Backdrop['color'] = [channel(0), channel(1), channel(2)]
  const plain = border.filter(i => distance(data, i, color) < TOLERANCE).length
  return { color, share: plain / border.length }
}

/** 0 for a see-through pixel: it is background whatever colour hides in it. */
function distance(data: Buffer, i: number, [r, g, b]: Backdrop['color']): number {
  const o = i * 4
  if (data[o + 3] < 128) return 0
  return Math.hypot(data[o] - r, data[o + 1] - g, data[o + 2] - b)
}

/** Flood from `seeds` over pixels `open` accepts, marking `seen`; returns what it covered. */
function flood(width: number, height: number, seeds: Iterable<number>, seen: Uint8Array, open: (i: number) => boolean): number[] {
  const found: number[] = []
  const visit = (i: number): void => { if (!seen[i] && open(i)) { seen[i] = 1; found.push(i) } }
  for (const i of seeds) visit(i)
  for (let n = 0; n < found.length; n++) {
    const i = found[n]
    const x = i % width
    if (x > 0) visit(i - 1)
    if (x < width - 1) visit(i + 1)
    if (i >= width) visit(i - width)
    if (i < width * (height - 1)) visit(i + width)
  }
  return found
}

function* borderOf(width: number, height: number): Generator<number> {
  for (let x = 0; x < width; x++) { yield x; yield (height - 1) * width + x }
  for (let y = 0; y < height; y++) { yield y * width; yield y * width + width - 1 }
}

/** Distance from every pixel to the nearest marked one (exact, Felzenszwalb & Huttenlocher). */
async function distanceTo(marked: Uint8Array, width: number, height: number): Promise<Float32Array> {
  const FAR = 1e9
  const out = new Float32Array(width * height)
  for (let i = 0; i < out.length; i++) out[i] = marked[i] ? 0 : FAR
  const size = Math.max(width, height)
  const f = new Float64Array(size)
  const hull = new Int32Array(size)
  const cut = new Float64Array(size + 1)
  const line = (start: number, step: number, n: number): void => {
    for (let q = 0; q < n; q++) f[q] = out[start + q * step]
    let k = 0
    hull[0] = 0; cut[0] = -Infinity; cut[1] = Infinity
    for (let q = 1; q < n; q++) {
      let s = 0
      do {
        const v = hull[k]
        s = (f[q] + q * q - f[v] - v * v) / (2 * (q - v))
      } while (s <= cut[k] && --k >= 0)
      k++
      hull[k] = q; cut[k] = s; cut[k + 1] = Infinity
    }
    k = 0
    for (let q = 0; q < n; q++) {
      while (cut[k + 1] < q) k++
      out[start + q * step] = (q - hull[k]) ** 2 + f[hull[k]]
    }
  }
  for (let x = 0; x < width; x++) { if (x % ROWS_PER_TURN === 0) await breathe(); line(x, width, height) }
  for (let y = 0; y < height; y++) { if (y % ROWS_PER_TURN === 0) await breathe(); line(y * width, 1, width) }
  for (let i = 0; i < out.length; i++) out[i] = Math.sqrt(out[i])
  return out
}

/**
 * Remove the background that touches the picture's edges and draw a white outline around
 * what is left, returning the padded canvas + non-empty bounding box so multi-frame
 * animations can trim every frame to their shared union box without jitter.
 */
export async function cutOutFrame(
  src: Raw,
  opts: CutOutOpts = {},
): Promise<{ frame: Raw; box: Box; color: Backdrop['color'] }> {
  const outline = opts.outline ?? OUTLINE
  const join = opts.join ?? JOIN
  const pocketCap = opts.pocket ?? POCKET
  const speckCap = opts.speck ?? SPECK
  let color = opts.backdrop
  if (!color) {
    const bd = backdropOf(src)
    if (bd.share < PLAIN_BORDER) {
      throw new Error('Cut out needs a plain background, and this picture has none. Try Remove a colour, or crop closer.')
    }
    color = bd.color
  }
  // Room for the outline of a drawing that runs to the picture's edge.
  const room = outline + join + 2
  const width = src.width + room * 2
  const height = src.height + room * 2
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < src.height; y++) {
    src.data.copy(data, ((y + room) * width + room) * 4, y * src.width * 4, (y + 1) * src.width * 4)
  }

  await breathe()
  const outside = new Uint8Array(width * height)
  flood(width, height, borderOf(width, height), outside, i => distance(data, i, color) < TOLERANCE)
  const art = new Uint8Array(width * height)
  const checked = Uint8Array.from(outside)
  let kept = 0
  for (let i = 0; i < art.length; i++) {
    if (checked[i]) continue
    const part = flood(width, height, [i], checked, () => true)
    if (part.length < speckCap) continue
    kept += part.length
    for (const p of part) art[p] = 1
  }
  if (!kept) throw new Error('There is nothing to cut out: the whole picture is background.')

  // The outline: grown past its width, small pockets filled, then shrunk back to it. What
  // the shrinking does not reopen is a gap too narrow to be background.
  const far = await distanceTo(art, width, height)
  const reached = new Uint8Array(width * height)
  const beyond = (i: number): boolean => far[i] > outline + join
  flood(width, height, borderOf(width, height), reached, beyond)
  const background = Uint8Array.from(reached)
  for (let i = 0; i < far.length; i++) {
    if (reached[i] || !beyond(i)) continue
    const pocket = flood(width, height, [i], reached, beyond)
    if (pocket.length >= pocketCap) for (const p of pocket) background[p] = 1
  }
  const depth = await distanceTo(background, width, height)

  await breathe()
  let left = width, right = 0, top = height, bottom = 0
  for (let i = 0; i < art.length; i++) {
    const o = i * 4
    const alpha = Math.min(1, Math.max(0, depth[i] - join + 0.5))
    // Background under the outline turns white, keeping a line's soft edge where it has one.
    // See-through art is laid on the same white.
    const ink = art[i] ? data[o + 3] / 255 : data[o + 3] < 128 ? 0 : Math.min(1, distance(data, i, color) / TOLERANCE)
    for (let c = 0; c < 3; c++) data[o + c] = Math.round(255 + (data[o + c] - 255) * ink)
    data[o + 3] = Math.round(alpha * 255)
    if (!alpha) continue
    const x = i % width, y = (i - x) / width
    if (x < left) left = x
    if (x > right) right = x
    if (y < top) top = y
    if (y > bottom) bottom = y
  }
  return { frame: { width, height, data }, box: { left, right, top, bottom }, color }
}

/** Crop `frame` to `box` and center it in a square with an 8/512 clear margin all round. */
export function trimToBox({ width, data }: Raw, { left, right, top, bottom }: Box): Raw {
  const w = right - left + 1, h = bottom - top + 1
  const side = Math.ceil(Math.max(w, h) * 512 / 496)
  const out = Buffer.alloc(side * side * 4)
  const dx = (side - w) >> 1, dy = (side - h) >> 1
  for (let y = 0; y < h; y++) {
    const from = ((top + y) * width + left) * 4
    data.copy(out, ((dy + y) * side + dx) * 4, from, from + w * 4)
  }
  return { width: side, height: side, data: out }
}

/**
 * Remove the background that touches the picture's edges, put a white outline around what is
 * left, and trim to it as a square. The same colour inside the drawing (eyes, teeth) stays.
 */
export async function cutOut(src: Raw): Promise<Raw> {
  const { frame, box } = await cutOutFrame(src)
  return trimToBox(frame, box)
}

/** Gaussian blur of four interleaved channels. */
async function blur(src: Float32Array, width: number, height: number, sigma: number): Promise<Float32Array> {
  const r = Math.ceil(sigma * 2.5)
  const k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)))
  const sum = k.reduce((a, b) => a + b, 0)
  const pass = async (from: Float32Array, across: boolean): Promise<Float32Array> => {
    const to = new Float32Array(from.length)
    for (let y = 0; y < height; y++) {
      if (y % ROWS_PER_TURN === 0) await breathe()
      for (let x = 0; x < width; x++) {
        let a = 0, b = 0, c = 0, d = 0
        for (let j = -r; j <= r; j++) {
          const px = across ? Math.min(width - 1, Math.max(0, x + j)) : x
          const py = across ? y : Math.min(height - 1, Math.max(0, y + j))
          const o = (py * width + px) * 4
          const w = k[j + r]
          a += from[o] * w; b += from[o + 1] * w; c += from[o + 2] * w; d += from[o + 3] * w
        }
        const o = (y * width + x) * 4
        to[o] = a / sum; to[o + 1] = b / sum; to[o + 2] = c / sum; to[o + 3] = d / sum
      }
    }
    return to
  }
  return pass(await pass(src, true), false)
}

const luma = (r: number, g: number, b: number): number => 0.299 * r + 0.587 * g + 0.114 * b

/**
 * A Kuwahara filter: each pixel takes the mean of the calmest of the four squares it is a
 * corner of. Noise in flat areas averages out and blurry edges become steep, which suits
 * drawings; on a photo it looks painted. Colours are weighted by alpha throughout.
 */
async function calmest(src: Float32Array, width: number, height: number, reach: number): Promise<Float32Array> {
  const W = width + 1
  // Summed areas of r, g, b (alpha-weighted), alpha, luma and luma².
  const sums = Array.from({ length: 6 }, () => new Float64Array(W * (height + 1)))
  const row = new Float64Array(6)
  for (let y = 0; y < height; y++) {
    if (y % ROWS_PER_TURN === 0) await breathe()
    row.fill(0)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const a = src[o + 3]
      const l = a > 0 ? luma(src[o], src[o + 1], src[o + 2]) / a : 0
      row[0] += src[o]; row[1] += src[o + 1]; row[2] += src[o + 2]; row[3] += a; row[4] += l * a; row[5] += l * l * a
      const at = (y + 1) * W + x + 1
      for (let s = 0; s < 6; s++) sums[s][at] = sums[s][at - W] + row[s]
    }
  }
  const out = Float32Array.from(src)
  for (let y = 0; y < height; y++) {
    if (y % ROWS_PER_TURN === 0) await breathe()
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      if (src[o + 3] <= 0) continue
      let best = Infinity, p0 = 0, p1 = 0, p2 = 0, p3 = 0, area = 1
      for (let q = 0; q < 4; q++) {
        const x0 = Math.max(0, q & 1 ? x : x - reach), x1 = Math.min(width, (q & 1 ? x + reach : x) + 1)
        const y0 = Math.max(0, q & 2 ? y : y - reach), y1 = Math.min(height, (q & 2 ? y + reach : y) + 1)
        const a = y0 * W + x0, b = y0 * W + x1, c = y1 * W + x0, d = y1 * W + x1
        const alpha = sums[3][d] - sums[3][b] - sums[3][c] + sums[3][a]
        if (alpha <= 0) continue
        const mean = (sums[4][d] - sums[4][b] - sums[4][c] + sums[4][a]) / alpha
        const spread = (sums[5][d] - sums[5][b] - sums[5][c] + sums[5][a]) / alpha - mean * mean
        if (spread < best) { best = spread; p0 = a; p1 = b; p2 = c; p3 = d; area = alpha }
      }
      if (best === Infinity) continue
      for (let ch = 0; ch < 3; ch++) out[o + ch] = (sums[ch][p3] - sums[ch][p1] - sums[ch][p2] + sums[ch][p0]) / area * src[o + 3]
    }
  }
  return out
}

/** Flatten compression noise and tighten blurry lines. Transparency is left as it was. */
export async function cleanUp({ width, height, data }: Raw): Promise<Raw> {
  const src = new Float32Array(data.length)
  for (let o = 0; o < data.length; o += 4) {
    const a = data[o + 3] / 255
    src[o] = data[o] * a; src[o + 1] = data[o + 1] * a; src[o + 2] = data[o + 2] * a; src[o + 3] = a
  }
  const calm = await calmest(src, width, height, 3)
  // A light blur rounds the filter's stair-steps; the unsharp mask then takes the blur back out.
  const smooth = await blur(calm, width, height, 1.2)
  const wide = await blur(smooth, width, height, 2.5)
  const out = Buffer.from(data)
  for (let o = 0; o < out.length; o += 4) {
    if (!data[o + 3] || smooth[o + 3] <= 0 || wide[o + 3] <= 0) continue
    for (let c = 0; c < 3; c++) {
      const v = smooth[o + c] / smooth[o + 3]
      const sharp = v + (v - wide[o + c] / wide[o + 3])
      // Near-black and near-white settle on black and white.
      out[o + c] = Math.min(255, Math.max(0, Math.round((sharp - 7) * 255 / 238)))
    }
  }
  return { width, height, data: out }
}

/** How steep the picture's strong edges are: 1 is a one-pixel step, towards 0 is blur. */
export function edgeSteepness({ width, height, data }: Raw): number {
  const REACH = 8
  const steep: number[] = []
  const line = new Float32Array(width)
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x++) { const o = (y * width + x) * 4; line[x] = luma(data[o], data[o + 1], data[o + 2]) }
    for (let x = REACH; x < width - REACH; x++) {
      const step = Math.abs(line[x + 1] - line[x])
      if (step < 8) continue
      let lo = 255, hi = 0, top = 0
      for (let j = x - REACH; j < x + REACH; j++) {
        lo = Math.min(lo, line[j]); hi = Math.max(hi, line[j]); top = Math.max(top, Math.abs(line[j + 1] - line[j]))
      }
      if (hi - lo >= 100 && step === top) steep.push(step / (hi - lo))
    }
  }
  steep.sort((a, b) => a - b)
  return steep.length >= 20 ? steep[steep.length >> 1] : 1
}

/**
 * What to suggest for a picture. Both only on a plain background: that is where a cut-out
 * works, and what sets a drawing apart from a photo, which Clean up would make look painted.
 */
export function inspectArtwork(raw: Raw): { cutOut: boolean; cleanUp: boolean } {
  const plain = backdropOf(raw).share >= 0.95
  // Already see-through: nothing left to remove.
  const clear = raw.data[3] < 128
  return { cutOut: plain && !clear, cleanUp: plain && edgeSteepness(raw) < SOFT_EDGE }
}

/**
 * Apply the picture's switches ahead of the encode. Returns what to encode in the upload's
 * place, with the settings already used up taken out; without a switch, exactly what it got.
 */
export async function prepareArtwork(inputPath: string, settings: ConvertSettings, dir: string): Promise<{ inputPath: string; settings: ConvertSettings }> {
  if (!settings.cutOut && !settings.cleanUp) return { inputPath, settings }
  let raw = await readArtwork(inputPath, settings.crop)
  if (settings.cleanUp) raw = await cleanUp(raw)
  if (settings.cutOut) raw = await cutOut(raw)
  const png = path.join(dir, 'artwork.png')
  await ffmpeg(['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${raw.width}x${raw.height}`, '-i', 'pipe:0', '-frames:v', '1', png], raw.data)
  const { cutOut: cut, cleanUp: _clean, key, ...rest } = settings
  return {
    inputPath: png,
    settings: {
      ...rest,
      crop: null,
      ...(cut ? { fit: 'contain' as const, transparent: true } : key ? { key } : {}),
    },
  }
}

const POSE_SIDE = 16
/** Tight match so alternating reaction-GIF poses merge and denoise, while real motion stays distinct. */
const POSE_MEAN_MAX = 2.5
const POSE_PEAK_MAX = 14

function posePrint({ width, height, data }: Raw): Uint8Array {
  const out = new Uint8Array(POSE_SIDE * POSE_SIDE * 3)
  for (let py = 0; py < POSE_SIDE; py++) {
    const y0 = Math.floor(py * height / POSE_SIDE)
    const y1 = Math.max(y0 + 1, Math.floor((py + 1) * height / POSE_SIDE))
    for (let px = 0; px < POSE_SIDE; px++) {
      const x0 = Math.floor(px * width / POSE_SIDE)
      const x1 = Math.max(x0 + 1, Math.floor((px + 1) * width / POSE_SIDE))
      let r = 0, g = 0, b = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * width + x) * 4
          r += data[o]; g += data[o + 1]; b += data[o + 2]; n++
        }
      }
      const o = (py * POSE_SIDE + px) * 3
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n)
    }
  }
  return out
}

function samePose(a: Uint8Array, b: Uint8Array): boolean {
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i])
    if (d > POSE_PEAK_MAX) return false
    sum += d
  }
  return sum / a.length <= POSE_MEAN_MAX
}

function averageFrames(list: Raw[]): Raw {
  if (list.length === 1) return list[0]
  const { width, height } = list[0]
  const len = width * height * 4
  const sums = new Uint32Array(len)
  for (const f of list) {
    for (let i = 0; i < len; i++) sums[i] += f.data[i]
  }
  const out = Buffer.alloc(len)
  const n = list.length
  for (let i = 0; i < len; i++) out[i] = Math.round(sums[i] / n)
  return { width, height, data: out }
}

/**
 * Group non-consecutive repeated poses (e.g. two-pose reaction GIFs) and average each
 * group's pixels. That removes compression noise and avoids re-running Kuwahara /
 * distance-transform on identical poses.
 */
export function clusterPoses(frames: Raw[]): { groups: number[][]; averages: Raw[] } {
  const prints: Uint8Array[] = []
  const groups: number[][] = []
  for (let i = 0; i < frames.length; i++) {
    const p = posePrint(frames[i])
    let hit = -1
    for (let g = 0; g < prints.length; g++) {
      if (frames[groups[g][0]].width === frames[i].width &&
          frames[groups[g][0]].height === frames[i].height &&
          samePose(prints[g], p)) {
        hit = g
        break
      }
    }
    if (hit >= 0) {
      groups[hit].push(i)
    } else {
      prints.push(p)
      groups.push([i])
    }
  }
  const averages = groups.map(idxs => averageFrames(idxs.map(i => frames[i])))
  return { groups, averages }
}

/**
 * Clean up and/or cut out every frame of an animated clip. Repeated poses are averaged
 * and processed once; when cutting out, all frames are trimmed to their shared union
 * bounding box so the drawing never jitters or changes scale between frames.
 */
export async function processAnimatedArtwork(
  frames: Raw[],
  opts: { cutOut?: boolean; cleanUp?: boolean },
  onProgress?: (fraction: number) => void,
): Promise<Raw[]> {
  if (!frames.length || (!opts.cutOut && !opts.cleanUp)) return frames
  const { groups, averages } = clusterPoses(frames)
  let color: Backdrop['color'] | undefined
  if (opts.cutOut) {
    const bd = backdropOf(averages[0])
    if (bd.share < PLAIN_BORDER) {
      throw new Error('Cut out needs a plain background, and this clip has none. Try Remove a colour, or crop closer.')
    }
    color = bd.color
  }

  const processed: Raw[] = []
  const boxes: Box[] = []
  for (let i = 0; i < averages.length; i++) {
    await breathe()
    let cur = averages[i]
    if (opts.cleanUp) cur = await cleanUp(cur)
    if (opts.cutOut) {
      const cut = await cutOutFrame(cur, { ...ANIM_CUTOUT, backdrop: color })
      processed.push(cut.frame)
      boxes.push(cut.box)
    } else {
      processed.push(cur)
    }
    onProgress?.((i + 1) / averages.length)
  }

  let finalPoses = processed
  if (opts.cutOut && boxes.length) {
    const union: Box = {
      left: Math.min(...boxes.map(b => b.left)),
      right: Math.max(...boxes.map(b => b.right)),
      top: Math.min(...boxes.map(b => b.top)),
      bottom: Math.max(...boxes.map(b => b.bottom)),
    }
    finalPoses = processed.map(f => trimToBox(f, union))
  }

  const result = new Array<Raw>(frames.length)
  for (let g = 0; g < groups.length; g++) {
    for (const idx of groups[g]) result[idx] = finalPoses[g]
  }
  return result
}

/** Write a processed RGBA frame into a 512×512 sticker PNG, applying framing and caption. */
export async function writeStickerFramePng(
  raw: Raw,
  outPath: string,
  settings: Pick<ConvertSettings, 'fit' | 'padColor' | 'cropPos' | 'border' | 'transparent' | 'key'> & { cutOut?: boolean },
  overlayPath?: string | null,
): Promise<void> {
  const effective = settings.cutOut
    ? { ...settings, fit: 'contain' as const, transparent: true, key: undefined }
    : settings
  const filters = framingFilters(effective)
  const graph = overlayPath
    ? [...SAFE_INPUT, '-i', overlayPath, '-filter_complex', `[0:v]${filters}[s];[s][1:v]${overlayFilter(wantsAlpha(effective))}[out]`, '-map', '[out]']
    : ['-vf', filters]
  await ffmpeg([
    '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${raw.width}x${raw.height}`, '-i', 'pipe:0',
    ...graph, '-frames:v', '1', '-compression_level', '1', outPath,
  ], raw.data)
}
