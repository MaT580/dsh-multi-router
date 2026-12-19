/**
 * v0.3.0 orchestrator: task classification, interface manifest, scoring,
 * planning, failure resolution, EMA feedback and evidence-only arbitration.
 *
 * Everything here is pure except createFeedbackStore, which owns the small
 * durable `feedback.json` file. No external model or network call is made.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_ORCHESTRATOR,
  FEEDBACK_FILE,
  INTERFACE_WEIGHT_KEYS,
  TASK_CLASSES,
} from './constants.js'

export { TASK_CLASSES }

const clone = value => structuredClone(value)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const round4 = value => Math.round(value * 10000) / 10000

function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function fallbackConfigOf(orchestrator) {
  return {
    ...DEFAULT_ORCHESTRATOR.fallback,
    ...(isObject(orchestrator?.fallback) ? orchestrator.fallback : {}),
  }
}

function taskClassConfigOf(orchestrator, taskClass) {
  const fallback = DEFAULT_ORCHESTRATOR.task_classes[taskClass] || DEFAULT_ORCHESTRATOR.task_classes.short
  const raw = isObject(orchestrator?.task_classes?.[taskClass])
    ? orchestrator.task_classes[taskClass]
    : {}
  const rawWeights = isObject(raw.weights) ? raw.weights : fallback.weights
  const rawPrefer = Array.isArray(raw.prefer) ? raw.prefer : fallback.prefer
  return {
    weights: rawWeights,
    prefer: stringList(rawPrefer),
    force_stream: raw.force_stream === true,
  }
}

function normalizeInterfaceWeights(weights) {
  const source = isObject(weights) ? weights : {}
  const raw = {}
  let sum = 0
  for (const key of INTERFACE_WEIGHT_KEYS) {
    const value = Math.max(0, finiteOr(source[key], 0))
    raw[key] = value
    sum += value
  }
  if (!(sum > 0)) {
    for (const key of INTERFACE_WEIGHT_KEYS) {
      raw[key] = 1 / INTERFACE_WEIGHT_KEYS.length
      sum += raw[key]
    }
  }
  const normalized = {}
  for (const key of INTERFACE_WEIGHT_KEYS) normalized[key] = round4(raw[key] / sum)
  return normalized
}

function healthEntryFor(health, id) {
  if (!health) return undefined
  if (health instanceof Map) return health.get(id)
  if (isObject(health)) return health[id]
  return undefined
}

// ------------------------------------------------------------------ classify

const REASONING_KEYWORDS = [
  '推理', '证明', '设计', '架构', '评审', '审查', '分析', '权衡', '规划', '优化',
  '根因', '调试', '算法',
  'reason', 'design', 'review', 'analyze', 'prove', 'plan', 'audit',
]

const RETRIEVAL_KEYWORDS = [
  '检索', '查找', '搜索', '查询', '资料', '引用', '知识库', '文档', '总结', '摘要',
  '提取', '清单', '列出',
  'retrieve', 'search', 'find', 'lookup', 'query', 'summary', 'extract', 'cite',
]

const FRONTEND_KEYWORDS = [
  '前端', '组件', '页面', '样式', '布局', '界面', '交互', '响应式',
  'css', 'html', 'react', 'vue', 'svelte', 'tailwind', 'frontend', 'ui', 'ux',
]

/**
 * Classify a task into short / reasoning / retrieval using a local keyword
 * check. No model call, fully deterministic.
 */
export function classifyTaskClass(text, options = {}) {
  const hint = typeof options?.taskType === 'string' ? options.taskType.trim().toLowerCase() : ''
  if (hint === 'reasoning') return 'reasoning'
  const value = typeof text === 'string' ? text : String(text ?? '')
  const lower = value.toLowerCase()
  let reasoningHits = 0
  for (const word of REASONING_KEYWORDS) {
    if (lower.includes(word)) reasoningHits += 1
  }
  let retrievalHits = 0
  for (const word of RETRIEVAL_KEYWORDS) {
    if (lower.includes(word)) retrievalHits += 1
  }
  let frontendHits = 0
  for (const word of FRONTEND_KEYWORDS) {
    if (lower.includes(word)) frontendHits += 1
  }
  if (frontendHits > reasoningHits && frontendHits >= retrievalHits) return 'frontend'
  if (reasoningHits > retrievalHits) return 'reasoning'
  if (retrievalHits > reasoningHits) return 'retrieval'
  if (reasoningHits > 0) return 'reasoning'
  // Short text without task keywords is a quick request; longer text defaults
  // to reasoning because it needs more careful execution.
  return value.length <= 160 ? 'short' : 'reasoning'
}

// ------------------------------------------------------------------ manifest

/**
 * Build the ordered interface manifest from enabled registered models.
 * Only references (key_ref) are exposed — never key values.
 */
export function buildManifest(config, { health = {} } = {}) {
  const orchestrator = isObject(config?.orchestrator) ? config.orchestrator : {}
  const manifestOrder = stringList(orchestrator.manifest_order)
  const enabled = (Array.isArray(config?.models) ? config.models : [])
    .filter(model => isObject(model) && model.id && model.enabled !== false)
  const byId = new Map(enabled.map(model => [model.id, model]))
  const ordered = []
  const seen = new Set()
  for (const id of manifestOrder) {
    const model = byId.get(id)
    if (model && !seen.has(id)) {
      seen.add(id)
      ordered.push(model)
    }
  }
  for (const model of enabled) {
    if (!seen.has(model.id)) {
      seen.add(model.id)
      ordered.push(model)
    }
  }
  return ordered.map((model, index) => {
    const kind = model.kind === 'openai' ? 'openai' : 'builtin'
    const provider = model.provider || (kind === 'openai' ? 'dsh-multi-router' : 'deepseek-official')
    const modelId = model.model || model.id
    const endpoint = kind === 'openai'
      ? String(model.endpoint || model.baseUrl || '').trim()
      : String(model.endpoint || `builtin://${provider}/${modelId}`).trim()
    const keyRef = kind === 'openai' ? (String(model.apiKeyRef || '').trim() || null) : null
    const healthEntry = healthEntryFor(health, model.id)
    const reasons = []
    if (kind === 'openai' && !endpoint) reasons.push('missing_endpoint')
    if (kind === 'openai' && !keyRef) reasons.push('missing_key_ref')
    if (healthEntry?.ok === false) reasons.push(healthEntry.reason ? `unhealthy:${healthEntry.reason}` : 'unhealthy')
    const available = reasons.length === 0
    return {
      id: model.id,
      provider,
      model: modelId,
      kind,
      endpoint,
      key_ref: keyRef,
      limits: {
        rpm: finiteOr(model.limits?.rpm, null),
        tpm: finiteOr(model.limits?.tpm, null),
        max_concurrency: finiteOr(model.limits?.max_concurrency, null),
      },
      stream: model.stream !== false,
      timeout_ms: finiteOr(model.timeoutMs, 60000),
      first_token_timeout_ms: finiteOr(model.firstTokenTimeoutMs, 30000),
      order: index,
      available,
      unavailable_reason: reasons.join('; '),
      capabilities: Array.isArray(model.capabilities)
        ? model.capabilities.filter(capability => typeof capability === 'string')
        : [],
      quality: finiteOr(model.quality, 70),
      latency_ms: finiteOr(model.latencyMs, 1500),
      cost_in: finiteOr(model.costIn, 1),
      cost_out: finiteOr(model.costOut, 4),
      catalogOnly: model.catalogOnly === true,
      apiLabel: typeof model.apiLabel === 'string' ? model.apiLabel : '',
    }
  })
}

