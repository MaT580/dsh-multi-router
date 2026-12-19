/**
 * Configuration schema helpers, normalization and durable store for
 * dsh-multi-router. The file on disk is plain JSON and is hot-reloadable;
 * every read validates and repairs missing fields so manual edits can never
 * crash routing.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  CAPABILITY_TAGS,
  CONFIG_FILE,
  DATA_DIR_NAME,
  DEFAULT_CONFIG,
  DEFAULT_ORCHESTRATOR,
  INTERFACE_WEIGHT_KEYS,
  PRESETS,
  PROVIDER_ROUTE,
  TASK_CLASSES,
  TASK_CLASS_NAME_PATTERN,
  TASK_TYPES,
  WEIGHT_KEYS,
} from './constants.js'

const clone = value => structuredClone(value)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function resolveDshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function resolveDataDir({ dshHome, dataDir } = {}) {
  if (typeof dataDir === 'string' && dataDir.length > 0) return dataDir
  return path.join(dshHome || resolveDshHome(), DATA_DIR_NAME)
}

function num(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function stringArray(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

export function normalizeWeights(input) {
  const source = isObject(input) ? input : {}
  const raw = {}
  let anyOverOne = false
  for (const key of WEIGHT_KEYS) {
    const value = num(source[key], DEFAULT_CONFIG.weights[key], { min: 0, max: 100 })
    raw[key] = value
    if (value > 1) anyOverOne = true
  }
  // Scale is decided for the whole object: if any entry exceeds 1 the caller
  // is speaking percentages (0-100), otherwise every entry is a 0-1 fraction.
  // This removes the old per-key ambiguity where quality:1 meant 100%.
  const weights = {}
  let sum = 0
  for (const key of WEIGHT_KEYS) {
    weights[key] = anyOverOne ? raw[key] / 100 : raw[key]
    sum += weights[key]
  }
  if (!(sum > 0)) {
    for (const key of WEIGHT_KEYS) weights[key] = DEFAULT_CONFIG.weights[key]
    sum = WEIGHT_KEYS.reduce((acc, key) => acc + weights[key], 0)
  }
  for (const key of WEIGHT_KEYS) weights[key] = Math.round((weights[key] / sum) * 10000) / 10000
  return weights
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, n)
}

export function normalizeLimits(input) {
  const src = isObject(input) ? input : {}
  return {
    rpm: optionalNumber(src.rpm),
    tpm: optionalNumber(src.tpm),
    max_concurrency: optionalNumber(src.max_concurrency),
  }
}

export function normalizeModel(input) {
  if (!isObject(input)) return null
  const id = str(input.id).trim()
  if (!id) return null
  const kind = input.kind === 'openai' || (!input.kind && (input.provider === PROVIDER_ROUTE || input.baseUrl))
    ? 'openai'
    : 'builtin'
  const provider = kind === 'openai' ? PROVIDER_ROUTE : (str(input.provider, 'deepseek-official').trim() || 'deepseek-official')
  const model = kind === 'openai' ? id : str(input.model, id).trim() || id
  const capabilities = stringArray(input.capabilities)
  const contextWindow = Math.round(num(input.contextWindow, 131072, { min: 1 }))
  const maxOutput = Math.round(num(input.maxOutput, 16384, { min: 1 }))
  const costIn = num(input.costIn, 1, { min: 0 })
  const costOut = num(input.costOut, 4, { min: 0 })
  const latencyMs = Math.round(num(input.latencyMs, 1500, { min: 0 }))
  const efforts = stringArray(input.efforts)
  const defaultEffort = efforts.includes(input.defaultEffort)
    ? input.defaultEffort
    : (efforts[0] ?? null)
  const explicitEndpoint = str(input.endpoint, '').trim()
  const entry = {
    id,
    name: str(input.name, '').trim() || id,
    kind,
    provider,
    model,
    enabled: bool(input.enabled, true),
    capabilities,
    quality: num(input.quality, 70, { min: 0, max: 100 }),
    contextWindow,
    maxOutput,
    costIn,
    costOut,
    latencyMs,
    efforts,
    defaultEffort,
    limits: normalizeLimits(input.limits),
    stream: bool(input.stream, true),
    timeoutMs: Math.round(num(input.timeoutMs, 60000, { min: 1000 })),
    firstTokenTimeoutMs: Math.round(num(input.firstTokenTimeoutMs, 30000, { min: 1000 })),
  }
  if (kind === 'openai') {
    const baseUrl = str(input.baseUrl, '').trim().replace(/\/+$/, '')
    entry.upstreamModel = str(input.upstreamModel, model).trim() || model
    entry.baseUrl = baseUrl
    entry.apiKeyRef = str(input.apiKeyRef, '').trim()
    entry.endpoint = explicitEndpoint || baseUrl
    if (bool(input.passthroughReasoning, false)) entry.passthroughReasoning = true
    if (isObject(input.extraBody) && Object.keys(input.extraBody).length > 0) {
      entry.extraBody = clone(input.extraBody)
    }
  } else {
    entry.endpoint = explicitEndpoint || `builtin://${provider}/${model}`
  }
  // API-discovery entries can be chosen explicitly (policies, overrides, rules,
  // task chains) but are excluded from automatic weighted routing.
  if (input.catalogOnly === true) {
    entry.catalogOnly = true
    entry.catalogCallable = bool(input.catalogCallable, true)
    entry.apiId = str(input.apiId, '').trim()
    entry.apiLabel = str(input.apiLabel, '').trim()
  }
  if (typeof input.notes === 'string' && input.notes.trim()) entry.notes = input.notes.trim()
  return entry
}

function normalizeClassWeights(input, fallback) {
  const source = isObject(input) ? input : {}
  const raw = {}
  let sum = 0
  for (const key of INTERFACE_WEIGHT_KEYS) {
    const value = num(source[key], fallback[key], { min: 0 })
    raw[key] = value
    sum += value
  }
  if (!(sum > 0)) {
    for (const key of INTERFACE_WEIGHT_KEYS) {
      raw[key] = fallback[key]
      sum += raw[key]
    }
  }
  if (!(sum > 0)) {
    for (const key of INTERFACE_WEIGHT_KEYS) raw[key] = 1 / INTERFACE_WEIGHT_KEYS.length
    sum = 1
  }
  const weights = {}
  for (const key of INTERFACE_WEIGHT_KEYS) weights[key] = Math.round((raw[key] / sum) * 10000) / 10000
  return weights
}

function normalizeScaling(input, base) {
  const src = isObject(input) ? input : {}
  const start = Math.round(num(src.start, base.start, { min: 1, max: 64 }))
  const growth = Math.round(num(src.growth, base.growth, { min: 1, max: 8 }))
  const maxCap = Math.max(start, Math.round(num(src.max_cap, base.max_cap, { min: 1, max: 64 })))
  return {
    start,
    growth,
    max_cap: maxCap,
    hard_cap_ratio: num(src.hard_cap_ratio, base.hard_cap_ratio, { min: 0, max: 1 }),
    pass_rate: num(src.pass_rate, base.pass_rate, { min: 0, max: 1 }),
    fail_rate: num(src.fail_rate, base.fail_rate, { min: 0, max: 1 }),
    low_quota_ratio: num(src.low_quota_ratio, base.low_quota_ratio, { min: 0, max: 1 }),
    wall_clock_gain_threshold: num(src.wall_clock_gain_threshold, base.wall_clock_gain_threshold, { min: 0, max: 100 }),
  }
}

function normalizeLedger(input) {
  if (!Array.isArray(input)) return []
  const out = []
  const seen = new Set()
  for (const item of input.slice(0, 200)) {
    if (!isObject(item)) continue
    const id = str(item.id, '').trim() || str(item.modelId, '').trim() || str(item.label, '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: str(item.label, '').trim(),
      apiLabel: str(item.apiLabel, '').trim(),
      kind: item.kind === 'tokens' ? 'tokens' : 'cny',
      remaining: optionalNumber(item.remaining),
      initial: optionalNumber(item.initial),
      expires: typeof item.expires === 'string' && item.expires.trim() ? item.expires.trim() : null,
      note: str(item.note, '').trim(),
    })
  }
  return out
}

function normalizeCapabilityMatrix(input) {
  if (!isObject(input)) return {}
  const out = {}
  for (const [id, value] of Object.entries(input)) {
    const key = id.trim()
    if (!key || !isObject(value)) continue
    const entry = {}
    if (value.quality !== null && value.quality !== undefined && value.quality !== '') {
      entry.quality = num(value.quality, 0, { min: 0, max: 1 })
    }
    if (value.latency_ms !== null && value.latency_ms !== undefined && value.latency_ms !== '') {
      entry.latency_ms = Math.max(0, num(value.latency_ms, 0))
    }
    if (value.cost !== null && value.cost !== undefined && value.cost !== '') {
      entry.cost = Math.max(0, num(value.cost, 0))
    }
    if (value.success_rate !== null && value.success_rate !== undefined && value.success_rate !== '') {
      entry.success_rate = num(value.success_rate, 0, { min: 0, max: 1 })
    }
    if (value.samples !== null && value.samples !== undefined && value.samples !== '') {
      entry.samples = Math.max(0, Math.round(num(value.samples, 0)))
    }
    if (typeof value.note === 'string' && value.note.trim()) entry.note = value.note.trim().slice(0, 500)
    if (typeof value.updated_at === 'number' && Number.isFinite(value.updated_at)) entry.updated_at = value.updated_at
    if (Object.keys(entry).length > 0) out[key] = entry
  }
  return out
}

function normalizeTaskClasses(rawClasses, baseClasses) {
  const names = new Set(TASK_CLASSES)
  for (const [name, value] of Object.entries(rawClasses || {})) {
    if (TASK_CLASS_NAME_PATTERN.test(name) && isObject(value)) names.add(name)
  }
  const taskClasses = {}
  for (const name of names) {
    const fallback = baseClasses[name] || baseClasses.short
    const rawClass = isObject(rawClasses?.[name]) ? rawClasses[name] : {}
    taskClasses[name] = {
      weights: normalizeClassWeights(isObject(rawClass.weights) ? rawClass.weights : fallback.weights, fallback.weights),
      prefer: Array.isArray(rawClass.prefer) ? stringArray(rawClass.prefer) : [...fallback.prefer],
      force_stream: bool(rawClass.force_stream, fallback.force_stream === true),
    }
  }
  return taskClasses
}

export function normalizeOrchestrator(input) {
  const raw = isObject(input) ? input : {}
  const base = clone(DEFAULT_ORCHESTRATOR)
  const rawClasses = isObject(raw.task_classes) ? raw.task_classes : {}
  const taskClasses = normalizeTaskClasses(rawClasses, base.task_classes)
  const rawFallback = isObject(raw.fallback) ? raw.fallback : {}
  const fallback = {
    enabled: bool(rawFallback.enabled, base.fallback.enabled),
    reasoning_stream: bool(rawFallback.reasoning_stream, base.fallback.reasoning_stream),
    reasoning_first_token_timeout_ms: Math.round(num(rawFallback.reasoning_first_token_timeout_ms, base.fallback.reasoning_first_token_timeout_ms, { min: 1000 })),
    default_first_token_timeout_ms: Math.round(num(rawFallback.default_first_token_timeout_ms, base.fallback.default_first_token_timeout_ms, { min: 1000 })),
    timeout_ms: Math.round(num(rawFallback.timeout_ms, base.fallback.timeout_ms, { min: 1000 })),
    backoff_429_ms: Math.round(num(rawFallback.backoff_429_ms, base.fallback.backoff_429_ms, { min: 0 })),
    stream_reconnect_attempts: Math.round(num(rawFallback.stream_reconnect_attempts, base.fallback.stream_reconnect_attempts, { min: 0, max: 20 })),
    demote_after_consecutive_failures: Math.round(num(rawFallback.demote_after_consecutive_failures, base.fallback.demote_after_consecutive_failures, { min: 1, max: 100 })),
  }
  const rawFeedback = isObject(raw.feedback) ? raw.feedback : {}
  const rawBudget = isObject(raw.context_budget) ? raw.context_budget : {}
  const rawArbitration = isObject(raw.arbitration) ? raw.arbitration : {}
  const dispatchTemplate = typeof raw.dispatch_template === 'string' && raw.dispatch_template.trim()
    ? raw.dispatch_template.slice(0, 8000)
    : base.dispatch_template
  const receiptTemplate = typeof raw.receipt_template === 'string' && raw.receipt_template.trim()
    ? raw.receipt_template.slice(0, 8000)
    : base.receipt_template
  return {
    enabled: bool(raw.enabled, base.enabled),
    strict_policy: bool(raw.strict_policy, base.strict_policy),
    native_selection_priority: bool(raw.native_selection_priority, base.native_selection_priority),
    respect_native_allowlist: bool(raw.respect_native_allowlist, base.respect_native_allowlist),
    apply_to_subagents: bool(raw.apply_to_subagents, base.apply_to_subagents),
    respect_fork_inheritance: bool(raw.respect_fork_inheritance, base.respect_fork_inheritance),
    demote_penalty: num(raw.demote_penalty, base.demote_penalty, { min: 0, max: 1 }),
    task_classes: taskClasses,
    manifest_order: Array.isArray(raw.manifest_order) ? stringArray(raw.manifest_order) : [...base.manifest_order],
    scaling: normalizeScaling(raw.scaling, base.scaling),
    ledger: normalizeLedger(raw.ledger),
    capability_matrix: normalizeCapabilityMatrix(raw.capability_matrix),
    dispatch_template: dispatchTemplate,
    receipt_template: receiptTemplate,
    fallback,
    feedback: {
      enabled: bool(rawFeedback.enabled, base.feedback.enabled),
      ema_alpha: num(rawFeedback.ema_alpha, base.feedback.ema_alpha, { min: 0, max: 1 }),
    },
    context_budget: {
      max_subtask_input_tokens: Math.round(num(rawBudget.max_subtask_input_tokens, base.context_budget.max_subtask_input_tokens, { min: 1, max: 1000000 })),
    },
    arbitration: {
      require_evidence: bool(rawArbitration.require_evidence, base.arbitration.require_evidence),
      evidence_first: bool(rawArbitration.evidence_first, base.arbitration.evidence_first),
    },
    cost_guard: bool(raw.cost_guard, base.cost_guard),
  }
}

function normalizeRegexList(value) {
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const out = []
  for (const raw of list) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    try {
      // Validate only; matching compiles its own cached RegExp.
      new RegExp(raw, 'i')
      out.push(raw)
    } catch {
      /* invalid patterns are dropped instead of breaking routing */
    }
  }
  return out
}

