import type { Request, Response, NextFunction } from 'express'

export interface RateLimitOptions {
  /** Sliding window length in milliseconds. */
  windowMs: number
  /** Maximum requests allowed per key within `windowMs`. */
  max: number
  /** Extract bucket key from request (defaults to userId or client IP). */
  keyOf?: (req: Request) => string
  /** Human-readable error returned on 429. */
  message?: string
  /** Clock hook for deterministic tests. */
  now?: () => number
}

interface Bucket {
  hits: number[]
}

/**
 * Lightweight in-memory sliding-window rate limiter (zero external deps).
 * Automatically prunes expired buckets so long-running processes stay bounded.
 * Disabled when `RATE_LIMIT_DISABLED=1` (e.g. local load/e2e runs).
 */
export function createRateLimiter(opts: RateLimitOptions): (req: Request, res: Response, next: NextFunction) => void {
  const buckets = new Map<string, Bucket>()
  const clock = opts.now ?? Date.now
  const keyOf = opts.keyOf ?? (req => req.userId || req.ip || 'unknown')
  const msg = opts.message ?? 'Too many requests — please wait a moment and try again'
  let calls = 0

  return (req, res, next) => {
    if (process.env.RATE_LIMIT_DISABLED === '1') return next()
    const now = clock()
    const cutoff = now - opts.windowMs
    const key = keyOf(req)

    // Periodic prune so idle IPs/users don't accumulate forever.
    if (++calls % 200 === 0) {
      for (const [k, b] of buckets) {
        while (b.hits.length && b.hits[0] <= cutoff) b.hits.shift()
        if (!b.hits.length) buckets.delete(k)
      }
    }

    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { hits: [] }
      buckets.set(key, bucket)
    }
    while (bucket.hits.length && bucket.hits[0] <= cutoff) bucket.hits.shift()

    if (bucket.hits.length >= opts.max) {
      const retrySec = Math.max(1, Math.ceil((bucket.hits[0] + opts.windowMs - now) / 1000))
      res.setHeader('Retry-After', String(retrySec))
      res.status(429).json({ error: msg })
      return
    }
    bucket.hits.push(now)
    next()
  }
}

/** Standard hardening headers for public HTTPS deployments. */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
  next()
}