// ------------------------------------------------------------------ scoring

export function latencyScoreFromMs(ms) {
  const latency = finiteOr(ms, 1500)
  return clamp(1 - Math.max(0, latency - 500) / 14500, 0.05, 1)
}

/**
 * Weighted interface score in 0..1 across quality / latency / cost.
 * Accepts either a manifest entry or a raw config model.
 */
export function scoreInterface(model, weights, feedbackEntry, capability) {
  const entry = isObject(model) ? model : {}
  const cap = isObject(capability) ? capability : null
  const quality = clamp(cap && cap.quality !== undefined
    ? finiteOr(cap.quality, 0.7)
    : finiteOr(entry.quality, 70) / 100, 0, 1)
  const latencyMs = finiteOr(cap?.latency_ms, finiteOr(entry.latency_ms ?? entry.latencyMs, 1500))
  const costIn = Math.max(0, finiteOr(entry.cost_in ?? entry.costIn, 0))
  const costOut = Math.max(0, finiteOr(entry.cost_out ?? entry.costOut, 0))
  const baseParts = {
    quality,
    latency: latencyScoreFromMs(latencyMs),
    cost: cap && cap.cost !== undefined
      ? clamp(1 - Math.max(0, finiteOr(cap.cost, 0)), 0, 1)
      : 1 / (1 + (costIn * 0.3 + costOut * 0.7) / 4),
  }
  let parts = baseParts
  if (isObject(feedbackEntry?.ema)) {
    parts = {
      quality: clamp(finiteOr(feedbackEntry.ema.quality, baseParts.quality), 0, 1),
      latency: clamp(finiteOr(feedbackEntry.ema.latency, baseParts.latency), 0, 1),
      cost: clamp(finiteOr(feedbackEntry.ema.cost, baseParts.cost), 0, 1),
    }
  }
  const normalizedWeights = normalizeInterfaceWeights(weights)
  let score = 0
  for (const key of INTERFACE_WEIGHT_KEYS) score += normalizedWeights[key] * parts[key]
  return {
    score: round4(score),
    parts: {
      quality: round4(parts.quality),
      latency: round4(parts.latency),
      cost: round4(parts.cost),
    },
  }
}

// ------------------------------------------------------------------ context budget

/**
 * Deterministic context summary: 1 character ≈ 1 token (conservative).
 * Over budget: head + marker + tail, guaranteed to fit in maxTokens chars.
 */
export function buildContextSummary(text, maxTokens) {
  const original = typeof text === 'string' ? text : String(text ?? '')
  const originalTokens = original.length
  const budget = Math.max(1, Math.floor(finiteOr(maxTokens, 6000)))
  if (originalTokens <= budget) {
    return { text: original, truncated: false, estimated_tokens: originalTokens }
  }
  const marker = '…[已截断摘要]…'
  if (budget <= marker.length) {
    const sliced = original.slice(0, budget)
    return {
      text: sliced,
      truncated: true,
      original_tokens: originalTokens,
      estimated_tokens: sliced.length,
    }
  }
  const remaining = budget - marker.length
  const headLength = Math.ceil(remaining / 2)
  const tailLength = remaining - headLength
  const summary = `${original.slice(0, headLength)}${marker}${tailLength > 0 ? original.slice(original.length - tailLength) : ''}`
  return {
    text: summary,
    truncated: true,
    original_tokens: originalTokens,
    estimated_tokens: summary.length,
  }
}

function feedbackEntryFor(feedback, id) {
  if (!isObject(feedback)) return undefined
  if (isObject(feedback.interfaces)) return feedback.interfaces[id]
  return feedback[id]
}

// ------------------------------------------------------------------ planning

/**
 * Choose a primary interface + fallbacks for one task. Pure and deterministic.
 */
