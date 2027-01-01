import React, { useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import SignIn from './components/SignIn.jsx'
import { authRequired, ensureGuestSession, onAuth, type AuthUser } from './auth.js'
import { ErrorBoundary, UiHost } from './ui.jsx'
// Fonts ship with the app: no request leaves the host, and it works with no internet.
import '@fontsource-variable/fredoka/wght.css'
import '@fontsource-variable/nunito/wght.css'
// Not a UI font: captions are drawn onto the sticker in it (caption.ts).
import '@fontsource/anton/400.css'
import './styles.css'

const COOKIE_USER: AuthUser = { uid: 'cookie', email: null, displayName: null, isAnonymous: true }

function Root() {
  // Cookie mode: no Firebase config at build time — open the app immediately.
  const [user, setUser] = useState<AuthUser | null | undefined>(authRequired ? undefined : COOKIE_USER)
  // If Firebase Anonymous sign-in is disabled on the project, fall back to the full SignIn wall.
  const [guestDisabled, setGuestDisabled] = useState(false)

  useEffect(() => {
    if (!authRequired) return
    return onAuth(next => {
      if (next) { setUser(next); return }
      setUser(null)
      if (!guestDisabled) {
        void ensureGuestSession().catch(() => setGuestDisabled(true))
      }
    })
  }, [guestDisabled])

  if (user === undefined || (user === null && !guestDisabled)) {
    return <main className="empty"><div className="empty-box">Loading…</div></main>
  }
  return user ? <App user={user} /> : <SignIn />
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>
    <UiHost />
  </React.StrictMode>
)
