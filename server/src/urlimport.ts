import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'

export const MAX_IMPORT_BYTES = 50 * 1024 * 1024
export const MAX_IMPORT_ITEMS = 20
const FETCH_TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 4

export function urlImportEnabled(): boolean {
  const v = (process.env.ENABLE_URL_IMPORT ?? '1').trim().toLowerCase()
  return v !== '0' && v !== 'false' && v !== 'off'
}

/** Pull the first http(s) URL out of pasted text or an Android share snippet. */
export function extractUrl(raw: string): string | null {
  const m = /https?:\/\/[^\s<>"]+/.exec(raw.trim())
  if (!m) return null
  return m[0].replace(/[),.;!?]+$/, '')
}

/** True for loopback, private RFC1918, link-local, CGNAT/Tailscale, multicast, or unspecified IPs. */
export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase()
  if (clean.startsWith('::ffff:')) {
    const v4 = clean.slice(7)
    if (net.isIPv4(v4)) return isPrivateIp(v4)
  }
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
    if (a === 169 && b === 254) return true            // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true
    return false
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true
    if (/^(fc|fd|fe[89ab]|ff)/i.test(clean)) return true
    return false
  }
  return true
}

export type LookupFn = (host: string) => Promise<string[]>
const defaultLookup: LookupFn = async host => (await dns.lookup(host, { all: true })).map(a => a.address)

/** Validate scheme + hostname + resolved IPs so the server never fetches local/private targets. */
export async function assertPublicUrl(rawUrl: string, lookup: LookupFn = defaultLookup): Promise<URL> {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    throw new Error('That does not look like a valid link')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http and https links are supported')
  }
  if (u.username || u.password) throw new Error('Links with embedded credentials are not supported')
  const host = u.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private or local links cannot be imported')
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Private or local links cannot be imported')
    return u
  }
  let ips: string[]
  try {
    ips = await lookup(host)
  } catch {
    throw new Error('Could not resolve that host')
  }
  if (!ips.length || ips.some(isPrivateIp)) {
    throw new Error('Private or local links cannot be imported')
  }
  return u
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** Follow up to MAX_REDIRECTS manually, re-checking SSRF rules on every hop. */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
  lookup: LookupFn = defaultLookup,
): Promise<{ response: Response; finalUrl: URL }> {
  let current = await assertPublicUrl(rawUrl, lookup)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(current.toString(), {
      ...init,
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error('Redirect without a target URL')
      current = await assertPublicUrl(new URL(loc, current).toString(), lookup)
      continue
    }
    return { response: res, finalUrl: current }
  }
  throw new Error('Too many redirects')
}

const X_HOSTS = new Set([
  'x.com', 'www.x.com', 'mobile.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com',
  'fxtwitter.com', 'www.fxtwitter.com', 'vxtwitter.com', 'www.vxtwitter.com', 'fixupx.com',
])

/** Extract the numeric status ID if `url` points to an X/Twitter post. */
export function parseXStatusId(u: URL): string | null {
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return null
  const m = /\/status\/(\d+)/.exec(u.pathname)
  return m ? m[1] : null
}

export interface ResolvedMedia {
  url: string
  name: string
}

function extFromMime(mime: string | null): string {
  const ct = (mime ?? '').split(';')[0].trim().toLowerCase()
  const map: Record<string, string> = {
    'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
    'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp',
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
    'video/x-matroska': '.mkv',
  }
  return map[ct] ?? ''
}

function safeName(raw: string, fallbackExt: string): string {
  const clean = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
  if (!clean) return `import${fallbackExt}`
  return path.extname(clean) ? clean : `${clean}${fallbackExt}`
}

interface FxMediaItem {
  type?: string
  url?: string
  variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>
}
interface FxTweet {
  author?: { screen_name?: string }
  media?: { all?: FxMediaItem[]; photos?: FxMediaItem[]; videos?: FxMediaItem[] }
  quote?: FxTweet
}

function pickBestVariant(v: FxMediaItem): string | null {
  const mp4s = (v.variants ?? [])
    .filter(x => x.url && (!x.content_type || x.content_type.includes('mp4')))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
  return mp4s[0]?.url ?? v.url ?? null
}

function mediaFromFxTweet(tweet: FxTweet | undefined, statusId: string): ResolvedMedia[] {
  if (!tweet) return []
  const author = tweet.author?.screen_name?.replace(/[^a-zA-Z0-9_]/g, '') || 'post'
  const bucket = tweet.media?.all?.length
    ? tweet.media.all
    : [...(tweet.media?.photos ?? []), ...(tweet.media?.videos ?? [])]
  const out: ResolvedMedia[] = []
  bucket.forEach((m, i) => {
    const idx = String(i + 1).padStart(2, '0')
    if (m.type === 'photo' && m.url) {
      const u = new URL(m.url)
      if (u.hostname.endsWith('twimg.com')) u.searchParams.set('name', 'orig')
      out.push({ url: u.toString(), name: `${author}-${statusId}-${idx}.jpg` })
    } else if ((m.type === 'video' || m.type === 'gif') && (m.url || m.variants?.length)) {
      const best = pickBestVariant(m)
      if (best) out.push({ url: best, name: `${author}-${statusId}-${idx}.mp4` })
    }
  })
  return out
}

