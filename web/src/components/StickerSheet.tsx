import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import StickerPreview from './StickerPreview.jsx'
import { SpecBadge } from './StickerSpec.jsx'
import EmojiPicker from './EmojiPicker.jsx'
import { useReorderFlip } from '../flip.js'
import { keyTarget, moveTo } from '../reorder.js'
import { stickerDownloadUrl } from '../api.js'
import type { StickerView } from '../types.js'
import { Icon } from '../icons.jsx'
import { displayName } from '../flow.js'

const MIN = 3
const MAX = 30
/** Holding a tile this near the top or bottom of the window scrolls the page. */
const EDGE_PX = 70

interface Grip { id: string; el: HTMLElement; x0: number; y0: number; scroll0: number; x: number; y: number; over: string | null; raf: number }

export default function StickerSheet({ stickers: saved, onReorder, onFineTune, onReplace, onRemove, onAddMedia, onAddExisting, trayJobId = null, onSetTray, onSetEmojis }: {
  stickers: StickerView[]
  onReorder: (jobIds: string[]) => void | Promise<void>
  /** The chosen tray sticker; null means the build uses the first one. */
  trayJobId?: string | null
  onSetTray?: (jobId: string) => void
  onSetEmojis?: (jobId: string, emojis: string[]) => void
  onFineTune: (s: StickerView) => void
  onReplace: (s: StickerView) => void
  onRemove: (s: StickerView) => void
  onAddMedia?: () => void
  onAddExisting?: () => void
}) {
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [said, setSaid] = useState('')
  const [emojiFor, setEmojiFor] = useState<string | null>(null)
  // The new order shows at once and is dropped when the save settles: by then `saved` has
  // it, or the save failed and the old order is the true one.
  const [order, setOrder] = useState<string[] | null>(null)
  const saves = useRef(0)
  const place = (id: string): number => { const i = order?.indexOf(id) ?? -1; return i < 0 ? MAX : i }
  const stickers = order ? [...saved].sort((a, b) => place(a.jobId) - place(b.jobId)) : saved
  const ids = stickers.map(s => s.jobId)

  const tray = stickers.some(s => s.jobId === trayJobId) ? trayJobId : stickers[0]?.jobId ?? null
  const gridRef = useRef<HTMLDivElement>(null)
  const captureFlip = useReorderFlip(gridRef, ids.join(','))

  const move = (id: string, to: number): void => {
    const next = moveTo(ids, id, to)
    if (next === ids) return
    captureFlip()
    setOrder(next)
    setSaid(`Moved to position ${next.indexOf(id) + 1} of ${next.length}`)
    const save = ++saves.current
    void Promise.resolve(onReorder(next)).finally(() => { if (saves.current === save) setOrder(null) })
  }

  // Mouse: native drag of the whole tile; dropping on a tile takes its place.
  const dropOn = (targetJobId: string): void => {
    if (dragging && dragging !== targetJobId) move(dragging, ids.indexOf(targetJobId))
    setDragging(null)
    setOver(null)
  }

  // Touch has no native drag, so the grip carries the tile itself: with a finger, a pen or
  // the mouse. It follows the pointer, and the tile underneath is where it will land.
  const grip = useRef<Grip | null>(null)
  const carry = (): void => {
    const g = grip.current
    if (!g) return
    const pull = g.y < EDGE_PX ? g.y - EDGE_PX : Math.max(0, g.y - (window.innerHeight - EDGE_PX))
    if (pull) window.scrollBy(0, pull / 5)
    g.el.style.transform = `translate(${g.x - g.x0}px, ${g.y - g.y0 + window.scrollY - g.scroll0}px)`
    const under = document.elementsFromPoint(g.x, g.y)
      .map(el => el.closest<HTMLElement>('[data-flip-key]')?.dataset.flipKey)
      .find(id => id && id !== g.id) ?? null
    if (under !== g.over) { g.over = under; setOver(under) }
    g.raf = requestAnimationFrame(carry)
  }
  const lift = (e: React.PointerEvent<HTMLButtonElement>, id: string): void => {
    const el = e.currentTarget.closest<HTMLElement>('[data-flip-key]')
    if (e.button !== 0 || !el || grip.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    // A finished entrance animation still holds the tile's transform.
    el.getAnimations().forEach(a => a.cancel())
    grip.current = { id, el, x0: e.clientX, y0: e.clientY, scroll0: window.scrollY, x: e.clientX, y: e.clientY, over: null, raf: 0 }
    setDragging(id)
    carry()
  }
  const release = (drop: boolean): void => {
    const g = grip.current
    if (!g) return
    grip.current = null
    cancelAnimationFrame(g.raf)
    // Measured where the finger left it, so it glides from there into its new place.
    if (drop && g.over) move(g.id, ids.indexOf(g.over))
    g.el.style.transform = ''
    setDragging(null)
    setOver(null)
  }
  useEffect(() => () => { if (grip.current) cancelAnimationFrame(grip.current.raf) }, [])

  // Moving a tile in the page drops keyboard focus; put it back on the same grip.
  const refocus = useRef<string | null>(null)
  const orderKey = ids.join(',')
  useLayoutEffect(() => {
    if (!refocus.current) return
    gridRef.current?.querySelector<HTMLElement>(`[data-flip-key="${refocus.current}"] .grip`)?.focus()
    refocus.current = null
  }, [orderKey])
  const onGripKey = (e: React.KeyboardEvent, id: string): void => {
    const to = keyTarget(e.key, ids.indexOf(id), ids.length)
    if (to == null) return
    e.preventDefault()
    if (moveTo(ids, id, to) === ids) return
    refocus.current = id
    move(id, to)
  }

  const shortfall = Math.max(0, MIN - stickers.length)
  const empty = stickers.length === 0

  return (
    <section className="sheet">
      <div className="sheet-label">
        {stickers.length} of {MAX} stickers
        {shortfall > 0 && <span className="muted"> · WhatsApp needs {shortfall} more</span>}
      </div>

      {empty && (
        <div className="empty-state sheet-empty">
          <div className="empty-box">
            <div className="empty-icon"><Icon name="scissors" /></div>
            <h2>No stickers yet</h2>
            <p>Add a video or image, or drop one anywhere on this page.</p>
            {onAddMedia && (
              <div className="empty-actions">
                <button className="btn btn-primary" onClick={onAddMedia}><Icon name="plus" /> Add media</button>
                {onAddExisting && <button className="btn btn-ghost" onClick={onAddExisting}><Icon name="copy" /> Add existing</button>}
              </div>
            )}
          </div>
        </div>
      )}

      <span className="sr-only" role="status">{said}</span>
      <div className="grid sheet-grid" ref={gridRef}>
        {stickers.map((s, i) => (
          <div
            key={s.jobId}
            data-flip-key={s.jobId}
            className={`card sticker-tile${dragging === s.jobId ? (grip.current ? ' lifted' : ' dragging') : ''}${over === s.jobId ? ' drop-target' : ''}`}
            draggable
            onDragStart={e => { if (grip.current) e.preventDefault(); else setDragging(s.jobId) }}
            onDragEnd={() => { setDragging(null); setOver(null) }}
            onDragOver={e => { e.preventDefault(); if (dragging && dragging !== s.jobId) setOver(s.jobId) }}
            onDrop={e => { e.preventDefault(); dropOn(s.jobId) }}
          >
            <div className="thumb square">
              <StickerPreview jobId={s.jobId} className="thumb-cover" />
              <button
                type="button"
                className="sticker-emoji emoji-btn"
                title="Emojis WhatsApp searches this sticker by — tap to change"
                onClick={() => setEmojiFor(emojiFor === s.jobId ? null : s.jobId)}
              >{s.emojis.join('')}</button>
              {stickers.length > 1 && (
                <button
                  type="button"
                  className="grip"
                  title="Drag to reorder, or use the arrow keys"
                  aria-label={`Move ${displayName(s.name)}, position ${i + 1} of ${stickers.length}. Use the arrow keys.`}
                  onPointerDown={e => lift(e, s.jobId)}
                  onPointerMove={e => { if (grip.current) { grip.current.x = e.clientX; grip.current.y = e.clientY } }}
                  onPointerUp={() => release(true)}
                  onPointerCancel={() => release(false)}
                  onKeyDown={e => onGripKey(e, s.jobId)}
                ><Icon name="grip" /></button>
              )}
              {s.jobId === tray && <span className="tray-chip" title="The pack's icon in WhatsApp"><Icon name="star" /> Pack icon</span>}
              {!s.editable && <span className="status-chip locked" title="The original was deleted when the pack was built"><Icon name="lock" label="Locked" /></span>}
            </div>
            <div className="card-body">
              <div className="card-name" title={s.name}>{displayName(s.name)}</div>
              <SpecBadge spec={s.spec} />
              {!s.editable && <div className="meta-line">Locked — the original was deleted at build</div>}
              {emojiFor === s.jobId && onSetEmojis && (
                <EmojiPicker value={s.emojis} onChange={e => { if (e.length) onSetEmojis(s.jobId, e) }} />
              )}
              <div className="card-actions">
                {s.editable
                  ? <button className="btn btn-ghost btn-sm" onClick={() => onFineTune(s)}>Fine-tune</button>
                  : <button className="btn btn-ghost btn-sm" onClick={() => onReplace(s)}>Replace</button>}
                <button className="btn btn-ghost btn-sm" onClick={() => onRemove(s)}>Remove</button>
                {onSetTray && s.jobId !== tray && (
                  <button className="btn btn-ghost btn-sm" onClick={() => onSetTray(s.jobId)} title="Use this sticker as the pack's icon"><Icon name="star" /> Use as icon</button>
                )}
                <a className="btn btn-ghost btn-sm" href={stickerDownloadUrl(s.jobId)} download title="Download this sticker (.webp)" aria-label="Download this sticker"><Icon name="download" /></a>
              </div>
            </div>
          </div>
        ))}
        {Array.from({ length: shortfall }, (_, i) => (
          <div key={`slot-${i}`} className="card slot-empty">
            <div className="thumb square"><span className="slot-hint">Empty slot</span></div>
          </div>
        ))}
      </div>
    </section>
  )
}