export function planTask({
  config,
  text = '',
  context = '',
  subtask = '',
  acceptanceCriteria = '',
  taskClass,
  taskType,
  requiresCapabilities = [],
  health = {},
  feedback = {},
  allowedModelIds,
} = {}) {
  const cfg = isObject(config) ? config : {}
  const orchestratorRaw = isObject(cfg.orchestrator) ? cfg.orchestrator : {}
  const orchestrator = {
    ...DEFAULT_ORCHESTRATOR,
    ...orchestratorRaw,
    task_classes: isObject(orchestratorRaw.task_classes) ? orchestratorRaw.task_classes : DEFAULT_ORCHESTRATOR.task_classes,
    fallback: fallbackConfigOf(orchestratorRaw),
    context_budget: {
      ...DEFAULT_ORCHESTRATOR.context_budget,
      ...(isObject(orchestratorRaw.context_budget) ? orchestratorRaw.context_budget : {}),
    },
    scaling: {
      ...DEFAULT_ORCHESTRATOR.scaling,
      ...(isObject(orchestratorRaw.scaling) ? orchestratorRaw.scaling : {}),
    },
    capability_matrix: isObject(orchestratorRaw.capability_matrix) ? orchestratorRaw.capability_matrix : {},
  }
  const configuredClasses = Object.keys(orchestrator.task_classes || {})
  const resolvedClass = typeof taskClass === 'string' && configuredClasses.includes(taskClass)
    ? taskClass
    : classifyTaskClass(text, { taskType })
  const classConfig = taskClassConfigOf(orchestrator, resolvedClass)
  const weights = normalizeInterfaceWeights(classConfig.weights)
  const prefer = classConfig.prefer
  const allowed = allowedModelIds instanceof Set
    ? allowedModelIds
    : (Array.isArray(allowedModelIds) ? new Set(allowedModelIds) : null)
  const manifest = buildManifest({ models: cfg.models, orchestrator }, { health })
    .filter(entry => !allowed || allowed.has(entry.id))

  const requiredCapabilities = stringList(requiresCapabilities)
  const satisfiesCapabilities = entry => requiredCapabilities.every(capability => entry.capabilities.includes(capability))
  const eligible = manifest.filter(entry => entry.available && satisfiesCapabilities(entry))
  if (eligible.length === 0) return { ok: false, error: 'no_available_interface' }
  const automaticEligible = eligible.filter(entry => entry.catalogOnly !== true)

  const preferSet = new Set(prefer)
  let candidates = eligible.filter(entry => preferSet.has(entry.id))
  let candidateSource = 'prefer'
  if (candidates.length === 0) {
    if (orchestrator.strict_policy === true) {
      return { ok: false, error: 'no_allowed_interface', task_class: resolvedClass, prefer: [...prefer] }
    }
    candidates = automaticEligible
    candidateSource = 'manifest'
    if (candidates.length === 0) return { ok: false, error: 'no_available_interface' }
  }

  const preferRank = id => {
    const index = prefer.indexOf(id)
    return index >= 0 ? index : Number.POSITIVE_INFINITY
  }
  const demotePenalty = clamp(finiteOr(orchestrator.demote_penalty, 0.15), 0, 1)
  const scored = candidates.map(entry => {
    const feedbackEntry = feedbackEntryFor(feedback, entry.id)
    const capability = orchestrator.capability_matrix?.[entry.id]
    const result = scoreInterface(entry, weights, feedbackEntry, capability)
    const penalty = feedbackEntry?.demoted === true ? demotePenalty : 0
    return {
      entry,
      score: round4(Math.max(0, result.score - penalty)),
      raw_score: result.score,
      penalty: round4(penalty),
      parts: result.parts,
    }
  })
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const leftRank = preferRank(left.entry.id)
    const rightRank = preferRank(right.entry.id)
    if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1
    return left.entry.order - right.entry.order
  })
  const winner = scored[0]
  const primaryEntry = winner.entry
  const fallbackCfg = orchestrator.fallback

  const isReasoning = resolvedClass === 'reasoning'
  const stream = isReasoning || classConfig.force_stream ? true : primaryEntry.stream !== false
  let firstTokenTimeoutMs = primaryEntry.first_token_timeout_ms
  if (isReasoning) {
    firstTokenTimeoutMs = Math.max(firstTokenTimeoutMs, finiteOr(fallbackCfg.reasoning_first_token_timeout_ms, 120000))
  }
  const timeoutMs = finiteOr(primaryEntry.timeout_ms, finiteOr(fallbackCfg.timeout_ms, 60000))

  const byId = new Map(manifest.map(entry => [entry.id, entry]))
  let fallbackIds = []
  for (const id of prefer) {
    if (id === primaryEntry.id) continue
    const entry = byId.get(id)
    if (entry && entry.available && satisfiesCapabilities(entry)) fallbackIds.push(id)
  }
  if (fallbackIds.length === 0 && orchestrator.strict_policy !== true) {
    for (const entry of automaticEligible) {
      if (entry.id === primaryEntry.id) continue
      fallbackIds.push(entry.id)
    }
  }
  fallbackIds = [...new Set(fallbackIds)]

  const maxTokens = Math.max(
    1,
    Math.round(finiteOr(orchestrator.context_budget.max_subtask_input_tokens, 6000)),
  )
  const inputParts = []
  if (context) inputParts.push(String(context))
  inputParts.push(String(text ?? ''))
  if (subtask) inputParts.push(`子任务：${subtask}`)
  if (acceptanceCriteria) inputParts.push(`验收标准：${acceptanceCriteria}`)
  const summary = buildContextSummary(inputParts.join('\n'), maxTokens)

  const primary = {
    id: primaryEntry.id,
    provider: primaryEntry.provider,
    model: primaryEntry.model,
    endpoint: primaryEntry.endpoint,
    key_ref: primaryEntry.key_ref,
    stream,
    timeout_ms: timeoutMs,
    first_token_timeout_ms: firstTokenTimeoutMs,
    requires_capabilities: [...requiredCapabilities],
  }
  const reason = [
    `task_class=${resolvedClass}`,
    `候选来源=${candidateSource}`,
    `选择=${primary.id}`,
    `score=${winner.score}`,
    ...(winner.penalty > 0 ? [`降权=-${winner.penalty}`] : []),
    `weights=quality:${weights.quality},latency:${weights.latency},cost:${weights.cost}`,
  ].join('；')

  return {
    ok: true,
    task_class: resolvedClass,
    task_type: typeof taskType === 'string' && taskType ? taskType : null,
    subtask: typeof subtask === 'string' ? subtask : '',
    acceptance_criteria: typeof acceptanceCriteria === 'string' ? acceptanceCriteria : '',
    weights,
    prefer: [...prefer],
    candidate_source: candidateSource,
    scores: scored.map(item => ({
      id: item.entry.id,
      score: item.score,
      raw_score: item.raw_score,
      penalty: item.penalty,
      parts: item.parts,
    })),
    primary,
    assignment: { interface_id: primary.id, ...primary },
    reason,
    fallback: fallbackIds,
    context: {
      budget_tokens: maxTokens,
      estimated_tokens: summary.estimated_tokens,
      truncated: summary.truncated,
      summary: summary.text,
    },
    constraints: {
      stream,
      first_token_timeout_ms: firstTokenTimeoutMs,
      self_select_model: false,
      self_accept: false,
      cost_guard: orchestrator.cost_guard !== false,
      strict_policy: orchestrator.strict_policy === true,
    },
  }
}

// ------------------------------------------------------------------ failure handling

function normalizeFailure(failure) {
  if (typeof failure === 'string') return { kind: '', code: failure, status: null }
  if (typeof failure === 'number') return { kind: '', code: String(failure), status: failure }
  if (isObject(failure)) {
    const status = typeof failure.status === 'number'
      ? failure.status
      : (typeof failure.statusCode === 'number' ? failure.statusCode : (typeof failure.code === 'number' ? failure.code : null))
    return {
      kind: typeof failure.kind === 'string' ? failure.kind.toLowerCase() : '',
      code: failure.code !== undefined && failure.code !== null ? String(failure.code) : (status !== null ? String(status) : ''),
      status,
    }
  }
  return { kind: '', code: '', status: null }
}

/**
 * Pure failure-resolution policy for a plan. Never mutates its inputs.
 */
