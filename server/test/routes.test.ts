import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

// The real server on a scratch data directory: the rules that lose or leak someone's work
// if they break — who owns what, what a build deletes, what a delete leaves behind.

let dir = ''
let base = ''
let server: ChildProcess
let log = ''

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.on('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address() as net.AddressInfo
    s.close(() => resolve(port))
  })
})

const call = (user: string | null, method: string, url: string, body?: unknown): Promise<Response> =>
  fetch(base + url, {
    method,
    headers: {
      ...(user ? { Authorization: `Bearer e2e:${user}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (user: string, method: string, url: string, body?: unknown): Promise<any> => {
  const res = await call(user, method, url, body)
  const text = await res.text()
  assert.equal(res.status, 200, `${method} ${url} → ${res.status} ${text}`)
  return JSON.parse(text)
}
const status = async (user: string | null, method: string, url: string, body?: unknown): Promise<number> => {
  const res = await call(user, method, url, body)
  await res.arrayBuffer()
  return res.status
}

const upload = async (headers: Record<string, string>, file: string): Promise<Response> => {
  const fd = new FormData()
  fd.append('file', new Blob([fs.readFileSync(file)]), path.basename(file))
  return fetch(`${base}/api/upload`, { method: 'POST', headers, body: fd })
}
const uploadAs = async (user: string, file = 'a.png'): Promise<string> => {
  const res = await upload({ Authorization: `Bearer e2e:${user}` }, path.join(dir, file))
  assert.equal(res.status, 200)
  return ((await res.json()) as { id: string }).id
}
const encode = async (user: string, fileId: string, extra: object = {}): Promise<string> => {
  const { jobId } = await json(user, 'POST', '/api/convert', { fileId, draft: true, fit: 'contain', ...extra })
  for (let i = 0; i < 300; i++) {
    const job = await json(user, 'GET', `/api/job/${jobId}`)
    if (job.status === 'done') return jobId
    if (job.status !== 'running') throw new Error(`encode ${job.status}: ${job.error}`)
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error('encode never finished')
}
const newPack = async (user: string, jobIds: string[]): Promise<string> => {
  const { code } = await json(user, 'POST', '/api/packs', { name: 'Test' })
  if (jobIds.length) await json(user, 'PUT', `/api/packs/${code}/stickers`, { jobIds })
  return code
}
const build = async (user: string, code: string): Promise<{ done?: boolean; error?: string; stickers?: unknown[] }> => {
  const res = await call(user, 'POST', `/api/packs/${code}/build`)
  assert.equal(res.status, 200)
  return JSON.parse((await res.text()).trim().split('\n').pop()!)
}
const fileIds = async (user: string): Promise<string[]> => (await json(user, 'GET', '/api/files')).map((f: { id: string }) => f.id)
const stickerIds = async (user: string): Promise<string[]> => (await json(user, 'GET', '/api/stickers')).map((s: { jobId: string }) => s.jobId)

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-routes-test-'))
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=200x120', '-frames:v', '1', path.join(dir, 'a.png')])
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x128:rate=15:duration=6', '-pix_fmt', 'yuv420p', path.join(dir, 'clip.mp4')])
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  // Its own TMPDIR: a booting server clears leftover encode folders, which would include
  // the ones the encoder tests are using right now.
  const tmp = path.join(dir, 'tmp')
  fs.mkdirSync(tmp)
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: path.join(dir, 'data'), FIREBASE_E2E_BYPASS: '1', GEMINI_API_KEY: '' }
  // Set by the test runner; a child that inherits it reports into this run.
  delete env.NODE_TEST_CONTEXT
  server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env })
  server.stdout!.on('data', d => { log += d })
  server.stderr!.on('data', d => { log += d })
  for (let i = 0; i < 100; i++) {
    if (server.exitCode != null) throw new Error(`server exited:\n${log}`)
    if (await fetch(`${base}/healthz`).then(r => r.ok, () => false)) return
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`server never came up:\n${log}`)
})
after(async () => {
  if (server && server.exitCode == null) {
    server.kill('SIGKILL')
    await new Promise(r => server.once('exit', r))
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test('nothing but a built pack answers without a sign-in', async () => {
  for (const url of ['/api/files', '/api/packs', '/api/stickers']) assert.equal(await status(null, 'GET', url), 401, url)
  assert.equal(await status(null, 'GET', '/api/pack/nosuchpack'), 404)
})

test('one user cannot read, change or use another user’s things', async () => {
  const fileId = await uploadAs('ann')
  const jobId = await encode('ann', fileId)
  const code = await newPack('ann', [jobId])
  const tries: Array<[string, string, unknown?]> = [
    ['GET', `/api/video/${fileId}`],
    ['GET', `/api/filmstrip/${fileId}`],
    ['GET', `/api/cropdetect/${fileId}`],
    ['DELETE', `/api/file/${fileId}`],
    ['POST', '/api/convert', { fileId }],
    ['POST', '/api/estimate', { fileId }],
    ['POST', '/api/seams', { fileId }],
    ['POST', '/api/moments', { fileId }],
    ['GET', `/api/job/${jobId}`],
    ['GET', `/api/job/${jobId}/stream`],
    ['POST', `/api/job/${jobId}/cancel`],
    ['GET', `/api/output/preview/${jobId}`],
    ['GET', `/api/output/webp/${jobId}`],
    ['PATCH', `/api/sticker/${jobId}`, { emojis: ['🔥'] }],
    ['DELETE', `/api/sticker/${jobId}`],
    ['PATCH', `/api/packs/${code}`, { name: 'Mine' }],
    ['PUT', `/api/packs/${code}/stickers`, { jobIds: [] }],
    ['POST', `/api/packs/${code}/build`],
    ['GET', `/api/packs/${code}/download`],
    ['DELETE', `/api/packs/${code}`],
  ]
  for (const [method, url, body] of tries) assert.equal(await status('bob', method, url, body), 404, `${method} ${url}`)
  // Discarding a draft answers ok for anything already gone, so check it did nothing.
  await status('bob', 'DELETE', `/api/job/${jobId}`)
  assert.deepEqual(await fileIds('bob'), [])
  assert.deepEqual(await json('bob', 'GET', '/api/packs'), [])

  // Nor put it in a pack of their own.
  const theirs = await newPack('bob', [])
  assert.equal(await status('bob', 'PUT', `/api/packs/${theirs}/stickers`, { jobIds: [jobId] }), 400)

  assert.deepEqual(await fileIds('ann'), [fileId])
  assert.deepEqual(await stickerIds('ann'), [jobId])
  assert.equal(await status('ann', 'GET', `/api/output/webp/${jobId}`), 200)
})

test('a failed build deletes nothing', async () => {
  const fileId = await uploadAs('cat')
  const jobs = [await encode('cat', fileId), await encode('cat', fileId, { border: true })]
  const code = await newPack('cat', jobs)
  const out = await build('cat', code)
  assert.match(out.error ?? '', /at least 3/)
  assert.deepEqual(await fileIds('cat'), [fileId])
  assert.deepEqual((await stickerIds('cat')).sort(), [...jobs].sort())
  assert.equal(await status(null, 'GET', `/api/pack/${code}`), 404)
})

test('a build ships the pack and deletes only the sources it used up', async () => {
  const [own, shared] = [await uploadAs('dan'), await uploadAs('dan')]
  const a = await encode('dan', own)
  const b = await encode('dan', own, { border: true })
  const c = await encode('dan', shared)
  const elsewhere = await encode('dan', shared, { border: true })
  await newPack('dan', [elsewhere])
  const code = await newPack('dan', [a, b, c])

  const out = await build('dan', code)
  assert.equal(out.done, true, out.error)
  assert.equal(out.stickers?.length, 3)
  assert.deepEqual(await fileIds('dan'), [shared], 'a clip another sticker was cut from is kept')

  // The stickers outlive their source, and the phone can fetch the pack with no sign-in.
  for (const id of [a, b, c]) assert.equal(await status('dan', 'GET', `/api/output/webp/${id}`), 200)
  assert.equal(await status(null, 'GET', `/api/pack/${code}`), 200)
  for (const f of ['s1.webp', 's3.webp', 'tray.png']) assert.equal(await status(null, 'GET', `/api/pack/${code}/file/${f}`), 200, f)
  assert.equal(await status(null, 'GET', `/api/pack/${code}/file/..%2F..%2Fstickerforge.db`), 401)

  const [pack] = (await json('dan', 'GET', '/api/packs')).filter((p: { code: string }) => p.code === code)
  assert.equal(pack.built, true)
  assert.equal(pack.stale, false)
  await json('dan', 'PATCH', `/api/sticker/${a}`, { emojis: ['🔥'] })
  const [after] = (await json('dan', 'GET', '/api/packs')).filter((p: { code: string }) => p.code === code)
  assert.equal(after.stale, true, 'the phone now has an older copy')
})

test('deleting a pack keeps the stickers another pack still holds', async () => {
  const fileId = await uploadAs('eve')
  const [both, only] = [await encode('eve', fileId), await encode('eve', fileId, { border: true })]
  const first = await newPack('eve', [both, only])
  const second = await newPack('eve', [both])
  await json('eve', 'DELETE', `/api/packs/${first}`)
  assert.deepEqual(await stickerIds('eve'), [both])
  assert.equal(await status('eve', 'GET', `/api/output/webp/${both}`), 200)
  assert.equal(await status('eve', 'GET', `/api/output/webp/${only}`), 404)

  // Deleting the sticker itself takes it out of every pack.
  await json('eve', 'DELETE', `/api/sticker/${both}`)
  const packs = await json('eve', 'GET', '/api/packs')
  assert.deepEqual(packs.map((p: { code: string; jobIds: string[] }) => [p.code, p.jobIds]), [[second, []]])
})

test('a draft is hidden until a pack takes it, and then cannot be discarded', async () => {
  const fileId = await uploadAs('fay')
  const jobId = await encode('fay', fileId)
  assert.deepEqual(await stickerIds('fay'), [])
  await newPack('fay', [jobId])
  assert.deepEqual(await stickerIds('fay'), [jobId])
  assert.equal(await status('fay', 'DELETE', `/api/job/${jobId}`), 409)
  const rejected = await encode('fay', fileId, { border: true })
  assert.equal(await status('fay', 'DELETE', `/api/job/${rejected}`), 200)
  assert.equal(await status('fay', 'GET', `/api/job/${rejected}`), 404)
  assert.deepEqual(await fileIds('fay'), [fileId], 'discarding a draft keeps the clip')
})

test('membership keeps the order it was given and rejects unknown stickers whole', async () => {
  const fileId = await uploadAs('gus')
  const ids = [await encode('gus', fileId), await encode('gus', fileId, { border: true })]
  const code = await newPack('gus', ids)
  const flipped = await json('gus', 'PUT', `/api/packs/${code}/stickers`, { jobIds: [ids[1], ids[0]] })
  assert.deepEqual(flipped.jobIds, [ids[1], ids[0]])
  assert.equal(await status('gus', 'PUT', `/api/packs/${code}/stickers`, { jobIds: [ids[0], 'nope'] }), 400)
  assert.deepEqual((await json('gus', 'GET', '/api/packs'))[0].jobIds, [ids[1], ids[0]])
})

test('a linked phone can upload and nothing else, until it is unlinked', async () => {
  const { link } = await json('hal', 'POST', '/api/link')
  const headers = { Authorization: `Device ${link.split('/').pop()}` }
  assert.equal((await upload(headers, path.join(dir, 'a.png'))).status, 200)
  assert.equal((await fileIds('hal')).length, 1)
  assert.equal((await fetch(`${base}/api/files`, { headers })).status, 401)
  await json('hal', 'DELETE', '/api/link')
  assert.equal((await upload(headers, path.join(dir, 'a.png'))).status, 401)
})

test('moments, slow motion and boomerang respect the limits on the sticker', async () => {
  const fileId = await uploadAs('ivy', 'clip.mp4')
  const { moments } = await json('ivy', 'POST', '/api/moments', { fileId, start: 0, end: 2, fps: 15 })
  assert.ok(moments.length > 0)
  for (const m of moments) assert.ok(m.start >= 0 && m.end <= 6.1 && m.end - m.start <= 2.001, JSON.stringify(m))
  assert.deepEqual((await json('ivy', 'POST', '/api/moments', { fileId, start: 0, end: 6, fps: 15 })).moments, [])

  const { jobId } = await json('ivy', 'POST', '/api/convert', { fileId, draft: true, start: 0, end: 6, speed: 0.5, boomerang: true, fps: 30 })
  const { settings } = await json('ivy', 'GET', `/api/job/${jobId}`)
  assert.equal(settings.boomerang, true)
  assert.equal(settings.fps, 8, 'a 15fps clip at half speed has 7.5 frames a second to show')
  assert.ok(settings.end - settings.start <= 2.5 + 0.01, 'ten sticker seconds, there and back at half speed')
  await json('ivy', 'DELETE', `/api/job/${jobId}`)
})

test('a drawing can be cut out: suggested, encoded see-through, and private to its owner', async () => {
  const drawing = path.join(dir, 'drawing.png')
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=300x300', '-vf', 'drawbox=x=90:y=90:w=120:h=120:color=red:t=fill', '-frames:v', '1', drawing])
  const fileId = await uploadAs('jon', 'drawing.png')
  assert.deepEqual(await json('jon', 'GET', `/api/artwork/${fileId}`), { cutOut: true, cleanUp: false })
  assert.equal(await status('kay', 'GET', `/api/artwork/${fileId}`), 404)
  const jobId = await encode('jon', fileId, { cutOut: true, cleanUp: true })
  const job = await json('jon', 'GET', `/api/job/${jobId}`)
  assert.equal(job.spec.alpha, true)
  assert.equal(job.settings.cutOut, true, 'Fine-tune reopens with the switches on')
  assert.equal(job.settings.cleanUp, true)
  assert.ok(job.trayPath)

  // Real-world clips without a plain border are never suggested, though the switch is accepted when requested.
  const clip = await uploadAs('jon', 'clip.mp4')
  assert.deepEqual(await json('jon', 'GET', `/api/artwork/${clip}`), { cutOut: false, cleanUp: false })
  const { jobId: clipJob } = await json('jon', 'POST', '/api/convert', { fileId: clip, draft: true, start: 0, end: 1, fps: 15, cutOut: true })
  assert.equal((await json('jon', 'GET', `/api/job/${clipJob}`)).settings.cutOut, true)
  await json('jon', 'DELETE', `/api/job/${clipJob}`)
})

test('config exposes urlImport and import-url rejects local/invalid URLs', async () => {
  const cfg = await json('mia', 'GET', '/api/config')
  assert.equal(typeof cfg.urlImport, 'boolean')
  assert.equal(await status('mia', 'POST', '/api/import-url', { url: 'http://127.0.0.1:3210/api/packs' }), 400)
  assert.equal(await status('mia', 'POST', '/api/import-url', { url: 'not a url' }), 400)
})

test('a signed-in account can claim an anonymous guest session, and never a full account', async () => {
  const fileId = await uploadAs('anon:guest1')
  const pack = await json('anon:guest1', 'POST', '/api/packs', { name: 'Guest Pack' })
  assert.equal((await json('lia', 'GET', '/api/packs')).length, 0)

  // Cannot claim another non-anonymous account.
  assert.equal(await status('lia', 'POST', '/api/account/claim', { guestToken: 'e2e:jon' }), 403)
  // An anonymous caller cannot claim.
  assert.equal(await status('anon:guest2', 'POST', '/api/account/claim', { guestToken: 'e2e:anon:guest1' }), 400)

  const res = await json('lia', 'POST', '/api/account/claim', { guestToken: 'e2e:anon:guest1' })
  assert.equal(res.claimed.packs, 1)
  assert.equal(res.claimed.files, 1)
  assert.equal((await json('lia', 'GET', '/api/packs')).some((p: { code: string }) => p.code === pack.code), true)
  assert.deepEqual(await fileIds('lia'), [fileId])
  assert.deepEqual(await fileIds('anon:guest1'), [])
})

test('suggest-emojis auto-populates from filename fallback and is private to owner', async () => {
  fs.copyFileSync(path.join(dir, 'a.png'), path.join(dir, 'angry-cat.png'))
  const fileId = await uploadAs('nia', 'angry-cat.png')
  const jobId = await encode('nia', fileId)
  const job = await json('nia', 'GET', `/api/job/${jobId}`)
  assert.deepEqual(job.emojis, ['😡', '🐱'])
  assert.equal(await status('kay', 'POST', `/api/sticker/${jobId}/suggest-emojis`, {}), 404)
  const sug = await json('nia', 'POST', `/api/sticker/${jobId}/suggest-emojis`, {})
  assert.deepEqual(sug.emojis, ['😡', '🐱'])
  assert.equal(sug.source, 'text')
})

test('a built pack downloads as a valid .wastickers archive with title, author, tray, and numbered WebPs', async () => {
  const fileId = await uploadAs('ora')
  const ids = [
    await encode('ora', fileId),
    await encode('ora', fileId, { border: true }),
    await encode('ora', fileId, { fit: 'cover' }),
  ]
  const code = await newPack('ora', ids)
  await json('ora', 'PATCH', `/api/packs/${code}`, { name: 'Web Pack', publisher: 'Haris' })
  const built = await build('ora', code)
  assert.equal(built.done, true)

  const res = await call('ora', 'GET', `/api/packs/${code}/download?format=wastickers`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-disposition') || '', /\.wastickers"/)
  const outZip = path.join(dir, 'out.wastickers')
  fs.writeFileSync(outZip, Buffer.from(await res.arrayBuffer()))
  const listing = execFileSync('unzip', ['-Z1', outZip], { encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(listing, ['title.txt', 'author.txt', 'tray.png', '01.webp', '02.webp', '03.webp'])
  assert.equal(execFileSync('unzip', ['-p', outZip, 'title.txt'], { encoding: 'utf8' }), 'Web Pack')
  assert.equal(execFileSync('unzip', ['-p', outZip, 'author.txt'], { encoding: 'utf8' }), 'Haris')
})
