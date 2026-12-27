import { useState } from 'react'
import StickerPreview from './StickerPreview.jsx'
import { SpecBadge } from './StickerSpec.jsx'
import EmojiPicker from './EmojiPicker.jsx'
import { stickerDownloadUrl } from '../api.js'
import type { StickerView } from '../types.js'
import { matchesQuery, displayName } from '../flow.js'
import { Icon } from '../icons.jsx'
import LoadFailed from './LoadFailed.jsx'

export { matchesQuery }

export default function StickerLibrary({
  stickers,
  packsByJob,
  onBack,
  onDelete,
  onSetEmojis,
  loading = false,
  failed = false,
  onRetry,
}: {
  stickers: StickerView[]
  loading?: boolean
  /** Nothing loaded and the fetch failed: offer a retry instead of placeholders. */
  failed?: boolean
  onRetry: () => void
  packsByJob: Record<string, string[]>   // jobId → names of packs containing it
  onBack: () => void
  onDelete: (s: StickerView) => void
  onSetEmojis: (jobId: string, emojis: string[]) => void
}) {
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const shown = stickers.filter(s => matchesQuery(s, q, packsByJob[s.jobId] ?? []))

  return (
    <main className="content">
      <div className="toolbar">
        <button className="btn btn-ghost btn-sm" onClick={onBack}><Icon name="back" /> Packs</button>
        {stickers.length > 0 && (
          <>
            <input
              className="search"
              placeholder="search stickers, emojis, packs…"
              value={q}
              onChange={e => setQ(e.target.value)}
            />
            <span className="switch-label">{shown.length} of {stickers.length}</span>
          </>
        )}
      </div>

      {loading && failed && <LoadFailed what="stickers" onRetry={onRetry} />}

      {loading && !failed && (
        <div className="grid" aria-busy="true">
          {[0, 1, 2, 3, 4, 5].map(i => (
            <div key={i} className="card skel-card">
              <div className="thumb square skeleton" />
              <div className="card-body"><span className="skel-line" style={{ width: '65%' }} /></div>
            </div>
          ))}
        </div>
      )}

      {!loading && stickers.length === 0 && (
        <div className="empty-state">
          <div className="empty-box">
            <div className="empty-icon"><Icon name="grid" /></div>
            <h2>No stickers <em>yet</em></h2>
            <p>cut one from any clip and it lives here · reusable in every pack</p>
            <div className="empty-actions">
              <button className="btn btn-primary" onClick={onBack}><Icon name="back" /> Back to packs</button>
            </div>
          </div>
        </div>
      )}

      {stickers.length > 0 && shown.length === 0 && (
        <div className="empty-state">
          <div className="empty-box">
            <div className="empty-icon"><Icon name="search" /></div>
            <h2>No match</h2>
            <p>nothing called “{q}” in your {stickers.length} sticker{stickers.length === 1 ? '' : 's'}</p>
            <div className="empty-actions">
              <button className="btn btn-ghost" onClick={() => setQ('')}><Icon name="x" /> Clear search</button>
            </div>
          </div>
        </div>
      )}

      <div className="grid">
        {shown.map(s => {
          const packs = packsByJob[s.jobId] ?? []
          return (
            <div key={s.jobId} className="card">
              <div className="thumb square">
                <StickerPreview jobId={s.jobId} className="thumb-cover" />
                <span className="sticker-emoji">{s.emojis.join('')}</span>
                {!s.editable && <span className="status-chip locked" title="Source deleted at build"><Icon name="lock" label="Locked" /></span>}
              </div>
              <div className="card-body">
                <div className="card-name" title={s.name}>{displayName(s.name)}</div>
                <div className="meta-line">
                  {packs.length === 0 ? 'in no pack' : `in ${packs.join(', ')}`}
                </div>
                <SpecBadge spec={s.spec} />
                {editing === s.jobId && (
                  <EmojiPicker value={s.emojis} onChange={e => { if (e.length) onSetEmojis(s.jobId, e) }} />
                )}
                <div className="card-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => setEditing(editing === s.jobId ? null : s.jobId)}>
                    {editing === s.jobId ? 'Done' : 'Emoji'}
                  </button>
                  <a className="btn btn-ghost btn-sm" href={stickerDownloadUrl(s.jobId)} download title="Download this sticker (.webp)" aria-label="Download this sticker"><Icon name="download" /></a>
                  <button className="btn btn-ghost btn-sm" onClick={() => onDelete(s)}>Delete</button>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </main>
  )
}
