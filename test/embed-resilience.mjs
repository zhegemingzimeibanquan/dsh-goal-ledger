// Embedding resilience test: 429 backoff, permanent 4xx, cache, resume, limiter.
// Run: node test/embed-resilience.mjs
//
// Everything here is offline: a local HTTP server stands in for the embedding
// endpoint, so the retry/backoff/cache paths are exercised for real without
// spending provider quota.
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

import {
  scoreGoals,
  embedTexts,
  parseRetryAfter,
  backoffDelay
} from '../src/distance.js'
import { RateLimiter } from '../src/rate-limit.js'
import { VectorCache } from '../src/vector-cache.js'
import { applyConfigPatch, DEFAULT_CONFIG } from '../src/embed-config.js'

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}: ${err?.message ?? err}`)
  }
}

function vectorFor(text) {
  const v = new Float32Array(8)
  for (let i = 0; i < v.length; i++) {
    const code = text.charCodeAt(i % Math.max(1, text.length)) || 1
    v[i] = ((code + i * 7) % 17) / 17
  }
  return v
}

function goalsWith(turns) {
  return [{
    goalId: 'g1',
    sessionId: 's1',
    objective: '修复部署脚本',
    source: 'derived',
    completed: false,
    createdAt: 1,
    turns: Array.from({ length: turns }, (_, i) => ({
      index: i,
      assistant: [`第 ${i} 轮输出，包含一些技术细节内容`],
      calls: 1,
      failed: 0,
      started: 1
    }))
  }]
}

function startServer(handler) {
  return new Promise(resolve => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/v3` })
    })
  })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function okResponse(res, texts) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    data: texts.map((text, index) => ({ index, embedding: Array.from(vectorFor(text)) }))
  }))
}

function rateLimited(res, retryAfter) {
  const headers = { 'content-type': 'application/json' }
  if (retryAfter) headers['retry-after'] = retryAfter
  res.writeHead(429, headers)
  res.end(JSON.stringify({
    error: { code: 'AccountRateLimitExceeded', message: 'Requests are too frequent.' }
  }))
}

// --- 1. 429 retries with Retry-After --------------------------------------
{
  let calls = 0
  const { server, baseUrl } = await startServer(async (req, res) => {
    const texts = JSON.parse(await readBody(req)).input
    calls += 1
    if (calls <= 2) return rateLimited(res, '0.01')
    okResponse(res, texts)
  })
  const result = await scoreGoals(goalsWith(2), {
    key: 'test-key',
    baseUrl,
    model: 'test-model',
    batchSize: 2,
    retries: 4,
    baseDelayMs: 5,
    limiter: new RateLimiter({ perMinute: 6000 })
  })
  server.close()
  check('429 twice then success still completes the run', () => {
    assert.equal(calls, 4, `expected 4 requests (2 rejected + 2 accepted), got ${calls}`)
    assert.equal(result.scorableTurns, 2)
  })
}

// --- 2. non-retryable 4xx throws on the first attempt ---------------------
{
  let calls = 0
  const { server, baseUrl } = await startServer(async (req, res) => {
    calls += 1
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{"error":{"message":"bad key"}}')
  })
  let error = null
  try {
    await scoreGoals(goalsWith(1), {
      key: 'bad-key', baseUrl, model: 'test-model', retries: 5, baseDelayMs: 5
    })
  } catch (err) {
    error = err
  }
  server.close()
  check('401 is permanent (one request, no retry)', () => {
    assert.equal(calls, 1, `expected 1 request, got ${calls}`)
    assert.ok(/HTTP 401/.test(error?.message ?? ''), error?.message)
    assert.ok(/embedding failed at offset/.test(error?.message ?? ''))
  })
}

// --- 3. cache removes repeat traffic -------------------------------------
{
  let calls = 0
  const { server, baseUrl } = await startServer(async (req, res) => {
    const texts = JSON.parse(await readBody(req)).input
    calls += 1
    okResponse(res, texts)
  })
  const cache = new VectorCache()
  const options = { key: 'test-key', baseUrl, model: 'test-model', batchSize: 2, cache }
  const first = await scoreGoals(goalsWith(2), options)
  const afterFirst = calls
  const second = await scoreGoals(goalsWith(2), options)
  server.close()
  check('second run is served entirely from cache', () => {
    assert.equal(afterFirst, 2, `first run expected 2 batches, got ${afterFirst}`)
    assert.equal(calls, afterFirst, 'second run must not hit the endpoint')
    assert.equal(cache.stats().entries, 3)
    assert.deepEqual(
      first.items.map(g => g.meanDistance),
      second.items.map(g => g.meanDistance)
    )
  })
}