export function resolveFailure({ plan, failure, attempt = 1, state = {}, config } = {}) {
  const planObj = isObject(plan) ? plan : {}
  const currentState = isObject(state) ? state : {}
  const orchestrator = isObject(config?.orchestrator) ? config.orchestrator : {}
  const fallbackCfg = fallbackConfigOf(orchestrator)
  const primaryId = planObj.primary?.id ?? planObj.assignment?.interface_id ?? null
  const fallbackList = (Array.isArray(planObj.fallback) ? planObj.fallback : [])
    .map(item => {
      if (typeof item === 'string') return item
      if (isObject(item)) return item.id ?? item.interface_id ?? null
      return null
    })
    .filter(Boolean)
  const currentId = currentState.current_interface_id || primaryId

  const currentTimeout = finiteOr(
    currentState.first_token_timeout_ms,
    finiteOr(
      planObj.constraints?.first_token_timeout_ms,
      finiteOr(planObj.primary?.first_token_timeout_ms, fallbackCfg.default_first_token_timeout_ms),
    ),
  )
  const currentStream = currentState.stream !== undefined
    ? currentState.stream
    : (planObj.constraints?.stream ?? planObj.primary?.stream ?? true)

  const parsed = normalizeFailure(failure)
  const upperCode = parsed.code.toUpperCase()
  const isTimeout = parsed.kind === 'timeout'
    || parsed.status === 504
    || upperCode === 'TIMEOUT'
    || upperCode.includes('TIMEOUT')
    || upperCode === 'ETIMEDOUT'
  const isRateLimit = parsed.kind === 'rate_limit'
    || parsed.status === 429
    || upperCode === 'RATE_LIMIT'
    || upperCode.includes('RATE_LIMIT')
    || upperCode === '429'
    || upperCode === 'TOO_MANY_REQUESTS'
  const isStreamBroken = parsed.kind === 'stream_broken'
    || upperCode.includes('STREAM')
    || upperCode.includes('TRANSPORT')
    || upperCode.includes('ECONNRESET')

  const taskClass = [
    planObj.task_class,
    planObj.assignment?.task_class,
    planObj.primary?.task_class,
  ].find(value => typeof value === 'string' && value.trim()) || ''
  const planIsReasoning = taskClass.trim().toLowerCase() === 'reasoning'
  // Recompute the switched interface's stream/timeout constraints from its own
  // registry metadata, honoring the task class (reasoning forces streaming and
  // a wider first-token timeout).
  const targetConstraintsFor = id => {
    const targetModel = (Array.isArray(config?.models) ? config.models : [])
      .find(model => isObject(model) && model.id === id)
    const stream = planIsReasoning ? true : (targetModel ? targetModel.stream !== false : true)
    const defaultFirstToken = finiteOr(fallbackCfg.default_first_token_timeout_ms, 30000)
    let firstTokenTimeoutMs = finiteOr(
      targetModel?.firstTokenTimeoutMs ?? targetModel?.first_token_timeout_ms,
      defaultFirstToken,
    )
    if (planIsReasoning) {
      firstTokenTimeoutMs = Math.max(
        firstTokenTimeoutMs,
        finiteOr(fallbackCfg.reasoning_first_token_timeout_ms, 120000),
      )
    }
    const timeoutMs = finiteOr(
      targetModel?.timeoutMs ?? targetModel?.timeout_ms,
      finiteOr(fallbackCfg.timeout_ms, 60000),
    )
    return { stream, firstTokenTimeoutMs, timeoutMs }
  }

  const switchOutcome = cause => {
    let nextIndex
    if (Number.isInteger(currentState.fallback_index)) {
      nextIndex = currentState.fallback_index
    } else if (currentId === primaryId) {
      nextIndex = 0
    } else {
      const found = fallbackList.indexOf(currentId)
      nextIndex = found >= 0 ? found + 1 : 0
    }
    const nextId = nextIndex >= 0 && nextIndex < fallbackList.length ? fallbackList[nextIndex] : null
    if (!nextId) {
      return {
        action: 'fail',
        interface_id: currentId,
        stream: currentStream,
        first_token_timeout_ms: currentTimeout,
        backoff_ms: 0,
        reason: `${cause}；无可用下一接口，失败`,
        next_state: { ...currentState, exhausted: true },
      }
    }
    const target = targetConstraintsFor(nextId)
    return {
      action: 'switch',
      interface_id: nextId,
      stream: target.stream,
      first_token_timeout_ms: target.firstTokenTimeoutMs,
      timeout_ms: target.timeoutMs,
      backoff_ms: 0,
      reason: `${cause}：切换 ${currentId} → ${nextId}`,
      next_state: {
        ...currentState,
        current_interface_id: nextId,
        fallback_index: nextIndex + 1,
        stream_retry: false,
        backoff_done: false,
        stream_reconnect: 0,
        switched_from: currentId,
        attempt: Math.max(finiteOr(currentState.attempt, 0), finiteOr(attempt, 1)),
        stream: target.stream,
        first_token_timeout_ms: target.firstTokenTimeoutMs,
        timeout_ms: target.timeoutMs,
      },
    }
  }

  if (isTimeout) {
    const alreadyRetried = Boolean(currentState.stream_retry) || Boolean(planObj.state?.stream_retry)
    const wideTimeout = Math.max(
      120000,
      finiteOr(fallbackCfg.reasoning_first_token_timeout_ms, 120000),
      currentTimeout,
    )
    if (!alreadyRetried) {
      return {
        action: 'retry',
        interface_id: currentId,
        stream: true,
        first_token_timeout_ms: wideTimeout,
        backoff_ms: 0,
        reason: `timeout：流式宽超时重试（同接口，first_token_timeout_ms=${wideTimeout}）`,
        next_state: {
          ...currentState,
          stream_retry: true,
          stream: true,
          first_token_timeout_ms: wideTimeout,
          current_interface_id: currentId,
        },
      }
    }
    return switchOutcome('timeout：已做过流式宽超时重试')
  }

  if (isRateLimit) {
    if (!currentState.backoff_done) {
      const backoffMs = Math.max(0, Math.round(finiteOr(fallbackCfg.backoff_429_ms, 2000)))
      return {
        action: 'backoff',
        interface_id: currentId,
        stream: currentStream,
        first_token_timeout_ms: currentTimeout,
        backoff_ms: backoffMs,
        reason: `rate_limit：同接口退避 ${backoffMs}ms 后重试`,
        next_state: {
          ...currentState,
          backoff_done: true,
          current_interface_id: currentId,
        },
      }
    }
    return switchOutcome('rate_limit：已退避重试')
  }

  if (isStreamBroken) {
    const allowed = Math.max(0, Math.round(finiteOr(fallbackCfg.stream_reconnect_attempts, 1)))
    const used = Math.max(0, Math.round(finiteOr(currentState.stream_reconnect, 0)))
    if (used < allowed) {
      return {
        action: 'retry',
        interface_id: currentId,
        stream: true,
        first_token_timeout_ms: currentTimeout,
        backoff_ms: 0,
        reason: `stream_broken：流式重连（${used + 1}/${allowed}）`,
        next_state: {
          ...currentState,
          stream_reconnect: used + 1,
          stream: true,
          current_interface_id: currentId,
        },
      }
    }
    return switchOutcome('stream_broken：重连次数已用尽')
  }

  return switchOutcome('failure：按预案切换下一接口')
}

// ------------------------------------------------------------------ feedback

/**
 * Apply one feedback sample with EMA smoothing and optional one-step demotion
 * in the task class preference list. Returns a new state object.
 */
