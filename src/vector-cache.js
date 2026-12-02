/**
 * Persistent embedding-vector cache.
 *
 * Two problems this solves, both visible in real use:
 *
 * 1. **Restarting an analysis re-embedded everything.** A run covers hundreds
 *    of turns; after a 429 killed it at offset N, clicking "开始分析" again
 *    re-sent the first N texts too — which is exactly what tripped the limit
 *    the first time. With a cache, the retry starts at the first MISSING text:
 *    failed runs resume, successful reruns cost almost nothing.
 * 2. **The provider charges per request.** The same objective wording and the
 *    same turn text are stable across runs, so caching by content hash removes
 *    most of the traffic without changing a single score.
 *
 * Key = sha256(baseUrl + model + text). The provider and model are part of the
 * key, so switching endpoints never mixes vector spaces. Vectors are stored as
 * Float32 base64 — cosine distance only needs float precision, and 2048 floats
 * cost ~8 KB instead of ~40 KB of JSON numbers.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const FORMAT_VERSION = 1
export const DEFAULT_CACHE_LIMIT = 2000

function toFloat32(vector) {
  if (vector instanceof Float32Array) return vector
  const out = new Float32Array(vector.length)
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]
  return out
}

function encodeVector(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64')
}

function decodeVector(text) {
  const bytes = Buffer.from(String(text ?? ''), 'base64')
  if (!bytes.length || bytes.length % 4 !== 0) return null
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
}

export class VectorCache {
  /**
   * @param {object} options
   * @param {string|null} options.file  persistent JSON file; null = memory only
   * @param {number} options.limit      max entries kept (oldest evicted first)
   */
  constructor({ file = null, limit = DEFAULT_CACHE_LIMIT } = {}) {
    this.file = file
    this.limit = Math.max(1, Math.floor(Number(limit) || DEFAULT_CACHE_LIMIT))
    /** key → Float32Array, in least-recently-used-first order. */
    this.entries = new Map()
    this.hits = 0
    this.misses = 0
  }

  keyFor(baseUrl, model, text) {
    return createHash('sha256')
      .update(String(baseUrl ?? ''))
      .update('\u0000')
      .update(String(model ?? ''))
      .update('\u0000')
      .update(String(text ?? ''))
      .digest('hex')
  }

  /** Look up one vector. A hit refreshes its LRU position. */
  get(key) {
    const entry = this.entries.get(key)
    if (!entry) {
      this.misses += 1
      return null
    }
    this.hits += 1
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(key, vector) {
    if (!key || !vector || typeof vector.length !== 'number' || vector.length === 0) return
    const value = toFloat32(vector)
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value
      this.entries.delete(oldest)
    }
  }

  get size() {
    return this.entries.size
  }

  stats() {
    return { entries: this.entries.size, hits: this.hits, misses: this.misses, file: this.file }
  }

  /** Replace the in-memory set with the file's contents; a broken file is empty. */
  async load() {
    if (!this.file) return this
    let raw
    try {
      raw = JSON.parse(await readFile(this.file, 'utf8'))
    } catch {
      return this
    }
    if (!raw || raw.version !== FORMAT_VERSION || !raw.entries || typeof raw.entries !== 'object') {
      return this
    }
    const next = new Map()
    for (const [key, text] of Object.entries(raw.entries)) {
      const vector = decodeVector(text)
      if (vector && vector.length) next.set(key, vector)
      if (next.size >= this.limit) break
    }
    this.entries = next
    return this
  }

  /**
   * Persist the cache atomically (write + rename), so an interrupted write
   * cannot leave a truncated JSON that would be discarded on the next load.
   */
  async save() {
    if (!this.file) return
    const entries = Object.create(null)
    for (const [key, vector] of this.entries) entries[key] = encodeVector(vector)
    const body = JSON.stringify({ version: FORMAT_VERSION, entries })
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    await writeFile(tmp, body, 'utf8')
    await rename(tmp, this.file)
  }
}