export function normalizeRule(input, index = 0) {
  if (!isObject(input)) return null
  const when = isObject(input.when) ? input.when : {}
  const taskTypes = stringArray(when.taskTypes).filter(type => TASK_TYPES.includes(type))
  const keywords = stringArray(when.keywords).map(word => word.toLowerCase())
  const regex = normalizeRegexList(when.regex)
  const targetModelId = str(input.targetModelId).trim()
  if (!targetModelId) return null
  return {
    id: str(input.id, '').trim() || `rule-${Date.now()}-${index}`,
    name: str(input.name, '').trim() || `${taskTypes.join('/') || '关键词'} → ${targetModelId}`,
    enabled: bool(input.enabled, true),
    when: { taskTypes, keywords, regex },
    targetModelId,
  }
}

/**
 * Named, reusable call-order policies for sub-agents. `order` is an exhaustive
 * allow-list/priority chain: the first enabled entry is primary and every
 * later entry is a strict fallback. An empty order is kept so the UI can edit
 * an unfinished policy, but the router falls back to the override's legacy
 * `primary` + `chain` fields in that case.
 */
export function normalizeSubagentPolicy(input, index = 0, modelIds) {
  if (!isObject(input)) return null
  let order = stringArray(input.order)
  if (modelIds instanceof Set) order = order.filter(id => modelIds.has(id))
  return {
    id: str(input.id, '').trim() || `policy-${Date.now()}-${index}`,
    name: str(input.name, '').trim() || `策略 ${index + 1}`,
    enabled: bool(input.enabled, true),
    order,
  }
}

