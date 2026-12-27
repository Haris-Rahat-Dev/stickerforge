import type { PackSummary } from '../api.js'
import { Icon } from '../icons.jsx'
import LoadFailed from './LoadFailed.jsx'

export default function PacksHome({
  packs,
  onOpen,
  onNew,
  onRename,
  onDelete,
  onOpenStickers,
  onLinkPhone,
  loading = false,
  failed = false,
  onRetry,
}: {
  packs: PackSummary[]
  /** First fetch still in flight: placeholders, never a false "no packs". */
  loading?: boolean
  /** Nothing loaded and the fetch failed: offer a retry instead of placeholders. */
  failed?: boolean
  onRetry: () => void
  onOpen: (code: string) => void
  onNew: () => void
  onRename: (code: string) => void
  onDelete: (code: string) => void
  onOpenStickers?: () => void
  onLinkPhone?: () => void
}) {
  if (loading && failed) return <main className="content"><LoadFailed what="packs" onRetry={onRetry} /></main>
  if (loading) {
    return (
      <main className="content" aria-busy="true">
        <div className="toolbar">
          <span className="skel-line" style={{ width: 120 }} />
          <span className="skel-line" style={{ width: 100 }} />
        </div>
        <div className="grid">
          {[0, 1, 2].map(i => (
            <div key={i} className="card pack-card skel-card">
              <div className="thumb square skeleton" />
              <div className="card-body">
                <span className="skel-line" style={{ width: '70%' }} />
                <span className="skel-line" style={{ width: '45%' }} />
              </div>
            </div>
          ))}
        </div>
      </main>
    )
  }

  if (packs.length === 0) {
    return (
      <main className="empty" onClick={onNew}>
        <div className="empty-box">
          <div className="empty-icon"><Icon name="box" /></div>
          <h2>No packs <em>yet</em></h2>
          <p>a pack is 3–30 stickers, ready for WhatsApp</p>
          <div className="empty-steps"><span><Icon name="plus" /> Start your first pack</span></div>
        </div>
      </main>
    )
  }

  return (
    <main className="content">
      <div className="toolbar">
        <button className="btn btn-primary" onClick={onNew}><Icon name="plus" /> New pack</button>
        {onOpenStickers && (
          <button className="btn btn-ghost" onClick={onOpenStickers}>All stickers</button>
        )}
        {onLinkPhone && (
          <button className="btn btn-ghost" onClick={onLinkPhone} title="Share clips from your phone's gallery straight into StickerForge"><Icon name="phone" /> Link phone</button>
        )}
        <span className="switch-label">{packs.length} pack{packs.length === 1 ? '' : 's'}</span>
      </div>
      <div className="grid">
        {packs.map(p => (
          <div key={p.code} className="card pack-card" onClick={() => onOpen(p.code)}>
            <div className="thumb square pack-tray">
              {/* The tray only exists once a pack is built; asking earlier 404s. */}
              {p.built && p.stickers && p.stickers.length > 0
                ? <img className="thumb-cover fade-img" src={`/api/pack/${p.code}/file/tray.png`} alt="" decoding="async"
                    onLoad={e => e.currentTarget.classList.add('is-ready')}
                    onError={e => { e.currentTarget.classList.add('is-ready'); e.currentTarget.style.visibility = 'hidden' }} />
                : <div className="pack-tray-empty"><Icon name="box" /></div>}
              <span
                className={`status-chip ${p.stale ? 'encoding' : p.built ? 'inpack' : 'review'}`}
                title={p.stale ? 'Changed since the last build — rebuild so the phone gets it' : undefined}
              >
                {p.stale ? 'Rebuild' : p.built ? '✓ Built' : 'Draft'}
              </span>
            </div>
            <div className="card-body">
              <div className="card-name" title={p.name}>{p.name}</div>
              <div className="meta-line">
                {p.ready} sticker{p.ready === 1 ? '' : 's'}
                {p.ready < 3 && <> · need {3 - p.ready} more</>}
                {p.builtAt && <> · built {new Date(p.builtAt).toLocaleDateString()}</>}
              </div>
              <div className="card-actions">
                <button className="btn btn-ghost btn-sm"
                  onClick={e => { e.stopPropagation(); onRename(p.code) }}>Rename</button>
                <button className="btn btn-ghost btn-sm"
                  onClick={e => { e.stopPropagation(); onDelete(p.code) }}>Delete</button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </main>
  )
}
