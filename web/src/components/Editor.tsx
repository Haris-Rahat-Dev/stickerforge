import { useEffect, useRef, useState } from 'react'
import { videoUrl, filmstripUrl, convert, detectCrop, watchJob, estimate, discardDraft, EncodeError, planSeams, suggestArtwork, suggestStickerEmojis, type Moment, type SeamLabel, type SeamPlan } from '../api.js'
import type { ConvertRequest, ConvertSettings, CropRect, EstimateResult, FileRecord, FitMode, StickerSpec } from '../types.js'
import { capFps, fpsChoices, MAX_STICKER_SEC, nextFitLength, playRate } from '../budget.js'
import { FIT_ATTEMPTS, LONG_FPS, applyArtworkOptions, fitBestMoment, fitPresetLength, hasAlpha, needsFraming as framingNeeded, presetRequest, squareCrop } from '../preset.js'
import { renderCaption, type CaptionArt, type CaptionPos } from '../caption.js'
import EmojiPicker from './EmojiPicker.jsx'
import { keptSeconds, normalizeSpans, splitAt, type Span } from '../spans.js'
import Timeline, { clock, sourceTimeAt } from './Timeline.jsx'
import KeyPreview from './KeyPreview.jsx'
import { edgeColor } from '../colorkey.js'
import StickerPreview from './StickerPreview.jsx'
import { SpecTable } from './StickerSpec.jsx'
import { toastError } from '../ui.jsx'
import { Icon } from '../icons.jsx'
import { displayName } from '../flow.js'

function squareInside(r: CropRect): CropRect {
  const s = Math.min(r.w, r.h)
  return { w: s, h: s, x: r.x + Math.round((r.w - s) / 2), y: r.y + Math.round((r.h - s) / 2) }
}

/**
 * Short: the source frame rate, as much clip as fits. Long: 15fps, so busy footage
 * keeps ~60–90% more seconds. Custom: the full editor, previewed after generating.
 */
export type EditorMode = 'short' | 'long' | 'custom'
/** What is behind the picture: black, nothing, or nothing where one colour was. */
type Background = 'solid' | 'clear' | 'key'
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8]
/** A touch screen has no space bar or arrow keys: leave the shortcuts out of the hints. */
const TOUCH = typeof window !== 'undefined' && window.matchMedia('(hover: none) and (pointer: coarse)').matches

/** Identity of an encode's settings, so a result can tell when the editor has moved on. */
/**
 * Identity of an encode's settings, so a result can tell when the editor has moved on.
 * The quality floor is a preset's policy, not a look — leave it out so Custom still
 * recognises the preset's result as its own.
 */
const settingsKey = ({ fileId: _f, minQ: _q, ...s }: ConvertRequest): string => JSON.stringify(s)

/** A finished sticker's saved settings, so Fine-tune reopens it as it was made. */
export interface EditorInitial {
  settings: ConvertSettings & { caption?: { text: string; pos: CaptionPos } }
  emojis: string[]
}

interface Draft {
  jobId: string
  key: string
  /** The caption it was encoded with (same form as captionKey; '' for none). */
  cap: string
  spec?: StickerSpec
  sizeBytes?: number
}

