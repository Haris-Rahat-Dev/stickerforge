import { Component, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Icon } from './icons.jsx'

/**
 * In-app dialogs and toasts, callable from anywhere like the browser's own
 * confirm()/prompt()/alert() they replace: `await ask({...})`, `await askText({...})`,
 * `toast(...)`. One <UiHost /> at the root draws whatever is pending.
 */

interface AskOptions {
  title: string
  body?: ReactNode
  /** Label of the confirming button. */
  action: string
  /** Red action button: the choice destroys something. */
  danger?: boolean
}
interface AskTextOptions {
  title: string
  body?: ReactNode
  action: string
  initial?: string
  placeholder?: string
  maxLength?: number
}

type DialogReq =
  | { kind: 'confirm'; opts: AskOptions; done: (ok: boolean) => void }
  | { kind: 'text'; opts: AskTextOptions; done: (value: string | null) => void }

export type ToastKind = 'ok' | 'error'
interface Toast { id: number; kind: ToastKind; text: string }

let dialogs: DialogReq[] = []
let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = (): void => { for (const l of listeners) l() }
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l) } }

/** A yes/no question. Resolves false on Cancel, Esc or a click outside. */
export function ask(opts: AskOptions): Promise<boolean> {
  return new Promise(resolve => {
    dialogs = [...dialogs, { kind: 'confirm', opts, done: resolve }]
    emit()
  })
}

/** One line of text. Resolves the trimmed value, or null when cancelled or left empty. */
export function askText(opts: AskTextOptions): Promise<string | null> {
  return new Promise(resolve => {
    dialogs = [...dialogs, { kind: 'text', opts, done: resolve }]
    emit()
  })
}

const TOAST_MS: Record<ToastKind, number> = { ok: 2600, error: 6500 }

export function toast(text: string, kind: ToastKind = 'ok'): void {
  const id = nextId++
  toasts = [...toasts.slice(-3), { id, kind, text }]
  emit()
  setTimeout(() => dismissToast(id), TOAST_MS[kind])
}

/** The message of whatever was thrown, as an error toast. */
export function toastError(err: unknown, fallback: string): void {
  toast(err instanceof Error && err.message ? err.message : fallback, 'error')
}

function dismissToast(id: number): void {
  if (!toasts.some(t => t.id === id)) return
  toasts = toasts.filter(t => t.id !== id)
  emit()
}

function DialogView({ req }: { req: DialogReq }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [value, setValue] = useState(req.kind === 'text' ? req.opts.initial ?? '' : '')
  const settled = useRef(false)

  // showModal() gives the focus trap, Esc, the backdrop and focus return for free.
  useEffect(() => {
    const el = ref.current
    if (el && !el.open) el.showModal()
  }, [])

  const finish = (confirmed: boolean): void => {
    if (settled.current) return
    settled.current = true
    ref.current?.close()
    dialogs = dialogs.filter(d => d !== req)
    if (req.kind === 'confirm') req.done(confirmed)
    else req.done(confirmed ? value.trim() || null : null)
    emit()
  }

  const { opts } = req
  const danger = req.kind === 'confirm' && req.opts.danger
  return (
    <dialog
      ref={ref}
      className="sf-dialog"
      aria-labelledby="sf-dialog-title"
      onCancel={e => { e.preventDefault(); finish(false) }}
      onMouseDown={e => { if (e.target === ref.current) finish(false) }}
    >
      <form className="sf-dialog-box" onSubmit={e => { e.preventDefault(); finish(true) }}>
        <h2 id="sf-dialog-title">{opts.title}</h2>
        {opts.body && <div className="sf-dialog-body">{opts.body}</div>}
        {req.kind === 'text' && (
          <input
            className="sf-dialog-input"
            autoFocus
            value={value}
            placeholder={req.opts.placeholder}
            maxLength={req.opts.maxLength ?? 64}
            onChange={e => setValue(e.target.value)}
            onFocus={e => e.target.select()}
            aria-label={opts.title}
          />
        )}
        <div className="sf-dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={() => finish(false)}>Cancel</button>
          <button
            type="submit"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            // A destructive dialog opens on Cancel, so a stray Enter cannot delete anything.
            autoFocus={req.kind === 'confirm' && !danger}
            disabled={req.kind === 'text' && !value.trim()}
          >
            {opts.action}
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function UiHost() {
  const pending = useSyncExternalStore(subscribe, () => dialogs)
  const shown = useSyncExternalStore(subscribe, () => toasts)
  const current = pending[0]
  return (
    <>
      {current && <DialogView key={pending.length + current.opts.title} req={current} />}
      <div className="toasts" role="status" aria-live="polite">
        {shown.map(t => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <span className="toast-mark" aria-hidden="true"><Icon name={t.kind === 'ok' ? 'check' : 'x'} /></span>
            <span className="toast-text">{t.text}</span>
            <button className="icon-btn" type="button" aria-label="Dismiss" onClick={() => dismissToast(t.id)}><Icon name="x" /></button>
          </div>
        ))}
      </div>
    </>
  )
}

/** A crashed view gets a way back instead of a blank page. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error): void {
    console.error('view crashed:', error)
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <main className="empty">
        <div className="empty-box crash-box">
          <h2>Misprint</h2>
          <p className="crash-note">Something broke while drawing this screen. Your packs and stickers are safe on the server.</p>
          <pre className="crash-detail">{this.state.error.message}</pre>
          {/* No router: a reload is the way back to the packs screen. */}
          <button className="btn btn-primary" type="button" onClick={() => window.location.reload()}><Icon name="back" /> Back to packs</button>
        </div>
      </main>
    )
  }
}
