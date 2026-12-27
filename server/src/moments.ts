import { frameDiff, movingStep } from './loop.js'
import { hardCuts, isBlank } from './seams.js'

// Where in a clip the sticker should come from: the liveliest stretch that also loops
// back on itself. Works on the same 16×16 whole-clip fingerprints as the seams.

/** Longest stretch of a source searched. Decoding an hour of film to pick 3s is not worth it. */
export const MOMENT_SEARCH_SEC = 180
/** A shorter window is worth it for a better loop, down to this share of what fits. */
const MIN_SHARE = 0.65
const START_STEP_SEC = 0.1

export interface Moment {
  start: number
  end: number
  /** The end carries on into the start with no more than a tiny hitch. */
  loops: boolean
  score: number
}

/**
 * The best few windows of at most `maxLen` seconds, best first, none mostly covering
 * another. Empty when the whole clip already fits: there is nothing to choose, and
 * trimming a finished meme would cut its joke.
 */
export function findMoments(prints: Uint8Array[], fps: number, maxLen: number, count = 3): Moment[] {
  const total = prints.length
  const maxN = Math.floor(maxLen * fps + 1e-6)
  if (fps <= 0 || maxN < 2 || total <= maxN + Math.round(0.3 * fps)) return []
  const minN = Math.max(2, Math.round(maxN * MIN_SHARE))

  // Running sums, so the motion, blank frames and cuts of any window are two lookups.
  const cuts = new Set(hardCuts(prints))
  const motion = [0], blanks = [0], shots = [0]
  prints.forEach((f, i) => {
    // A cut is one huge step, not action: counted as motion it made every edit "lively".
    motion.push(motion[i] + (i && !cuts.has(i) ? frameDiff(f, prints[i - 1]) : 0))
    blanks.push(blanks[i] + (isBlank(f) ? 1 : 0))
    shots.push(shots[i] + (cuts.has(i) ? 1 : 0))
  })
  const blank = (i: number): boolean => blanks[i + 1] - blanks[i] > 0
  const step = Math.max(1, Math.round(START_STEP_SEC * fps))
  const base = Math.max(movingStep(prints), 0.75)

  // "Lively" is relative to this clip. The 90th percentile keeps one burst from making
  // everything else look dead.
  const energies: number[] = []
  for (let s = 0; s + minN <= total; s += step) energies.push((motion[s + minN] - motion[s + 1]) / minN)
  energies.sort((a, b) => a - b)
  const lively = Math.max(energies[Math.floor(energies.length * 0.9)] ?? 0, 0.5)

  const found: Moment[] = []
  for (let s = 0; s + minN <= total; s += step) {
    if (blank(s)) continue
    let best: Moment | null = null
    for (let e = s + minN; e <= Math.min(total, s + maxN); e++) {
      const n = e - s
      if (blank(e - 1) || blanks[e] - blanks[s] > n * 0.1) continue
      // The frame that would have come next against the one the loop shows instead.
      const cost = e < total
        ? frameDiff(prints[e], prints[s])
        : Math.max(0, frameDiff(prints[e - 1], prints[s]) - base) + 0.6 * base
      const off = cost / base
      const energy = Math.min(1, (motion[e] - motion[s + 1]) / n / lively)
      const loop = 1 / (1 + Math.max(0, off - 1) / 2)
      const inside = Math.min(2, shots[e] - shots[s + 1])
      // Ties go to the earlier window: a steady clip still starts where it starts.
      const score = 0.5 * energy + 0.35 * loop + 0.15 * (n / maxN) - 0.15 * inside - 0.02 * (s / total)
      if (!best || score > best.score) best = { start: s / fps, end: e / fps, loops: off <= 1.25, score }
    }
    if (best) found.push(best)
  }

  const picked: Moment[] = []
  for (const m of found.sort((a, b) => b.score - a.score)) {
    const covered = picked.some(p => Math.min(p.end, m.end) - Math.max(p.start, m.start) > 0.3 * (m.end - m.start))
    if (covered) continue
    picked.push(m)
    if (picked.length === count) break
  }
  const r = (x: number): number => Math.round(x * 1000) / 1000
  return picked.map(m => ({ ...m, start: r(m.start), end: r(m.end), score: r(m.score) }))
}
