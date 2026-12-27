/** `ids` with `id` moved to index `to` (clamped). The same array when nothing moves. */
export function moveTo(ids: string[], id: string, to: number): string[] {
  const from = ids.indexOf(id)
  const at = Math.min(ids.length - 1, Math.max(0, to))
  if (from < 0 || from === at) return ids
  const next = ids.filter(x => x !== id)
  next.splice(at, 0, id)
  return next
}

/** Where an arrow, Home or End key sends the item at `at`; null for any other key. */
export function keyTarget(key: string, at: number, count: number): number | null {
  if (key === 'ArrowLeft' || key === 'ArrowUp') return at - 1
  if (key === 'ArrowRight' || key === 'ArrowDown') return at + 1
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}