export function normalizeOverride(input, index = 0) {
  if (!isObject(input)) return null
  const match = isObject(input.match) ? input.match : {}
  const primary = str(input.primary).trim()
  const policyId = str(input.policyId, '').trim()
  if (!primary && !policyId) return null
  return {
    id: str(input.id, '').trim() || `override-${Date.now()}-${index}`,
    name: str(input.name, '').trim(),
    enabled: bool(input.enabled, true),
    match: {
      agentId: str(match.agentId, '').trim(),
      preset: str(match.preset, '').trim(),
      titleIncludes: str(match.titleIncludes, '').trim(),
    },
    policyId,
    primary,
    chain: stringArray(input.chain),
  }
}

export function normalizeConfig(input, previous) {
  const raw = isObject(input) ? input : {}
  const base = clone(DEFAULT_CONFIG)
  const merged = {
    ...base,
    ...raw,
    weights: normalizeWeights(isObject(raw.weights) ? raw.weights : base.weights),
    collaboration: {
      relay: { ...base.collaboration.relay, ...(isObject(raw.collaboration?.relay) ? raw.collaboration.relay : {}) },
      parallel: { ...base.collaboration.parallel, ...(isObject(raw.collaboration?.parallel) ? raw.collaboration.parallel : {}) },
      consult: { ...base.collaboration.consult, ...(isObject(raw.collaboration?.consult) ? raw.collaboration.consult : {}) },
      handoff: { ...base.collaboration.handoff, ...(isObject(raw.collaboration?.handoff) ? raw.collaboration.handoff : {}) },
    },
    stall: { ...base.stall, ...(isObject(raw.stall) ? raw.stall : {}) },
    fallback: { ...base.fallback, ...(isObject(raw.fallback) ? raw.fallback : {}) },
    budget: { ...base.budget, ...(isObject(raw.budget) ? raw.budget : {}) },
    stats: { ...base.stats, ...(isObject(raw.stats) ? raw.stats : {}) },
    orchestrator: normalizeOrchestrator(
      raw.orchestrator !== undefined
        ? raw.orchestrator
        : (isObject(previous?.orchestrator) ? previous.orchestrator : base.orchestrator),
    ),
  }

  // --- models ---
  // A partial / damaged config that omits `models` must keep the last valid
  // registry instead of silently resetting a user's custom models to presets.
  const seenIds = new Set()
  const models = []
  const hasRawModels = Array.isArray(raw.models)
  const rawModels = hasRawModels
    ? raw.models
    : (Array.isArray(previous?.models) ? previous.models : base.models)
  for (const item of rawModels) {
    const model = normalizeModel(item)
    if (!model || seenIds.has(model.id)) continue
    seenIds.add(model.id)
    models.push(model)
  }
  if (models.length === 0) {
    if (previous?.models?.length) models.push(...previous.models)
    else if (!hasRawModels) models.push(...base.models)
  }
  merged.models = models
  const modelIds = new Set(models.map(model => model.id))
  // API-discovered catalog entries must never become an implicit chain or
  // weighted-score candidate, even when every task chain is empty.
  const enabledIds = models.filter(model => model.enabled && model.catalogOnly !== true).map(model => model.id)
  const fallbackList = enabledIds.length > 0 ? enabledIds : models.filter(model => model.catalogOnly !== true).map(model => model.id)

  // --- task chains ---
  const chains = {}
  const rawChains = isObject(raw.taskChains) ? raw.taskChains : (isObject(previous?.taskChains) ? previous.taskChains : base.taskChains)
  const defaultList = stringArray(rawChains.default).filter(id => modelIds.has(id))
  const defaultChain = defaultList.length > 0 ? defaultList : fallbackList
  for (const type of TASK_TYPES) {
    const list = type === 'default' ? defaultList : stringArray(rawChains[type]).filter(id => modelIds.has(id))
    const chosen = type === 'default' ? defaultChain : (list.length > 0 ? list : defaultChain)
    chains[type] = [...new Set(chosen)]
  }
  merged.taskChains = chains

  // --- sub-agent call-order policies ---
  const rawPolicies = Array.isArray(raw.subagentPolicies)
    ? raw.subagentPolicies
    : (Array.isArray(previous?.subagentPolicies) ? previous.subagentPolicies : [])
  const policies = []
  const seenPolicyIds = new Set()
  for (const [index, item] of (Array.isArray(rawPolicies) ? rawPolicies : []).entries()) {
    const policy = normalizeSubagentPolicy(item, index, modelIds)
    if (!policy || seenPolicyIds.has(policy.id)) continue
    seenPolicyIds.add(policy.id)
    policies.push(policy)
  }
  merged.subagentPolicies = policies

  // --- rules ---
  const rawRules = Array.isArray(raw.rules) ? raw.rules : base.rules
  merged.rules = rawRules.map((rule, index) => normalizeRule(rule, index)).filter(Boolean)

  // --- per-agent overrides ---
  const rawOverrides = Array.isArray(raw.agentOverrides) ? raw.agentOverrides : []
  merged.agentOverrides = rawOverrides.map((item, index) => normalizeOverride(item, index)).filter(Boolean)

  merged.enabled = bool(raw.enabled, true)

  // --- collaboration / stall / fallback / budget numeric fields ---
  const relay = merged.collaboration.relay
  relay.enabled = bool(relay.enabled, false)
  relay.planModelId = str(relay.planModelId, '')
  relay.executeModelId = str(relay.executeModelId, '')
  relay.reviewModelId = str(relay.reviewModelId, '')
  relay.reviewKeywords = stringArray(relay.reviewKeywords)

  const parallel = merged.collaboration.parallel
  parallel.enabled = bool(parallel.enabled, false)
  parallel.taskTypes = stringArray(parallel.taskTypes).filter(type => TASK_TYPES.includes(type))
  parallel.modelIds = stringArray(parallel.modelIds)
  parallel.judgeModelId = str(parallel.judgeModelId, '')
  parallel.maxTokens = Math.round(num(parallel.maxTokens, 1200, { min: 64, max: 8192 }))

  merged.collaboration.consult.maxTokens = Math.round(num(merged.collaboration.consult.maxTokens, 800, { min: 64, max: 8192 }))
  merged.collaboration.consult.timeoutMs = Math.round(num(merged.collaboration.consult.timeoutMs, 30000, { min: 1000, max: 300000 }))
  merged.collaboration.handoff.maxChars = Math.round(num(merged.collaboration.handoff.maxChars, 1800, { min: 200, max: 8000 }))

  const stall = merged.stall
  stall.enabled = bool(stall.enabled, true)
  stall.windowSeconds = Math.round(num(stall.windowSeconds, 180, { min: 10, max: 86400 }))
  stall.maxStepsWithoutProgress = Math.round(num(stall.maxStepsWithoutProgress, 8, { min: 1, max: 100 }))
  stall.maxToolErrors = Math.round(num(stall.maxToolErrors, 3, { min: 1, max: 50 }))
  stall.cooldownSteps = Math.round(num(stall.cooldownSteps, 6, { min: 0, max: 100 }))
  stall.maxPerTurn = Math.round(num(stall.maxPerTurn, 2, { min: 0, max: 20 }))
  stall.action = ['consult', 'escalate', 'both'].includes(stall.action) ? stall.action : 'both'
  stall.strongModelId = str(stall.strongModelId, '')
  stall.consultantModelId = str(stall.consultantModelId, '')
  stall.maxTurnTokens = Math.round(num(stall.maxTurnTokens, 0, { min: 0 }))

  const fallback = merged.fallback
  fallback.enabled = bool(fallback.enabled, true)
  fallback.codes = stringArray(fallback.codes).map(code => code.toUpperCase())
  fallback.maxAttempts = Math.round(num(fallback.maxAttempts, 3, { min: 0, max: 20 }))
  fallback.baseDelayMs = Math.round(num(fallback.baseDelayMs, 300, { min: 0, max: 60000 }))
  fallback.maxDelayMs = Math.round(num(fallback.maxDelayMs, 4000, { min: 0, max: 120000 }))
  if (fallback.maxDelayMs < fallback.baseDelayMs) fallback.maxDelayMs = fallback.baseDelayMs

  const budget = merged.budget
  budget.perSessionTokens = Math.round(num(budget.perSessionTokens, 0, { min: 0 }))
  budget.perTurnTokens = Math.round(num(budget.perTurnTokens, 0, { min: 0 }))
  budget.action = ['warn', 'downgrade'].includes(budget.action) ? budget.action : 'warn'
  budget.cheapModelId = str(budget.cheapModelId, '')

  merged.stats.enabled = bool(merged.stats.enabled, true)
  return merged
}

