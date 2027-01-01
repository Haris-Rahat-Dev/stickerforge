import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertPublicUrl,
  downloadMediaItem,
  extractUrl,
  isPrivateIp,
  parseXStatusId,
  resolveMediaUrls,
  safeFetch,
} from '../src/urlimport.ts'

let dir = ''
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-urlimport-test-')) })
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const publicDns = async () => ['93.184.216.34']

test('extractUrl pulls the first http(s) URL out of share snippets', () => {
  assert.equal(extractUrl('check this out https://x.com/yeodoeki/status/2137200831703478456?s=20!'), 'https://x.com/yeodoeki/status/2137200831703478456?s=20')
  assert.equal(extractUrl('no links here'), null)
})

test('isPrivateIp blocks loopback, RFC1918, metadata, Tailscale/CGNAT and IPv6 local', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.2', '169.254.169.254', '100.112.48.57', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, `should block ${ip}`)
  }
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, `should allow ${ip}`)
  }
})

test('assertPublicUrl rejects non-http schemes, localhost, private DNS and embedded creds', async () => {
  await assert.rejects(assertPublicUrl('file:///etc/passwd', publicDns), /http and https/i)
  await assert.rejects(assertPublicUrl('http://localhost:3210/api/packs', publicDns), /private or local/i)
  await assert.rejects(assertPublicUrl('http://user:pass@example.com/a.png', publicDns), /credentials/i)
  await assert.rejects(assertPublicUrl('https://evil.test/a.png', async () => ['100.112.48.57']), /private or local/i)
  const ok = await assertPublicUrl('https://example.com/cat.gif', publicDns)
  assert.equal(ok.hostname, 'example.com')
})

test('safeFetch re-checks SSRF rules across redirects', async () => {
  const fakeFetch = async (url: string) => {
    if (url === 'https://example.com/start') {
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
    }
    return new Response('ok', { status: 200 })
  }
  await assert.rejects(safeFetch('https://example.com/start', {}, fakeFetch, publicDns), /private or local/i)
})

test('parseXStatusId extracts status IDs across x/twitter/fxtwitter hosts', () => {
  assert.equal(parseXStatusId(new URL('https://x.com/yeodoeki/status/2137200831703478456?s=20')), '2137200831703478456')
  assert.equal(parseXStatusId(new URL('https://mobile.twitter.com/a/status/12345')), '12345')
  assert.equal(parseXStatusId(new URL('https://example.com/status/12345')), null)
})

test('resolveMediaUrls parses X post photos, videos, and falls back to quoted tweets', async () => {
  const fakeFetch = async (url: string) => {
    if (url.endsWith('/status/111')) {
      return new Response(JSON.stringify({
        tweet: {
          author: { screen_name: 'yeodoeki' },
          media: {
            all: [
              { type: 'photo', url: 'https://pbs.twimg.com/media/abc.jpg' },
              { type: 'gif', variants: [{ url: 'https://video.twimg.com/lo.mp4', content_type: 'video/mp4', bitrate: 100 }, { url: 'https://video.twimg.com/hi.mp4', content_type: 'video/mp4', bitrate: 900 }] },
            ],
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/status/222')) {
      return new Response(JSON.stringify({
        tweet: {
          author: { screen_name: 'quoter' },
          quote: {
            author: { screen_name: 'yourdailybun' },
            media: { videos: [{ type: 'gif', url: 'https://video.twimg.com/bun.mp4' }] },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('not found', { status: 404 })
  }
  const items = await resolveMediaUrls('https://x.com/yeodoeki/status/111', fakeFetch, publicDns)
  assert.equal(items.length, 2)
  assert.match(items[0].url, /name=orig/)
  assert.equal(items[1].url, 'https://video.twimg.com/hi.mp4')

  const quoted = await resolveMediaUrls('https://x.com/quoter/status/222', fakeFetch, publicDns)
  assert.equal(quoted.length, 1)
  assert.equal(quoted[0].url, 'https://video.twimg.com/bun.mp4')
  assert.match(quoted[0].name, /^yourdailybun-222-01\.mp4$/)
})

test('downloadMediaItem rejects HTML pages and over-cap bodies and saves valid media', async () => {
  const htmlFetch = async () => new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } })
  await assert.rejects(downloadMediaItem({ url: 'https://example.com/page', name: 'page' }, dir, 10_000, htmlFetch, publicDns), /web page/i)

  const bigFetch = async () => new Response(Buffer.alloc(5000, 1), { status: 200, headers: { 'content-type': 'image/png' } })
  await assert.rejects(downloadMediaItem({ url: 'https://example.com/big.png', name: 'big.png' }, dir, 1000, bigFetch, publicDns), /too many uploads|too large/i)

  const okFetch = async () => new Response(Buffer.from('fake-png-bytes'), { status: 200, headers: { 'content-type': 'image/png' } })
  const saved = await downloadMediaItem({ url: 'https://example.com/ok.png', name: 'ok.png' }, dir, 10_000, okFetch, publicDns)
  assert.equal(saved.sizeBytes, 14)
  assert.equal(fs.readFileSync(saved.filePath, 'utf8'), 'fake-png-bytes')
})
