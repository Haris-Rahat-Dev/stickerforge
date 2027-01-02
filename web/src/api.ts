import type { ConvertRequest, CropRect, EstimateResult, FileRecord, Job, StickerSpec, StickerView } from './types.js'
import { authHeader, tokenQuery, freshTokenQuery } from './auth.js'
import type { Span } from './spans.js'

const BASE = ''

// Every /api call carries the ID token. One wrapper so no call site can forget it.
export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...(init.headers ?? {}), ...(await authHeader()) }
  return fetch(url, { ...init, headers })
}

export function uploadFile(file: File, onProgress?: (p: number) => void): Promise<FileRecord> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${BASE}/api/upload`)
    xhr.upload.onprogress = e => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText)
        xhr.status === 200 ? resolve(json) : reject(new Error(json.error || `Upload failed (${xhr.status})`))
      } catch { reject(new Error('Bad server response')) }
    }
    xhr.onerror = () => reject(new Error('Upload failed — is the server running?'))
    const fd = new FormData()
    fd.append('file', file)
    void authHeader().then(h => {
      for (const [k, v] of Object.entries(h)) xhr.setRequestHeader(k, v)
      xhr.send(fd)
    }).catch(reject)
  })
}

export interface ServerConfig {
  urlImport: boolean
  maxUploadMb?: number
  guestTtlHours?: number
  contactEmail?: string
}

export async function getServerConfig(): Promise<ServerConfig> {
  return packJson('/api/config', 'GET')
}

export async function claimGuestAccount(guestToken: string): Promise<{ claimed: { packs: number; jobs: number; files: number } }> {
  return packJson('/api/account/claim', 'POST', { guestToken })
}

export async function importFromUrl(url: string): Promise<{ files: FileRecord[]; skipped: number }> {
  return packJson('/api/import-url', 'POST', { url })
}

export async function listFiles(): Promise<FileRecord[]> {
  return packJson('/api/files', 'GET')
}

export async function deleteFile(id: string): Promise<void> {
  const res = await apiFetch(`${BASE}/api/file/${id}`, { method: 'DELETE' })
  // Already gone is what was asked for.
  if (!res.ok && res.status !== 404) throw new Error('Could not discard the upload')
}

// ponytail: <img>/<video> cannot send Authorization — append ?token= from the
// cached ID token. Ceiling: hour-long tokens; auth.ts refreshes the cache.
export function videoUrl(id: string): string {
  return `${BASE}/api/video/${id}${tokenQuery()}`
}

export async function filmstripUrl(id: string): Promise<string | null> {
  try {
    const res = await apiFetch(`${BASE}/api/filmstrip/${id}`)
    if (!res.ok) return null
    const blob = await res.blob()
    return URL.createObjectURL(blob)
  } catch { return null }
}

export async function detectCrop(id: string): Promise<CropRect | null> {
  const res = await apiFetch(`${BASE}/api/cropdetect/${id}`)
  if (!res.ok) return null
  return res.json()
}

/** Which of Cut out and Clean up suit this picture. A failed check suggests nothing. */
export async function suggestArtwork(id: string): Promise<{ cutOut: boolean; cleanUp: boolean }> {
  const res = await apiFetch(`${BASE}/api/artwork/${id}`)
  if (!res.ok) return { cutOut: false, cleanUp: false }
  return res.json()
}

/** `draft` encodes for review: hidden from the library until it joins a pack. */
export async function convert(settings: ConvertRequest, draft = false): Promise<string> {
  const res = await apiFetch(`${BASE}/api/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...settings, draft })
  })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || 'Convert failed')
  return json.jobId as string
}

