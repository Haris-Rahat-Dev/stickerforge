import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { packDownloadUrl, type PackManifest } from '../api.js'
import type { StickerView } from '../types.js'
import { PackVerdict } from './StickerSpec.jsx'
import { Icon } from '../icons.jsx'

export default function InstallDrawer({
  manifest,
  stickers = [],
  building,
  buildProgress,
  onClose,
  onRebuild,
}: {
  manifest: PackManifest & { code: string }
  stickers?: StickerView[]
  building?: boolean
  buildProgress?: { progress: number; stage: string } | null
  onClose: () => void
  onRebuild?: () => void
}) {
  const [qr, setQr] = useState<string | null>(null)
  const deepLink = `stickerforge://pack/${manifest.code}`

  useEffect(() => {
    QRCode.toDataURL(deepLink, {
      margin: 1,
      width: 320,
      color: { dark: '#12312a', light: '#ffffff' },
    })
      .then(setQr)
      .catch(() => setQr(null))
  }, [deepLink])

  return (
    <div className="drawer-scrim" onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()}>
        <button className="icon-btn drawer-close" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" /></button>
        <div className="install-head">
          <h2><Icon name="check" /> <em>{manifest.name}</em> is ready · {manifest.stickers.length} stickers</h2>
          {onRebuild && (
            <div className="install-actions">
              <button className="btn" onClick={onRebuild} disabled={building}>
                {building ? 'Rebuilding…' : <><Icon name="refresh" /> Rebuild</>}
              </button>
              {building && buildProgress && (
                <span className="muted" style={{ fontSize: 13 }}>
                  {buildProgress.stage} · {Math.round(buildProgress.progress * 100)}%
                </span>
              )}
            </div>
          )}
        </div>
        <PackVerdict stickers={stickers} />
        <div className="install-cols">
          <div className="qr-col">
            {qr ? <img className="qr" src={qr} alt="Scan to open in Android app" /> : <div className="qr placeholder" />}
            <div className="qr-code-text">Pack code <code>{manifest.code}</code></div>
          </div>
          <div className="handoff-col">
            <div className="sticker-row">
              {manifest.stickers.map(s => (
                <div key={s.image_file} className="sticker-cell">
                  <img src={`/api/pack/${manifest.code}/file/${s.image_file}`} alt="" />
                  <span>{s.emojis[0]}</span>
                </div>
              ))}
            </div>

            <div className="install-downloads">
              <a className="btn btn-primary" href={packDownloadUrl(manifest.code, 'wastickers')} download>
                <Icon name="download" /> Download .wastickers (iPhone &amp; Android)
              </a>
              <a className="btn btn-ghost btn-sm" href={packDownloadUrl(manifest.code, 'zip')} download>
                <Icon name="download" /> .zip
              </a>
            </div>

            <ol className="handoff">
              <li><b>On iPhone or Android (no custom app needed):</b> download the <b>.wastickers</b> file, tap it to open in <b>Sticker Maker</b>, and tap <b>Add to WhatsApp</b>.</li>
              <li><b>Using the StickerForge Android app:</b> scan the QR (or enter the pack code), tap <b>Load pack</b>, then <b>Add to WhatsApp</b>.</li>
            </ol>
            <p className="handoff-note">Using a private host? Make sure your phone can reach this server before scanning the QR.</p>
          </div>
        </div>
      </aside>
    </div>
  )
}
