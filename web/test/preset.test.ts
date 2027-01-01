import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { applyArtworkOptions, presetRequest } from '../src/preset.js'
import type { FileRecord } from '../src/types.js'

const sampleImage: FileRecord = {
  id: 'img-1',
  originalName: 'monkey.jpg',
  kind: 'image',
  sizeBytes: 50_000,
  meta: {
    duration: 1,
    width: 1024,
    height: 1024,
    fps: 1,
    codec: 'mjpeg',
    pixFmt: 'yuvj420p',
    hasAudio: false,
    bitrate: 0,
  },
  quality: { score: 'good', bpp: 0.1, notes: [] },
}

describe('applyArtworkOptions', () => {
  it('leaves request unchanged when both flags are off', () => {
    const base = presetRequest(sampleImage, 1, 0, 1)
    assert.deepEqual(applyArtworkOptions(base, { cutOut: false, cleanUp: false }), base)
    assert.deepEqual(applyArtworkOptions(base), base)
  })

  it('enables transparency and strips colorkey when cutOut is true', () => {
    const base = { ...presetRequest(sampleImage, 1, 0, 1), key: { color: '#ffffff', similarity: 0.15 } }
    const out = applyArtworkOptions(base, { cutOut: true, cleanUp: true })
    assert.equal(out.cutOut, true)
    assert.equal(out.cleanUp, true)
    assert.equal(out.transparent, true)
    assert.equal(out.key, undefined)
  })

  it('enables cleanUp without forcing transparency', () => {
    const base = presetRequest(sampleImage, 1, 0, 1)
    const out = applyArtworkOptions(base, { cutOut: false, cleanUp: true })
    assert.equal(out.cutOut, undefined)
    assert.equal(out.cleanUp, true)
    assert.equal(out.transparent, undefined)
  })
})