/** Apply one of the built-in preset weight/chain profiles. Rules stay. */
export function applyPreset(current, presetName) {
  const preset = PRESETS[presetName]
  if (!preset) throw new Error(`unknown preset "${presetName}"`)
  const next = clone(current)
  next.weights = { ...preset.weights }
  next.taskChains = Object.fromEntries(
    Object.entries(preset.taskChains).map(([type, list]) => [type, [...list]]),
  )
  return normalizeConfig(next, current)
}

function patchError(message) {
  return Object.assign(new Error(message), { statusCode: 400 })
}

/**
 * Deep-merge a partial orchestrator patch. Only known keys are copied; nested
 * objects (task_classes[class].weights, fallback, feedback, …) merge key by
 * key so a small patch never wipes unrelated settings.
 */
function mergeOrchestratorPatch(current, patch) {
  if (!isObject(patch)) throw patchError('orchestrator 必须是对象')
  const next = clone(isObject(current) ? current : DEFAULT_ORCHESTRATOR)
  const booleanKeys = new Set([
    'enabled', 'cost_guard', 'strict_policy', 'native_selection_priority',
    'respect_native_allowlist', 'apply_to_subagents', 'respect_fork_inheritance',
  ])
  for (const [key, value] of Object.entries(patch)) {
    if (booleanKeys.has(key)) {
      if (typeof value !== 'boolean') throw patchError(`orchestrator.${key} 必须是布尔值`)
      next[key] = value
      continue
    }
    if (key === 'demote_penalty') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw patchError('orchestrator.demote_penalty 必须是 0-1 数字')
      }
      next.demote_penalty = value
      continue
    }
    if (key === 'manifest_order') {
      if (!Array.isArray(value)) throw patchError('orchestrator.manifest_order 必须是数组')
      next.manifest_order = value
      continue
    }
    if (key === 'task_classes') {
      if (!isObject(value)) throw patchError('orchestrator.task_classes 必须是对象')
      const classes = { ...next.task_classes }
      for (const [className, classPatch] of Object.entries(value)) {
        if (!TASK_CLASS_NAME_PATTERN.test(className)) {
          throw patchError(`orchestrator.task_classes.${className} 名称不合法（小写字母开头，仅字母/数字/_/-，最多 32 字符）`)
        }
        if (classPatch === null) {
          if (TASK_CLASSES.includes(className)) throw patchError(`内置任务类 ${className} 不能删除`)
          delete classes[className]
          continue
        }
        if (!isObject(classPatch)) throw patchError(`orchestrator.task_classes.${className} 必须是对象`)
        const currentClass = isObject(classes[className]) ? classes[className] : {}
        const mergedClass = { ...currentClass }
        if (classPatch.weights !== undefined) {
          if (!isObject(classPatch.weights)) throw patchError(`orchestrator.task_classes.${className}.weights 必须是对象`)
          mergedClass.weights = { ...(isObject(currentClass.weights) ? currentClass.weights : {}), ...classPatch.weights }
        }
        if (classPatch.prefer !== undefined) {
          if (!Array.isArray(classPatch.prefer)) throw patchError(`orchestrator.task_classes.${className}.prefer 必须是数组`)
          mergedClass.prefer = classPatch.prefer
        }
        if (classPatch.force_stream !== undefined) {
          if (typeof classPatch.force_stream !== 'boolean') throw patchError(`orchestrator.task_classes.${className}.force_stream 必须是布尔值`)
          mergedClass.force_stream = classPatch.force_stream
        }
        classes[className] = mergedClass
      }
      next.task_classes = classes
      continue
    }
    if (key === 'fallback' || key === 'feedback' || key === 'context_budget' || key === 'arbitration' || key === 'scaling') {
      if (!isObject(value)) throw patchError(`orchestrator.${key} 必须是对象`)
      next[key] = { ...(isObject(next[key]) ? next[key] : {}), ...value }
      continue
    }
    if (key === 'ledger') {
      if (!Array.isArray(value)) throw patchError('orchestrator.ledger 必须是数组')
      next.ledger = value
      continue
    }
    if (key === 'capability_matrix') {
      if (value !== null && !isObject(value)) throw patchError('orchestrator.capability_matrix 必须是对象')
      next.capability_matrix = value === null ? {} : value
      continue
    }
    if (key === 'dispatch_template' || key === 'receipt_template') {
      if (typeof value !== 'string') throw patchError(`orchestrator.${key} 必须是字符串`)
      next[key] = value
      continue
    }
    // Unknown orchestrator keys are ignored (forward compatible).
  }
  return next
}