async function resolveFromXApi(statusId: string, bearer: string, fetchImpl: FetchLike): Promise<ResolvedMedia[] | null> {
  const api = `https://api.x.com/2/tweets/${statusId}?expansions=attachments.media_keys,referenced_tweets.id,referenced_tweets.id.attachments.media_keys&media.fields=url,variants,type`
  const res = await fetchImpl(api, {
    headers: { Authorization: `Bearer ${bearer}`, 'User-Agent': 'StickerForge/1.1' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) return null
  const json = await res.json() as {
    data?: { attachments?: { media_keys?: string[] } }
    includes?: {
      media?: Array<{ media_key?: string; type?: string; url?: string; variants?: Array<{ url?: string; content_type?: string; bit_rate?: number }> }>
      tweets?: Array<{ attachments?: { media_keys?: string[] } }>
    }
  }
  const byKey = new Map((json.includes?.media ?? []).map(m => [m.media_key ?? '', m]))
  const ownKeys = json.data?.attachments?.media_keys ?? []
  const keys = ownKeys.length
    ? ownKeys
    : (json.includes?.tweets?.[0]?.attachments?.media_keys ?? [])
  const out: ResolvedMedia[] = []
  keys.forEach((k, i) => {
    const m = byKey.get(k)
    if (!m) return
    const idx = String(i + 1).padStart(2, '0')
    if (m.type === 'photo' && m.url) {
      out.push({ url: m.url, name: `x-${statusId}-${idx}.jpg` })
    } else if ((m.type === 'video' || m.type === 'animated_gif') && m.variants?.length) {
      const best = m.variants
        .filter(v => v.url && (!v.content_type || v.content_type.includes('mp4')))
        .sort((a, b) => (b.bit_rate ?? 0) - (a.bit_rate ?? 0))[0]
      if (best?.url) out.push({ url: best.url, name: `x-${statusId}-${idx}.mp4` })
    }
  })
  return out
}

async function resolveFromX(statusId: string, fetchImpl: FetchLike, bearer = process.env.X_BEARER_TOKEN): Promise<ResolvedMedia[]> {
  if (bearer) {
    const official = await resolveFromXApi(statusId, bearer, fetchImpl).catch(() => null)
    if (official?.length) return official.slice(0, MAX_IMPORT_ITEMS)
  }
  const res = await fetchImpl(`https://api.fxtwitter.com/status/${statusId}`, {
    headers: { 'User-Agent': 'StickerForge/1.1' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error('Could not read that X post — it may be private or deleted')
  const json = await res.json() as { tweet?: FxTweet }
  const direct = mediaFromFxTweet(json.tweet, statusId)
  const items = direct.length ? direct : mediaFromFxTweet(json.tweet?.quote, statusId)
  if (!items.length) throw new Error('That X post has no images, GIFs, or videos')
  return items.slice(0, MAX_IMPORT_ITEMS)
}

/** Resolve a user-pasted URL into one or more downloadable media items. */
export async function resolveMediaUrls(
  rawInput: string,
  fetchImpl: FetchLike = fetch,
  lookup: LookupFn = defaultLookup,
): Promise<ResolvedMedia[]> {
  const extracted = extractUrl(rawInput)
  if (!extracted) throw new Error('Paste a valid http:// or https:// link')
  const u = await assertPublicUrl(extracted, lookup)
  const statusId = parseXStatusId(u)
  if (statusId) return resolveFromX(statusId, fetchImpl)
  return [{ url: u.toString(), name: safeName(decodeURIComponent(u.pathname.split('/').pop() || ''), '') }]
}

/**
 * Download one media URL to `uploadsDir`, enforcing SSRF checks, content-type,
 * per-file cap (50 MB) and the caller's remaining staged-bytes budget.
 */
export async function downloadMediaItem(
  item: ResolvedMedia,
  uploadsDir: string,
  maxBytes: number,
  fetchImpl: FetchLike = fetch,
  lookup: LookupFn = defaultLookup,
): Promise<{ filePath: string; id: string; originalName: string; sizeBytes: number }> {
  const cap = Math.min(MAX_IMPORT_BYTES, Math.max(0, maxBytes))
  if (cap <= 0) throw new Error('Too many uploads waiting — build a pack or discard some first')

  const { response, finalUrl } = await safeFetch(
    item.url,
    { headers: { 'User-Agent': 'StickerForge/1.1' } },
    fetchImpl,
    lookup,
  )
  if (!response.ok || !response.body) {
    throw new Error(`Could not fetch media (HTTP ${response.status})`)
  }
  const ct = (response.headers.get('content-type') ?? '').toLowerCase()
  const isMediaCt = ct.startsWith('image/') || ct.startsWith('video/') || ct === 'application/octet-stream' || ct === ''
  if (!isMediaCt) {
    throw new Error('That link is a web page, not an image, GIF, video, or X post')
  }
  const declared = Number(response.headers.get('content-length')) || 0
  if (declared > cap) {
    throw new Error(declared > MAX_IMPORT_BYTES
      ? `File is too large (limit ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB)`
      : 'Too many uploads waiting — build a pack or discard some first')
  }

  const ext = extFromMime(ct) || path.extname(item.name) || path.extname(finalUrl.pathname) || '.bin'
  const id = `${crypto.randomUUID()}${ext.toLowerCase()}`
  const filePath = path.join(uploadsDir, id)
  const out = fs.createWriteStream(filePath)
  let total = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => {})
        throw new Error(total > MAX_IMPORT_BYTES
          ? `File is too large (limit ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MB)`
          : 'Too many uploads waiting — build a pack or discard some first')
      }
      if (!out.write(value)) {
        await new Promise<void>(resolve => out.once('drain', resolve))
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.on('error', reject)
    })
    return { filePath, id, originalName: safeName(item.name, ext), sizeBytes: total }
  } catch (err) {
    out.destroy()
    fs.rmSync(filePath, { force: true })
    throw err
  }
}
