import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanUp, cutOut, inspectArtwork, prepareArtwork, readArtwork, type Raw } from '../src/artwork.ts'
import { extractTray } from '../src/convert.ts'
import { firstFramePng, imageToAnimatedWebp } from '../src/webp.ts'
import type { ConvertSettings } from '../src/types.ts'

type Rgb = [number, number, number]
const WHITE: Rgb = [255, 255, 255]
const INK: Rgb = [20, 10, 5]
const RED: Rgb = [220, 40, 40]

const paint = (width: number, height: number, at: (x: number, y: number) => Rgb): Raw => {
  const data = Buffer.alloc(width * height * 4, 255)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(at(x, y), (y * width + x) * 4)
  return { width, height, data }
}
const px = (r: Raw, x: number, y: number): number[] => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)]
const mid = (r: Raw): [number, number] => [r.width >> 1, r.height >> 1]

/** An inked red ring with a white middle, like an eye: the middle is art, not background. */
const eye = (size: number, backdrop: Rgb, radius = size * 0.3) => paint(size, size, (x, y) => {
  const d = Math.hypot(x - size / 2, y - size / 2)
  if (d < radius * 0.5) return WHITE
  if (d < radius * 0.85) return RED
  return d < radius ? INK : backdrop
})
/** Deterministic noise, as busy as a photo. */
const noise = (size: number): Raw => paint(size, size, (x, y) => {
  const n = (k: number): number => Math.abs(Math.sin(x * 12.9898 + y * 78.233 + k) * 43758.5453) % 1 * 255 | 0
  return [n(1), n(2), n(3)]
})