export async function estimate(settings: ConvertRequest, signal?: AbortSignal): Promise<EstimateResult> {
  const res = await apiFetch(`${BASE}/api/estimate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
    signal,
  })
  if (!res.ok) throw new Error('Estimate failed')
  return res.json() as Promise<EstimateResult>
}

export type SeamLabel = 'seamless' | 'smooth' | 'noticeable' | 'jump' | 'hard' | 'shot'
export interface SeamReport {
  index: number
  kind: 'cut' | 'loop'
  end: number
  start: number
  label: SeamLabel
  cost: number | null
  best: { end: number; start: number; label: SeamLabel; cost: number; changed: boolean; grew: number }
  applied: boolean
}
export interface SeamWarning { piece: number; kind: 'ends-blank' | 'starts-blank'; at: number }
export interface SeamPlan {
  seams: SeamReport[]
  spans: Span[]
  grew: number
  typical: number
  warnings: SeamWarning[]
  busy?: boolean
  unknown?: boolean
}

/**
 * Score every join (cuts between pieces + the loop) and return the cuts with them
 * snapped — all of them, or just seam `only`.
 */
export async function planSeams(settings: ConvertRequest, only?: number, signal?: AbortSignal): Promise<SeamPlan> {
  const res = await apiFetch(`${BASE}/api/seams`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(only == null ? settings : { ...settings, only }),
    signal,
  })
  if (!res.ok) throw new Error('Seam analysis failed')
  return res.json() as Promise<SeamPlan>
}

/** A stretch of the clip worth making the sticker from. */
export interface Moment {
  start: number
  end: number
  /** Its end carries on into its start. */
  loops: boolean
}

/**
 * The best windows of the request's length, best first. Empty when the whole clip already
 * fits, and when the search fails: it is a suggestion, never a reason to stop.
 */
export async function findMoments(settings: ConvertRequest): Promise<Moment[]> {
  for (let i = 0; i < 8; i++) {
    const res = await apiFetch(`${BASE}/api/moments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }).catch(() => null)
    const r = res?.ok ? await res.json().catch(() => null) as { moments: Moment[]; busy?: boolean } | null : null
    if (!r?.busy) return r?.moments ?? []
    await new Promise(done => setTimeout(done, 300))
  }
  return []
}

export interface PackManifest {
  identifier: string
  name: string
  stickers: Array<{ image_file: string; emojis: string[] }>
}

export interface PackSummary {
  code: string
  name: string
  jobIds: string[]
  ready: number
  built: boolean
  builtAt?: number | null
  /** Built, but changed since: the phone has an older copy until a rebuild. */
  stale?: boolean
  publisher: string
  /** The sticker chosen as tray icon; null = the first one. */
  trayJobId: string | null
  stickers: StickerView[]
}

