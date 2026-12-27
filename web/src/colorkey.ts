// The editor's live preview of "Remove a colour". The arithmetic is ffmpeg's colorkey
// filter, which does the real removal, so what disappears here disappears in the sticker.

/** Mirrors KEY_BLEND in server/src/convert.ts. */
const KEY_BLEND = 0.08

export const hexToRgb = (hex: string): [number, number, number] =>
  [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]

/** How visible a colour stays (0–1) once `key` is removed. */
export function keyAlpha(r: number, g: number, b: number, key: [number, number, number], similarity: number): number {
  const dr = r - key[0], dg = g - key[1], db = b - key[2]
  const diff = Math.sqrt((dr * dr + dg * dg + db * db) / (255 * 255 * 3))
  return Math.min(1, Math.max(0, (diff - similarity) / KEY_BLEND))
}

export function applyKey(px: Uint8ClampedArray, key: [number, number, number], similarity: number): void {
  for (let i = 0; i < px.length; i += 4) px[i + 3] = px[i + 3] * keyAlpha(px[i], px[i + 1], px[i + 2], key, similarity)
}

/** The commonest colour around a picture's edge: the best first guess at its backdrop. */
export function edgeColor(px: Uint8ClampedArray, w: number, h: number): string {
  const buckets = new Map<number, [number, number, number, number]>()
  const add = (x: number, y: number): void => {
    const i = (y * w + x) * 4
    const id = (px[i] >> 5 << 6) | (px[i + 1] >> 5 << 3) | (px[i + 2] >> 5)
    const b = buckets.get(id) ?? [0, 0, 0, 0]
    b[0] += px[i]; b[1] += px[i + 1]; b[2] += px[i + 2]; b[3]++
    buckets.set(id, b)
  }
  // The left, right and top edges: the bottom one is usually the subject.
  for (let y = 0; y < h; y++) { add(0, y); add(w - 1, y) }
  for (let x = 0; x < w; x++) add(x, 0)
  const top = [...buckets.values()].sort((a, b) => b[3] - a[3])[0] ?? [0, 0, 0, 1]
  return '#' + top.slice(0, 3).map(v => Math.round(v / top[3]).toString(16).padStart(2, '0')).join('')
}