// --- 4. a failed run persists progress; the next run resumes --------------
{
  const dir = await mkdtemp(join(tmpdir(), 'gl-embed-cache-'))
  const file = join(dir, 'cache.json')
  let calls = 0
  let allow = true
  const { server, baseUrl } = await startServer(async (req, res) => {
    const texts = JSON.parse(await readBody(req)).input
    calls += 1
    if (!allow) return rateLimited(res)
    okResponse(res, texts)
    // Only the first batch of the first run succeeds; everything after it is
    // throttled, which is the "failed mid-run" shape this test resumes from.
    if (calls === 1) allow = false
  })

  const cache = new VectorCache({ file, limit: 50 })
  let error = null
  try {
    await scoreGoals(goalsWith(2), {
      key: 'test-key',
      baseUrl,
      model: 'test-model',
      batchSize: 2,
      retries: 2,
      baseDelayMs: 5,
      cache,
      limiter: new RateLimiter({ perMinute: 6000 })
    })
  } catch (err) {
    error = err
  }
  await cache.save()
  check('failed run keeps the vectors it already computed', () => {
    assert.ok(error, 'run should have failed')
    assert.equal(cache.size, 2, `expected 2 cached vectors, got ${cache.size}`)
  })

  // Same endpoint and model: the cache keys must line up, or "resume" silently
  // becomes "replay" (which is the whole bug this feature fixes).
  allow = true
  const loaded = await new VectorCache({ file, limit: 50 }).load()
  const before = loaded.size
  calls = 0
  const result = await scoreGoals(goalsWith(2), {
    key: 'test-key',
    baseUrl,
    model: 'test-model',
    batchSize: 2,
    cache: loaded,
    limiter: new RateLimiter({ perMinute: 6000 })
  })
  const resumedCalls = calls
  server.close()
  await rm(dir, { recursive: true, force: true })
  check('persisted cache resumes at the first missing text', () => {
    assert.equal(before, 2, `expected 2 loaded vectors, got ${before}`)
    assert.equal(resumedCalls, 1, `expected only the missing batch, got ${resumedCalls}`)
    assert.equal(result.scorableTurns, 2)
  })
}

// --- 5. token bucket spacing and global penalty --------------------------
{
  const clock = { t: 0 }
  const limiter = new RateLimiter({
    perMinute: 60,
    burst: 1,
    now: () => clock.t,
    sleep: async ms => { clock.t += ms }
  })
  await limiter.acquire()
  await limiter.acquire()
  check('second request waits ~1 second at 60 rpm', () => {
    assert.ok(clock.t >= 1000, `waited ${clock.t}ms`)
    assert.ok(clock.t <= 1100, `waited too long: ${clock.t}ms`)
  })
  limiter.penalize(5000)
  const before = clock.t
  await limiter.acquire()
  check('penalize holds every caller for the Retry-After window', () => {
    assert.ok(clock.t - before >= 4500, `only waited ${clock.t - before}ms`)
  })
}

// --- 6. Retry-After parsing ----------------------------------------------
{
  check('Retry-After seconds', () => assert.equal(parseRetryAfter('2'), 2000))
  check('Retry-After HTTP date', () => {
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')
    const waited = parseRetryAfter('Wed, 21 Oct 2015 07:28:03 GMT', now)
    assert.equal(waited, 3000)
  })
  check('Retry-After garbage', () => {
    assert.equal(parseRetryAfter('not-a-delay'), null)
    assert.equal(parseRetryAfter(null), null)
  })
  check('backoff grows and is capped', () => {
    assert.ok(backoffDelay(0, 10, 30) >= 10)
    assert.ok(backoffDelay(10, 10, 30) <= 30)
  })
}

// --- 7. Retry-After is actually honoured ---------------------------------
{
  let calls = 0
  const { server, baseUrl } = await startServer(async (req, res) => {
    calls += 1
    if (calls === 1) return rateLimited(res, '0.2')
    okResponse(res, JSON.parse(await readBody(req)).input)
  })
  const started = Date.now()
  await embedTexts({
    key: 'test-key', baseUrl, model: 'test-model',
    texts: ['one'], retries: 2, limiter: new RateLimiter({ perMinute: 6000 })
  })
  const elapsed = Date.now() - started
  server.close()
  check('Retry-After delay is obeyed', () => {
    assert.ok(elapsed >= 180, `retried after only ${elapsed}ms`)
  })
}

// --- 8. config validation ------------------------------------------------
{
  check('requestsPerMinute defaults to 30', () => {
    assert.equal(DEFAULT_CONFIG.requestsPerMinute, 30)
  })
  check('requestsPerMinute rejects out-of-range values', () => {
    const { errors, config } = applyConfigPatch(DEFAULT_CONFIG, { requestsPerMinute: 0 })
    assert.equal(errors.length, 1)
    assert.equal(config.requestsPerMinute, DEFAULT_CONFIG.requestsPerMinute)
  })
  check('requestsPerMinute accepts 45', () => {
    const { errors, config } = applyConfigPatch(DEFAULT_CONFIG, { requestsPerMinute: 45 })
    assert.equal(errors.length, 0)
    assert.equal(config.requestsPerMinute, 45)
  })
}

console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL PASS')
process.exit(failed ? 1 : 0)
