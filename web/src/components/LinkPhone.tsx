import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { linkPhone, linkStatus, unlinkPhone } from '../api.js'
import { Icon } from '../icons.jsx'
import { ask, toast, toastError } from '../ui.jsx'

/**
 * Pair the Android app with this account, so clips shared from the phone's gallery land
 * in this staging shelf. A new link retires the previous phone's, so nothing is made
 * until it is asked for: opening this only shows whether a phone is linked.
 */
export default function LinkPhone({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<{ linked: boolean; since?: number } | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    linkStatus()
      .then(s => { if (live) setStatus(s) })
      .catch(err => { if (live) setError(err instanceof Error ? err.message : 'Could not check the link') })
    return () => { live = false }
  }, [])

  const makeLink = async (): Promise<void> => {
    if (status?.linked && !await ask({
      title: 'Link a different phone?',
      body: <p>The phone linked now stops being able to share clips here until it scans the new code.</p>,
      action: 'Make a new code',
    })) return
    setBusy(true)
    setError(null)
    try {
      const { link } = await linkPhone()
      setQr(await QRCode.toDataURL(link, { margin: 1, width: 320, color: { dark: '#12312a', light: '#ffffff' } }))
      setStatus({ linked: true, since: Date.now() })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create a link')
    } finally {
      setBusy(false)
    }
  }

  const unlink = async (): Promise<void> => {
    if (!await ask({
      title: 'Unlink the phone?',
      body: <p>It can no longer share clips into your account. You can link it again at any time.</p>,
      action: 'Unlink',
      danger: true,
    })) return
    try {
      await unlinkPhone()
      setStatus({ linked: false })
      setQr(null)
      toast('Phone unlinked')
    } catch (err) {
      toastError(err, 'Could not unlink the phone')
    }
  }

  const since = status?.since ? new Date(status.since).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null

  return (
    <div className="drawer-scrim" onClick={onClose}>
      <aside className="drawer link-drawer" onClick={e => e.stopPropagation()}>
        <button className="icon-btn drawer-close" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" /></button>
        <h2><Icon name="phone" /> Link your phone</h2>
        {error && <div className="warn-line">✗ {error}</div>}
        {qr ? (
          <div className="install-cols">
            <div className="qr-col">
              <img className="qr" src={qr} alt="Scan with your phone camera" />
            </div>
            <div className="handoff-col">
              <ol className="handoff">
                <li><b>Scan the code</b> with your phone’s camera and open it in StickerForge.</li>
                <li>In your gallery, <b>Share</b> a clip (or several) and pick <b>StickerForge</b>.</li>
                <li>They show up in <b>Staging</b> on the pack you have open. <b>Add all as Short</b> turns them into stickers.</li>
              </ol>
              <p className="handoff-note">This code is shown once. It only lets that phone upload into your account.</p>
            </div>
          </div>
        ) : (
          <div className="link-status">
            {status == null && !error && <p className="muted">Checking…</p>}
            {status && (
              <>
                <p>
                  {status.linked
                    ? <><b>A phone is linked</b>{since ? ` (since ${since})` : ''}. Share a clip from its gallery to StickerForge and it lands in Staging.</>
                    : <>No phone is linked yet. Linking lets the StickerForge app on your phone send clips from its gallery straight into Staging.</>}
                </p>
                <div className="empty-actions">
                  <button className={`btn ${status.linked ? 'btn-ghost' : 'btn-primary'}`} disabled={busy} onClick={() => void makeLink()}>
                    {busy ? 'Making a code…' : status.linked ? 'Link a different phone' : 'Show a code to scan'}
                  </button>
                  {status.linked && <button className="btn btn-ghost" onClick={() => void unlink()}>Unlink</button>}
                </div>
              </>
            )}
          </div>
        )}
      </aside>
    </div>
  )
}