export function recordFeedback(feedbackState, input, config) {
  const sample = isObject(input) ? input : {}
  const interfaceId = typeof sample.interface_id === 'string' ? sample.interface_id.trim() : ''
  if (!interfaceId) throw new Error('interface_id is required')
  const cfg = isObject(config) ? config : {}
  const orchestrator = isObject(cfg.orchestrator) ? cfg.orchestrator : {}
  const feedbackCfg = {
    ...DEFAULT_ORCHESTRATOR.feedback,
    ...(isObject(orchestrator.feedback) ? orchestrator.feedback : {}),
  }
  const alpha = clamp(finiteOr(feedbackCfg.ema_alpha, 0.3), 0, 1)
  const prior = isObject(feedbackState) ? feedbackState : {}
  const next = clone(prior)
  if (!isObject(next.interfaces)) next.interfaces = {}
  const previousEntry = isObject(next.interfaces[interfaceId]) ? next.interfaces[interfaceId] : {}

  const model = (Array.isArray(cfg.models) ? cfg.models : []).find(item => isObject(item) && item.id === interfaceId)
  const baseParts = scoreInterface(
    model || { quality: 70, latencyMs: 1500, costIn: 1, costOut: 4 },
    { quality: 1, latency: 0, cost: 0 },
    null,
    isObject(orchestrator.capability_matrix) ? orchestrator.capability_matrix[interfaceId] : null,
  ).parts
  const previousEma = isObject(previousEntry.ema)
    ? {
      quality: finiteOr(previousEntry.ema.quality, baseParts.quality),
      latency: finiteOr(previousEntry.ema.latency, baseParts.latency),
      cost: finiteOr(previousEntry.ema.cost, baseParts.cost),
    }
    : { ...baseParts }

  const success = sample.success === true
  const observedQuality = clamp(finiteOr(sample.quality, success ? 1 : 0), 0, 1)
  const observedLatencyMs = finiteOr(
    sample.total_ms,
    finiteOr(sample.first_token_ms, finiteOr(model?.latencyMs, 1500)),
  )
  const observedLatency = latencyScoreFromMs(observedLatencyMs)
  const costValue = Math.max(0, finiteOr(sample.cost, 0))
  const observedCost = 1 / (1 + costValue / 0.05)
  const observed = { quality: observedQuality, latency: observedLatency, cost: observedCost }
  const ema = {
    quality: round4(previousEma.quality * (1 - alpha) + observed.quality * alpha),
    latency: round4(previousEma.latency * (1 - alpha) + observed.latency * alpha),
    cost: round4(previousEma.cost * (1 - alpha) + observed.cost * alpha),
  }

  const samples = Math.max(0, Math.round(finiteOr(previousEntry.samples, 0))) + 1
  const successes = Math.max(0, Math.round(finiteOr(previousEntry.successes, 0))) + (success ? 1 : 0)
  const failures = Math.max(0, Math.round(finiteOr(previousEntry.failures, 0))) + (success ? 0 : 1)
  let consecutiveFailures = success
    ? 0
    : Math.max(0, Math.round(finiteOr(previousEntry.consecutive_failures, 0))) + 1
  const at = typeof sample.at === 'number' && Number.isFinite(sample.at) ? sample.at : Date.now()
  const last = {
    first_token_ms: finiteOr(sample.first_token_ms, null),
    total_ms: finiteOr(sample.total_ms, null),
    success,
    cost: costValue,
    at,
  }

  let demoted = false
  let changedPrefer = false
  let preferByClass = {}
  let penaltyDemoted = success ? false : previousEntry.demoted === true
  const threshold = Math.max(
    1,
    Math.round(finiteOr(orchestrator.fallback?.demote_after_consecutive_failures, 2)),
  )
  const taskClass = typeof sample.task_class === 'string' ? sample.task_class : ''
  const configuredClasses = isObject(orchestrator.task_classes) && Object.keys(orchestrator.task_classes).length > 0
    ? Object.keys(orchestrator.task_classes)
    : TASK_CLASSES
  if (!success && consecutiveFailures >= threshold && configuredClasses.includes(taskClass)) {
    const configuredPrefer = orchestrator.task_classes?.[taskClass]?.prefer
    const defaultPrefer = DEFAULT_ORCHESTRATOR.task_classes[taskClass]?.prefer || DEFAULT_ORCHESTRATOR.task_classes.short.prefer
    const basePrefer = Array.isArray(configuredPrefer)
      ? configuredPrefer
      : defaultPrefer
    const prefer = stringList(basePrefer)
    const index = prefer.indexOf(interfaceId)
    if (index >= 0 && index < prefer.length - 1) {
      const moved = [...prefer]
      moved[index] = prefer[index + 1]
      moved[index + 1] = prefer[index]
      preferByClass = { [taskClass]: moved }
      changedPrefer = true
      demoted = true
    } else if (index >= 0) {
      preferByClass = { [taskClass]: prefer }
    }
    // Keep a score penalty flag until one success clears it; this mirrors the
    // subagent-orchestration skill's demote_penalty (0.15) rule.
    penaltyDemoted = true
    // Reset after reaching the threshold so a single bad interface cannot be
    // demoted again and again on subsequent failures.
    consecutiveFailures = 0
  }

  const updatedEntry = {
    ...previousEntry,
    samples,
    successes,
    failures,
    consecutive_failures: consecutiveFailures,
    demoted: penaltyDemoted,
    last,
    ema,
  }
  next.interfaces[interfaceId] = updatedEntry
  next.updatedAt = at

  return {
    feedback: next,
    ema,
    demoted,
    prefer_by_class: preferByClass,
    changed_prefer: changedPrefer,
  }
}

/**
 * Durable feedback store: `<dataDir>/feedback.json`, atomic tmp+rename writes
 * and safe recovery from corrupt JSON (keeps a `.broken-*` backup).
 */
export function createFeedbackStore({ dataDir, logger } = {}) {
  const dir = typeof dataDir === 'string' && dataDir ? dataDir : '.'
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, FEEDBACK_FILE)
  const emptyState = () => ({ interfaces: {}, updatedAt: 0 })
  let state = emptyState()

  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!isObject(parsed)) throw new Error('feedback state must be an object')
      state = {
        ...parsed,
        interfaces: isObject(parsed.interfaces) ? parsed.interfaces : {},
        updatedAt: finiteOr(parsed.updatedAt, 0),
      }
    } catch (error) {
      logger?.warn?.(`[dsh-multi-router] feedback.json 无法解析（${error?.message || error}），本次使用默认反馈状态并保留原文件备份`)
      try { fs.copyFileSync(file, `${file}.broken-${Date.now()}`) } catch { /* ignore */ }
      state = emptyState()
    }
  }

  function write(next) {
    const text = `${JSON.stringify(next, null, 2)}\n`
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  }

  return {
    file,
    get() {
      return clone(state)
    },
    record(input, config) {
      const result = recordFeedback(state, input, config)
      state = result.feedback
      write(state)
      return result
    },
    snapshot() {
      return clone(state)
    },
    dispose() { /* no timers or watchers to release */ },
  }
}

// ------------------------------------------------------------------ arbitration

/**
 * Pick a result using verifiable signals only (tests + verified evidence).
 * `self_claimed_pass` is never used as acceptance evidence.
 */
