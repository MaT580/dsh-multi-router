/**
 * Usage / cost accounting and decision log for dsh-multi-router.
 * Durable state is a small JSON file; the decision trail is append-only JSONL
 * with size-based rotation. All counters are best-effort telemetry and never
 * block a model request.
 */
import fs from 'node:fs'
import path from 'node:path'
import { DECISIONS_FILE, STATS_FILE } from './constants.js'

const BUCKET_KEYS = ['requests', 'successes', 'failures', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cost', 'latencySumMs', 'latencyCount', 'switches', 'stalls', 'consultCalls', 'parallelCalls']

function emptyBucket() {
  return { requests: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: 0, latencySumMs: 0, latencyCount: 0, switches: 0, stalls: 0, consultCalls: 0, parallelCalls: 0 }
}

function emptyState() {
  return {
    version: 1,
    updatedAt: 0,
    total: emptyBucket(),
    byModel: {},
    byAgent: {},
    byTask: {},
    sessions: {},
  }
}

function ensureBucket(container, key) {
  if (!container[key]) container[key] = emptyBucket()
  return container[key]
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export function computeCost(model, usage) {
  if (!model || !usage) return 0
  const input = finite(usage.inputTokens ?? usage.prompt_tokens)
  const output = finite(usage.outputTokens ?? usage.completion_tokens)
  const cacheRead = finite(usage.cacheReadTokens ?? usage.prompt_tokens_details?.cached_tokens)
  const cost = (input * (model.costIn ?? 0) + cacheRead * (model.costIn ?? 0) * 0.1 + output * (model.costOut ?? 0)) / 1_000_000
  return Math.round(cost * 1_000_000) / 1_000_000
}

export class StatsStore {
  constructor({ dataDir, logger, getModel } = {}) {
    this.dataDir = dataDir
    this.file = path.join(dataDir, STATS_FILE)
    this.decisionsFile = path.join(dataDir, DECISIONS_FILE)
    this.logger = logger
    this.getModel = getModel || (() => undefined)
    this.recentLimit = 120
    this.recent = []
    this.timer = null
    this.dirty = false
    this.state = this.load()
    fs.mkdirSync(dataDir, { recursive: true })
    this.loadRecent()
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const base = emptyState()
      return {
        ...base,
        ...raw,
        total: { ...emptyBucket(), ...(raw.total || {}) },
        byModel: raw.byModel || {},
        byAgent: raw.byAgent || {},
        byTask: raw.byTask || {},
        sessions: raw.sessions || {},
      }
    } catch {
      return emptyState()
    }
  }

  loadRecent() {
    try {
      const text = fs.readFileSync(this.decisionsFile, 'utf8')
      const lines = text.trim().split('\n').slice(-this.recentLimit)
      this.recent = []
      for (const line of lines) {
        if (!line.trim()) continue
        try { this.recent.push(JSON.parse(line)) } catch { /* skip corrupt line */ }
      }
    } catch { /* no history yet */ }
  }

  bucketTouch({ modelId, agentId, taskType, sessionId }) {
    const touched = [this.state.total]
    if (modelId) touched.push(ensureBucket(this.state.byModel, modelId))
    if (agentId) touched.push(ensureBucket(this.state.byAgent, agentId))
    if (taskType) touched.push(ensureBucket(this.state.byTask, taskType))
    if (sessionId) {
      if (!this.state.sessions[sessionId]) {
        this.state.sessions[sessionId] = { requests: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cost: 0, switches: 0, updatedAt: 0 }
      }
      touched.push(this.state.sessions[sessionId])
    }
    return touched
  }

  recordRequest({ modelId, agentId, taskType, sessionId }) {
    for (const bucket of this.bucketTouch({ modelId, agentId, taskType, sessionId })) bucket.requests += 1
    this.schedulePersist()
  }

  recordSuccess({ modelId, agentId, taskType, sessionId, usage, latencyMs }) {
    const model = this.getModel(modelId)
    const inputTokens = finite(usage?.inputTokens)
    const outputTokens = finite(usage?.outputTokens)
    const cacheReadTokens = finite(usage?.cacheReadTokens)
    const cost = computeCost(model, usage)
    for (const bucket of this.bucketTouch({ modelId, agentId, taskType, sessionId })) {
      bucket.successes += 1
      bucket.inputTokens += inputTokens
      bucket.outputTokens += outputTokens
      bucket.cacheReadTokens += cacheReadTokens
      bucket.cost = Math.round((bucket.cost + cost) * 1_000_000) / 1_000_000
      if (Number.isFinite(latencyMs) && latencyMs >= 0) {
        bucket.latencySumMs += latencyMs
        bucket.latencyCount += 1
      }
    }
    const session = sessionId ? this.state.sessions[sessionId] : null
    if (session) {
      session.tokens = (session.tokens || 0) + inputTokens + outputTokens + cacheReadTokens
      session.inputTokens = (session.inputTokens || 0) + inputTokens
      session.outputTokens = (session.outputTokens || 0) + outputTokens
      session.cacheReadTokens = (session.cacheReadTokens || 0) + cacheReadTokens
      session.cost = Math.round(((session.cost || 0) + cost) * 1_000_000) / 1_000_000
      session.updatedAt = Date.now()
    }
    this.state.updatedAt = Date.now()
    this.schedulePersist()
  }

  recordFailure({ modelId, agentId, taskType, sessionId }) {
    for (const bucket of this.bucketTouch({ modelId, agentId, taskType, sessionId })) bucket.failures += 1
    this.state.updatedAt = Date.now()
    this.schedulePersist()
  }

  recordSwitch({ fromModelId, toModelId, agentId, sessionId }) {
    this.state.total.switches += 1
    if (fromModelId) ensureBucket(this.state.byModel, fromModelId).switches += 1
    if (agentId) ensureBucket(this.state.byAgent, agentId).switches += 1
    if (sessionId && this.state.sessions[sessionId]) this.state.sessions[sessionId].switches += 1
    void toModelId
    this.state.updatedAt = Date.now()
    this.schedulePersist()
  }

  recordStall({ agentId } = {}) {
    this.state.total.stalls += 1
    if (agentId) ensureBucket(this.state.byAgent, agentId).stalls += 1
    this.state.updatedAt = Date.now()
    this.schedulePersist()
  }

  recordAux(kind, modelId, usage) {
    if (kind === 'consult') this.state.total.consultCalls += 1
    if (kind === 'parallel') this.state.total.parallelCalls += 1
    if (modelId) {
      const model = this.getModel(modelId)
      const bucket = ensureBucket(this.state.byModel, modelId)
      if (usage) {
        bucket.inputTokens += finite(usage.inputTokens)
        bucket.outputTokens += finite(usage.outputTokens)
        bucket.cacheReadTokens += finite(usage.cacheReadTokens)
        bucket.cost = Math.round((bucket.cost + computeCost(model, usage)) * 1_000_000) / 1_000_000
      }
    }
    this.state.updatedAt = Date.now()
    this.schedulePersist()
  }

  addDecision(record) {
    const entry = { time: Date.now(), ...record }
    this.recent.push(entry)
    if (this.recent.length > this.recentLimit) this.recent.splice(0, this.recent.length - this.recentLimit)
    try {
      this.rotateDecisionsIfNeeded()
      fs.appendFileSync(this.decisionsFile, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch { /* logging never blocks a request */ }
  }

  rotateDecisionsIfNeeded() {
    try {
      const stat = fs.statSync(this.decisionsFile)
      if (stat.size > 4 * 1024 * 1024) fs.renameSync(this.decisionsFile, `${this.decisionsFile}.1`)
    } catch { /* file absent */ }
  }

  decisions(limit = 60) {
    return this.recent.slice(-Math.max(1, Math.min(500, limit)))
  }

  snapshot() {
    return structuredClone(this.state)
  }

  sessionTotals(sessionId) {
    return this.state.sessions[sessionId] || { tokens: 0, cost: 0, requests: 0, switches: 0 }
  }

  reset() {
    this.state = emptyState()
    this.recent = []
    try { fs.rmSync(this.decisionsFile, { force: true }) } catch { /* ignore */ }
    this.flush()
  }

  schedulePersist() {
    if (this.timer) return
    this.dirty = true
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.dirty) this.flush()
    }, 400)
    this.timer.unref?.()
  }

  flush() {
    this.dirty = false
    try {
      this.state.updatedAt = this.state.updatedAt || Date.now()
      const tmp = `${this.file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, this.file)
    } catch (error) {
      this.logger?.warn?.(`[dsh-multi-router] 写入 stats.json 失败：${error.message}`)
    }
  }

  dispose() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.flush()
  }
}

/** Format a bucket for the HTTP API. */
export function presentBucket(bucket) {
  if (!bucket) return null
  const out = {}
  for (const key of BUCKET_KEYS) out[key] = bucket[key] ?? 0
  out.avgLatencyMs = bucket.latencyCount > 0 ? Math.round(bucket.latencySumMs / bucket.latencyCount) : null
  out.successRate = bucket.requests > 0 ? Math.round((bucket.successes / bucket.requests) * 1000) / 1000 : null
  return out
}