/** Top-level patch merge used by the HTTP API and CLI. */
export function mergeConfigPatch(current, patch) {
  if (!isObject(patch)) throw Object.assign(new Error('patch must be a JSON object'), { statusCode: 400 })
  const allowed = new Set([
    'enabled', 'weights', 'models', 'taskChains', 'rules', 'agentOverrides', 'subagentPolicies',
    'collaboration', 'stall', 'fallback', 'budget', 'stats', 'orchestrator',
  ])
  const arrayKeys = new Set(['models', 'rules', 'agentOverrides', 'subagentPolicies'])
  const objectKeys = new Set(['weights', 'taskChains', 'collaboration', 'stall', 'fallback', 'budget', 'stats'])
  const next = clone(current)
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) continue
    if (arrayKeys.has(key)) {
      if (!Array.isArray(value)) throw Object.assign(new Error(`${key} 必须是数组`), { statusCode: 400 })
      next[key] = value
      continue
    }
    if (key === 'enabled') {
      if (typeof value !== 'boolean') throw Object.assign(new Error('enabled 必须是布尔值'), { statusCode: 400 })
      next.enabled = value
      continue
    }
    if (objectKeys.has(key) && !isObject(value)) {
      throw Object.assign(new Error(`${key} 必须是对象`), { statusCode: 400 })
    }
    if (key === 'orchestrator') {
      next.orchestrator = mergeOrchestratorPatch(next.orchestrator, value)
      continue
    }
    if (key === 'collaboration') {
      const parts = ['relay', 'parallel', 'consult', 'handoff']
      const mergedCollab = { ...next.collaboration }
      for (const part of parts) {
        if (value[part] === undefined) continue
        if (!isObject(value[part])) throw Object.assign(new Error(`collaboration.${part} 必须是对象`), { statusCode: 400 })
        mergedCollab[part] = { ...next.collaboration[part], ...value[part] }
      }
      next.collaboration = mergedCollab
      continue
    }
    if (key === 'weights') {
      // Stored weights are normalized fractions. A partial percentage patch
      // (e.g. {quality: 80}) must be converted before merging, otherwise the
      // mixed-scale merge would shrink the other stored weights by 100x.
      const raw = { ...value }
      const anyOverOne = WEIGHT_KEYS.some(weightKey => typeof raw[weightKey] === 'number' && raw[weightKey] > 1)
      if (anyOverOne) {
        for (const weightKey of WEIGHT_KEYS) {
          if (typeof raw[weightKey] === 'number') raw[weightKey] /= 100
        }
      }
      next.weights = { ...next.weights, ...raw }
      continue
    }
    if (objectKeys.has(key)) {
      next[key] = { ...next[key], ...value }
    }
  }
  return normalizeConfig(next, current)
}

