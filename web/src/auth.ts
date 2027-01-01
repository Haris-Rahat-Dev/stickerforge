import { initializeApp } from 'firebase/app'
import {
  getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut,
  signInAnonymously, linkWithPopup, linkWithCredential, EmailAuthProvider,
  type Auth,
} from 'firebase/auth'

export interface AuthUser {
  uid: string
  email: string | null
  displayName: string | null
  isAnonymous: boolean
}

export interface AuthActionResult {
  /** Non-null when an anonymous guest signed into an existing account and needs server-side pack merge. */
  claimGuestToken?: string
}

const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {}

// Build-time: if web Firebase config is missing, skip the SDK and rely on cookie auth.
export const authRequired = Boolean(
  env.VITE_FIREBASE_API_KEY &&
  env.VITE_FIREBASE_PROJECT_ID &&
  env.VITE_FIREBASE_APP_ID
)

let auth: Auth | null = null
let cachedIdToken: string | null = null

if (authRequired) {
  const app = initializeApp({
    apiKey: env.VITE_FIREBASE_API_KEY,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
    projectId: env.VITE_FIREBASE_PROJECT_ID,
    appId: env.VITE_FIREBASE_APP_ID,
  })
  auth = getAuth(app)
  onAuthStateChanged(auth, () => { void refreshCachedToken() })
  setInterval(() => { void refreshCachedToken() }, 50 * 60 * 1000)
}

async function refreshCachedToken(): Promise<void> {
  const u = auth?.currentUser
  cachedIdToken = u ? await u.getIdToken() : null
}

export const onAuth = (cb: (u: AuthUser | null) => void): (() => void) => {
  if (!auth) {
    cb({ uid: 'cookie', email: null, displayName: null, isAnonymous: true })
    return () => {}
  }
  return onAuthStateChanged(auth, u =>
    cb(u ? { uid: u.uid, email: u.email, displayName: u.displayName, isAnonymous: u.isAnonymous } : null))
}

/** Start a frictionless anonymous Firebase guest session so visitors don't hit a login wall. */
export const ensureGuestSession = async (): Promise<void> => {
  if (!auth || auth.currentUser) return
  await signInAnonymously(auth)
  await refreshCachedToken()
}

function isAlreadyInUse(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? ''
  return code === 'auth/credential-already-in-use' || code === 'auth/email-already-in-use'
}

/**
 * Continue with Google: if currently a guest, link in-place (preserving the exact uid and
 * all packs with zero migration). If that Google account already exists elsewhere, sign
 * into it and return the old guest token so the server merges any guest packs into it.
 */
export const signInWithGoogle = async (): Promise<AuthActionResult> => {
  if (!auth) throw new Error('Firebase is not configured')
  const provider = new GoogleAuthProvider()
  const cur = auth.currentUser
  if (cur?.isAnonymous) {
    const guestToken = await cur.getIdToken()
    try {
      await linkWithPopup(cur, provider)
      await refreshCachedToken()
      return {}
    } catch (err) {
      if (!isAlreadyInUse(err)) throw err
      await signInWithPopup(auth, provider)
      await refreshCachedToken()
      return { claimGuestToken: guestToken }
    }
  }
  await signInWithPopup(auth, provider)
  await refreshCachedToken()
  return {}
}

export const signInWithEmail = async (email: string, password: string): Promise<AuthActionResult> => {
  if (!auth) throw new Error('Firebase is not configured')
  const cur = auth.currentUser
  const guestToken = cur?.isAnonymous ? await cur.getIdToken() : undefined
  await signInWithEmailAndPassword(auth, email, password)
  await refreshCachedToken()
  return guestToken ? { claimGuestToken: guestToken } : {}
}

export const registerWithEmail = async (email: string, password: string): Promise<AuthActionResult> => {
  if (!auth) throw new Error('Firebase is not configured')
  const cur = auth.currentUser
  if (cur?.isAnonymous) {
    const guestToken = await cur.getIdToken()
    try {
      await linkWithCredential(cur, EmailAuthProvider.credential(email, password))
      await refreshCachedToken()
      return {}
    } catch (err) {
      if (!isAlreadyInUse(err)) throw err
      await signInWithEmailAndPassword(auth, email, password)
      await refreshCachedToken()
      return { claimGuestToken: guestToken }
    }
  }
  await createUserWithEmailAndPassword(auth, email, password)
  await refreshCachedToken()
  return {}
}

export const signOutUser = async (): Promise<void> => {
  if (!auth) return
  await signOut(auth)
  cachedIdToken = null
}

export async function authHeader(): Promise<Record<string, string>> {
  const u = auth?.currentUser
  if (!u) return {}
  const token = await u.getIdToken()
  cachedIdToken = token
  return { Authorization: `Bearer ${token}` }
}

export function tokenQuery(): string {
  return cachedIdToken ? `?token=${encodeURIComponent(cachedIdToken)}` : ''
}

export async function freshTokenQuery(): Promise<string> {
  await refreshCachedToken()
  return tokenQuery()
}
