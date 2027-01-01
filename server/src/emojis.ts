import fs from 'node:fs/promises'
import { DEFAULT_EMOJI, normaliseEmojis } from './sticker.js'

const GEMINI_TIMEOUT_MS = 8_000
const DEFAULT_MODEL = 'gemini-3.5-flash-lite'
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u

/** Curated keyword → emoji table for offline/fallback matching on captions and filenames. */
const KEYWORDS: Array<[RegExp, string]> = [
  [/\b(angry|mad|rage|furious|annoyed|grumpy|hate)\b/i, '😡'],
  [/\b(lol|lmao|rofl|laugh|laughing|haha|funny|hilarious|giggle)\b/i, '😂'],
  [/\b(cry|crying|sad|tears|sob|depressed|heartbreak|pain)\b/i, '😭'],
  [/\b(love|heart|kiss|kissing|cute|adorable|romance|crush|hug)\b/i, '❤️'],
  [/\b(fire|lit|burn|hot|spicy|flame)\b/i, '🔥'],
  [/\b(skull|dead|rip|bruh|oof|dying)\b/i, '💀'],
  [/\b(shock|shocked|panic|panicking|scared|omg|wtf|scream|horrified)\b/i, '😱'],
  [/\b(smile|happy|grin|grinning|joy|cheerful|yay|excited)\b/i, '😁'],
  [/\b(cool|chill|shades|sunglasses|swag|boss)\b/i, '😎'],
  [/\b(sleep|sleeping|sleepy|tired|nap|zzz|yawn|exhausted)\b/i, '😴'],
  [/\b(think|thinking|hmm|confused|wonder|sus|question)\b/i, '🤔'],
  [/\b(eyes|look|looking|stare|watch|peek|sideeye)\b/i, '👀'],
  [/\b(star|stars|starry|wow|amazed|sparkle|shine)\b/i, '🤩'],
  [/\b(party|celebrate|birthday|confetti|congrats|hooray)\b/i, '🎉'],
  [/\b(clap|applause|bravo|nice|respect)\b/i, '👏'],
  [/\b(pray|please|thanks|thank|blessed|beg)\b/i, '🙏'],
  [/\b(ok|yes|good|great|approve|thumbs|agree)\b/i, '👍'],
  [/\b(no|nope|stop|ban|deny|reject)\b/i, '👎'],
  [/\b(clown|silly|goofy|dumb|fool)\b/i, '🤡'],
  [/\b(salute|sir|yesir|respect|soldier)\b/i, '🫡'],
  [/\b(dash|run|running|fast|speed|zoom|flee)\b/i, '💨'],
  [/\b(cat|kitty|kitten|meow|neko)\b/i, '🐱'],
  [/\b(dog|doggo|puppy|woof|bark|pup)\b/i, '🐶'],
  [/\b(bunny|rabbit|bun)\b/i, '🐰'],
  [/\b(monkey|ape|chimp)\b/i, '🐵'],
  [/\b(bear|teddy)\b/i, '🐻'],
  [/\b(frog|pepe|toad)\b/i, '🐸'],
  [/\b(ghost|spooky|boo)\b/i, '👻'],
  [/\b(dance|dancing|vibe|vibing|groove|music)\b/i, '💃'],
  [/\b(coffee|tea|drink|sip|sipping)\b/i, '☕'],
  [/\b(money|cash|rich|stonks|dollar)\b/i, '💸'],
  [/\b(sweat|nervous|awkward|phew|whew)\b/i, '😅'],
  [/\b(shrug|idk|whatever|meh)\b/i, '🤷'],
  [/\b(wink|flirt|smirk|cheeky)\b/i, '😉'],
  [/\b(blush|shy|embarrassed|uwu)\b/i, '😳'],
  [/\b(shout|shouting|yell|yelling|loud)\b/i, '🗣️'],
]

/** Split any text into unique emoji graphemes (handles ZWJ sequences and skin tones). */
export function extractEmojis(text: string): string[] {
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const found: string[] = []
  for (const { segment } of seg.segment(text)) {
    const clean = segment.trim()
    if (clean && EMOJI_RE.test(clean) && !found.includes(clean)) {
      found.push(clean)
    }
  }
  return found
}

/** Local zero-cost emoji guesses from caption text and filename (without extension). */
export function suggestEmojisFromText(text: string): string[] {
  const clean = text.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ')
  const direct = extractEmojis(clean)
  const matched: string[] = [...direct]
  for (const [re, emoji] of KEYWORDS) {
    if (matched.length >= 3) break
    if (re.test(clean) && !matched.includes(emoji)) matched.push(emoji)
  }
  return matched.slice(0, 3)
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Ask Gemini Flash to pick 2–3 WhatsApp search emojis for a 96×96 tray PNG.
 * Sends the API key in the `x-goog-api-key` header (never in the URL).
 */
export async function suggestEmojisWithGemini(
  trayPath: string,
  hintText: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  model = process.env.GEMINI_EMOJI_MODEL?.trim() || DEFAULT_MODEL,
): Promise<string[]> {
  const bytes = await fs.readFile(trayPath)
  const b64 = bytes.toString('base64')
  const context = hintText.trim() ? ` Context/caption: "${hintText.trim().slice(0, 120)}".` : ''
  const prompt = `Pick 2 or 3 single emojis that best match the expression, subject, and mood of this WhatsApp sticker for emoji search.${context} Reply with ONLY the emojis separated by spaces and no other text.`
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: prompt },
          { inline_data: { mime_type: 'image/png', data: b64 } },
        ],
      }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 32,
      },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`)
  const json = await res.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
  }
  const reply = (json.candidates?.[0]?.content?.parts ?? [])
    .map(p => p.text ?? '')
    .join(' ')
  const raw = extractEmojis(reply)
  return raw.length ? normaliseEmojis(raw) : []
}

export interface EmojiSuggestion {
  emojis: string[]
  source: 'gemini' | 'text' | 'default'
}

/**
 * Suggest 1–3 WhatsApp search emojis for a finished sticker:
 * 1. Gemini Flash on the 96×96 tray thumbnail when GEMINI_API_KEY is configured.
 * 2. Local caption/filename keyword matching otherwise (or if Gemini errors).
 * 3. Default 😂 if nothing matched.
 */
export async function suggestStickerEmojis(opts: {
  trayPath?: string | null
  name?: string
  captionText?: string
  apiKey?: string
  fetchImpl?: FetchLike
}): Promise<EmojiSuggestion> {
  const hint = [opts.captionText ?? '', opts.name ?? ''].filter(Boolean).join(' ')
  const key = (opts.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim()
  if (key && opts.trayPath) {
    try {
      const fromAi = await suggestEmojisWithGemini(opts.trayPath, hint, key, opts.fetchImpl)
      if (fromAi.length) return { emojis: fromAi, source: 'gemini' }
    } catch {
      // Never fail or delay a sticker because the optional emoji API hiccupped.
    }
  }
  const fromText = suggestEmojisFromText(hint)
  if (fromText.length) return { emojis: normaliseEmojis(fromText), source: 'text' }
  return { emojis: [DEFAULT_EMOJI], source: 'default' }
}
