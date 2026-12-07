import React, { useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import SignIn from './components/SignIn.jsx'
import { authRequired, onAuth, type AuthUser } from './auth.js'
import { ErrorBoundary, UiHost } from './ui.jsx'
// Fonts ship with the app: no request leaves the host, and it works with no internet.
import '@fontsource/anton/400.css'
import '@fontsource-variable/archivo/wght.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import './styles.css'

function Root() {
  // Cookie mode: no Firebase config at build time — open the app immediately.
  const [user, setUser] = useState<AuthUser | null | undefined>(
    authRequired ? undefined : { uid: 'cookie', email: null, displayName: null }
  )
  useEffect(() => {
    if (!authRequired) return
    return onAuth(setUser)
  }, [])
  if (user === undefined) return <main className="empty"><div className="empty-box">Loading…</div></main>
  return user ? <App /> : <SignIn />
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>
    <UiHost />
  </React.StrictMode>
)