let dir = ''
const at = (name: string): string => path.join(dir, name)
const save = (r: Raw, name: string, ...vf: string[]): string => {
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${r.width}x${r.height}`, '-i', 'pipe:0', ...vf, '-frames:v', '1', at(name)], { input: r.data })
  return at(name)
}
const base: ConvertSettings = {
  start: 0, end: 1, spans: [{ start: 0, end: 1 }], speed: 1, fps: 4,
  fit: 'contain', padColor: '#000000', crop: null, cropPos: 0.5, border: false,
}
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-artwork-test-')) })
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('cutting out removes the background but keeps the same colour inside the drawing', async () => {
  const out = await cutOut(eye(400, WHITE))
  assert.equal(px(out, 1, 1)[3], 0)
  assert.deepEqual(px(out, ...mid(out)), [255, 255, 255, 255])
})

test('the outline is white even when the backdrop was not', async () => {
  const out = await cutOut(eye(400, [40, 90, 200]))
  // Walk in from the left edge: the first opaque pixel belongs to the outline.
  const y = out.height >> 1
  let x = 0
  while (px(out, x, y)[3] < 255) x++
  assert.deepEqual(px(out, x + 1, y), [255, 255, 255, 255])
  let ink = x
  while (px(out, ink, y)[0] > 128) ink++
  assert.ok(ink - x >= 3, `outline is ${ink - x}px`)
})

test('a small drawing on a big canvas is trimmed to fill the picture', async () => {
  const out = await cutOut(eye(600, WHITE, 60))
  assert.equal(out.width, out.height)
  assert.ok(out.width < 170, `width=${out.width}`)
})

test('a small pocket of background that leaked through a gap is filled', async () => {
  // A cloud drawn as a ring with a gap in it: its inside is reachable from outside.
  const cloud = paint(1000, 1000, (x, y) => {
    const d = Math.hypot(x - 300, y - 300)
    if (d > 30 && d < 36 && !(Math.abs(y - 300) < 4 && x > 300)) return INK
    return Math.hypot(x - 600, y - 600) < 200 ? RED : WHITE
  })
  const out = await cutOut(cloud)
  let seen = 0
  // Left to right through the cloud's middle: once opaque, it stays so until its far side.
  const rows = Array.from({ length: out.height }, (_, y) => y)
  const first = rows.find(y => Array.from({ length: out.width }, (_, x) => px(out, x, y)[3]).some(a => a === 255))!
  const cy = first + 49
  const alphas = Array.from({ length: out.width >> 1 }, (_, x) => px(out, x, cy)[3])
  const start = alphas.indexOf(255)
  for (let x = start; alphas[x] === 255; x++) seen++
  assert.ok(seen > 80, `opaque run ${seen}`)
})

test('lines drawn close together share one outline, without slits between them', async () => {
  // Two bars 36px apart: their outlines alone would leave a sliver of background.
  const out = await cutOut(paint(600, 600, (x, y) => y > 100 && y < 500 && ((x > 200 && x < 210) || (x > 245 && x < 255)) ? INK : WHITE))
  const row = Array.from({ length: out.width }, (_, x) => px(out, x, out.height >> 1)[3])
  const inside = row.slice(row.indexOf(255), row.lastIndexOf(255) + 1)
  assert.ok(inside.every(a => a === 255), `thinnest alpha ${Math.min(...inside)}`)
})

test('a picture with no plain background says so instead of guessing', async () => {
  await assert.rejects(cutOut(noise(300)), /plain background/i)
})

test('a blank picture is refused', async () => {
  await assert.rejects(cutOut(paint(200, 200, () => WHITE)), /nothing/i)
})

test('cleaning up flattens noise in a flat area', async () => {
  const noisy = paint(200, 200, (x, y) => { const n = ((x * 7 + y * 13) % 5) * 5 - 10; return [200 + n, 150 + n, 100 + n] })
  const spread = (r: Raw): number => {
    const v: number[] = []
    for (let y = 60; y < 140; y++) for (let x = 60; x < 140; x++) v.push(px(r, x, y)[0])
    return Math.max(...v) - Math.min(...v)
  }
  const out = await cleanUp(noisy)
  assert.ok(spread(out) < spread(noisy) / 2, `${spread(noisy)} → ${spread(out)}`)
})

test('cleaning up steepens a blurry edge and leaves transparency alone', async () => {
  const soft = paint(200, 200, x => { const v = Math.round(255 / (1 + Math.exp((100 - x) / 3))); return [v, v, v] })
  soft.data[3] = 0
  const width = (r: Raw): number => Array.from({ length: 200 }, (_, x) => px(r, x, 100)[0]).filter(v => v > 25 && v < 230).length
  const out = await cleanUp(soft)
  assert.ok(width(out) <= width(soft) * 0.6, `${width(soft)}px → ${width(out)}px`)
  assert.equal(out.data[3], 0)
  assert.equal(out.data[7], 255)
})

test('suggestions: cut out a plain background, clean up only a blurry drawing', async () => {
  const sharp = await readArtwork(save(eye(1000, WHITE), 'sharp.png'), null)
  const blurry = await readArtwork(save(eye(1000, WHITE), 'blurry.png', '-vf', 'scale=150:150,scale=1000:1000'), null)
  assert.deepEqual(inspectArtwork(sharp), { cutOut: true, cleanUp: false })
  assert.deepEqual(inspectArtwork(blurry), { cutOut: true, cleanUp: true })
  assert.deepEqual(inspectArtwork(noise(400)), { cutOut: false, cleanUp: false })
})

test('a cut-out sticker and its tray icon are see-through and carry the caption', async () => {
  const src = save(eye(500, WHITE), 'eye.jpg', '-q:v', '4')
  const art = await prepareArtwork(src, { ...base, cutOut: true, cleanUp: true }, dir)
  save(paint(512, 512, () => RED), 'cap.png', '-vf', "format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(gt(Y,480),255,0)'")
  const r = await imageToAnimatedWebp({ ...art.settings, inputPath: art.inputPath, outPath: at('eye.webp'), overlayPath: at('cap.png') })
  assert.equal(r.alpha, true)
  assert.equal(r.width, 512)
  await firstFramePng(at('eye.webp'), at('eye-out.png'), dir)
  const got = await readArtwork(at('eye-out.png'), null)
  const s = got.width / 512
  assert.equal(px(got, 4, 4)[3], 0)
  assert.equal(px(got, 256 * s, 256 * s)[3], 255)
  assert.ok(px(got, 256 * s, 500 * s)[0] > 180 && px(got, 256 * s, 500 * s)[1] < 90, 'caption')
  await extractTray(art.inputPath, at('tray.png'), art.settings, 'image')
  assert.equal(px(await readArtwork(at('tray.png'), null), 2, 2)[3], 0)
})

test('without either switch the picture is used as it is', async () => {
  const src = save(eye(100, WHITE), 'plain.png')
  assert.deepEqual(await prepareArtwork(src, base, dir), { inputPath: src, settings: base })
})
