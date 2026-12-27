import { useState } from 'react'
import StickerPreview from './StickerPreview.jsx'
import { matchesQuery, displayName } from '../flow.js'
import type { StickerView } from '../types.js'
import { Icon } from '../icons.jsx'
import LoadFailed from './LoadFailed.jsx'

export default function StickerPicker({
  stickers,
  exclude,
  onPick,
  onClose,
  loading = false,
  failed = false,
  onRetry,
}: {
  stickers: StickerView[]
  loading?: boolean
  failed?: boolean
  onRetry: () => void
  exclude: string[]          // jobIds already in this pack
  onPick: (jobId: string) => void
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const available = stickers.filter(s => !exclude.includes(s.jobId) && matchesQuery(s, q, []))

  return (
    <div className="drawer-scrim" onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()}>
        <button className="icon-btn drawer-close" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" /></button>
        <h2>Add an existing <em>sticker</em></h2>
        <input className="search" placeholder="search…" value={q} onChange={e => setQ(e.target.value)} />
        {!loading && available.length === 0 && <p className="meta-line">nothing else to add</p>}
        {loading && failed && <LoadFailed what="stickers" onRetry={onRetry} />}
        <div className="grid" aria-busy={loading && !failed}>
          {loading && !failed && [0, 1, 2, 3].map(i => (
            <div key={i} className="card skel-card"><div className="thumb square skeleton" /></div>
          ))}
          {available.map(s => (
            <div key={s.jobId} className="card" onClick={() => onPick(s.jobId)}>
              <div className="thumb square">
                <StickerPreview jobId={s.jobId} className="thumb-cover" />
                <span className="sticker-emoji">{s.emojis.join('')}</span>
              </div>
              <div className="card-body"><div className="card-name" title={s.name}>{displayName(s.name)}</div></div>
            </div>
          ))}
        </div>
      </aside>
    </div>
  )
}
