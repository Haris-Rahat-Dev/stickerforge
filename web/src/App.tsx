import { useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  uploadFile,
  importFromUrl,
  getServerConfig,
  deleteFile,
  listFiles,
  listPacks,
  createPack,
  renamePack,
  deletePack,
  setPackStickers,
  buildPack,
  fetchPackManifest,
  listStickers,
  deleteSticker,
  setStickerEmojis,
  updatePack,
  getJob,
} from './api.js'
import { encodeShort } from './preset.js'
import type { FileRecord, StickerView } from './types.js'
import type { PackSummary } from './api.js'
import { reducer, initialState, activePack, shelfFiles, parsePath, pathOf } from './flow.js'
import Editor, { type EditorInitial } from './components/Editor.jsx'
import PacksHome from './components/PacksHome.jsx'
import PackCanvas from './components/PackCanvas.jsx'
import InstallDrawer from './components/InstallDrawer.jsx'
import StickerLibrary from './components/StickerLibrary.jsx'
import StickerPicker from './components/StickerPicker.jsx'
import LoadFailed from './components/LoadFailed.jsx'
import LinkPhone from './components/LinkPhone.jsx'
import SignIn from './components/SignIn.jsx'
import LegalModal, { type LegalDoc } from './components/LegalModal.jsx'
import { authRequired, signOutUser, type AuthUser } from './auth.js'
import { ask, askText, toast, toastError } from './ui.jsx'
import { Icon, Logo } from './icons.jsx'

