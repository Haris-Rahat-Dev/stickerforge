import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findMoments } from '../src/moments.ts'

const FPS = 10
// A dot pattern sliding by `v`: textured, so never "blank".
const tex = (v: number): Uint8Array => Uint8Array.from({ length: 256 }, (_, i) => Math.round(128 + 100 * Math.sin((i % 16) * 0.8 + v)))
const black = new Uint8Array(256)

test('a clip that already fits is left whole', () => {
  assert.deepEqual(findMoments(Array.from({ length: 30 }, (_, i) => tex(i / 5)), FPS, 3), [])
})

test('the action wins over a still opening', () => {
  const prints = Array.from({ length: 120 }, (_, i) => tex(i < 60 ? 0 : (i - 60) * 0.3))
  const [top] = findMoments(prints, FPS, 3)
  assert.ok(top.start >= 5.5, `expected the moving half, got ${top.start}`)
  assert.ok(top.end - top.start <= 3 + 1e-6)
})

test('within the action, the end is set where it loops', () => {
  // One full cycle every 2.5s, so a 3s window should be cut back to 2.5s.
  const prints = Array.from({ length: 100 }, (_, i) => tex((i / 25) * 2 * Math.PI))
  const [top] = findMoments(prints, FPS, 3)
  assert.equal(top.loops, true)
  assert.ok(Math.abs(top.end - top.start - 2.5) <= 0.11, `got ${top.end - top.start}s`)
})

test('a steady clip starts at its beginning', () => {
  const prints = Array.from({ length: 100 }, (_, i) => tex((i / 25) * 2 * Math.PI))
  assert.equal(findMoments(prints, FPS, 2.5)[0].start, 0)
})

test('windows never open or close on black, and avoid a shot change', () => {
  const prints = [
    ...Array.from({ length: 10 }, () => black),
    ...Array.from({ length: 50 }, (_, i) => tex(i * 0.25)),
    ...Array.from({ length: 50 }, (_, i) => Uint8Array.from(tex(i * 0.25), v => 255 - v / 3)),
    ...Array.from({ length: 10 }, () => black),
  ]
  const all = findMoments(prints, FPS, 3)
  assert.ok(all.length >= 2)
  for (const m of all) assert.ok(m.start >= 1 && m.end <= 11.001, `${m.start}–${m.end} touches black`)
  assert.ok(all[0].end <= 6.001 || all[0].start >= 6, `${all[0].start}–${all[0].end} crosses the cut`)
})

test('suggestions are different moments, best first', () => {
  const prints = Array.from({ length: 300 }, (_, i) => tex(i * 0.2 + Math.sin(i / 9)))
  const all = findMoments(prints, FPS, 3)
  assert.equal(all.length, 3)
  assert.ok(all[0].score >= all[1].score && all[1].score >= all[2].score)
  const sorted = [...all].sort((a, b) => a.start - b.start)
  for (let i = 1; i < 3; i++) assert.ok(sorted[i - 1].end - sorted[i].start <= 1)
})