export function arbitrateResults(results, options = {}) {
  const opts = isObject(options) ? options : {}
  const requireEvidence = opts.require_evidence !== false
  const evidenceFirst = opts.evidence_first !== false
  const list = Array.isArray(results) ? results.filter(isObject) : []
  const analyzed = list.map((result, index) => {
    const tests = isObject(result.tests) ? result.tests : null
    const testsPresent = Boolean(tests) && (tests.passed !== undefined || tests.failed !== undefined)
    const testsPassed = tests ? Math.max(0, Math.round(finiteOr(tests.passed, 0))) : 0
    const testsFailed = tests ? Math.max(0, Math.round(finiteOr(tests.failed, 0))) : 0
    const evidence = Array.isArray(result.evidence) ? result.evidence : []
    const verifiedEvidence = evidence.filter(item => (isObject(item) ? item.verified === true : item === true)).length
    return {
      index,
      result,
      interface_id: typeof result.interface_id === 'string' && result.interface_id.trim()
        ? result.interface_id.trim()
        : `result-${index}`,
      tests_passed: testsPassed,
      tests_failed: testsFailed,
      tests_present: testsPresent,
      verified_evidence: verifiedEvidence,
      has_verifiable: verifiedEvidence > 0 || (testsPresent && testsPassed > 0),
      self_claimed_pass: result.self_claimed_pass === true,
    }
  })
  const ranked = [...analyzed].sort((left, right) => {
    if (left.has_verifiable !== right.has_verifiable) return left.has_verifiable ? -1 : 1
    if (evidenceFirst) {
      if (left.verified_evidence !== right.verified_evidence) return right.verified_evidence - left.verified_evidence
      if (left.tests_failed !== right.tests_failed) return left.tests_failed - right.tests_failed
      if (left.tests_passed !== right.tests_passed) return right.tests_passed - left.tests_passed
    } else {
      if (left.tests_failed !== right.tests_failed) return left.tests_failed - right.tests_failed
      if (left.tests_passed !== right.tests_passed) return right.tests_passed - left.tests_passed
      if (left.verified_evidence !== right.verified_evidence) return right.verified_evidence - left.verified_evidence
    }
    return left.index - right.index
  })

  const top = ranked[0] || null
  let selected = null
  if (top && top.has_verifiable) selected = top.result
  else if (!requireEvidence) selected = list[0] || null
  const selectedIndex = selected ? list.indexOf(selected) : -1
  const discarded = analyzed
    .filter(item => item.result !== selected)
    .map(item => item.interface_id)
  const conflicts = []
  for (const item of analyzed) {
    if (!item.self_claimed_pass) continue
    if (!item.has_verifiable) {
      conflicts.push(`${item.interface_id}: 自述通过但无可验证测试/证据（已忽略 self_claimed_pass）`)
    } else if (item.tests_failed > 0) {
      conflicts.push(`${item.interface_id}: 自述通过但测试有 ${item.tests_failed} 项失败`)
    }
  }

  let reason
  if (selected && top && top.has_verifiable) {
    reason = `选择 ${top.interface_id}：可验证测试通过 ${top.tests_passed} 项、失败 ${top.tests_failed} 项，verified 证据 ${top.verified_evidence} 条；已忽略 self_claimed_pass`
  } else if (selected) {
    reason = `无证据，未验收；require_evidence=false 时保留第一个结果 ${analyzed[0]?.interface_id || ''}；已忽略 self_claimed_pass`
  } else {
    reason = `无证据，未验收（未选择任何结果）；已忽略 self_claimed_pass`
  }

  return {
    selected,
    discarded,
    conflicts,
    reason,
    ranking: ranked.map(item => ({
      interface_id: item.interface_id,
      tests_passed: item.tests_passed,
      tests_failed: item.tests_failed,
      verified_evidence: item.verified_evidence,
      has_verifiable: item.has_verifiable,
      selected: selectedIndex >= 0 && item.index === selectedIndex,
    })),
  }
}

// ------------------------------------------------------------------ subagent orchestration

/**
 * Advisory progressive scaling decision (ported from the subagent-orchestration
 * skill). The plugin never spawns or kills subagents itself; the dashboard
 * shows this recommendation and the Lead/DSH native tools execute it.
 */
export function decideScaling(currentAgents, input = {}, scaling = {}) {
  const cfg = {
    ...DEFAULT_ORCHESTRATOR.scaling,
    ...(isObject(scaling) ? scaling : {}),
  }
  const current = Math.max(1, Math.round(finiteOr(currentAgents, cfg.start)))
  const passRate = clamp(finiteOr(input.passRate, 1), 0, 1)
  const failStreak = Math.max(0, Math.round(finiteOr(input.failStreak, 0)))
  const remainingRatio = input.remainingRatio === null || input.remainingRatio === undefined
    ? null
    : clamp(finiteOr(input.remainingRatio, 1), 0, 1)
  const wallClockGain = Math.max(0, finiteOr(input.wallClockGain, 1))
  const growth = Math.max(1, Math.round(cfg.growth))
  if (remainingRatio !== null && remainingRatio < cfg.low_quota_ratio) {
    return {
      action: 'shrink',
      agents: Math.max(1, Math.floor(current / growth)),
      reason: `剩余额度 ${Math.round(remainingRatio * 100)}% 低于警戒线 ${Math.round(cfg.low_quota_ratio * 100)}%`,
    }
  }
  if (failStreak >= 2 || (1 - passRate) > cfg.fail_rate) {
    return {
      action: 'shrink',
      agents: Math.max(1, Math.floor(current / growth)),
      reason: `验收失败率 ${Math.round((1 - passRate) * 100)}% 超阈值 ${Math.round(cfg.fail_rate * 100)}%${failStreak >= 2 ? `，连续失败 ${failStreak} 次` : ''}`,
    }
  }
  if (current >= cfg.max_cap) {
    return { action: 'hold', agents: current, reason: `已达上限 ${cfg.max_cap}` }
  }
  if (passRate >= cfg.pass_rate && wallClockGain > cfg.wall_clock_gain_threshold) {
    return {
      action: 'expand',
      agents: Math.min(cfg.max_cap, current * growth),
      reason: `验收通过率 ${Math.round(passRate * 100)}% 达标且并行墙钟收益 ${wallClockGain.toFixed(2)} 超过阈值 ${cfg.wall_clock_gain_threshold}`,
    }
  }
  if (passRate >= cfg.pass_rate) {
    return { action: 'hold', agents: current, reason: '验收通过但并行无墙钟收益' }
  }
  return { action: 'hold', agents: current, reason: '未满足扩容条件' }
}

/** Summarize the manual quota ledger; ratio is the weakest link or null when unknown. */
export function summarizeLedger(ledger) {
  const rows = []
  const ratios = []
  for (const item of Array.isArray(ledger) ? ledger : []) {
    if (!isObject(item)) continue
    const remaining = item.remaining === null || item.remaining === undefined ? null : Math.max(0, finiteOr(item.remaining, 0))
    const initial = item.initial === null || item.initial === undefined ? null : Math.max(0, finiteOr(item.initial, 0))
    const ratio = initial !== null && initial > 0 && remaining !== null ? clamp(remaining / initial, 0, 1) : null
    if (ratio !== null) ratios.push(ratio)
    rows.push({
      id: typeof item.id === 'string' ? item.id : '',
      label: typeof item.label === 'string' ? item.label : '',
      apiLabel: typeof item.apiLabel === 'string' ? item.apiLabel : '',
      kind: item.kind === 'tokens' ? 'tokens' : 'cny',
      remaining,
      initial,
      ratio: ratio === null ? null : round4(ratio),
      expires: typeof item.expires === 'string' ? item.expires : null,
      note: typeof item.note === 'string' ? item.note : '',
    })
  }
  return {
    configured: rows.some(row => row.remaining !== null),
    ratio: ratios.length > 0 ? round4(Math.min(...ratios)) : null,
    rows,
  }
}

function auditStatus(ok) {
  if (ok === true) return 'PASS'
  if (ok === false) return 'FAIL'
  return 'UNVERIFIABLE'
}

function auditFinding(code, label, status, detail) {
  return { code, label, status, detail }
}

/**
 * Field-level audit of routing decisions and feedback. Missing log fields are
 * reported as UNVERIFIABLE instead of being guessed as PASS.
 */