export default function App({ user }: { user?: AuthUser }) {
  // Start on the screen the URL names, so a reload or a pasted link lands where it was.
  const [state, dispatch] = useReducer(reducer, undefined, () => initialState(parsePath(window.location.pathname)))
  // null until the library's first fetch lands, so it shows placeholders, not "no stickers".
  const [allStickers, setAllStickers] = useState<StickerView[] | null>(null)
  const [stickersFailed, setStickersFailed] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [signInOpen, setSignInOpen] = useState(false)
  const [batching, setBatching] = useState(false)
  const [autoArtwork, setAutoArtwork] = useState(false)
  const [urlImportOn, setUrlImportOn] = useState(true)
  const [guestTtlHours, setGuestTtlHours] = useState(0)
  const [contactEmail, setContactEmail] = useState<string | undefined>(undefined)
  const [legalDoc, setLegalDoc] = useState<LegalDoc | null>(null)
  const [editorTarget, setEditorTarget] = useState<{ file: FileRecord; replaceAt?: number; initial?: EditorInitial } | null>(null)
  const replaceIndexRef = useRef<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // What is loaded right now, for callbacks that outlive the render they came from.
  const stateRef = useRef(state)
  stateRef.current = state
  const stickersRef = useRef(allStickers)
  stickersRef.current = allStickers

  // A failed fetch never replaces what is on screen: an empty list would read as "you
  // have no packs". Several refreshes often fail together, so say it once.
  const lastNotice = useRef(-Infinity)
  const refreshFailed = (): void => {
    if (performance.now() - lastNotice.current < 5000) return
    lastNotice.current = performance.now()
    toast('Could not refresh — showing what was loaded last', 'error')
  }

  /** The current packs, or null when they could not be fetched. */
  const refreshPacks = async (quiet = false): Promise<PackSummary[] | null> => {
    try {
      const packs = await listPacks()
      dispatch({ type: 'setPacks', packs })
      return packs
    } catch {
      dispatch({ type: 'packsFetch', failed: true })
      if (!quiet && stateRef.current.packsLoaded) refreshFailed()
      return null
    }
  }

  const refreshStickers = async (): Promise<void> => {
    setStickersFailed(false)
    try {
      setAllStickers(await listStickers())
    } catch {
      setStickersFailed(true)
      if (stickersRef.current) refreshFailed()
    }
  }

  // Refresh behind the canvas: it already opened with the cached shelf. Whatever could not
  // be fetched keeps its cached version; a shelf never fetched keeps its placeholders, and
  // the check below tries again.
  const hydrateShelf = async (code: string, quiet = false): Promise<void> => {
    const [fetched, packs] = await Promise.all([listFiles().catch(() => null), refreshPacks(quiet)])
    if (fetched) dispatch({ type: 'setFiles', files: fetched })
    else if (!quiet && stateRef.current.packsLoaded) refreshFailed()
    const pack = (packs ?? stateRef.current.packs).find(p => p.code === code)
    if (fetched && pack) dispatch({ type: 'setStaged', files: shelfFiles(fetched, pack.stickers.map(s => s.fileId)) })
  }

  const openPack = (code: string): void => {
    dispatch({ type: 'openPack', code })
    void hydrateShelf(code)
  }

  // Packs and uploads in parallel: the canvas then opens complete.
  const loadAll = (): void => {
    dispatch({ type: 'packsFetch', failed: false })
    void getServerConfig().then(c => {
      setUrlImportOn(c.urlImport)
      setGuestTtlHours(c.guestTtlHours ?? 0)
      setContactEmail(c.contactEmail)
    }).catch(() => {})
    if (state.route === 'pack' && state.activeCode) { void hydrateShelf(state.activeCode); return }
    void refreshPacks()
    void listFiles().then(files => dispatch({ type: 'setFiles', files })).catch(() => {})
  }
  useEffect(loadAll, [user?.uid]) // eslint-disable-line react-hooks/exhaustive-deps

  // Clips shared from a linked phone arrive on the server with nothing to announce them:
  // look for new uploads while a pack is open, and whenever the page comes back into view.
  const knownFiles = useRef<Set<string> | null>(null)
  knownFiles.current = state.files ? new Set(state.files.map(f => f.id)) : null
  // An upload from this page is on the server a moment before it is in the list here.
  const uploadingNow = useRef(false)
  uploadingNow.current = state.uploading.length > 0
  const packOpen = state.route === 'pack' ? state.activeCode : null
  useEffect(() => {
    if (!packOpen) return
    const check = async (): Promise<void> => {
      if (document.visibilityState !== 'visible' || uploadingNow.current) return
      // The first fetch failed: this is its retry.
      if (!knownFiles.current) { await hydrateShelf(packOpen, true); return }
      const files = await listFiles().catch(() => null)
      const known = knownFiles.current
      if (!files || !known || uploadingNow.current) return
      const fresh = files.filter(f => !known.has(f.id)).length
      if (!fresh) return
      await hydrateShelf(packOpen)
      toast(fresh === 1 ? 'A new clip arrived in Staging' : `${fresh} new clips arrived in Staging`)
    }
    const timer = setInterval(() => void check(), 10_000)
    const onVisible = (): void => void check()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [packOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  // The address bar follows the screen: a new history entry per navigation, so the
  // browser's back button and reload behave like on any other site.
  useEffect(() => {
    const path = pathOf(state)
    if (path !== window.location.pathname) window.history.pushState(null, '', path)
  }, [state.route, state.activeCode]) // eslint-disable-line react-hooks/exhaustive-deps

  // Back/forward: show the screen that entry names. Overlays belong to the screen they
  // were opened on, so they close; the effect above then finds the URL already right.
  useEffect(() => {
    const onPop = (): void => {
      setEditorTarget(null)
      setPickerOpen(false)
      setLinkOpen(false)
      setSignInOpen(false)
      setLegalDoc(null)
      const at = parsePath(window.location.pathname)
      if (at.route === 'pack' && at.code) openPack(at.code)
      else dispatch({ type: at.route === 'stickers' ? 'openStickers' : 'closePack' })
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const activeName = activePack(state)?.name
  useEffect(() => {
    const screen = state.route === 'stickers' ? 'All stickers' : state.route === 'pack' ? activeName : null
    document.title = screen ? `${screen} — StickerForge` : 'StickerForge — Video Stickers for WhatsApp'
  }, [state.route, activeName])

  useEffect(() => {
    if (state.route === 'stickers' || pickerOpen) {
      refreshStickers()
    }
  }, [state.route, pickerOpen])

  const packsByJob = useMemo(() => {
    const map: Record<string, string[]> = {}
    for (const p of state.packs) {
      for (const id of p.jobIds) {
        (map[id] ??= []).push(p.name)
      }
    }
    return map
  }, [state.packs])

  const memChain = useRef<Promise<unknown>>(Promise.resolve())
  const mutateMembership = (code: string, change: (current: string[]) => string[]): Promise<void> => {
    const next = memChain.current.then(async () => {
      const packs = await listPacks()
      const pack = packs.find(p => p.code === code)
      const updated = await setPackStickers(code, change(pack?.jobIds ?? []))
      dispatch({ type: 'setPacks', packs: packs.map(p => p.code === code ? updated : p) })
    })
    memChain.current = next.catch(() => {})
    return next
  }

  /** `replaceAt`: open the first upload in the editor to replace the sticker in that slot. */
  const addFiles = async (list: File[], replaceAt: number | null = null): Promise<void> => {
    for (const f of list) {
      const ok = /\.(mp4|mov|webm|mkv|avi|m4v|png|jpe?g|webp|bmp|gif)$/i.test(f.name) || f.type.startsWith('video/') || f.type.startsWith('image/')
      if (!ok) continue
      // Same name and byte size as an upload still waiting: almost certainly the same clip.
      const twin = state.files?.find(x => x.originalName === f.name && x.sizeBytes === f.size)
      if (twin && !await ask({
        title: 'Already uploaded',
        body: <p><b>{f.name}</b> is already waiting in staging. Upload it again anyway?</p>,
        action: 'Upload again',
      })) continue
      const key = `${f.name}-${f.size}-${Math.random().toString(36).slice(2)}`
      dispatch({ type: 'uploadStart', upload: { key, name: f.name, progress: 0 } })
      try {
        const rec = await uploadFile(f, p => dispatch({ type: 'uploadProgress', key, progress: p }))
        dispatch({ type: 'uploadDone', key })
        dispatch({ type: 'staged', files: [rec] })
        if (replaceAt != null) {
          setEditorTarget({ file: rec, replaceAt })
          replaceAt = null
        }
      } catch (err) {
        dispatch({ type: 'uploadDone', key })
        toast(`${f.name} — ${err instanceof Error ? err.message : 'upload failed'}`, 'error')
      }
    }
  }

  const onCommitted = async (jobId: string, _size?: number, replaceAt?: number, emojis?: string[]): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    // Before membership, so the pack never lists the sticker with the default emoji.
    if (emojis?.length) await setStickerEmojis(jobId, emojis).catch(() => {})
    await mutateMembership(code, ids => {
      const next = ids.filter(id => id !== jobId)
      if (replaceAt != null && replaceAt >= 0 && replaceAt <= next.length) {
        next.splice(replaceAt, 1, jobId)
      } else {
        next.push(jobId)
      }
      return next
    })
    if (editorTarget) dispatch({ type: 'committed', fileId: editorTarget.file.id })
    setEditorTarget(null)
    await Promise.all([refreshPacks(), refreshStickers()])
  }

  const onFineTune = async (s: StickerView): Promise<void> => {
    if (!s.editable) return
    try {
      const f = state.staged.find(x => x.id === s.fileId) ?? (await listFiles()).find(x => x.id === s.fileId)
      if (!f) {
        toast('The original video is gone, so this sticker can no longer be edited', 'error')
        return
      }
      // The settings it was made with, so the editor reopens on the same cuts and caption.
      const job = await getJob(s.jobId)
      const pack = activePack(state)
      const replaceAt = pack?.stickers.findIndex(x => x.jobId === s.jobId)
      setEditorTarget({
        file: f,
        replaceAt: replaceAt !== -1 ? replaceAt : undefined,
        initial: { settings: job.settings, emojis: s.emojis },
      })
    } catch (err) {
      toastError(err, 'Could not open this sticker for editing')
    }
  }

  // Every way into the picker says what it is for. A cancelled picker reports nothing, so a
  // Replace left waiting used to claim whatever was added next.
  const pickFiles = (replaceAt: number | null): void => {
    replaceIndexRef.current = replaceAt
    inputRef.current?.click()
  }

  const onReplace = (s: StickerView): void => {
    const pack = activePack(state)
    if (!pack) return
    pickFiles(pack.stickers.findIndex(x => x.jobId === s.jobId))
  }

  const onRemove = async (s: StickerView): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    try {
      await mutateMembership(code, ids => ids.filter(id => id !== s.jobId))
    } catch (err) {
      toastError(err, 'Could not remove the sticker')
      return
    }
    await refreshPacks()
  }

  const onReorder = async (nextJobIds: string[]): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    await mutateMembership(code, () => nextJobIds).catch(err => toastError(err, 'Could not save the new order'))
  }

  const onPickExisting = async (jobId: string): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    setPickerOpen(false)
    try {
      await mutateMembership(code, ids => [...ids, jobId])
    } catch (err) {
      toastError(err, 'Could not add the sticker')
      return
    }
    await refreshPacks()
  }

  const onDeleteSticker = async (s: StickerView): Promise<void> => {
    const packs = packsByJob[s.jobId] ?? []
    if (!await ask({
      title: 'Delete sticker?',
      body: <>
        <p><b>{s.name}</b> is deleted everywhere. This cannot be undone.</p>
        {packs.length > 0 && <p>It is removed from: <b>{packs.join(', ')}</b>.</p>}
      </>,
      action: 'Delete sticker',
      danger: true,
    })) return
    try {
      await deleteSticker(s.jobId)
      toast('Sticker deleted')
    } catch (err) {
      toastError(err, 'Could not delete the sticker')
    }
    await Promise.all([refreshPacks(), refreshStickers()])
  }

  const onSetEmojis = async (jobId: string, emojis: string[]): Promise<void> => {
    try {
      await setStickerEmojis(jobId, emojis)
    } catch (err) {
      toastError(err, 'Could not save the emojis')
      return
    }
    await Promise.all([refreshPacks(), refreshStickers()])
  }

  // Add all as Short: every staged clip through the Short preset, two at a time (the
  // server runs two encodes at once on the small VM; more would only queue there).
  const addAllShort = async (): Promise<void> => {
    const code = state.activeCode
    if (!code || batching) return
    const queue = [...state.staged]
    setBatching(true)
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const file = next
        dispatch({ type: 'encStart', fileId: file.id })
        try {
          const jobId = await encodeShort(
            file,
            e => dispatch({ type: 'encProgress', fileId: file.id, progress: e.progress }),
            { autoArtwork },
          )
          await mutateMembership(code, ids => [...ids, jobId])
          dispatch({ type: 'committed', fileId: file.id })
        } catch (err) {
          dispatch({ type: 'encError', fileId: file.id, error: err instanceof Error ? err.message : 'Encode failed' })
        }
      }
    }
    try {
      await Promise.all([worker(), worker()])
    } finally {
      setBatching(false)
      await Promise.all([refreshPacks(), refreshStickers()])
    }
  }

  const setPublisher = async (): Promise<void> => {
    const pack = activePack(state)
    if (!pack) return
    const publisher = await askText({
      title: 'Publisher',
      body: 'Shown under the pack name in WhatsApp.',
      action: 'Save',
      initial: pack.publisher,
    })
    if (!publisher || publisher === pack.publisher) return
    await updatePack(pack.code, { publisher })
      .then(() => toast('Publisher saved'))
      .catch(err => toastError(err, 'Could not save the publisher'))
    await refreshPacks()
  }

  const setTray = async (jobId: string): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    await updatePack(code, { trayJobId: jobId })
      .then(() => toast('Pack icon set'))
      .catch(err => toastError(err, 'Could not set the pack icon'))
    await refreshPacks()
  }

  const newPack = async (): Promise<void> => {
    const name = await askText({
      title: 'New pack',
      body: 'A pack is 3–30 stickers. You can rename it later.',
      action: 'Create pack',
      initial: `Pack ${state.packs.length + 1}`,
    })
    if (!name) return
    try {
      const p = await createPack(name)
      await refreshPacks()
      openPack(p.code)
    } catch (err) {
      toastError(err, 'Could not create the pack')
    }
  }

  const renamePackByCode = async (code: string): Promise<void> => {
    const p = state.packs.find(x => x.code === code)
    if (!p) return
    const name = await askText({ title: 'Rename pack', action: 'Rename', initial: p.name })
    if (!name || name === p.name) return
    try {
      await renamePack(code, name)
      toast('Pack renamed')
    } catch (err) {
      toastError(err, 'Could not rename the pack')
    }
    await refreshPacks()
  }

  const deletePackByCode = async (code: string): Promise<void> => {
    const p = state.packs.find(x => x.code === code)
    if (!p) return
    if (!await ask({
      title: 'Delete pack?',
      body: <p><b>{p.name}</b> is deleted, along with any stickers used only by this pack. This cannot be undone.</p>,
      action: 'Delete pack',
      danger: true,
    })) return
    try {
      await deletePack(code)
      toast('Pack deleted')
    } catch (err) {
      toastError(err, 'Could not delete the pack')
    }
    await refreshPacks()
  }

  const doBuild = async (): Promise<void> => {
    const pack = activePack(state)
    if (!pack) return
    const editable = pack.stickers.filter(s => s.editable).length
    if (editable > 0 && !await ask({
      title: 'Build pack?',
      body: <>
        <p>Building <b>{pack.name}</b> deletes the original {editable === 1 ? 'file' : 'files'} for <b>{editable} sticker{editable === 1 ? '' : 's'}</b>.</p>
        <p>The stickers keep working and the pack can still be rebuilt, but they can no longer be re-cropped or re-trimmed.</p>
      </>,
      action: 'Build pack',
    })) return
    dispatch({ type: 'buildStart' })
    try {
      const manifest = await buildPack(pack.code, e => dispatch({ type: 'buildProgress', ...e }))
      dispatch({ type: 'buildOk', manifest })
      await refreshPacks()
      // The build deleted its sources on the server; drop them from the cached uploads.
      void listFiles().then(files => dispatch({ type: 'setFiles', files })).catch(() => {})
    } catch (err) {
      dispatch({ type: 'buildFail', error: err instanceof Error ? err.message : 'Pack build failed' })
    }
  }

  const onImportLink = async (): Promise<void> => {
    const raw = await askText({
      title: 'Import from link',
      body: 'Paste a direct image, GIF, video, or X post link. Its media lands in Staging.',
      placeholder: 'https://x.com/… or direct media URL',
      maxLength: 2048,
      action: 'Import',
    })
    if (!raw) return
    const key = `url-${Date.now()}-${Math.random().toString(36).slice(2)}`
    dispatch({ type: 'uploadStart', upload: { key, name: 'Importing from link…', progress: 0.35 } })
    try {
      const { files: imported, skipped } = await importFromUrl(raw)
      dispatch({ type: 'uploadDone', key })
      if (imported.length) dispatch({ type: 'staged', files: imported })
      const n = imported.length
      toast(skipped > 0
        ? `Imported ${n} ${n === 1 ? 'item' : 'items'} (${skipped} skipped)`
        : `Imported ${n} ${n === 1 ? 'item' : 'items'} into Staging`)
    } catch (err) {
      dispatch({ type: 'uploadDone', key })
      toastError(err, 'Could not import that link')
    }
  }

  const onEditStaged = (fileId: string): void => {
    const f = state.staged.find(x => x.id === fileId)
    if (f) setEditorTarget({ file: f })
  }

  const onDiscardStaged = async (fileId: string): Promise<void> => {
    const name = state.staged.find(x => x.id === fileId)?.originalName ?? 'this upload'
    if (!await ask({
      title: 'Discard upload?',
      body: <p><b>{name}</b> is deleted from the server. This cannot be undone.</p>,
      action: 'Discard',
      danger: true,
    })) return
    try {
      await deleteFile(fileId)
    } catch (err) {
      toastError(err, 'Could not discard the upload')
      return
    }
    dispatch({ type: 'discard', fileId })
  }

  const onShowInstall = async (): Promise<void> => {
    const code = state.activeCode
    if (!code) return
    if (state.built?.code === code) {
      dispatch({ type: 'openInstall' })
      return
    }
    try {
      const manifest = await fetchPackManifest(code)
      dispatch({ type: 'showInstall', manifest })
    } catch (err) {
      toastError(err, 'No built pack found')
    }
  }

  const active = activePack(state)

  return (
    <div
      className="app"
      onDragOver={e => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={e => { if (e.currentTarget === e.target) setDragOver(false) }}
      onDrop={e => { e.preventDefault(); setDragOver(false); addFiles([...e.dataTransfer.files]) }}
    >
      <header className="header">
        <div className="brand" onClick={() => dispatch({ type: 'closePack' })} style={{ cursor: 'pointer' }}>
          <Logo />
          <div><h1>Sticker<em>Forge</em></h1><p>video stickers for WhatsApp</p></div>
        </div>
        {authRequired && user?.isAnonymous && (
          <div className="account-bar">
            <span
              className="status-chip review"
              title={guestTtlHours ? `Guest packs expire after ${guestTtlHours}h — sign in to save permanently` : 'Your packs stay in this browser until you sign in'}
            >{guestTtlHours ? `Guest · ${guestTtlHours}h` : 'Guest'}</span>
            <button className="btn btn-primary btn-sm" type="button" onClick={() => setSignInOpen(true)}>
              Sign in to sync
            </button>
          </div>
        )}
        {authRequired && user && !user.isAnonymous && (
          <div className="account-bar">
            {(user.displayName || user.email) && (
              <span className="account-label" title={user.email ?? undefined}>{user.displayName || user.email}</span>
            )}
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => void signOutUser()}>Sign out</button>
          </div>
        )}
      </header>

      {state.route === 'packs' && (
        <PacksHome
          packs={state.packs}
          loading={!state.packsLoaded}
          failed={state.packsFailed}
          onRetry={loadAll}
          onOpen={openPack}
          onNew={newPack}
          onRename={renamePackByCode}
          onDelete={deletePackByCode}
          onOpenStickers={() => dispatch({ type: 'openStickers' })}
          onLinkPhone={() => setLinkOpen(true)}
        />
      )}

      {state.route === 'stickers' && (
        <StickerLibrary
          stickers={allStickers ?? []}
          loading={allStickers == null}
          failed={stickersFailed}
          onRetry={() => { void refreshStickers(); void refreshPacks() }}
          packsByJob={packsByJob}
          onBack={() => dispatch({ type: 'closePack' })}
          onDelete={onDeleteSticker}
          onSetEmojis={onSetEmojis}
        />
      )}

      {state.route === 'pack' && active && (
        <PackCanvas
          pack={active}
          staged={state.staged}
          shelfLoading={state.shelfLoading}
          uploading={state.uploading}
          encoding={state.encoding}
          errors={state.errors}
          building={state.building}
          buildProgress={state.buildProgress}
          buildError={state.buildError}
          onBack={() => dispatch({ type: 'closePack' })}
          onRename={() => renamePackByCode(active.code)}
          onAddMedia={() => pickFiles(null)}
          onImportLink={urlImportOn ? () => void onImportLink() : undefined}
          onAddExisting={() => setPickerOpen(true)}
          onEditStaged={onEditStaged}
          onDiscardStaged={onDiscardStaged}
          onReorder={onReorder}
          onAddAll={() => void addAllShort()}
          autoArtwork={autoArtwork}
          onToggleAutoArtwork={() => setAutoArtwork(v => !v)}
          batching={batching}
          onSetPublisher={() => void setPublisher()}
          onSetTray={jobId => void setTray(jobId)}
          onSetEmojis={(jobId, emojis) => void onSetEmojis(jobId, emojis)}
          onFineTune={onFineTune}
          onReplace={onReplace}
          onRemove={onRemove}
          onBuild={doBuild}
          onShowInstall={() => void onShowInstall()}
          installOpen={state.installOpen}
        />
      )}

      {state.route === 'pack' && !active && !state.packsLoaded && (
        state.packsFailed
          ? <main className="content"><LoadFailed what="pack" onRetry={loadAll} /></main>
          : (
            <main className="empty" style={{ cursor: 'default' }}>
              <div className="empty-box" aria-busy="true">Opening pack…</div>
            </main>
          )
      )}

      {state.route === 'pack' && !active && state.packsLoaded && (
        <main className="empty">
          <div className="empty-box">
            <h2>Pack not found</h2>
            <button className="btn btn-primary" onClick={() => dispatch({ type: 'closePack' })}><Icon name="back" /> Back to packs</button>
          </div>
        </main>
      )}

      {state.installOpen && state.built && (
        <InstallDrawer
          manifest={state.built}
          stickers={active?.stickers ?? []}
          building={state.building}
          buildProgress={state.buildProgress}
          onClose={() => dispatch({ type: 'closeInstall' })}
          onRebuild={doBuild}
        />
      )}

      {pickerOpen && active && (
        <StickerPicker
          stickers={allStickers ?? []}
          loading={allStickers == null}
          failed={stickersFailed}
          onRetry={() => void refreshStickers()}
          exclude={active.jobIds}
          onPick={onPickExisting}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {linkOpen && <LinkPhone onClose={() => setLinkOpen(false)} />}
      {signInOpen && (
        <SignIn
          guestMode
          onClose={() => setSignInOpen(false)}
          onSignedIn={claimed => {
            loadAll()
            toast(claimed > 0
              ? `Signed in — moved ${claimed} ${claimed === 1 ? 'pack' : 'packs'} to your account`
              : 'Signed in — your packs are now synced')
          }}
        />
      )}

      {dragOver && <div className="drop-overlay"><div><Icon name="download" /> Drop media to import</div></div>}
      <input
        ref={inputRef}
        type="file"
        accept="video/*,image/*,.mkv"
        multiple
        hidden
        onChange={e => {
          if (e.target.files) addFiles([...e.target.files], replaceIndexRef.current)
          replaceIndexRef.current = null
          e.target.value = ''
        }}
      />
      {editorTarget && (
        <Editor
          file={editorTarget.file}
          replaceAt={editorTarget.replaceAt}
          initial={editorTarget.initial}
          onClose={() => setEditorTarget(null)}
          onAddedToPack={onCommitted}
        />
      )}
      {legalDoc && (
        <LegalModal
          doc={legalDoc}
          guestTtlHours={guestTtlHours}
          contactEmail={contactEmail}
          onClose={() => setLegalDoc(null)}
        />
      )}
      <footer className="site-footer">
        <button type="button" className="footer-link" onClick={() => setLegalDoc('terms')}>Terms</button>
        <span aria-hidden="true">·</span>
        <button type="button" className="footer-link" onClick={() => setLegalDoc('privacy')}>Privacy</button>
        <span aria-hidden="true">·</span>
        <button type="button" className="footer-link" onClick={() => setLegalDoc('takedown')}>Takedown</button>
      </footer>
    </div>
  )
}