export function upsertModel(current, modelInput) {
  const model = normalizeModel(modelInput)
  if (!model) throw new Error('model 需要非空的 id')
  const next = clone(current)
  const index = next.models.findIndex(item => item.id === model.id)
  if (index >= 0) next.models[index] = model
  else next.models.push(model)
  // A new model joins the default chain tail so it is reachable immediately.
  if (index < 0) {
    for (const type of TASK_TYPES) {
      if (!next.taskChains[type]) next.taskChains[type] = []
      if (!next.taskChains[type].includes(model.id)) next.taskChains[type] = [...next.taskChains[type], model.id]
    }
  }
  return normalizeConfig(next, current)
}

export function removeModel(current, id) {
  const next = clone(current)
  next.models = next.models.filter(model => model.id !== id)
  if (next.models.length === 0) {
    throw Object.assign(new Error('至少保留一个模型，不能删除最后一个模型'), { statusCode: 400 })
  }
  for (const type of TASK_TYPES) {
    next.taskChains[type] = (next.taskChains[type] || []).filter(modelId => modelId !== id)
  }
  next.rules = (next.rules || []).filter(rule => rule.targetModelId !== id)
  next.subagentPolicies = (next.subagentPolicies || []).map(policy => ({
    ...policy,
    order: (policy.order || []).filter(modelId => modelId !== id),
  }))
  next.agentOverrides = (next.agentOverrides || []).map(override => ({
    ...override,
    primary: override.primary === id ? '' : override.primary,
    chain: (override.chain || []).filter(modelId => modelId !== id),
  })).filter(override => override.primary || override.policyId)
  // Collaboration, stall and budget settings hold model ids too; clear every
  // dangling reference so deleted models cannot be picked at runtime.
  const collab = next.collaboration
  if (isObject(collab)) {
    if (isObject(collab.relay)) {
      for (const key of ['planModelId', 'executeModelId', 'reviewModelId']) {
        if (collab.relay[key] === id) collab.relay[key] = ''
      }
    }
    if (isObject(collab.parallel)) {
      collab.parallel.modelIds = (collab.parallel.modelIds || []).filter(modelId => modelId !== id)
      if (collab.parallel.judgeModelId === id) collab.parallel.judgeModelId = ''
    }
  }
  if (isObject(next.stall)) {
    if (next.stall.strongModelId === id) next.stall.strongModelId = ''
    if (next.stall.consultantModelId === id) next.stall.consultantModelId = ''
  }
  if (isObject(next.budget) && next.budget.cheapModelId === id) next.budget.cheapModelId = ''
  // Orchestrator preference lists hold model ids too.
  if (isObject(next.orchestrator)) {
    if (Array.isArray(next.orchestrator.manifest_order)) {
      next.orchestrator.manifest_order = next.orchestrator.manifest_order.filter(modelId => modelId !== id)
    }
    if (isObject(next.orchestrator.task_classes)) {
      for (const taskClass of Object.keys(next.orchestrator.task_classes)) {
        const entry = next.orchestrator.task_classes[taskClass]
        if (isObject(entry) && Array.isArray(entry.prefer)) {
          entry.prefer = entry.prefer.filter(modelId => modelId !== id)
        }
      }
    }
  }
  return normalizeConfig(next, current)
}