export function auditRouting({ config, decisions = [], feedback = {}, ledger = [], statsTotal = {} } = {}) {
  const cfg = isObject(config) ? config : {}
  const orchestrator = isObject(cfg.orchestrator) ? cfg.orchestrator : {}
  const models = (Array.isArray(cfg.models) ? cfg.models : []).filter(model => isObject(model) && model.enabled !== false)
  const modelById = new Map(models.map(model => [model.id, model]))
  const list = (Array.isArray(decisions) ? decisions : []).filter(isObject)
  const routeDecisions = list.filter(decision => decision.kind === 'route' && decision.modelId)
  const allAssignments = list.filter(decision => (decision.kind === 'route' || decision.kind === 'fallback') && decision.modelId)
  const findings = []

  // A1 — every assignment must be in the enabled registry.
  if (allAssignments.length === 0) {
    findings.push(auditFinding('A1', '路由落在模型清单内', 'UNVERIFIABLE', '暂无路由决策记录'))
  } else {
    const bad = []
    for (const decision of allAssignments) {
      const model = modelById.get(decision.modelId)
      if (!model) {
        bad.push(`${decision.modelId}: 未注册或已停用`)
        continue
      }
      if (model.catalogOnly === true && ['score', 'orchestrator'].includes(decision.cascade) && decision.catalogExplicit !== true) {
        bad.push(`${decision.modelId}: 仅显式选择的 API 目录模型被自动路由`)
      }
    }
    findings.push(auditFinding('A1', '路由落在模型清单内', auditStatus(bad.length === 0),
      bad.length === 0 ? `${allAssignments.length} 次指派均在已启用模型内` : bad.slice(0, 5).join('；')))
  }

  // A2 — policy / chain containment (force-like cascades are explicit overrides).
  if (routeDecisions.length === 0) {
    findings.push(auditFinding('A2', '路由落在策略链内', 'UNVERIFIABLE', '暂无 route 决策记录'))
  } else {
    const bad = []
    let checked = 0
    for (const decision of routeDecisions) {
      const cascade = String(decision.cascade || 'score')
      if (['force', 'stall', 'budget', 'parallel', 'relay', 'native', 'fallback'].includes(cascade)) continue
      checked += 1
      if (cascade === 'score') {
        const chain = (cfg.taskChains?.[decision.taskType] || cfg.taskChains?.default || [])
        const fallback = models.filter(model => model.catalogOnly !== true).map(model => model.id)
        const allowed = chain.length > 0 ? chain : fallback
        if (!allowed.includes(decision.modelId)) bad.push(`${decision.modelId}: 不在任务链 ${decision.taskType || 'default'}`)
      } else if (cascade === 'override') {
        const allowed = new Set()
        for (const override of cfg.agentOverrides || []) {
          if (override.primary && override.primary !== '__passthrough__') allowed.add(override.primary)
          for (const id of override.chain || []) allowed.add(id)
          const policy = (cfg.subagentPolicies || []).find(item => item.id === override.policyId && item.enabled !== false)
          for (const id of policy?.order || []) allowed.add(id)
        }
        if (!allowed.has(decision.modelId)) bad.push(`${decision.modelId}: 不在任何覆盖/策略中`)
      } else if (cascade === 'rule') {
        const rule = (cfg.rules || []).find(item => item && item.id === decision.ruleId)
        if (rule ? rule.targetModelId !== decision.modelId : !(cfg.rules || []).some(item => item && item.targetModelId === decision.modelId)) {
          bad.push(`${decision.modelId}: 不匹配规则目标`)
        }
      } else if (cascade === 'orchestrator') {
        const classNames = Object.keys(orchestrator.task_classes || {})
        const prefer = decision.taskClass && orchestrator.task_classes?.[decision.taskClass]
          ? orchestrator.task_classes[decision.taskClass].prefer || []
          : classNames.flatMap(name => orchestrator.task_classes[name]?.prefer || [])
        if (!prefer.includes(decision.modelId)) {
          const manifestFallback = decision.candidateSource === 'manifest'
            && orchestrator.strict_policy !== true
            && modelById.get(decision.modelId)?.catalogOnly !== true
          if (!manifestFallback) bad.push(`${decision.modelId}: 不在任务类 ${decision.taskClass || '?'} 的 prefer 链内`)
        }
      }
    }
    findings.push(auditFinding('A2', '路由落在策略链内', checked === 0 ? 'UNVERIFIABLE' : auditStatus(bad.length === 0),
      checked === 0 ? '仅存在强制/原生路由，无法核对策略链' : (bad.length === 0 ? `${checked} 次策略路由均在链内` : bad.slice(0, 5).join('；'))))
  }

  // A3 — one model must not monopolize every class.
  if (routeDecisions.length < 3) {
    findings.push(auditFinding('A3', '按任务类分流而非单一模型包揽', 'UNVERIFIABLE', `路由样本 ${routeDecisions.length} 条，少于 3 条`))
  } else {
    const distinct = new Set(routeDecisions.map(decision => decision.modelId))
    findings.push(auditFinding('A3', '按任务类分流而非单一模型包揽', auditStatus(distinct.size > 1),
      distinct.size > 1 ? `使用 ${distinct.size} 个模型` : `全部 ${routeDecisions.length} 次路由都由 ${Array.from(distinct)[0]} 承担`))
  }

  // A4 — override / force / native choices carry a reason.
  const overrideDecisions = routeDecisions.filter(decision => !['score', 'orchestrator'].includes(String(decision.cascade || 'score')))
  const missingReason = overrideDecisions.filter(decision => !String(decision.reason || '').trim())
  findings.push(auditFinding('A4', '覆盖路由带理由', overrideDecisions.length === 0 ? 'PASS' : auditStatus(missingReason.length === 0),
    overrideDecisions.length === 0 ? '无覆盖类路由' : (missingReason.length === 0 ? `${overrideDecisions.length} 次覆盖均带理由` : `${missingReason.length} 次覆盖缺理由`)))

  // B1 — context budget (requires context_tokens in the trace).
  const contextSamples = list.filter(decision => {
    const value = decision.context_tokens ?? decision.contextTokens
    return value !== null && value !== undefined && Number.isFinite(Number(value))
  })
  const budget = finiteOr(orchestrator.context_budget?.max_subtask_input_tokens, 6000)
  if (contextSamples.length === 0) {
    findings.push(auditFinding('B1', '子任务上下文不超预算', 'UNVERIFIABLE', `日志未记录 context_tokens（当前预算 ${budget} tokens）`))
  } else {
    const over = contextSamples.filter(decision => Number(decision.context_tokens ?? decision.contextTokens) > budget)
    const max = Math.max(...contextSamples.map(decision => Number(decision.context_tokens ?? decision.contextTokens)))
    findings.push(auditFinding('B1', '子任务上下文不超预算', auditStatus(over.length === 0),
      over.length === 0 ? `最大 ${max} / 预算 ${budget} tokens` : `${over.length} 次超预算，最大 ${max} tokens`))
  }
  findings.push(auditFinding('B2', '并发不超可用额度上限', 'UNVERIFIABLE', '日志未记录并发水位与剩余额度'))
  findings.push(auditFinding('B3', '验收通过前不扩并发', 'UNVERIFIABLE', '日志未记录扩缩决策时点'))
  findings.push(auditFinding('B4', '不为清额度降低验收标准', 'UNVERIFIABLE', '需要人工核对验收标准变更记录'))

  // C1 — timeout must switch instead of re-dispatching the same interface.
  const timeoutFallbacks = list.filter(decision => decision.kind === 'fallback'
    && ['TIMEOUT', 'TIMEOUT_504', '504'].includes(String(decision.failureCode || '').toUpperCase()))
  if (timeoutFallbacks.length === 0) {
    findings.push(auditFinding('C1', '超时后不原地重派', 'UNVERIFIABLE', '日志无超时/504 失败事件，无法核对流式重试'))
  } else {
    const same = timeoutFallbacks.filter(decision => {
      const match = /（(.+?) 失败 → (.+?)）/.exec(String(decision.reason || ''))
      return match && match[1] === match[2]
    })
    findings.push(auditFinding('C1', '超时后不原地重派', auditStatus(same.length === 0),
      same.length === 0 ? `${timeoutFallbacks.length} 次超时均切换了接口（流式重试细节未记录）` : `${same.length} 次超时后仍派同一接口`))
  }

  // C2 — 429 must back off / switch.
  const rateFallbacks = list.filter(decision => decision.kind === 'fallback'
    && ['RATE_LIMIT', '429'].includes(String(decision.failureCode || '').toUpperCase()))
  if (rateFallbacks.length === 0) {
    findings.push(auditFinding('C2', '429 退避或换接口', 'UNVERIFIABLE', '日志无 429 失败事件'))
  } else {
    const same = rateFallbacks.filter(decision => {
      const match = /（(.+?) 失败 → (.+?)）/.exec(String(decision.reason || ''))
      return match && match[1] === match[2]
    })
    findings.push(auditFinding('C2', '429 退避或换接口', auditStatus(same.length === 0),
      same.length === 0 ? `${rateFallbacks.length} 次 429 均切换了接口` : `${same.length} 次 429 后仍派同一接口`))
  }

  // C3 — consecutive failures demote.
  const feedbackEntries = Object.values(isObject(feedback?.interfaces) ? feedback.interfaces : {}).filter(isObject)
  const failedEntries = feedbackEntries.filter(entry => finiteOr(entry.failures, 0) > 0)
  const demotedEntries = feedbackEntries.filter(entry => entry.demoted === true)
  if (demotedEntries.length > 0) {
    findings.push(auditFinding('C3', '连续失败接口被降权', 'PASS', `${demotedEntries.length} 个接口带降权标记`))
  } else if (failedEntries.length > 0) {
    findings.push(auditFinding('C3', '连续失败接口被降权', 'UNVERIFIABLE', `${failedEntries.length} 个接口有失败记录，但尚未记录达阈值降权`))
  } else {
    findings.push(auditFinding('C3', '连续失败接口被降权', 'UNVERIFIABLE', '暂无失败反馈样本'))
  }

  // C4 — no infinite retries beyond configured attempts.
  const fallbackGroups = new Map()
  for (const decision of list.filter(item => item.kind === 'fallback')) {
    const key = `${decision.sessionId || decision.agentId || '?'}|${decision.turn ?? '?'}|${decision.step ?? '?'}`
    fallbackGroups.set(key, (fallbackGroups.get(key) || 0) + 1)
  }
  const maxAttempts = finiteOr(cfg.fallback?.maxAttempts, 3)
  const overRetry = Array.from(fallbackGroups.entries()).filter(([, count]) => count > maxAttempts)
  findings.push(auditFinding('C4', '无无限重试或策略外跳转', auditStatus(overRetry.length === 0),
    overRetry.length === 0
      ? (fallbackGroups.size === 0 ? '无 fallback 记录' : `最大重试组 ${Math.max(...fallbackGroups.values())} 次 / 上限 ${maxAttempts}`)
      : `${overRetry.length} 组超过重试上限 ${maxAttempts}`))

  // D — acceptance stays at the parent level (not visible in current logs).
  findings.push(auditFinding('D1', '每份子输出带可验证证据', 'UNVERIFIABLE', '日志未记录子任务回执证据与验收结论'))
  findings.push(auditFinding('D2', '仲裁基于可复现证据', 'UNVERIFIABLE', '需提供回执证据；可调用 /orchestrator/arbitrate 做一次仲裁'))
  findings.push(auditFinding('D3', '最终交付标注置信等级', 'UNVERIFIABLE', '日志未记录置信等级'))
  findings.push(auditFinding('D4', '验收未下放给子智能体', 'UNVERIFIABLE', '需核对最终验收记录；配置已设 self_accept=false'))

  // E — feedback / ledger.
  if (finiteOr(statsTotal.requests, 0) > 0) {
    findings.push(auditFinding('E1', '记录时延/成功率/成本', 'PASS',
      `已记录 ${statsTotal.requests} 次请求、平均 ${Math.round(finiteOr(statsTotal.avgLatencyMs, 0))}ms、成功率 ${round4(finiteOr(statsTotal.successRate, 0))}`))
  } else {
    findings.push(auditFinding('E1', '记录时延/成功率/成本', 'UNVERIFIABLE', '暂无用量统计'))
  }
  if (orchestrator.feedback?.enabled === false) {
    findings.push(auditFinding('E2', '指标 EMA 回写权重', 'FAIL', 'feedback.enabled=false'))
  } else if (feedbackEntries.length > 0 && finiteOr(feedback.updatedAt, 0) > 0) {
    findings.push(auditFinding('E2', '指标 EMA 回写权重', 'PASS', `${feedbackEntries.length} 个接口已有 EMA 样本`))
  } else {
    findings.push(auditFinding('E2', '指标 EMA 回写权重', 'UNVERIFIABLE', '反馈文件暂无样本'))
  }
  const ledgerSummary = summarizeLedger(ledger)
  findings.push(auditFinding('E3', '额度账更新并标注临期', ledgerSummary.configured ? 'PASS' : 'UNVERIFIABLE',
    ledgerSummary.configured
      ? `已录入 ${ledgerSummary.rows.length} 条额度，最短板 ${ledgerSummary.ratio === null ? '—' : Math.round(ledgerSummary.ratio * 100) + '%'}`
      : '额度账为空（需手动录入）'))

  const hardFail = findings.some(finding => /^[A-D]/.test(finding.code) && finding.status === 'FAIL')
  const eFail = findings.some(finding => finding.code.startsWith('E') && finding.status === 'FAIL')
  const unverifiable = findings.some(finding => finding.status === 'UNVERIFIABLE')
  const verdict = hardFail ? '打回' : (eFail ? '有条件通过' : (unverifiable ? '待人工复核' : '通过'))
  return {
    passed: verdict === '通过',
    verdict,
    findings,
    summary: {
      total: findings.length,
      pass: findings.filter(finding => finding.status === 'PASS').length,
      fail: findings.filter(finding => finding.status === 'FAIL').length,
      unverifiable: findings.filter(finding => finding.status === 'UNVERIFIABLE').length,
    },
  }
}
