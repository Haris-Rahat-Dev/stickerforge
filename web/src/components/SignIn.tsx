import { useState } from 'react'
import { signInWithGoogle, signInWithEmail, registerWithEmail, type AuthActionResult } from '../auth.js'
import { claimGuestAccount } from '../api.js'
import { Icon } from '../icons.jsx'

export default function SignIn({
  guestMode = false,
  onClose,
  onSignedIn,
}: {
  /** True when opened as an optional upgrade overlay from a guest session. */
  guestMode?: boolean
  onClose?: () => void
  onSignedIn?: (claimedPacks: number) => void
}) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [isNew, setIsNew] = useState(guestMode)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = async (fn: () => Promise<AuthActionResult>): Promise<void> => {
    setBusy(true); setError(null)
    try {
      const res = await fn()
      let claimedPacks = 0
      if (res.claimGuestToken) {
        const merged = await claimGuestAccount(res.claimGuestToken).catch(() => null)
        claimedPacks = merged?.claimed.packs ?? 0
      }
      onSignedIn?.(claimedPacks)
      onClose?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sign in failed')
    } finally {
      setBusy(false)
    }
  }

  const box = (
    <div className="empty-box signin-box" onClick={e => e.stopPropagation()}>
      {onClose && (
        <button className="btn btn-ghost btn-sm signin-close" type="button" onClick={onClose} aria-label="Close">
          <Icon name="x" />
        </button>
      )}
      <div className="empty-icon"><Icon name="bolt" /></div>
      <h2>{guestMode ? <>Save your <em>packs</em></> : <>Sign in to <em>StickerForge</em></>}</h2>
      <p>
        {guestMode
          ? 'Sign in to keep your packs and stickers synced across browsers and devices.'
          : 'your packs follow you to any device'}
      </p>

      <button className="btn btn-primary" disabled={busy} onClick={() => void run(signInWithGoogle)}>
        Continue with Google
      </button>

      <form
        className="signin-form"
        onSubmit={e => {
          e.preventDefault()
          void run(() => (isNew ? registerWithEmail : signInWithEmail)(email, password))
        }}
      >
        <input type="email" required placeholder="you@example.com" autoComplete="email"
          value={email} onChange={e => setEmail(e.target.value)} />
        <input type="password" required minLength={6} placeholder="password"
          autoComplete={isNew ? 'new-password' : 'current-password'}
          value={password} onChange={e => setPassword(e.target.value)} />
        <button className="btn" type="submit" disabled={busy}>
          {isNew ? 'Create account' : 'Sign in'}
        </button>
      </form>

      <button className="btn btn-ghost btn-sm" type="button" onClick={() => setIsNew(v => !v)}>
        {isNew ? 'I already have an account' : 'Create an account'}
      </button>

      {error && <div className="warn-line">✗ {error}</div>}
    </div>
  )

  if (onClose) {
    return (
      <div className="signin-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Sign in">
        {box}
      </div>
    )
  }

  return <main className="empty">{box}</main>
}