async function packJson<T>(url: string, method: string, body?: unknown): Promise<T> {
  const res = await apiFetch(`${BASE}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  // A proxy in front of a stopped server answers with HTML or nothing at all.
  const json = await res.json().catch(() => null)
  if (!res.ok || json === null) throw new Error(json?.error || `The server didn’t answer properly (${res.status})`)
  return json
}

export const listPacks = (): Promise<PackSummary[]> => packJson('/api/packs', 'GET')
export const createPack = (name: string): Promise<PackSummary> => packJson('/api/packs', 'POST', { name })
export const renamePack = (code: string, name: string): Promise<PackSummary> => packJson(`/api/packs/${code}`, 'PATCH', { name })
export const deletePack = (code: string): Promise<void> => packJson(`/api/packs/${code}`, 'DELETE')
export const updatePack = (code: string, patch: { publisher?: string; trayJobId?: string | null }): Promise<PackSummary> =>
  packJson(`/api/packs/${code}`, 'PATCH', patch)

/** Deep link for the QR a phone scans to link itself for uploads. */
export const linkPhone = (): Promise<{ link: string }> => packJson('/api/link', 'POST')
/** Whether a phone is linked already — making a new link unlinks it. */
export const linkStatus = (): Promise<{ linked: boolean; since?: number }> => packJson('/api/link', 'GET')
export const unlinkPhone = (): Promise<void> => packJson('/api/link', 'DELETE')

// Plain links (an <a download> cannot send headers), so the token rides in the query.
export const stickerDownloadUrl = (jobId: string): string => {
  const q = tokenQuery()
  return `${BASE}/api/output/webp/${jobId}${q ? `${q}&` : '?'}download=1`
}
export const packDownloadUrl = (code: string, format: 'zip' | 'wastickers' = 'zip'): string => {
  const q = tokenQuery()
  if (format === 'wastickers') return `${BASE}/api/packs/${code}/download${q ? `${q}&` : '?'}format=wastickers`
  return `${BASE}/api/packs/${code}/download${q}`
}
export const setPackStickers = (code: string, jobIds: string[]): Promise<PackSummary> => packJson(`/api/packs/${code}/stickers`, 'PUT', { jobIds })
export const buildPack = (
  code: string,
  onProgress?: (e: { progress: number; stage: string }) => void,
): Promise<PackManifest & { code: string }> =>
  apiFetch(`${BASE}/api/packs/${code}/build`, { method: 'POST' }).then(async res => {
    if (!res.ok || !res.body) {
      const json = await res.json().catch(() => ({}))
      throw new Error((json as { error?: string }).error || 'Pack build failed')
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let result: (PackManifest & { code: string }) | null = null
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as {
          progress?: number
          stage?: string
          done?: boolean
          error?: string
          code?: string
          identifier?: string
          name?: string
          stickers?: PackManifest['stickers']
        }
        if (msg.error) throw new Error(msg.error)
        if (typeof msg.progress === 'number' && msg.stage) onProgress?.({ progress: msg.progress, stage: msg.stage })
        if (msg.done) {
          result = {
            code: msg.code || code,
            identifier: msg.identifier || '',
            name: msg.name || '',
            stickers: msg.stickers || [],
          }
        }
      }
    }
    if (!result) throw new Error('Pack build ended without a result')
    return result
  })

/** Public cached pack — used to reopen the install drawer without rebuilding. */
export async function fetchPackManifest(code: string): Promise<PackManifest & { code: string }> {
  const res = await fetch(`${BASE}/api/pack/${code}`)
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || 'Pack not found')
  return { ...json, code }
}

export async function getJob(jobId: string): Promise<Job> {
  const res = await apiFetch(`${BASE}/api/job/${jobId}`)
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || 'Job not found')
  return json
}

/** Stop a running encode and release its queue slot. */
/** Drop a rejected review encode (running or done). The source file is kept. */
export async function discardDraft(jobId: string): Promise<void> {
  await apiFetch(`${BASE}/api/job/${jobId}`, { method: 'DELETE' }).catch(() => {})
}

export async function cancelJob(jobId: string): Promise<void> {
  await apiFetch(`${BASE}/api/job/${jobId}/cancel`, { method: 'POST' })
}

export function webpPreviewUrl(jobId: string): string {
  return `${BASE}/api/output/webp/${jobId}${tokenQuery()}`
}

export interface JobEvent {
  jobId: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  progress: number
  stage: string
  sizeBytes?: number
  error?: string
  /** Byte-budget failures only: the kept seconds that would fit at this fps. */
  fitSeconds?: number
  /** Measured properties of the finished WebP; absent until the encode is verified. */
  spec?: StickerSpec
  /** Auto-suggested WhatsApp search emojis once the tray frame is ready. */
  emojis?: string[]
}

export async function deleteSticker(jobId: string): Promise<void> {
  const res = await apiFetch(`${BASE}/api/sticker/${jobId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Could not delete sticker')
}

export async function setStickerEmojis(jobId: string, emojis: string[]): Promise<StickerView> {
  const res = await apiFetch(`${BASE}/api/sticker/${jobId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ emojis }),
  })
  if (!res.ok) throw new Error('Could not set emojis')
  return res.json()
}

export async function suggestStickerEmojis(jobId: string): Promise<{ emojis: string[]; source: 'gemini' | 'text' | 'default' }> {
  return packJson(`/api/sticker/${jobId}/suggest-emojis`, 'POST', {})
}

export const listStickers = (): Promise<StickerView[]> => packJson('/api/stickers', 'GET')

/** A failed/cancelled encode. `fitSeconds` is set when it failed only on the byte budget. */
export class EncodeError extends Error {
  readonly fitSeconds?: number
  readonly cancelled: boolean
  constructor(e: JobEvent) {
    super(e.error || 'Encode failed')
    this.fitSeconds = e.fitSeconds
    this.cancelled = e.status === 'cancelled'
  }
}

export async function watchJob(jobId: string, on: (e: JobEvent) => void): Promise<JobEvent> {
  const q = await freshTokenQuery()
  return new Promise<JobEvent>((resolve, reject) => {
    let settled = false
    const es = new EventSource(`${BASE}/api/job/${jobId}/stream${q}`)

    es.onmessage = ev => {
      try {
        const e = JSON.parse(ev.data) as JobEvent
        on(e)
        if (e.status === 'running') return
        settled = true
        es.close()
        e.status === 'done' ? resolve(e) : reject(new EncodeError(e))
      } catch (err) {
        if (settled) return
        settled = true
        es.close()
        reject(err)
      }
    }

    es.onerror = () => {
      if (settled) return
      settled = true
      es.close()
      pollJobUntilDone(jobId, on).then(resolve, reject)
    }
  })
}

async function pollJobUntilDone(jobId: string, on: (e: JobEvent) => void): Promise<JobEvent> {
  for (;;) {
    const j = await getJob(jobId)
    const e: JobEvent = {
      jobId,
      status: j.status,
      progress: j.progress,
      stage: j.stage,
      sizeBytes: j.webpBytes ?? j.sizeBytes,
      spec: j.spec,
      error: j.error,
      fitSeconds: j.fitSeconds,
    }
    on(e)
    if (e.status === 'done') return e
    if (e.status !== 'running') throw new EncodeError(e)
    await new Promise(r => setTimeout(r, 600))
  }
}