export default function Editor({
  file,
  replaceAt,
  initial,
  onClose,
  onAddedToPack,
}: {
  file: FileRecord
  replaceAt?: number
  initial?: EditorInitial
  onClose: () => void
  onAddedToPack?: (jobId: string, sizeBytes?: number, replaceAt?: number, emojis?: string[]) => void | Promise<void>
}) {
  const meta = file.meta
  const duration = Math.max(meta.duration, 0.5)
  const sourceFps = capFps(meta.fps)
  const isImage = file.kind === 'image'
  const needsFraming = framingNeeded(file)
  // A source already at or under 15fps has nothing for Long to trade.
  const offerLong = sourceFps > LONG_FPS

  // Fine-tune: open in Custom on exactly the settings the sticker was made with. Nothing
  // encodes until something is changed and Generate is pressed — opening in Short used to
  // re-encode a plain clip and offer it as the replacement, dropping cuts and caption.
  const was = initial?.settings
  const wasSpeed = was && was.speed > 0 ? was.speed : 1
  const alphaSource = hasAlpha(file)
  const [mode, setMode] = useState<EditorMode>(isImage || was ? 'custom' : 'short')
  const [presetStart, setPresetStart] = useState(0)
  const [presetLen, setPresetLen] = useState(Math.min(MAX_STICKER_SEC, duration))
  const [presetTick, setPresetTick] = useState(0)
  // Presets open on the clip's best moment. `pickedFor` is the mode that was last done for;
  // once the user picks a place themselves, that place stays.
  const [moments, setMoments] = useState<Moment[]>([])
  const pickedFor = useRef<EditorMode | null>(null)
  const userPicked = useRef(false)
  /** Length to ask for at the chosen place; null = as long as fits. */
  const wantLen = useRef<number | null>(null)

  const [spans, setSpans] = useState<Span[]>(() => {
    const whole = [{ start: 0, end: Math.min(MAX_STICKER_SEC, duration) }]
    if (!was) return whole
    const saved = was.spans?.length ? was.spans : [{ start: was.start, end: was.end }]
    const kept = normalizeSpans(saved, duration, Math.min(MAX_STICKER_SEC * playRate(wasSpeed, !!was.boomerang), duration))
    return kept.length ? kept : whole
  })
  const [crop, setCrop] = useState<CropRect>(() => was?.crop ?? squareCrop(meta.width, meta.height))
  const [pad, setPad] = useState(was ? was.fit === 'contain' : needsFraming)
  const [cropDetecting, setCropDetecting] = useState(false)
  const [border, setBorder] = useState(was?.border ?? false)
  // Playback speed. Measured: 4s of busy source at 2× fits at q70 (worst frame 0.987)
  // where the same 4s at 1× needs the blocky q30 — half the frames, same moment.
  const [speed, setSpeed] = useState(wasSpeed)
  // Slowed down, a clip has fewer frames per sticker second: offer only what it has.
  const choices = fpsChoices(meta.fps * Math.min(1, speed))
  const [fpsPick, setFps] = useState(was && choices.includes(was.fps) && was.fps !== choices[0] ? was.fps : sourceFps)
  const fps = Math.min(fpsPick, choices[0])
  const [boomerang, setBoomerang] = useState(!!was?.boomerang)
  const outRate = playRate(speed, boomerang)
  const [bg, setBg] = useState<Background>(was ? (was.key ? 'key' : was.transparent ? 'clear' : 'solid') : alphaSource ? 'clear' : 'solid')
  const [keyColor, setKeyColor] = useState(was?.key?.color ?? '#00ff00')
  const [keySim, setKeySim] = useState(was?.key?.similarity ?? 0.15)
  // The server draws both, so switching one on an image encodes straight away; on clips
  // in Short/Long the preset re-encodes, and in Custom it waits for Generate.
  const [cutOut, setCutOut] = useState(!!was?.cutOut)
  const [cleanUp, setCleanUp] = useState(!!was?.cleanUp)
  const [artTick, setArtTick] = useState(0)
  const [suggested, setSuggested] = useState({ cutOut: false, cleanUp: false })

  const [emojis, setEmojis] = useState<string[]>(initial?.emojis.length ? initial.emojis : ['😂'])
  const emojisTouched = useRef(Boolean(initial?.emojis.length))
  const [suggestingEmojis, setSuggestingEmojis] = useState(false)
  // Caption: typed text and position; `caption` is the rendered bitmap that both the
  // preview and the encode use, re-rendered when the text, position or border changes.
  const [captionText, setCaptionText] = useState(was?.caption?.text ?? '')
  const [captionPos, setCaptionPos] = useState<CaptionPos>(was?.caption?.pos ?? 'bottom')
  const [caption, setCaption] = useState<CaptionArt | null>(null)

  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState<{ progress: number; stage: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showSource, setShowSource] = useState(false)

  const [stripUrl, setStripUrl] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  // Seconds into the encoded sticker's loop, while it is what's on screen.
  const [stickerOut, setStickerOut] = useState(0)
  const stickerT0 = useRef(0)
  const [playing, setPlaying] = useState(!isImage)
  const [est, setEst] = useState<EstimateResult | null>(null)
  // The last Best-loop answer, tied to the cuts it was computed for.
  // Live seam scores for the markers (Custom), and the last Smooth-seams result for the
  // note — both tied to the exact cuts they were computed for.
  const [seamLive, setSeamLive] = useState<(SeamPlan & { key: string }) | null>(null)
  const [seamNote, setSeamNote] = useState<(SeamPlan & { key: string; delta: number; single: boolean }) | null>(null)
  const [smoothing, setSmoothing] = useState(false)
  const [estimating, setEstimating] = useState(false)

  const videoRef = useRef<HTMLVideoElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const playingRef = useRef(playing)
  playingRef.current = playing
  const scrubbing = useRef(false)
  // Every encode run takes a ticket; a run whose ticket is stale drops its result.
  const runRef = useRef(0)
  // The uncommitted draft on the server, so it can be discarded when replaced or abandoned.
  const draftRef = useRef<string | null>(null)
  const committedRef = useRef(false)
  const [committing, setCommitting] = useState(false)
  const draftKey = `sf-draft:${file.id}`

  const presetFps = (m: EditorMode): number => (m === 'long' ? Math.min(LONG_FPS, sourceFps) : sourceFps)
  const presetWindow: Span = { start: presetStart, end: Math.min(duration, presetStart + presetLen) }
  const activeSpans = mode === 'custom' ? spans : [presetWindow]
  const spansRef = useRef(activeSpans)
  spansRef.current = activeSpans

  // The caption rides along in every mode: it used to exist only in Custom, so switching
  // to a preset dropped it without a word.
  const captionPart = caption ? { caption: { text: caption.text, pos: caption.pos, png: caption.png } } : {}
  // The bitmap's size stands in for its pixels: the same words drawn for another inset differ.
  const captionKey = caption ? `${caption.text}|${caption.pos}|${caption.png.length}` : ''
  const captionKeyRef = useRef(captionKey)
  captionKeyRef.current = captionKey
  // The caption the current preset encode was started with.
  const presetCaption = useRef('')
  const presetReq = (m: EditorMode, start: number, len: number): ConvertRequest =>
    applyArtworkOptions({ ...presetRequest(file, presetFps(m), start, len), ...captionPart }, { cutOut, cleanUp })
  const fit: FitMode = pad ? 'contain' : 'cover'
  const customReq: ConvertRequest = {
    fileId: file.id, start: spans[0].start, end: spans[spans.length - 1].end, spans,
    speed, fps, fit, padColor: '#000000', crop: pad ? null : crop, cropPos: 0.5, border,
    ...(boomerang ? { boomerang } : {}),
    ...(bg !== 'solid' || cutOut ? { transparent: true } : {}),
    ...(bg === 'key' && !cutOut ? { key: { color: keyColor, similarity: keySim } } : {}),
    ...(cutOut ? { cutOut } : {}),
    ...(cleanUp ? { cleanUp } : {}),
    ...captionPart,
  }

  // A result is only worth adding while it still matches what the editor shows.
  // A preset's result also has to carry the caption as typed — not the one from before
  // the last keystrokes, which is still on its way to a re-encode.
  const captionSettled = captionText.trim().toUpperCase() === (caption?.text ?? '') && (!caption || caption.pos === captionPos)
  const fresh = !!draft && (mode !== 'custom' ? draft.cap === captionKey && captionSettled : draft.key === settingsKey(customReq))
  const showingSticker = fresh && !showSource && !busy
  const showingRef = useRef(showingSticker)
  showingRef.current = showingSticker

  const dropDraft = (): void => {
    const id = draftRef.current
    draftRef.current = null
    sessionStorage.removeItem(draftKey)
    if (id) void discardDraft(id)
  }

  // One encode for review. Resolves null when a newer run superseded it.
  const encodeDraft = async (req: ConvertRequest, ticket: number): Promise<Draft | null> => {
    dropDraft()
    setDraft(null)
    setError(null)
    setBusy({ progress: 0, stage: 'starting' })
    const id = await convert(req, true)
    if (runRef.current !== ticket) { void discardDraft(id); return null }
    draftRef.current = id
    sessionStorage.setItem(draftKey, id)
    try {
      const done = await watchJob(id, e => {
        if (runRef.current === ticket) setBusy({ progress: e.progress, stage: e.stage })
      })
      if (runRef.current !== ticket) return null
      if (!emojisTouched.current && done.emojis?.length) setEmojis(done.emojis)
      return { jobId: id, key: settingsKey(req), cap: req.caption ? `${req.caption.text}|${req.caption.pos}|${req.caption.png.length}` : '', spec: done.spec, sizeBytes: done.sizeBytes }
    } catch (err) {
      // A failed encode is never persisted; nothing left to discard.
      if (draftRef.current === id) { draftRef.current = null; sessionStorage.removeItem(draftKey) }
      throw err
    }
  }

  const failed = (err: unknown, ticket: number): void => {
    if (runRef.current !== ticket) return
    setBusy(null)
    if (err instanceof EncodeError && err.cancelled) return
    setError(err instanceof Error ? err.message : 'Encode failed')
  }

  const stopEncode = (): void => {
    runRef.current++
    dropDraft()
    // The draft is gone from the server too. Left in state, a preset stopped while still
    // sizing kept showing the old sticker with "Add to pack" pointing at a deleted job.
    setDraft(null)
    setBusy(null)
  }

  // A previous visit's unreviewed draft (reload, crash) is stale — never adopt it.
  useEffect(() => {
    const stale = sessionStorage.getItem(draftKey)
    if (stale) { sessionStorage.removeItem(draftKey); void discardDraft(stale) }
    return () => {
      runRef.current++
      if (!committedRef.current) {
        const id = draftRef.current
        draftRef.current = null
        sessionStorage.removeItem(draftKey)
        if (id) void discardDraft(id)
      }
    }
  }, [draftKey])

  // Presets encode as soon as they're picked and whenever the window is let go.
  useEffect(() => {
    if (isImage || mode === 'custom') return
    const ticket = ++runRef.current
    const m = mode
    let start = presetStart
    presetCaption.current = captionKeyRef.current
    void (async () => {
      setBusy({ progress: 0, stage: 'sizing the clip' })
      const alive = (): boolean => runRef.current === ticket
      let len: number
      if (!userPicked.current && pickedFor.current !== m) {
        const best = await fitBestMoment((s, l) => presetReq(m, s, l), duration, alive)
        if (!alive()) return
        start = best.start
        len = best.len
        pickedFor.current = m
        wantLen.current = best.moments.length ? len : null
        setMoments(best.moments)
        setPresetStart(start)
      } else {
        len = await fitPresetLength(
          l => presetReq(m, start, l),
          Math.max(0.5, Math.min(wantLen.current ?? MAX_STICKER_SEC, duration - start)),
          alive,
        )
      }
      for (let attempt = 1; attempt <= FIT_ATTEMPTS; attempt++) {
        if (runRef.current !== ticket) return
        setPresetLen(len)
        try {
          const d = await encodeDraft(presetReq(m, start, len), ticket)
          if (!d) return
          setDraft(d)
          setBusy(null)
          setShowSource(false)
          return
        } catch (err) {
          const fitS = err instanceof EncodeError ? err.fitSeconds : undefined
          if (runRef.current !== ticket) return
          const next = fitS != null && attempt < FIT_ATTEMPTS ? nextFitLength(len, fitS) : null
          if (next != null) {
            len = next
            setBusy({ progress: 0, stage: `too big — trying ${len.toFixed(1)}s` })
            continue
          }
          failed(err, ticket)
          return
        }
      }
    })()
    return () => { runRef.current++ }
    // presetTick is the "window released" signal; presetStart alone changes mid-drag.
  }, [mode, presetTick, file.id, isImage, duration, cutOut, cleanUp]) // eslint-disable-line react-hooks/exhaustive-deps

  const generate = async (): Promise<void> => {
    // Sticker seconds (kept / speed) — the cap is on the sticker. Checking the raw kept
    // span silently swallowed Generate for any sped-up cut longer than the cap of source.
    if (!isImage && tooLong) return
    const ticket = ++runRef.current
    try {
      const d = await encodeDraft(customReq, ticket)
      if (!d) return
      setDraft(d)
      setBusy(null)
      setShowSource(false)
    } catch (err) {
      failed(err, ticket)
    }
  }

  useEffect(() => {
    if (artTick) void generate()
  }, [artTick]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let live = true
    void suggestArtwork(file.id).then(s => { if (live) setSuggested(s) }).catch(() => {})
    return () => { live = false }
  }, [file.id])

  const addToPack = async (): Promise<void> => {
    if (!draft || !fresh || committing) return
    // Marked committed before the call: on success the parent closes this editor while
    // its promise is still settling, and the unmount cleanup must not discard the draft.
    committedRef.current = true
    draftRef.current = null
    sessionStorage.removeItem(draftKey)
    setCommitting(true)
    try {
      await onAddedToPack?.(draft.jobId, draft.sizeBytes, replaceAt, emojis)
    } catch (err) {
      // Not in the pack after all: it is a reviewable draft again, so Add can be retried
      // and closing the editor still cleans it up.
      committedRef.current = false
      draftRef.current = draft.jobId
      sessionStorage.setItem(draftKey, draft.jobId)
      toastError(err, 'Could not add the sticker to the pack')
    } finally {
      setCommitting(false)
    }
  }

  const pickMode = (m: EditorMode): void => {
    if (m === mode) return
    // The old mode's encode can't finish into this one; left alone its progress froze
    // on screen and Generate stayed disabled. Stop it (and free its encode slot).
    if (busy) stopEncode()
    if (m === 'custom') {
      // Custom opens on exactly what the preset made, so its result stays addable.
      // That is a fresh start, not an edit: nothing to undo back to.
      history.current = []
      undoing.current = true
      setCanUndo(false)
      setSpans([presetWindow])
      setFps(presetFps(mode))
      setSpeed(1)
      setBoomerang(false)
      setBg(alphaSource ? 'clear' : 'solid')
      setPad(needsFraming)
      setCrop(squareCrop(meta.width, meta.height))
      setBorder(false)
    }
    setError(null)
    setMode(m)
  }

  useEffect(() => {
    if (isImage) return
    let url: string | null = null
    let cancelled = false
    filmstripUrl(file.id).then(u => {
      if (!cancelled) { url = u; setStripUrl(u) }
    })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [file.id, isImage])

  useEffect(() => {
    const v = videoRef.current
    if (!v || isImage) return
    const onTick = (): void => {
      // The sticker owns the playhead while it is on screen; the source stays parked.
      if (showingRef.current) { if (!v.paused) v.pause(); return }
      setCurrentTime(v.currentTime)
      if (scrubbing.current) return
      const cur = spansRef.current
      if (!cur.length) return
      const ct = v.currentTime
      // Walk the kept ranges in order: which one are we in, or just past?
      let i = -1
      for (let k = 0; k < cur.length; k++) if (ct >= cur[k].start - 0.4) i = k
      if (i === -1) { v.currentTime = cur[0].start; return }   // before the first range
      if (ct >= cur[i].end - 0.03) v.currentTime = (cur[i + 1] ?? cur[0]).start
    }
    v.currentTime = spansRef.current[0]?.start ?? 0
    v.play().then(() => setPlaying(true)).catch(() => {})
    v.addEventListener('timeupdate', onTick)
    return () => v.removeEventListener('timeupdate', onTick)
  }, [file.id, isImage])

  // The preview plays at the sticker's speed, so what you trim is what you'll see.
  useEffect(() => {
    const v = videoRef.current
    if (v) v.playbackRate = mode === 'custom' ? speed : 1
  }, [speed, mode])

  // The source only plays while it is what's on screen.
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    if (showingSticker) v.pause()
    else if (playingRef.current) v.play().catch(() => {})
  }, [showingSticker])

  // An animated <img> exposes no clock, but it starts on load and loops at its own
  // measured duration — close enough to walk the playhead through the kept cuts.
  const stickerDur = draft?.spec?.duration ?? 0
  useEffect(() => {
    if (!showingSticker || stickerDur <= 0) return
    if (!stickerT0.current) stickerT0.current = performance.now()
    const id = setInterval(() => {
      setStickerOut(((performance.now() - stickerT0.current) / 1000) % stickerDur)
    }, 40)
    return () => clearInterval(id)
  }, [showingSticker, stickerDur])

  // The caption bitmap follows the text, position and border (the border moves the safe area).
  useEffect(() => {
    let live = true
    const t = setTimeout(() => {
      // Presets never add the white border, whatever Custom last had switched on.
      void renderCaption(captionText, captionPos, mode === 'custom' && border).then(art => { if (live) setCaption(art) })
    }, 200)
    return () => { live = false; clearTimeout(t) }
  }, [captionText, captionPos, border, mode])

  // A preset re-encodes once the caption has settled (not on every keystroke).
  useEffect(() => {
    if (isImage || mode === 'custom' || captionKey === presetCaption.current) return
    const t = setTimeout(() => setPresetTick(n => n + 1), 900)
    return () => clearTimeout(t)
  }, [captionKey, mode, isImage])

  // Live projection — Custom only. Presets measure the real encode instead.
  const estKey = JSON.stringify({ s: spans, c: pad ? null : crop, b: border, p: pad, f: fps, v: speed, m: boomerang, k: bg === 'key' ? [keyColor, keySim] : bg, t: caption?.url.length && `${caption.text}|${caption.pos}` })
  useEffect(() => {
    if (isImage || mode !== 'custom') return
    const ctrl = new AbortController()
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | undefined
    setEstimating(true)
    const req = customReq
    const debounce = setTimeout(function go(): void {
      estimate(req, ctrl.signal)
        .then(r => {
          if (cancelled) return
          if (r.busy) { retry = setTimeout(go, 700); return }   // one estimate per user — retry
          setEst(r); setEstimating(false)
        })
        .catch(() => { if (!cancelled) setEstimating(false) })
    }, 450)
    return () => { cancelled = true; ctrl.abort(); clearTimeout(debounce); if (retry) clearTimeout(retry) }
  }, [estKey, file.id, isImage, mode]) // eslint-disable-line react-hooks/exhaustive-deps

  const seekPreview = (t: number): void => {
    const v = videoRef.current
    if (!v) return
    setShowSource(true)
    scrubbing.current = true
    v.pause()
    v.currentTime = t
    setCurrentTime(t)
  }

  const endScrub = (): void => {
    scrubbing.current = false
    if (playingRef.current) videoRef.current?.play().catch(() => {})
  }

  const togglePlay = (): void => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) { v.play().then(() => setPlaying(true)).catch(() => {}) }
    else { v.pause(); setPlaying(false) }
  }

  const stepFrame = (dir: -1 | 1): void => {
    const v = videoRef.current
    if (!v) return
    setShowSource(true)
    v.pause()
    setPlaying(false)
    const t = Math.min(duration, Math.max(0, v.currentTime + dir / sourceFps))
    v.currentTime = t
    setCurrentTime(t)
  }

  // Set the in/out of the cut under the playhead (or the nearest one) — Custom only.
  const markAt = (edge: 'in' | 'out'): void => {
    const t = currentTime
    const dist = (s: Span): number => (t >= s.start && t <= s.end ? 0 : Math.min(Math.abs(t - s.start), Math.abs(t - s.end)))
    let i = 0
    spans.forEach((s, k) => { if (dist(s) < dist(spans[i])) i = k })
    const next = spans.map((s, k) => k !== i ? s
      : edge === 'in' ? { start: Math.min(t, s.end - 0.3), end: s.end } : { start: s.start, end: Math.max(t, s.start + 0.3) })
    setSpans(normalizeSpans(next, duration, maxSpan))
  }

  // Undo for the cuts. A drag changes them many times a second: it counts as one step.
  const history = useRef<Span[][]>([])
  const lastSpans = useRef(spans)
  const lastChange = useRef(0)
  const undoing = useRef(false)
  const [canUndo, setCanUndo] = useState(false)
  useEffect(() => {
    const prev = lastSpans.current
    lastSpans.current = spans
    if (prev === spans) return
    if (undoing.current) { undoing.current = false; return }
    if (JSON.stringify(prev) === JSON.stringify(spans)) return
    const now = performance.now()
    if (now - lastChange.current > 500) {
      history.current = [...history.current.slice(-49), prev]
      setCanUndo(true)
    }
    lastChange.current = now
  }, [spans])
  const undo = (): void => {
    const prev = history.current.pop()
    if (!prev) return
    undoing.current = true
    lastChange.current = 0
    setSpans(prev)
    setCanUndo(history.current.length > 0)
  }

  const cutAtPlayhead = (): void => {
    const t = currentTime
    const inSpan = spans.some(s => t > s.start + 0.05 && t < s.end - 0.05)
    const next = inSpan
      ? splitAt(spans, t)
      : [...spans, { start: t, end: Math.min(duration, t + 1) }]
    setSpans(normalizeSpans(next, duration, maxSpan))
  }

  const kept = keptSeconds(activeSpans)
  const playheadTime = showingSticker && stickerDur > 0
    ? sourceTimeAt(activeSpans, (mode === 'custom' && boomerang ? 1 - Math.abs(1 - 2 * stickerOut / stickerDur) : stickerOut / stickerDur) * kept)
    : currentTime

  // Editor keys. Skipped while typing, and space is left to a focused button.
  const keys = useRef({ togglePlay, stepFrame, markAt, cutAtPlayhead, undo, mode, showingSticker })
  keys.current = { togglePlay, stepFrame, markAt, cutAtPlayhead, undo, mode, showingSticker }
  useEffect(() => {
    if (isImage) return
    const onKey = (e: KeyboardEvent): void => {
      const el = e.target as HTMLElement
      if (el.closest('input, textarea, select, [contenteditable]') || e.altKey) return
      const k = keys.current
      if (e.metaKey || e.ctrlKey) {
        if (e.key.toLowerCase() === 'z' && !e.shiftKey && k.mode === 'custom') { e.preventDefault(); k.undo() }
        return
      }
      if (e.key === ' ' && !el.closest('button')) {
        e.preventDefault()
        if (k.showingSticker) setShowSource(true)
        k.togglePlay()
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        k.stepFrame(e.key === 'ArrowLeft' ? -1 : 1)
      } else if (k.mode !== 'custom' || k.showingSticker) {
        // The playhead is following the sticker, and the In/Out/Cut buttons are hidden:
        // a stray key here cut at a position nobody could see and threw the result away.
      } else if (e.key === 'i' || e.key === 'o') {
        k.markAt(e.key === 'i' ? 'in' : 'out')
      } else if (e.key === 'c') {
        k.cutAtPlayhead()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isImage])

  // Sticker seconds, not source: sped up, the same cuts play shorter. WhatsApp's cap is
  // on the sticker, so up to cap × outRate seconds of source may be kept.
  const outDur = keptSeconds(spans) / outRate
  const tooLong = outDur > MAX_STICKER_SEC + 0.01
  const maxSpan = Math.min(MAX_STICKER_SEC * outRate, duration)
  const rateNote = [speed !== 1 && `at ${speed}×`, boomerang && 'there and back'].filter(Boolean).join(', ')
  // Slowing down or doubling back lowers the source cap: trim to it.
  const changeRate = (v: number, back: boolean): void => {
    setSpeed(v)
    setBoomerang(back)
    setSpans(cur => normalizeSpans(cur, duration, Math.min(MAX_STICKER_SEC * playRate(v, back), duration)))
  }
  const faster = speed < 1 ? 1 : 1.5

  const chooseMoment = (start: number, end: number | null): void => {
    if (mode === 'custom') {
      setSpans(normalizeSpans([{ start, end: end ?? start + maxSpan }], duration, maxSpan))
      setShowSource(true)
      return
    }
    userPicked.current = true
    wantLen.current = end == null ? null : end - start
    setPresetStart(start)
    if (end != null) setPresetLen(end - start)
    setPresetTick(t => t + 1)
  }

  const chooseBackground = (next: Background): void => {
    const el = isImage ? imageRef.current : videoRef.current
    if (next === 'key' && el) {
      // Start from the colour around the edge of what the sticker shows.
      const c = document.createElement('canvas')
      c.width = c.height = 96
      const ctx = c.getContext('2d')
      const r = pad ? { x: 0, y: 0, w: meta.width, h: meta.height } : crop
      try {
        ctx!.drawImage(el, r.x, r.y, r.w, r.h, 0, 0, 96, 96)
        setKeyColor(edgeColor(ctx!.getImageData(0, 0, 96, 96).data, 96, 96))
      } catch { /* nothing decoded yet: the colour can still be picked by hand */ }
    }
    setBg(next)
  }
  // What the stage shows behind the picture, in any mode.
  const clear = mode === 'custom' ? bg !== 'solid' || cutOut : alphaSource

  const onSpansChange = (next: Span[]): void => {
    setSpans(next.length ? next : [{ start: 0, end: Math.min(MAX_STICKER_SEC, duration) }])
  }

  const onPresetWindow = (next: Span[]): void => {
    const s = next[0]
    if (!s) return
    userPicked.current = true
    wantLen.current = null
    setPresetStart(Math.max(0, Math.min(s.start, duration - presetLen)))
  }

  // Collapse to one span of `sec` from the first kept start — the "trim to fit" action.
  const trimTo = (sec: number): void => {
    let s = spans[0]?.start ?? 0
    let e = s + sec
    if (e > duration) { e = duration; s = Math.max(0, e - sec) }
    setSpans([{ start: s, end: e }])
  }

  // Smooth seams: snap every join — each cut between pieces and the loop back to the
  // start — or just seam `only`. Cuts may grow the sticker (reported), the loop only
  // trims. Presets hand over to Custom, where cuts can move.
  const spansKey = JSON.stringify(spans)
  const seamReqKey = JSON.stringify({ s: spans, c: pad ? null : crop, b: border, p: pad, f: fps, v: speed, m: boomerang })
  const smoothSeams = async (only?: number): Promise<void> => {
    // A preset encode is abandoned anyway when this hands over to Custom (pickMode stops it).
    if (isImage || smoothing || (busy && mode === 'custom')) return
    const req = mode === 'custom' ? customReq : presetReq(mode, presetStart, presetLen)
    const base = mode === 'custom' ? spans : [presetWindow]
    if (mode !== 'custom') pickMode('custom')
    setSmoothing(true)
    try {
      let r = await planSeams(req, only)
      for (let i = 0; r.busy && i < 8; i++) {
        await new Promise(res => setTimeout(res, 300))
        r = await planSeams(req, only)
      }
      if (r.busy || r.unknown) { setError('Could not analyse the seams — try again'); return }
      setSpans(r.spans)
      setSeamNote({ ...r, key: JSON.stringify(r.spans), delta: keptSeconds(r.spans) - keptSeconds(base), single: only != null })
    } catch {
      setError('Could not analyse the seams — try again')
    } finally {
      setSmoothing(false)
    }
  }
  // End a piece before the black it runs into (or start it after).
  const fixBlank = (piece: number, kind: 'ends-blank' | 'starts-blank', at: number): void => {
    setSpans(normalizeSpans(spans.map((s, i) => i !== piece ? s
      : kind === 'ends-blank' ? { start: s.start, end: at } : { start: at, end: s.end }), duration, maxSpan))
  }

  // Live seam scores while editing in Custom, for the markers on the timeline.
  useEffect(() => {
    if (isImage || mode !== 'custom') return
    const ctrl = new AbortController()
    const req = customReq
    const key = seamReqKey
    const t = setTimeout(() => {
      planSeams(req, -1, ctrl.signal)   // -1 = score only, snap nothing
        .then(r => { if (!r.busy && !r.unknown) setSeamLive({ ...r, key }) })
        .catch(() => {})
    }, 500)
    return () => { clearTimeout(t); ctrl.abort() }
  }, [seamReqKey, mode, isImage]) // eslint-disable-line react-hooks/exhaustive-deps

  const SEAM_TEXT: Record<SeamLabel, string> = {
    seamless: 'seamless', smooth: 'smooth', noticeable: 'noticeable', jump: 'jump', hard: 'hard jump', shot: 'shot change',
  }
  const live = seamLive && seamLive.key === seamReqKey ? seamLive : null
  const note = seamNote && seamNote.key === spansKey ? seamNote : null
  const seamMarkers = mode === 'custom' && live
    ? live.seams.map(sm => ({
      at: sm.end,
      kind: sm.kind,
      label: sm.label,
      title: `${sm.kind === 'loop' ? 'Loop' : `Cut ${sm.index + 1}`} ${sm.end.toFixed(2)}s → ${sm.start.toFixed(2)}s: ${SEAM_TEXT[sm.label]}`
        + (sm.best.changed ? ` — click to snap (→ ${SEAM_TEXT[sm.best.label]})` : ' — nothing in reach is smoother'),
      onClick: sm.best.changed ? () => void smoothSeams(sm.index) : undefined,
    }))
    : []
  const warnings = (note ?? live)?.warnings ?? []

  const keying = mode === 'custom' && bg === 'key' && !cutOut && !showingSticker
  const primary = fresh
    ? { label: replaceAt != null ? 'Replace in pack' : 'Add to pack', onClick: () => void addToPack(), disabled: !!busy || committing }
    : mode === 'custom'
      ? { label: busy ? `Generating… ${Math.round(busy.progress * 100)}%` : 'Generate', onClick: () => void generate(), disabled: !!busy || (!isImage && tooLong) }
      : { label: busy ? `Encoding… ${Math.round(busy.progress * 100)}%` : 'Add to pack', onClick: () => void addToPack(), disabled: true }

  const modes: Array<{ m: EditorMode; title: string; sub: string }> = [
    { m: 'short', title: 'Short', sub: `${sourceFps}fps · smoothest, as long as fits` },
    ...(offerLong ? [{ m: 'long' as const, title: 'Long', sub: `${LONG_FPS}fps · up to ${MAX_STICKER_SEC}s, a bit choppier` }] : []),
    { m: 'custom', title: 'Custom', sub: 'trim, cut, frame, fps yourself' },
  ]

  return (
    <div className="editor-screen">
      <div className="editor-topbar">
        <button className="btn btn-ghost btn-sm" onClick={onClose}><Icon name="back" /> Back</button>
        <div className="editor-title">
          <h2 title={file.originalName}>{displayName(file.originalName)}</h2>
          <span className="meta-line">
            {isImage
              ? `image · ${meta.width}×${meta.height}`
              : `${meta.width}×${meta.height} · ${sourceFps}fps · ${duration.toFixed(1)}s`}
          </span>
        </div>
        <div className="editor-topbar-actions">
          {error && <span className="error-inline" title={error}>{error}</span>}
          <button className="btn btn-primary" disabled={primary.disabled} onClick={primary.onClick}>
            {primary.label}
          </button>
        </div>
      </div>

      <div className="editor-body">
        <section className="editor-stage-row">
          {fresh && !busy && (
            <div className="seg view-toggle">
              <button className={`seg-btn ${!showSource ? 'active' : ''}`} onClick={() => setShowSource(false)}>Sticker</button>
              <button className={`seg-btn ${showSource ? 'active' : ''}`} onClick={() => setShowSource(true)}>Source</button>
            </div>
          )}
          <div className="stage-outer" style={{ position: 'relative', ...(!showingSticker && mode === 'custom' && border ? { background: clear ? undefined : '#ffffff', padding: '5.08%' } : {}) }}>
            <div className={`stage ${clear ? 'stage-clear' : ''}`}>
              {isImage
                ? <img ref={imageRef} style={keying ? { opacity: 0 } : undefined} className="crop-full" src={videoUrl(file.id)} alt={file.originalName} />
                : <video ref={videoRef} style={keying ? { opacity: 0 } : undefined} className="crop-full" src={videoUrl(file.id)} muted playsInline loop autoPlay />}
              {keying && <KeyPreview source={isImage ? imageRef : videoRef} color={keyColor} similarity={keySim} />}
              {mode === 'custom' && !pad && !showingSticker && (
                <CropBox meta={meta} crop={crop} onChange={setCrop} overlay={caption?.url ?? null} border={border} />
              )}
              {showingSticker && draft && (
                <StickerPreview
                  key={draft.jobId}
                  jobId={draft.jobId}
                  className="crop-full sticker-result"
                  onLoad={() => { stickerT0.current = performance.now(); setStickerOut(0) }}
                />
              )}
              {busy && (
                <div className="stage-status">
                  <span>{mode === 'custom' ? 'Generating' : 'Encoding'} · {Math.round(busy.progress * 100)}%</span>
                  <span className="stage-status-sub">{busy.stage}</span>
                  <div className="progress slim"><div className="progress-fill" style={{ width: `${Math.round(busy.progress * 100)}%` }} /></div>
                  <button className="btn btn-ghost btn-sm" onClick={stopEncode}>Stop</button>
                </div>
              )}
            </div>
            {/* Fit whole: the output square is this box, so the caption sits on it as-is. */}
            {(mode !== 'custom' || pad) && !showingSticker && caption && (
              <img className="caption-overlay" src={caption.url} alt="" />
            )}
          </div>

          {mode === 'custom' && !showingSticker && (
            <div className="stage-tools">
              {needsFraming && (
                <div className="seg">
                  <button className={`seg-btn ${!pad ? 'active' : ''}`} onClick={() => { setPad(false); setCrop(squareCrop(meta.width, meta.height)) }}>Crop</button>
                  <button className={`seg-btn ${pad ? 'active' : ''}`} onClick={() => setPad(true)}>Fit whole</button>
                </div>
              )}
              <button className="btn btn-ghost btn-sm" disabled={pad || cropDetecting} onClick={async () => {
                setCropDetecting(true)
                const c = await detectCrop(file.id).catch(() => null)
                setCrop(c ? squareInside(c) : squareCrop(meta.width, meta.height))
                setCropDetecting(false)
              }}>{cropDetecting ? 'Detecting…' : 'Auto black borders'}</button>
              <button className="btn btn-ghost btn-sm" disabled={pad} onClick={() => setCrop(squareCrop(meta.width, meta.height))}>Reset crop</button>
              <button
                className={`btn btn-ghost btn-sm ${border ? 'active' : ''}`}
                onClick={() => setBorder(!border)}
                title="Insets content so WhatsApp's rounded corners don't clip edge text"
              >{clear ? 'Inset' : 'White border'}</button>
            </div>
          )}
        </section>

        {!isImage && (
          <section className="editor-timeline-row">
            <div className="tl-transport">
              {showingSticker ? (
                <span className="tl-following-note">
                  ● Sticker loop · {stickerOut.toFixed(1)}s / {stickerDur.toFixed(1)}s — green playhead = where it is in the source
                </span>
              ) : (
                <>
                  <button className="btn btn-ghost btn-sm tl-play" onClick={togglePlay} title={playing ? 'Pause (space)' : 'Play (space)'}>
                    <Icon name={playing ? 'pause' : 'play'} />
                  </button>
                  <button className="btn btn-ghost btn-sm tl-step" onClick={() => stepFrame(-1)} title="Previous frame (←)"><Icon name="chevLeft" /></button>
                  <button className="btn btn-ghost btn-sm tl-step" onClick={() => stepFrame(1)} title="Next frame (→)"><Icon name="chevRight" /></button>
                  <span className="tl-time">{clock(currentTime, duration >= 60)} <small>/ {clock(duration, duration >= 60)}</small></span>
                </>
              )}
              {mode === 'custom' && !showingSticker && (
                <>
                  <button className="btn btn-ghost btn-sm" onClick={() => markAt('in')} title="Set the cut's start here (I)">[ In</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => markAt('out')} title="Set the cut's end here (O)">Out ]</button>
                  <button className="btn btn-ghost btn-sm" onClick={cutAtPlayhead} title="Split the cut here, or add a new one at the playhead (C)"><Icon name="scissors" /> Cut</button>
                  <button className="btn btn-ghost btn-sm" disabled={!canUndo} onClick={undo} title="Undo the last change to the cuts (⌘/Ctrl-Z)">Undo</button>
                </>
              )}
              <button
                className="btn btn-ghost btn-sm tl-loop-btn"
                disabled={smoothing || (!!busy && mode === 'custom') || (mode === 'custom' && boomerang && spans.length < 2)}
                onClick={() => void smoothSeams()}
                title="Move each cut, and the loop back to the start, to where the footage joins most smoothly. The loop only trims; cuts may lengthen the sticker a little."
              >{smoothing ? 'Checking seams…' : <><Icon name="loop" /> Smooth seams</>}</button>
            </div>
            {moments.length > 0 && (
              <div className="moments">
                <span className="ctl-label">Best moments</span>
                {moments.map((m, i) => {
                  const w = activeSpans[0]
                  const on = activeSpans.length === 1 && Math.abs(w.start - m.start) < 0.06 && w.end <= m.end + 0.06
                  return (
                    <button
                      key={m.start}
                      className={`btn btn-ghost btn-sm ${on ? 'active' : ''}`}
                      aria-pressed={on}
                      disabled={!!busy && mode === 'custom'}
                      onClick={() => chooseMoment(m.start, m.end)}
                    >{i === 0 && <Icon name="star" />} {clock(m.start, duration >= 60)}{m.loops ? ' · loops' : ''}</button>
                  )
                })}
                {moments.every(m => m.start > 0.1) && (
                  <button className="btn btn-ghost btn-sm" disabled={!!busy && mode === 'custom'} onClick={() => chooseMoment(0, null)}>From the start</button>
                )}
              </div>
            )}
            {mode === 'custom' ? (
              <Timeline
                duration={duration}
                spans={spans}
                stripUrl={stripUrl}
                aspect={meta.width / meta.height}
                maxSpan={maxSpan}
                currentTime={playheadTime}
                playhead={showingSticker ? 'sticker' : 'source'}
                seams={seamMarkers}
                rate={outRate}
                rateNote={rateNote}
                onChange={onSpansChange}
                onSeek={seekPreview}
                onSeekEnd={endScrub}
              />
            ) : (
              <Timeline
                duration={duration}
                spans={[presetWindow]}
                stripUrl={stripUrl}
                aspect={meta.width / meta.height}
                maxSpan={maxSpan}
                currentTime={playheadTime}
                playhead={showingSticker ? 'sticker' : 'source'}
                onChange={onPresetWindow}
                onSeek={seekPreview}
                onSeekEnd={endScrub}
                lockLength
                onDragEnd={() => setPresetTick(t => t + 1)}
              />
            )}
            {note && (
              <div className="seam-note">
                {note.seams.filter(sm => !note.single || sm.applied).map(sm => (
                  <p key={sm.index} className={`seam-line seam-${sm.applied ? sm.best.label : sm.label}`}>
                    <b>{sm.kind === 'loop' ? 'Loop' : `Cut ${sm.index + 1}`}</b>{' '}
                    {sm.applied
                      ? <>{SEAM_TEXT[sm.label]} → <strong>{SEAM_TEXT[sm.best.label]}</strong></>
                      : sm.label === 'shot'
                        ? <><strong>shot change</strong> — kept; a clean cut between shots reads as an edit</>
                        : sm.label === 'seamless' || sm.label === 'smooth'
                          ? <>already <strong>{SEAM_TEXT[sm.label]}</strong></>
                          : <><strong>{SEAM_TEXT[sm.label]}</strong> — nothing within reach is smoother; these moments never line up</>}
                  </p>
                ))}
                <p className="seam-line seam-sum">
                  {note.seams.some(sm => sm.applied)
                    ? <>{note.delta > 0.005 ? `+${note.delta.toFixed(2)}s longer — check the size estimate` : note.delta < -0.005 ? `trimmed ${(-note.delta).toFixed(2)}s` : 'same length'}{fresh ? '' : ' · Generate to see it'}</>
                    : 'no changes'}
                </p>
              </div>
            )}
            {warnings.map(w => (
              <p key={`${w.piece}-${w.kind}`} className="seam-line seam-warn">
                <b>{spans.length > 1 ? `Piece ${w.piece + 1}` : 'Clip'}</b>{' '}
                {w.kind === 'ends-blank' ? <>runs into black at {w.at.toFixed(2)}s — the loop jumps out of it</> : <>starts on black until {w.at.toFixed(2)}s</>}
                {mode === 'custom' && (
                  <button className="btn btn-sm" onClick={() => fixBlank(w.piece, w.kind, w.at)}>
                    {w.kind === 'ends-blank' ? `End at ${w.at.toFixed(2)}s` : `Start at ${w.at.toFixed(2)}s`}
                  </button>
                )}
              </p>
            ))}
            <p className="tl-hint">
              {mode === 'custom'
                ? TOUCH
                  ? <>Drag a cut’s handles to trim, its body to move · tap or drag the ruler to scrub{spans.length > 1 ? ' · ✕ removes a cut' : ''}</>
                  : <>Drag a cut’s handles to trim, its body to move · click or drag the ruler to scrub · space play · ←/→ frame · I/O set in/out · C cut · ⌘/Ctrl-Z undo{spans.length > 1 ? ' · ✕ removes a cut' : ''} · ⌘/Ctrl-scroll to zoom</>
                : <>Slide the window to pick another moment — it re-encodes when you let go. The length is whatever fits at {presetFps(mode)}fps.{TOUCH ? '' : ' Space play · ←/→ frame.'}</>}
            </p>
          </section>
        )}

        <section className="editor-config-row">
          {!isImage && (
            <div className="mode-picker">
              {modes.map(({ m, title, sub }) => (
                <button key={m} className={`mode-btn ${mode === m ? 'active' : ''}`} onClick={() => pickMode(m)}>
                  <b>{title}</b>
                  <span>{sub}</span>
                </button>
              ))}
            </div>
          )}

          {
            <div className="fps-row">
              <span className="ctl-label">Caption</span>
              <div className="caption-row">
                <input
                  className="caption-input"
                  maxLength={80}
                  placeholder="meme text — optional"
                  value={captionText}
                  disabled={!!busy && mode === 'custom'}
                  onChange={e => setCaptionText(e.target.value)}
                />
                <div className="seg">
                  {(['top', 'bottom'] as const).map(p => (
                    <button key={p} className={`seg-btn ${captionPos === p ? 'active' : ''}`} disabled={!!busy && mode === 'custom'} onClick={() => setCaptionPos(p)}>
                      {p === 'top' ? 'Top' : 'Bottom'}
                    </button>
                  ))}
                </div>
              </div>
              <span className="fps-note">Burned into every frame, exactly as the preview shows it.</span>
            </div>
          }

          <div className="fps-row">
            <span className="ctl-label">
              Emojis
              {draft?.jobId && !busy && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm est-inline"
                  disabled={suggestingEmojis}
                  onClick={() => {
                    setSuggestingEmojis(true)
                    void suggestStickerEmojis(draft.jobId)
                      .then(r => { if (r.emojis.length) { emojisTouched.current = true; setEmojis(r.emojis) } })
                      .catch(err => toastError(err, 'Could not suggest emojis'))
                      .finally(() => setSuggestingEmojis(false))
                  }}
                >{suggestingEmojis ? 'Suggesting…' : 'Auto-suggest'}</button>
              )}
            </span>
            <EmojiPicker value={emojis} onChange={next => { emojisTouched.current = true; setEmojis(next) }} />
          </div>

          {fresh && draft?.spec && !busy && (
            <div className="result-block">
              <span className="ctl-label">This is the real sticker</span>
              <SpecTable spec={draft.spec} />
            </div>
          )}

          {mode === 'custom' && !isImage && choices.length > 1 && (
            <div className="fps-row">
              <span className="ctl-label">Frame rate</span>
              <div className="seg">
                {choices.map(f => (
                  <button
                    key={f}
                    className={`seg-btn ${fps === f ? 'active' : ''}`}
                    disabled={!!busy}
                    onClick={() => setFps(f)}
                  >{f}{f === sourceFps ? ' · source' : ''}</button>
                ))}
              </div>
              <span className="fps-note">Same speed either way. Lower is choppier, but fits more seconds or a sharper picture.</span>
            </div>
          )}

          {mode === 'custom' && !isImage && (
            <div className="fps-row">
              <span className="ctl-label">Speed</span>
              <div className="seg">
                {SPEEDS.map(v => (
                  <button
                    key={v}
                    className={`seg-btn ${speed === v ? 'active' : ''}`}
                    disabled={!!busy}
                    onClick={() => changeRate(v, boomerang)}
                  >{v}×</button>
                ))}
              </div>
              <span className="fps-note">
                {speed < 1
                  ? `Slow motion: every frame of the clip stays on screen longer, so the sticker runs at ${fps}fps`
                  : 'Plays the moment faster: fewer frames to store, so it stays sharp at full frame rate'}
                {speed !== 1 ? ` · ${keptSeconds(spans).toFixed(1)}s of clip → ${outDur.toFixed(1)}s sticker` : ''}.
              </span>
            </div>
          )}

          {mode === 'custom' && !isImage && (
            <div className="fps-row">
              <span className="ctl-label">Playback</span>
              <div className="seg">
                {[false, true].map(back => (
                  <button key={String(back)} className={`seg-btn ${boomerang === back ? 'active' : ''}`} disabled={!!busy} onClick={() => changeRate(speed, back)}>
                    {back ? 'Boomerang' : 'Forward'}
                  </button>
                ))}
              </div>
              <span className="fps-note">
                {boomerang
                  ? 'Plays forward, then backward, so it always loops smoothly. It takes twice the space, and the preview shows only the forward half until you Generate.'
                  : 'Boomerang plays the moment forward, then backward, so it always loops smoothly.'}
              </span>
            </div>
          )}

          {(isImage || mode === 'custom' || suggested.cutOut || suggested.cleanUp || cutOut || cleanUp) && (
            <div className="fps-row">
              <span className="ctl-label">Artwork</span>
              <div className="seg">
                {([['Cut out', cutOut, setCutOut, suggested.cutOut], ['Clean up', cleanUp, setCleanUp, suggested.cleanUp]] as const).map(([label, on, set, hint]) => (
                  <button
                    key={label}
                    className={`seg-btn ${on ? 'active' : ''}`}
                    aria-pressed={on}
                    disabled={!!busy}
                    onClick={() => { set(!on); if (isImage) setArtTick(n => n + 1) }}
                  >{label}{hint && !on ? ' · suggested' : ''}</button>
                ))}
              </div>
              <span className="fps-note">
                Cut out removes a plain background and gives the drawing a white sticker outline.
                {' '}Clean up sharpens blurry or blocky drawings; photos come out looking painted.
              </span>
            </div>
          )}

          {mode === 'custom' && !cutOut && (
            <div className="fps-row">
              <span className="ctl-label">Background</span>
              <div className="seg">
                {([['solid', 'Keep'], ['clear', 'Transparent'], ['key', 'Remove a colour']] as const).map(([v, label]) => (
                  <button key={v} className={`seg-btn ${bg === v ? 'active' : ''}`} disabled={!!busy} onClick={() => chooseBackground(v)}>{label}</button>
                ))}
              </div>
              {bg === 'key' && (
                <div className="key-row">
                  <label>Colour <input type="color" value={keyColor} disabled={!!busy} onChange={e => setKeyColor(e.target.value)} /></label>
                  <label className="key-strength">Strength
                    <input type="range" min={0.02} max={0.45} step={0.01} value={keySim} disabled={!!busy} onChange={e => setKeySim(Number(e.target.value))} />
                  </label>
                </div>
              )}
              <span className="fps-note">
                {bg === 'key'
                  ? 'Works on a plain backdrop, like a green screen. The colour goes everywhere it appears, on the subject too.'
                  : bg === 'clear'
                    ? pad || alphaSource
                      ? 'The chat shows through around the picture, instead of black.'
                      : 'This picture fills the whole square, so there is nothing to see through. Try Fit whole, or Remove a colour.'
                    : 'The picture as it is, with black where it doesn’t fill the square.'}
              </span>
            </div>
          )}

          {mode === 'custom' && !isImage && !fresh && (
            <div
              className={`budget est-line ${(tooLong || est?.fits === false || est?.quality === 'very soft') ? 'budget-over' : ''}`}
              data-quality={est?.fits ? est.quality : undefined}
            >
              {tooLong
                ? <span>WhatsApp caps stickers at {MAX_STICKER_SEC}s — trim below {MAX_STICKER_SEC}s</span>
                : est?.fits === false
                ? (
                  <>
                    <span>Won’t fit even at {est.fps ?? fps}fps — about {(est.maxSeconds ?? 0).toFixed(1)}s fits at this framing{pad ? '' : ' (try Fit whole)'}.</span>
                    <span className="est-actions">
                      {speed < 1.5 && (
                        <button className="btn btn-sm" onClick={() => setSpeed(faster)}>Try {faster}× speed</button>
                      )}
                      {fps > LONG_FPS && choices.includes(LONG_FPS) && (
                        <button className="btn btn-sm" onClick={() => setFps(LONG_FPS)}>Try {LONG_FPS}fps</button>
                      )}
                      <button className="btn btn-sm" onClick={() => trimTo(est.maxSeconds ?? outDur)}>Trim · {(est.maxSeconds ?? 0).toFixed(1)}s</button>
                    </span>
                  </>
                )
                : est?.fits
                ? (
                  <span>
                    estimate <b>≈ {est.projectedKB}KB</b> · {outDur.toFixed(1)}s · {est.fps ?? fps}fps{est.fps != null && est.fps < fps ? ` (drops from ${fps} to keep detail)` : ''}
                    {' · '}<span className="est-q">{est.quality}</span>
                    {estimating ? ' · updating…' : ''} — Generate to see the real thing
                    {(est.quality === 'soft' || est.quality === 'very soft') && speed < 1.5 && (
                      <button className="btn btn-sm est-inline" onClick={() => setSpeed(faster)}>Sharper: {faster}× speed</button>
                    )}
                  </span>
                )
                : estimating
                ? <span>Checking how this cut fits…</span>
                : <span>{outDur.toFixed(1)}s · {fps}fps</span>}
            </div>
          )}

          {isImage && !fresh && (
            <p className="tl-hint">Still image — it becomes a motionless sticker. Frame it above, then Generate to see it.</p>
          )}
          {mode === 'custom' && was && !draft && !busy && (
            <p className="tl-hint">Opened with this sticker’s own settings. Change what you like, then Generate to see the new one — the sticker in the pack stays as it is until you replace it.</p>
          )}
          {mode === 'custom' && draft && !fresh && !busy && (
            <p className="tl-hint">You changed something since the last result — Generate again to see it.</p>
          )}
        </section>
      </div>
    </div>
  )
}

