import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractEmojis, suggestEmojisFromText, suggestStickerEmojis } from '../src/emojis.ts'

let dir = ''
let tray = ''
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-emojis-test-'))
  tray = path.join(dir, 'tray.png')
  fs.writeFileSync(tray, Buffer.from('fake-png'))
})
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('extractEmojis pulls only emoji graphemes and dedupes', () => {
  assert.deepEqual(extractEmojis('😡 🔥 😡 angry!'), ['😡', '🔥'])
  assert.deepEqual(extractEmojis('plain words only'), [])
})

test('suggestEmojisFromText matches keywords and existing emojis in caption or filename', () => {
  assert.deepEqual(suggestEmojisFromText('angry-cat.mp4'), ['😡', '🐱'])
  assert.deepEqual(suggestEmojisFromText('bunny-kiss.webp'), ['❤️', '🐰'])
  assert.deepEqual(suggestEmojisFromText('01.jpg'), [])
  assert.deepEqual(suggestEmojisFromText('OMG 💀'), ['💀', '😱'])
})

test('suggestStickerEmojis calls Gemini via x-goog-api-key header when key is provided', async () => {
  let seenUrl = ''
  let seenHeader = ''
  const fakeFetch = async (url: string, init?: RequestInit) => {
    seenUrl = url
    seenHeader = (init?.headers as Record<string, string>)['x-goog-api-key'] ?? ''
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '😱 💨 🐵' }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const res = await suggestStickerEmojis({ trayPath: tray, name: '01.jpg', apiKey: 'test-key-123', fetchImpl: fakeFetch })
  assert.equal(res.source, 'gemini')
  assert.deepEqual(res.emojis, ['😱', '💨', '🐵'])
  assert.equal(seenHeader, 'test-key-123')
  assert.equal(seenUrl.includes('test-key-123'), false, 'API key must not be put in the URL')
})

test('suggestStickerEmojis falls back cleanly to text then default when Gemini fails or key is absent', async () => {
  const failingFetch = async () => new Response('rate limit', { status: 429 })
  const r1 = await suggestStickerEmojis({ trayPath: tray, name: 'sleepy-dog.mp4', apiKey: 'bad', fetchImpl: failingFetch })
  assert.equal(r1.source, 'text')
  assert.deepEqual(r1.emojis, ['😴', '🐶'])

  const r2 = await suggestStickerEmojis({ trayPath: tray, name: 'IMG_0042.jpg', apiKey: '' })
  assert.equal(r2.source, 'default')
  assert.deepEqual(r2.emojis, ['😂'])
})
