import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { boomerangOf, convertToAnimatedWebp, estimateSticker, firstFramePng, imageToAnimatedWebp } from '../src/webp.ts'
import { extractTray } from '../src/convert.ts'
import { playRate, WEBP_TARGET } from '../src/budget.ts'
import { planSeams } from '../src/seams.ts'
import type { ConvertSettings } from '../src/types.ts'

let dir = ''
const at = (name: string): string => path.join(dir, name)
const ff = (...args: string[]): void => { execFileSync('ffmpeg', ['-y', '-v', 'error', ...args]) }
/** RGBA of one pixel of an image. */
const pixel = (file: string, x: number, y: number): number[] =>
  [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `format=rgba,crop=1:1:${x}:${y}`, '-f', 'rawvideo', 'pipe:1'])]
/** Frame 1 on the full canvas, decoded the way the VM (whose ffmpeg can't read these) does. */
const firstFrame = async (webp: string): Promise<string> => {
  await firstFramePng(webp, `${webp}.png`, dir)
  return `${webp}.png`
}

const base: ConvertSettings = {
  start: 0, end: 1, spans: [{ start: 0, end: 1 }], speed: 1, fps: 15,
  fit: 'cover', padColor: '#000000', crop: null, cropPos: 0.5, border: false,
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-effects-test-'))
  ff('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2', '-pix_fmt', 'yuv420p', at('wide.mp4'))
  // A red square crossing a flat green screen.
  ff('-f', 'lavfi', '-i', 'color=c=0x00c000:s=320x320:r=15:d=1', '-f', 'lavfi', '-i', 'color=c=0xd02020:s=100x100:r=15:d=1',
    '-filter_complex', '[0][1]overlay=x=60+t*100:y=110', '-pix_fmt', 'yuv420p', at('green.mp4'))
  // A red disc whose see-through surroundings hide bright green.
  ff('-f', 'lavfi', '-i', 'color=c=red:s=200x100', '-vf',
    "format=rgba,geq=r='if(lt(hypot(X-100,Y-50),40),255,0)':g='if(lt(hypot(X-100,Y-50),40),0,255)':b=0:a='if(lt(hypot(X-100,Y-50),40),255,0)'",
    '-frames:v', '1', at('disc.png'))
})
after(() => fs.rmSync(dir, { recursive: true, force: true }))

test('a boomerang plays neither end twice', () => {
  assert.deepEqual(boomerangOf([1, 2, 3, 4]), [1, 2, 3, 4, 3, 2])
  assert.deepEqual(boomerangOf([1, 2]), [1, 2])
  assert.deepEqual(boomerangOf([1]), [1])
  assert.equal(playRate(1, true), 0.5)
  assert.equal(playRate(2, true), 1)
})

test('a boomerang sticker runs twice as long, and its estimate knows', async () => {
  const out = at('boom.webp')
  const r = await convertToAnimatedWebp({ ...base, boomerang: true, inputPath: at('wide.mp4'), outPath: out })
  assert.ok(r.frames >= 26 && r.frames <= 28, `frames=${r.frames}`)
  assert.ok(Math.abs(r.duration - 28 / 15) < 0.05, `duration=${r.duration}`)
  assert.ok(r.sizeBytes <= WEBP_TARGET)
  const est = await estimateSticker(at('wide.mp4'), { ...base, boomerang: true })
  const once = await estimateSticker(at('wide.mp4'), base)
  assert.ok(est.projectedKB > once.projectedKB * 1.6, `${est.projectedKB} vs ${once.projectedKB}`)
})

test('a boomerang has cuts to smooth but no loop seam', async () => {
  const spans = [{ start: 0, end: 0.6 }, { start: 1, end: 1.6 }]
  const plan = await planSeams({ inputPath: at('wide.mp4'), spans, duration: 2, fps: 15, preVf: '', boomerang: true })
  assert.deepEqual(plan.seams.map(s => s.kind), ['cut'])
})

test('a see-through image stays see-through, with no halo of its hidden colour', async () => {
  const out = at('disc.webp')
  const r = await imageToAnimatedWebp({ ...base, fit: 'contain', transparent: true, inputPath: at('disc.png'), outPath: out })
  assert.equal(r.alpha, true)
  assert.ok(r.frames >= 2)
  assert.ok(r.ssim != null && r.ssim > 0.9, `ssim=${r.ssim}`)
  const png = await firstFrame(out)
  assert.equal(pixel(png, 256, 256)[3], 255)
  assert.equal(pixel(png, 256, 10)[3], 0, 'the letterbox is empty')
  assert.equal(pixel(png, 60, 256)[3], 0)
  for (let x = 140; x < 170; x++) {
    const [red, green, , a] = pixel(png, x, 256)
    if (a > 40) assert.ok(green < red, `green edge at x=${x}: ${red},${green},${a}`)
  }
})

test('without the setting the same image is opaque, as before', async () => {
  const r = await imageToAnimatedWebp({ ...base, fit: 'contain', inputPath: at('disc.png'), outPath: at('opaque.webp') })
  assert.equal(r.alpha, false)
})

test('removing a colour clears the background and keeps the subject', async () => {
  const out = at('key.webp')
  const settings: ConvertSettings = { ...base, transparent: true, key: { color: '#00c000', similarity: 0.2 } }
  const r = await convertToAnimatedWebp({ ...settings, inputPath: at('green.mp4'), outPath: out })
  assert.equal(r.alpha, true)
  assert.equal(r.width, 512)
  assert.ok(r.ssim != null && r.ssim > 0.9, `ssim=${r.ssim}`)
  const png = await firstFrame(out)
  assert.equal(pixel(png, 10, 10)[3], 0)
  assert.equal(pixel(png, 176, 256)[3], 255)
  await extractTray(at('green.mp4'), at('tray.png'), settings, 'video')
  assert.equal(pixel(at('tray.png'), 2, 2)[3], 0, 'the tray icon is see-through too')
})

test('a caption shows over a see-through background', async () => {
  // A white bar across the bottom stands in for the caption bitmap.
  ff('-f', 'lavfi', '-i', 'color=c=white@0:s=512x512,format=rgba', '-vf', "geq=r=255:g=255:b=255:a='if(gt(Y,440),255,0)'", '-frames:v', '1', at('cap.png'))
  const out = at('capped.webp')
  const r = await imageToAnimatedWebp({ ...base, fit: 'contain', transparent: true, overlayPath: at('cap.png'), inputPath: at('disc.png'), outPath: out })
  assert.equal(r.alpha, true)
  const png = await firstFrame(out)
  assert.equal(pixel(png, 256, 480)[3], 255)
  assert.equal(pixel(png, 256, 10)[3], 0)
  assert.equal(pixel(png, 256, 256)[3], 255)
})
