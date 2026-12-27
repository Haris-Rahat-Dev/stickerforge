import { useEffect, useRef, type RefObject } from 'react'
import { applyKey, hexToRgb } from '../colorkey.js'

const SIDE = 360

/** The source with one colour removed, drawn live over the (hidden) source element. */
export default function KeyPreview({ source, color, similarity }: {
  source: RefObject<HTMLVideoElement | HTMLImageElement | null>
  color: string
  similarity: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx) return
    const key = hexToRgb(color)
    let raf = 0
    let drawn = ''
    const draw = (): void => {
      raf = requestAnimationFrame(draw)
      const el = source.current
      if (!el) return
      const video = el instanceof HTMLVideoElement
      const w = video ? el.videoWidth : el.naturalWidth, h = video ? el.videoHeight : el.naturalHeight
      const now = video ? `${el.currentTime}|${el.readyState}` : 'still'
      if (!w || !h || now === drawn) return
      drawn = now
      const k = Math.min(1, SIDE / Math.max(w, h))
      canvas.width = Math.max(1, Math.round(w * k))
      canvas.height = Math.max(1, Math.round(h * k))
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      applyKey(img.data, key, similarity)
      ctx.putImageData(img, 0, 0)
    }
    draw()
    return () => cancelAnimationFrame(raf)
  }, [source, color, similarity])
  return <canvas ref={canvasRef} className="crop-full" />
}