const clampN = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

// The white border shrinks the cropped picture to 460 of the sticker's 512px, so the
// caption (drawn on the full 512) reaches 26/460 past the crop box on every side.
const BORDER_REACH = `${(-26 / 460) * 100}%`
const BORDER_SPAN = `${(512 / 460) * 100}%`

function CropBox({ meta, crop, onChange, overlay = null, border = false }: {
  meta: { width: number; height: number }
  crop: CropRect
  onChange: (c: CropRect) => void
  overlay?: string | null
  border?: boolean
}) {
  const W = meta.width, H = meta.height
  const dispW = W >= H ? 100 : (W / H) * 100
  const dispH = W >= H ? (H / W) * 100 : 100
  const offX = (100 - dispW) / 2, offY = (100 - dispH) / 2
  const style: React.CSSProperties = {
    left: `${offX + (crop.x / W) * dispW}%`,
    top: `${offY + (crop.y / H) * dispH}%`,
    width: `${(crop.w / W) * dispW}%`,
    height: `${(crop.h / H) * dispH}%`
  }

  const drag = (mode: 'move' | 'nw' | 'ne' | 'sw' | 'se') => (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation()
    const stage = (e.currentTarget as HTMLElement).closest('.stage') as HTMLElement
    const rect = stage.getBoundingClientRect()
    const pxX = (dispW / 100 * rect.width) / W
    const pxY = (dispH / 100 * rect.height) / H
    const sx = e.clientX, sy = e.clientY
    const o = { ...crop }
    const right = o.x + o.w, bottom = o.y + o.h
    const onMove = (ev: PointerEvent): void => {
      const dx = (ev.clientX - sx) / pxX
      const dy = (ev.clientY - sy) / pxY
      if (mode === 'move') {
        onChange({ ...o, x: Math.round(clampN(o.x + dx, 0, W - o.w)), y: Math.round(clampN(o.y + dy, 0, H - o.h)) })
        return
      }
      const east = mode.includes('e'), south = mode.includes('s')
      const raw = east ? o.w + dx : o.w - dx
      const rawH = south ? o.h + dy : o.h - dy
      let side = Math.round((Math.abs(raw) + Math.abs(rawH)) / 2)
      let x = east ? o.x : right - side
      let y = south ? o.y : bottom - side
      if (x < 0) { side += x; x = 0 }
      if (y < 0) { side += y; y = 0 }
      if (x + side > W) side = W - x
      if (y + side > H) side = H - y
      side = Math.max(24, side)
      x = east ? o.x : right - side
      y = south ? o.y : bottom - side
      x = Math.round(clampN(x, 0, W - side))
      y = Math.round(clampN(y, 0, H - side))
      onChange({ w: side, h: side, x, y })
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div className="cropbox" style={style} onPointerDown={drag('move')}>
      {overlay && (
        <img
          className="caption-overlay"
          src={overlay}
          alt=""
          style={border ? { inset: 'auto', left: BORDER_REACH, top: BORDER_REACH, width: BORDER_SPAN, height: BORDER_SPAN } : undefined}
        />
      )}
      {(['nw', 'ne', 'sw', 'se'] as const).map(h => (
        <span key={h} className={`crop-handle ${h}`} onPointerDown={drag(h)} />
      ))}
    </div>
  )
}