export function findModel(config, modelId) {
  return config.models.find(model => model.id === modelId)
}

/**
 * Durable JSON config store with hot reload for manual edits.
 * `watchFile` is used instead of `fs.watch` because it behaves consistently on
 * Windows network/ACL filesystems and fires for atomic renames.
 */
export function createConfigStore({ dataDir, logger } = {}) {
  const dir = dataDir || resolveDataDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, CONFIG_FILE)
  const listeners = new Set()
  let current
  let lastMtimeMs = 0
  let lastSize = -1

  function emit(reason) {
    for (const listener of listeners) {
      try { listener(current, reason) } catch { /* listener failures never break routing */ }
    }
  }

  function write(config) {
    const text = `${JSON.stringify(config, null, 2)}\n`
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
    const stat = fs.statSync(file)
    lastMtimeMs = stat.mtimeMs
    lastSize = stat.size
  }

  function readState() {
    if (!fs.existsSync(file)) return { status: 'missing' }
    let stat
    try { stat = fs.statSync(file) } catch { return { status: 'missing' } }
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      return { status: 'ok', data, mtimeMs: stat.mtimeMs, size: stat.size }
    } catch (error) {
      return { status: 'invalid', error: error.message, mtimeMs: stat.mtimeMs, size: stat.size }
    }
  }

  const initial = readState()
  if (initial.status === 'ok') {
    lastMtimeMs = initial.mtimeMs
    lastSize = initial.size
    current = normalizeConfig(initial.data)
  } else if (initial.status === 'missing') {
    current = normalizeConfig(clone(DEFAULT_CONFIG))
    write(current)
  } else {
    // Never overwrite a config that only failed to parse: keep the broken file
    // intact (plus a timestamped backup) and run on defaults until it is fixed.
    logger?.warn?.(`[dsh-multi-router] config.json 无法解析（${initial.error}），本次使用默认配置且不会覆盖原文件`)
    try { fs.copyFileSync(file, `${file}.broken-${Date.now()}`) } catch { /* ignore */ }
    lastMtimeMs = initial.mtimeMs
    lastSize = initial.size
    current = normalizeConfig(clone(DEFAULT_CONFIG))
  }

  let watching = false
  let retryTimer = null
  let retryCount = 0
  function onFileChange() {
    try {
      const stat = fs.statSync(file)
      if (stat.mtimeMs === lastMtimeMs && stat.size === lastSize) return
      let parsed
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch (error) {
        // Editors often write in two steps (truncate, then content). Retry a
        // few times without consuming the stat signature.
        if (retryCount < 10) {
          logger?.warn?.(`[dsh-multi-router] config.json 解析失败，稍后重试：${error.message}`)
          if (!retryTimer) {
            retryCount += 1
            retryTimer = setTimeout(() => { retryTimer = null; onFileChange() }, 400)
            retryTimer.unref?.()
          }
        } else {
          logger?.error?.(`[dsh-multi-router] config.json 多次解析失败，继续使用旧配置；请手动修复后重新保存：${error.message}`)
          try { fs.copyFileSync(file, `${file}.broken-${Date.now()}`) } catch { /* ignore */ }
        }
        return
      }
      retryCount = 0
      lastMtimeMs = stat.mtimeMs
      lastSize = stat.size
      current = normalizeConfig(parsed, current)
      emit('external')
    } catch { /* file temporarily missing during atomic replace */ }
  }

  try {
    fs.watchFile(file, { interval: 1000 }, onFileChange)
    watching = true
  } catch { watching = false }
  function save(nextConfig, reason = 'save') {
    const normalized = normalizeConfig(nextConfig, current)
    current = normalized
    write(normalized)
    emit(reason)
    return current
  }

  function update(patch) {
    return save(mergeConfigPatch(current, patch), 'patch')
  }

  return {
    dir,
    file,
    get: () => current,
    save,
    update,
    applyPreset(name) {
      return save(applyPreset(current, name), 'preset')
    },
    upsertModel(model) {
      return save(upsertModel(current, model), 'model')
    },
    removeModel(id) {
      return save(removeModel(current, id), 'model')
    },
    reload() {
      const state = readState()
      if (state.status !== 'ok') return current
      lastMtimeMs = state.mtimeMs
      lastSize = state.size
      current = normalizeConfig(state.data, current)
      emit('reload')
      return current
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
      if (watching) {
        try { fs.unwatchFile(file, onFileChange) } catch { /* ignore */ }
      }
      listeners.clear()
    },
  }
}

/** Read CLI temp override; expires automatically. */
export function readTempOverride(dataDir, now = Date.now()) {
  try {
    const file = path.join(dataDir, 'override.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isObject(raw)) return null
    if (typeof raw.expiresAt === 'number' && raw.expiresAt > 0 && raw.expiresAt < now) return null
    return raw
  } catch {
    return null
  }
}
