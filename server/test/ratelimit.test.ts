import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Request, Response } from 'express'
import { createRateLimiter, securityHeaders } from '../src/ratelimit.ts'

function runMw(
  mw: (req: Request, res: Response, next: () => void) => void,
  overrides: Partial<Request> = {},
): { status: number; headers: Record<string, string>; body: unknown; nextCalled: boolean } {
  const req = { userId: 'u1', ip: '203.0.113.1', secure: false, ...overrides } as unknown as Request
  const headers: Record<string, string> = {}
  let status = 200
  let body: unknown = null
  let nextCalled = false
  const res = {
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = v },
    status(c: number) { status = c; return this },
    json(b: unknown) { body = b; return this },
  } as unknown as Response
  mw(req, res, () => { nextCalled = true })
  return { status, headers, body, nextCalled }
}

test('createRateLimiter allows requests up to max, blocks with 429 + Retry-After, and resets after window', () => {
  let t = 10_000
  const lim = createRateLimiter({ windowMs: 60_000, max: 2, now: () => t })
  assert.equal(runMw(lim).nextCalled, true)
  t += 1000
  assert.equal(runMw(lim).nextCalled, true)
  const blocked = runMw(lim)
  assert.equal(blocked.nextCalled, false)
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers['retry-after'], '59')
  // Different user has their own bucket.
  assert.equal(runMw(lim, { userId: 'u2' }).nextCalled, true)
  // Once the window rolls past the first hit, u1 is allowed again.
  t += 60_000
  assert.equal(runMw(lim).nextCalled, true)
})

test('securityHeaders sets baseline headers and adds HSTS only over HTTPS', () => {
  const httpRes = runMw(securityHeaders, { secure: false })
  assert.equal(httpRes.headers['x-content-type-options'], 'nosniff')
  assert.equal(httpRes.headers['x-frame-options'], 'DENY')
  assert.equal(httpRes.headers['strict-transport-security'], undefined)

  const httpsRes = runMw(securityHeaders, { secure: true })
  assert.match(httpsRes.headers['strict-transport-security'], /max-age=31536000/)
})
