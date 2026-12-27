import { test } from 'node:test'
import assert from 'node:assert/strict'
import { keyTarget, moveTo } from '../src/reorder.ts'
import { applyKey, edgeColor, hexToRgb, keyAlpha } from '../src/colorkey.ts'
import { playRate } from '../src/budget.ts'

test('moving a sticker takes the target’s place, either way', () => {
  assert.deepEqual(moveTo(['a', 'b', 'c', 'd'], 'a', 2), ['b', 'c', 'a', 'd'])
  assert.deepEqual(moveTo(['a', 'b', 'c', 'd'], 'd', 1), ['a', 'd', 'b', 'c'])
})

test('a move that changes nothing returns the same order, so nothing is saved', () => {
  const ids = ['a', 'b', 'c']
  assert.equal(moveTo(ids, 'a', -1), ids)
  assert.equal(moveTo(ids, 'c', 9), ids)
  assert.equal(moveTo(ids, 'zz', 0), ids)
})

test('arrow keys, Home and End move; other keys do not', () => {
  assert.equal(keyTarget('ArrowLeft', 2, 5), 1)
  assert.equal(keyTarget('ArrowDown', 2, 5), 3)
  assert.equal(keyTarget('Home', 2, 5), 0)
  assert.equal(keyTarget('End', 2, 5), 4)
  assert.equal(keyTarget('Tab', 2, 5), null)
})

test('removing a colour clears it and its near shades, and keeps the rest', () => {
  const green = hexToRgb('#00c000')
  assert.deepEqual(green, [0, 192, 0])
  assert.equal(keyAlpha(0, 192, 0, green, 0.15), 0)
  assert.equal(keyAlpha(10, 180, 10, green, 0.15), 0)
  assert.equal(keyAlpha(208, 32, 32, green, 0.15), 1)
  const px = new Uint8ClampedArray([0, 192, 0, 255, 208, 32, 32, 255])
  applyKey(px, green, 0.15)
  assert.deepEqual([px[3], px[7]], [0, 255])
})

test('the backdrop colour is read from the edge, not the subject', () => {
  const w = 20, h = 20
  const px = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const subject = x > 4 && x < 15 && y > 4
    px.set(subject ? [200, 30, 30, 255] : [16, 190, 40, 255], (y * w + x) * 4)
  }
  assert.equal(edgeColor(px, w, h), '#10be28')
})

test('a boomerang counts as half speed for every length limit', () => {
  assert.equal(playRate(1, true), 0.5)
  assert.equal(playRate(1.5, false), 1.5)
})
