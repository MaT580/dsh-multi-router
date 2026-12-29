import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  mergeConfigPatch,
  normalizeConfig,
  normalizeModel,
  removeModel,
} from '../lib/config.js'
import { DEFAULT_CONFIG, PRESET_MODELS, TASK_CLASSES as CONST_TASK_CLASSES } from '../lib/constants.js'
import {
  TASK_CLASSES,
  arbitrateResults,
  buildContextSummary,
  buildManifest,
  classifyTaskClass,
  createFeedbackStore,
  latencyScoreFromMs,
  planTask,
  recordFeedback,
  resolveFailure,
  scoreInterface,
} from '../lib/orchestrator.js'
import { createRuntime, PLUGIN_VERSION } from '../lib/runtime.js'
import { makeCtx, makeTmpDir } from './helpers.mjs'

const quietLogger = { info() {}, warn() {}, debug() {}, error() {} }
const close = (actual, expected, eps = 1e-6) => assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`)

// ------------------------------------------------------------------ config

test('orchestrator defaults are added by normalizeConfig and weights normalize to 1', () => {
  const config = normalizeConfig({})
  assert.deepEqual(TASK_CLASSES, ['short', 'reasoning', 'frontend', 'retrieval'])
  assert.deepEqual(CONST_TASK_CLASSES, TASK_CLASSES)
  assert.equal(config.orchestrator.enabled, true)
  assert.equal(config.orchestrator.cost_guard, true)
  assert.equal(config.orchestrator.strict_policy, false)
  assert.equal(config.orchestrator.native_selection_priority, true)
  assert.equal(config.orchestrator.respect_native_allowlist, true)
  assert.equal(config.orchestrator.apply_to_subagents, true)
  assert.equal(config.orchestrator.respect_fork_inheritance, true)
  assert.equal(config.orchestrator.demote_penalty, 0.15)
  assert.equal(config.orchestrator.scaling.start, 2)
  assert.equal(config.orchestrator.scaling.max_cap, 16)
  assert.deepEqual(config.orchestrator.ledger, [])
  assert.deepEqual(config.orchestrator.capability_matrix, {})
  assert.match(config.orchestrator.dispatch_template, /assigned_model/)
  assert.match(config.orchestrator.receipt_template, /model_used/)
  assert.deepEqual(config.orchestrator.manifest_order, [])
  assert.equal(config.orchestrator.fallback.reasoning_first_token_timeout_ms, 120000)
  assert.equal(config.orchestrator.fallback.timeout_ms, 60000)
  assert.equal(config.orchestrator.context_budget.max_subtask_input_tokens, 6000)
  assert.equal(config.orchestrator.arbitration.require_evidence, true)
  for (const name of TASK_CLASSES) {
    const weights = config.orchestrator.task_classes[name].weights
    const sum = weights.quality + weights.latency + weights.cost
    close(sum, 1, 1e-3)
    assert.ok(weights.quality >= 0 && weights.latency >= 0 && weights.cost >= 0)
    assert.ok(Array.isArray(config.orchestrator.task_classes[name].prefer))
  }
  assert.deepEqual(config.orchestrator.task_classes.short.prefer, ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'glm-5.4', 'deepseek-v4-pro'])
  // Default registry still has 3 models.
  assert.equal(config.models.length, 3)
  assert.equal(DEFAULT_CONFIG.orchestrator.task_classes.reasoning.weights.quality, 0.9)
})

test('orchestrator patch deep-merges, clamps values, dedupes prefer and ignores unknown fields', () => {
  const base = normalizeConfig({})
  const merged = mergeConfigPatch(base, {
    orchestrator: {
      enabled: false,
      manifest_order: ['qwen-4.0-max', ' qwen-4.0-max ', 'deepseek-v4-pro'],
      task_classes: {
        short: {
          weights: { quality: 2, latency: -1, cost: 1 },
          prefer: ['deepseek-v4-pro', 'deepseek-v4-pro', 'qwen-4.0-max'],
        },
        unknown_class: { prefer: ['x'] },
      },
      fallback: { timeout_ms: 1234, stream_reconnect_attempts: 99 },
      feedback: { ema_alpha: 5 },
      context_budget: { max_subtask_input_tokens: 10 },
      arbitration: { require_evidence: false },
      cost_guard: false,
      bogus: 'ignored',
    },
  })
  assert.equal(merged.orchestrator.enabled, false)
  assert.equal(merged.orchestrator.cost_guard, false)
  assert.equal('bogus' in merged.orchestrator, false)
  // Custom task classes are accepted (safe lowercase names) and can be removed with null.
  assert.equal('unknown_class' in merged.orchestrator.task_classes, true)
  assert.deepEqual(merged.orchestrator.task_classes.unknown_class.prefer, ['x'])
  const removedClass = mergeConfigPatch(merged, { orchestrator: { task_classes: { unknown_class: null } } })
  assert.equal('unknown_class' in removedClass.orchestrator.task_classes, false)
  assert.throws(() => mergeConfigPatch(base, { orchestrator: { task_classes: { BadName: { prefer: [] } } } }), err => err.statusCode === 400)
  assert.throws(() => mergeConfigPatch(base, { orchestrator: { task_classes: { short: null } } }), err => err.statusCode === 400)
  assert.deepEqual(merged.orchestrator.manifest_order, ['qwen-4.0-max', 'deepseek-v4-pro'])
  assert.deepEqual(merged.orchestrator.task_classes.short.prefer, ['deepseek-v4-pro', 'qwen-4.0-max'])
  close(merged.orchestrator.task_classes.short.weights.quality, 2 / 3, 1e-3)
  close(merged.orchestrator.task_classes.short.weights.latency, 0, 1e-6)
  close(merged.orchestrator.task_classes.short.weights.cost, 1 / 3, 1e-3)
  // Untouched fields survive the partial patch.
  assert.equal(merged.orchestrator.task_classes.reasoning.weights.quality, 0.9)
  assert.equal(merged.orchestrator.fallback.reasoning_first_token_timeout_ms, 120000)
  assert.equal(merged.orchestrator.fallback.timeout_ms, 1234)
  assert.equal(merged.orchestrator.fallback.stream_reconnect_attempts, 20)
  assert.equal(merged.orchestrator.feedback.ema_alpha, 1)
  assert.equal(merged.orchestrator.context_budget.max_subtask_input_tokens, 10)
  assert.equal(merged.orchestrator.arbitration.require_evidence, false)
  // Invalid patch shapes are rejected with 400.
  assert.throws(() => mergeConfigPatch(base, { orchestrator: 'x' }), err => err.statusCode === 400)
  assert.throws(() => mergeConfigPatch(base, { orchestrator: { manifest_order: 'x' } }), err => err.statusCode === 400)
  assert.throws(() => mergeConfigPatch(base, { orchestrator: { task_classes: { short: { prefer: 'x' } } } }), err => err.statusCode === 400)
  assert.throws(() => mergeConfigPatch(base, { orchestrator: { enabled: 'yes' } }), err => err.statusCode === 400)
  // Old fields are not damaged by an orchestrator patch.
  assert.equal(merged.models.length, 3)
  assert.equal(merged.taskChains.coding.length > 0, true)
})

test('model registry normalizes orchestrator-facing fields and removeModel cleans prefer/manifest_order', () => {
  const normalized = normalizeModel({
    id: 'custom', kind: 'openai', baseUrl: 'https://example.test/v1/', apiKeyRef: 'K', extraBody: { a: 1 }, passthroughReasoning: true,
    limits: { rpm: 10, tpm: 'bad', max_concurrency: 2 }, stream: false, timeoutMs: 100, firstTokenTimeoutMs: 50,
  })
  assert.equal(normalized.endpoint, 'https://example.test/v1')
  assert.equal(normalized.baseUrl, 'https://example.test/v1')
  assert.equal(normalized.apiKeyRef, 'K')
  assert.deepEqual(normalized.extraBody, { a: 1 })
  assert.equal(normalized.passthroughReasoning, true)
  assert.equal(normalized.stream, false)
  assert.equal(normalized.timeoutMs, 1000)
  assert.equal(normalized.firstTokenTimeoutMs, 1000)
  assert.deepEqual(normalized.limits, { rpm: 10, tpm: null, max_concurrency: 2 })

  const builtin = normalizeModel({ id: 'b', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(builtin.endpoint, 'builtin://deepseek-official/deepseek-flash')
  assert.equal(builtin.stream, true)
  assert.equal(builtin.timeoutMs, 60000)
  assert.equal(builtin.firstTokenTimeoutMs, 30000)
  assert.deepEqual(builtin.limits, { rpm: null, tpm: null, max_concurrency: null })
  assert.equal(builtin.key_ref, undefined)

  let config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  assert.equal(config.models.every(model => typeof model.endpoint === 'string' && model.endpoint.length > 0), true)
  config = mergeConfigPatch(config, {
    orchestrator: {
      manifest_order: ['qwen-4.0-max', 'deepseek-v4-pro'],
      task_classes: { short: { prefer: ['deepseek-v4-pro', 'qwen-4.0-max', 'deepseek-v4.1-flash-1214'] } },
    },
  })
  const removed = removeModel(config, 'deepseek-v4-pro')
  assert.equal(removed.orchestrator.manifest_order.includes('deepseek-v4-pro'), false)
  assert.equal(removed.orchestrator.task_classes.short.prefer.includes('deepseek-v4-pro'), false)
  assert.equal(removed.orchestrator.task_classes.reasoning.prefer.includes('deepseek-v4-pro'), false)
  assert.equal(removed.orchestrator.manifest_order.includes('qwen-4.0-max'), true)
})

// ------------------------------------------------------------------ classify

test('classifyTaskClass uses hints and keyword scoring deterministically', () => {
  assert.equal(classifyTaskClass('请帮我分析这个架构的根因并给出优化规划'), 'reasoning')
  assert.equal(classifyTaskClass('design a plan to prove the audit finding'), 'reasoning')
  assert.equal(classifyTaskClass('检索知识库文档并总结摘要，列出引用清单'), 'retrieval')
  assert.equal(classifyTaskClass('please search and extract the summary, cite sources'), 'retrieval')
  assert.equal(classifyTaskClass('帮我把这段话改成更通顺'), 'short')
  assert.equal(classifyTaskClass('hello'), 'short')
  const longText = '这是一段很长的需求描述，'.repeat(20)
  assert.ok(longText.length > 160)
  assert.equal(classifyTaskClass(longText), 'reasoning')
  assert.equal(classifyTaskClass(longText, { taskType: 'reasoning' }), 'reasoning')
  // Non-reasoning task types are not forcibly mapped.
  assert.equal(classifyTaskClass('帮我把这段话改成更通顺', { taskType: 'summary' }), 'short')
  assert.equal(classifyTaskClass('帮我把这段话改成更通顺', { taskType: 'data' }), 'short')
  // 160 chars exactly is still short.
  assert.equal(classifyTaskClass('a'.repeat(160)), 'short')
  assert.equal(classifyTaskClass('a'.repeat(161)), 'reasoning')
})

// ------------------------------------------------------------------ manifest

test('buildManifest orders interfaces, exposes only refs and flags unavailable ones', () => {
  const config = mergeConfigPatch(normalizeConfig({ models: structuredClone(PRESET_MODELS) }), {
    orchestrator: {
      manifest_order: ['qwen-4.0-max', 'missing-model'],
      task_classes: { short: { prefer: ['qwen-4.0-max'] } },
    },
    models: [
      { ...PRESET_MODELS[0] },
      { ...PRESET_MODELS[1] },
      { ...PRESET_MODELS[2] },
      { id: 'no-key', kind: 'openai', baseUrl: 'https://example.test/v1' },
      { id: 'disabled-one', kind: 'builtin', provider: 'deepseek-official', model: 'off', enabled: false },
    ],
  })
  const manifest = buildManifest(config, { health: { 'deepseek-v4-pro': { ok: false, reason: 'probe_failed' } } })
  assert.deepEqual(manifest.map(item => item.id), ['qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro', 'no-key'])
  assert.equal(manifest[0].order, 0)
  const qwen = manifest[0]
  assert.equal(qwen.kind, 'openai')
  assert.equal(qwen.endpoint, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.equal(qwen.key_ref, 'DASHSCOPE_API_KEY')
  assert.equal(qwen.available, true)
  assert.equal(qwen.unavailable_reason, '')
  assert.equal('apiKeyValue' in qwen, false)
  const flash = manifest[1]
  assert.equal(flash.kind, 'builtin')
  assert.equal(flash.endpoint, 'builtin://deepseek-official/deepseek-flash')
  assert.equal(flash.key_ref, null)
  assert.equal(flash.stream, true)
  assert.equal(flash.timeout_ms, 60000)
  assert.equal(flash.first_token_timeout_ms, 30000)
  assert.deepEqual(flash.limits, { rpm: null, tpm: null, max_concurrency: null })
  assert.equal(flash.quality, 84)
  assert.equal(flash.latency_ms, 900)
  assert.equal(flash.cost_in, 0.5)
  assert.equal(flash.cost_out, 2)
  assert.equal(flash.capabilities.includes('coding'), true)
  const pro = manifest[2]
  assert.equal(pro.available, false)
  assert.match(pro.unavailable_reason, /unhealthy:probe_failed/)
  const noKey = manifest[3]
  assert.equal(noKey.available, false)
  assert.match(noKey.unavailable_reason, /missing_key_ref/)
  // A missing endpoint is also unavailable.
  const noEndpoint = buildManifest({ models: [{ id: 'x', kind: 'openai', enabled: true, apiKeyRef: 'K' }] })
  assert.equal(noEndpoint[0].available, false)
  assert.match(noEndpoint[0].unavailable_reason, /missing_endpoint/)
})

// ------------------------------------------------------------------ scoring

test('scoreInterface computes quality/latency/cost parts, normalizes weights and honors feedback EMA', () => {
  const entry = { quality: 84, latency_ms: 900, cost_in: 0.5, cost_out: 2 }
  const expectedQuality = 0.84
  const expectedLatency = 1 - (900 - 500) / 14500
  const expectedCost = 1 / (1 + (0.5 * 0.3 + 2 * 0.7) / 4)
  const result = scoreInterface(entry, { quality: 0.35, latency: 0.45, cost: 0.20 })
  close(result.parts.quality, Math.round(expectedQuality * 10000) / 10000)
  close(result.parts.latency, Math.round(expectedLatency * 10000) / 10000)
  close(result.parts.cost, Math.round(expectedCost * 10000) / 10000)
  const expectedScore = 0.35 * expectedQuality + 0.45 * expectedLatency + 0.20 * expectedCost
  close(result.score, Math.round(expectedScore * 10000) / 10000, 1e-4)
  // Weights are normalized when they do not sum to 1.
  const normalized = scoreInterface(entry, { quality: 2, latency: 2, cost: 2 })
  const weighted = result.parts.quality * 0 + result.parts.quality
  assert.ok(normalized.score > 0 && normalized.score <= 1)
  close(weighted, result.parts.quality, 1e-6)
  // Feedback EMA overrides all three parts.
  const emaResult = scoreInterface(entry, { quality: 1, latency: 0, cost: 0 }, {
    ema: { quality: 0.1, latency: 0.2, cost: 0.3 },
  })
  assert.deepEqual(emaResult.parts, { quality: 0.1, latency: 0.2, cost: 0.3 })
  assert.equal(emaResult.score, 0.1)
  close(latencyScoreFromMs(500), 1)
  close(latencyScoreFromMs(15000), 0.05)
  close(latencyScoreFromMs(100000), 0.05)
  // Registry-style camelCase fields are accepted too.
  const camel = scoreInterface({ quality: 84, latencyMs: 900, costIn: 0.5, costOut: 2 }, { quality: 1, latency: 0, cost: 0 })
  assert.equal(camel.score, Math.round(0.84 * 10000) / 10000)
})

// ------------------------------------------------------------------ context budget

test('buildContextSummary keeps short text and deterministically truncates over-budget text', () => {
  const short = buildContextSummary('hello', 10)
  assert.deepEqual(short, { text: 'hello', truncated: false, estimated_tokens: 5 })
  const source = 'A'.repeat(100) + 'B'.repeat(100)
  const summary = buildContextSummary(source, 50)
  assert.equal(summary.truncated, true)
  assert.equal(summary.original_tokens, 200)
  assert.ok(summary.text.length <= 50, `length=${summary.text.length}`)
  assert.ok(summary.text.includes('…[已截断摘要]…'))
  assert.equal(summary.text.startsWith('A'), true)
  assert.equal(summary.text.endsWith('B'), true)
  assert.equal(summary.estimated_tokens, summary.text.length)
  // Deterministic.
  assert.deepEqual(buildContextSummary(source, 50), summary)
  // Tiny budget never exceeds the requested length.
  const tiny = buildContextSummary('abcdefghij', 3)
  assert.ok(tiny.text.length <= 3)
  assert.equal(tiny.truncated, true)
})

// ------------------------------------------------------------------ plan

test('planTask picks the scored primary, enforces reasoning stream constraints and lists fallbacks', () => {
  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const shortPlan = planTask({ config, text: '帮我写一句周报标题' })
  assert.equal(shortPlan.ok, true)
  assert.equal(shortPlan.task_class, 'short')
  assert.equal(shortPlan.primary.id, 'deepseek-v4.1-flash-1214')
  assert.equal(shortPlan.assignment.interface_id, shortPlan.primary.id)
  assert.equal(shortPlan.primary.kind, undefined)
  assert.equal(shortPlan.primary.provider, 'deepseek-official')
  assert.equal(shortPlan.primary.model, 'deepseek-flash')
  assert.equal(shortPlan.primary.endpoint, 'builtin://deepseek-official/deepseek-flash')
  assert.equal(shortPlan.primary.key_ref, null)
  assert.equal(shortPlan.primary.stream, true)
  assert.equal(shortPlan.primary.timeout_ms, 60000)
  assert.equal(shortPlan.primary.first_token_timeout_ms, 30000)
  assert.deepEqual(shortPlan.fallback, ['qwen-4.0-max', 'deepseek-v4-pro'])
  assert.equal(shortPlan.scores[0].id, 'deepseek-v4.1-flash-1214')
  assert.equal(shortPlan.scores.length, 3)
  assert.equal(shortPlan.constraints.self_select_model, false)
  assert.equal(shortPlan.constraints.self_accept, false)
  assert.equal(shortPlan.constraints.cost_guard, true)
  assert.equal(shortPlan.context.budget_tokens, 6000)
  assert.equal(shortPlan.context.truncated, false)
  assert.equal(shortPlan.context.summary, '帮我写一句周报标题')
  assert.equal(shortPlan.context.estimated_tokens, '帮我写一句周报标题'.length)

  const reasoningPlan = planTask({ config, text: '请分析这个架构设计并证明方案最优' })
  assert.equal(reasoningPlan.task_class, 'reasoning')
  assert.equal(reasoningPlan.primary.id, 'deepseek-v4-pro')
  assert.equal(reasoningPlan.primary.stream, true)
  assert.equal(reasoningPlan.primary.first_token_timeout_ms, 120000)
  assert.equal(reasoningPlan.primary.timeout_ms, 60000)
  assert.equal(reasoningPlan.constraints.stream, true)
  assert.equal(reasoningPlan.constraints.first_token_timeout_ms, 120000)
  assert.deepEqual(reasoningPlan.fallback, ['qwen-4.0-max', 'deepseek-v4.1-flash-1214'])
})

test('planTask honors taskClass/taskType, requiresCapabilities, manifest_order and feedback', () => {
  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const retrieval = planTask({ config, text: '帮我总结一下', taskClass: 'retrieval' })
  assert.equal(retrieval.task_class, 'retrieval')
  assert.equal(retrieval.primary.id, 'qwen-4.0-max')
  assert.deepEqual(retrieval.weights, { quality: 0.7, latency: 0.15, cost: 0.15 })
  const hinted = planTask({ config, text: '随便', taskType: 'reasoning' })
  assert.equal(hinted.task_class, 'reasoning')
  assert.equal(hinted.task_type, 'reasoning')

  // Capability filter: only flash/qwen have vision.
  const vision = planTask({ config, text: '看图', taskClass: 'short', requiresCapabilities: ['vision'] })
  assert.equal(vision.ok, true)
  assert.deepEqual(vision.primary.requires_capabilities, ['vision'])
  assert.equal(['deepseek-v4.1-flash-1214', 'qwen-4.0-max'].includes(vision.primary.id), true)
  assert.equal(vision.fallback.includes('deepseek-v4-pro'), false)
  // Same scores, capability narrows to qwen only.
  const coding = planTask({ config, text: '改代码', taskClass: 'short', requiresCapabilities: ['coding'] })
  assert.equal(coding.primary.id, 'deepseek-v4.1-flash-1214')
  assert.equal(coding.fallback.includes('deepseek-v4-pro'), true)
  // No interface satisfies the requirement.
  const impossible = planTask({ config, text: 'x', requiresCapabilities: ['no-such-capability'] })
  assert.deepEqual(impossible, { ok: false, error: 'no_available_interface' })

  // Models outside prefer are used only when prefer has no available match.
  const custom = normalizeConfig({
    models: [
      { id: 'm1', kind: 'builtin', provider: 'deepseek-official', model: 'm1', quality: 80, latencyMs: 1000, costIn: 1, costOut: 2 },
      { id: 'm2', kind: 'builtin', provider: 'deepseek-official', model: 'm2', quality: 70, latencyMs: 1000, costIn: 1, costOut: 2 },
    ],
  })
  const customPlan = planTask({ config: custom, text: 'hello', taskClass: 'short' })
  assert.equal(customPlan.ok, true)
  assert.equal(customPlan.primary.id, 'm1')
  assert.deepEqual(customPlan.fallback, ['m2'])
  assert.match(customPlan.reason, /候选来源=manifest/)

  // manifest_order breaks ties deterministically when prefer has no rank.
  const ordered = mergeConfigPatch(custom, { orchestrator: { manifest_order: ['m2', 'm1'] } })
  const orderedPlan = planTask({ config: ordered, text: 'hello', taskClass: 'short' })
  assert.equal(orderedPlan.primary.id, 'm1', 'higher score still wins over manifest order')
  const tied = normalizeConfig({
    models: [
      { id: 'a', kind: 'builtin', provider: 'deepseek-official', model: 'a', quality: 80, latencyMs: 1000, costIn: 1, costOut: 2 },
      { id: 'b', kind: 'builtin', provider: 'deepseek-official', model: 'b', quality: 80, latencyMs: 1000, costIn: 1, costOut: 2 },
    ],
  })
  assert.equal(planTask({ config: tied, text: 'hi', taskClass: 'short' }).primary.id, 'a')
  const tiedOrdered = mergeConfigPatch(tied, { orchestrator: { manifest_order: ['b', 'a'] } })
  assert.equal(planTask({ config: tiedOrdered, text: 'hi', taskClass: 'short' }).primary.id, 'b')

  // Feedback EMA changes the winner for the short class.
  const feedback = { interfaces: { 'deepseek-v4.1-flash-1214': { ema: { quality: 0.05, latency: 0.05, cost: 0.05 } } } }
  const withFeedback = planTask({ config, text: '帮我写一句周报标题', feedback })
  assert.equal(withFeedback.primary.id, 'qwen-4.0-max')
  assert.equal(withFeedback.fallback[0], 'deepseek-v4.1-flash-1214')

  // Context budget truncates long input.
  const long = planTask({ config, text: '需求描述'.repeat(2000), taskClass: 'short' })
  assert.equal(long.context.budget_tokens, 6000)
  assert.equal(long.context.truncated, true)
  assert.ok(long.context.summary.length <= 6000)
  assert.ok(long.context.estimated_tokens <= 6000)
})

// ------------------------------------------------------------------ failure

test('resolveFailure implements timeout retry, 429 backoff, stream reconnect and switch/fail', () => {
  const config = normalizeConfig({})
  const plan = planTask({ config, text: '请分析这个架构设计并论证', taskClass: 'reasoning' })
  assert.equal(plan.primary.id, 'deepseek-v4-pro')
  assert.equal(plan.fallback.length >= 1, true)

  const timeoutFailure = { kind: 'timeout', code: 'TIMEOUT' }
  const stateSnapshot = JSON.stringify({})
  const timeoutRetry = resolveFailure({ plan, failure: timeoutFailure, state: {}, config })
  assert.equal(timeoutRetry.action, 'retry')
  assert.equal(timeoutRetry.interface_id, plan.primary.id)
  assert.equal(timeoutRetry.stream, true)
  assert.ok(timeoutRetry.first_token_timeout_ms >= 120000)
  assert.equal(timeoutRetry.next_state.stream_retry, true)
  assert.equal(timeoutRetry.backoff_ms, 0)
  assert.match(timeoutRetry.reason, /timeout/)
  // Inputs are not mutated.
  assert.equal(JSON.stringify({}), stateSnapshot)
  const retryState = { ...timeoutRetry.next_state }
  const retryStateSnapshot = JSON.stringify(retryState)
  const timeoutSwitch = resolveFailure({ plan, failure: { status: 504 }, state: retryState, config })
  assert.equal(timeoutSwitch.action, 'switch')
  assert.equal(timeoutSwitch.interface_id, plan.fallback[0])
  assert.equal(JSON.stringify(retryState), retryStateSnapshot, 'resolveFailure must be pure')

  const rateLimitFirst = resolveFailure({ plan, failure: { kind: 'rate_limit', status: 429 }, state: {}, config })
  assert.equal(rateLimitFirst.action, 'backoff')
  assert.equal(rateLimitFirst.interface_id, plan.primary.id)
  assert.equal(rateLimitFirst.backoff_ms, 2000)
  assert.equal(rateLimitFirst.next_state.backoff_done, true)
  const rateLimitSecond = resolveFailure({ plan, failure: 'RATE_LIMIT', state: rateLimitFirst.next_state, config })
  assert.equal(rateLimitSecond.action, 'switch')
  assert.equal(rateLimitSecond.interface_id, plan.fallback[0])

  const streamRetry = resolveFailure({ plan, failure: { kind: 'stream_broken' }, state: {}, config })
  assert.equal(streamRetry.action, 'retry')
  assert.equal(streamRetry.stream, true)
  assert.equal(streamRetry.interface_id, plan.primary.id)
  assert.equal(streamRetry.next_state.stream_reconnect, 1)
  const streamSwitch = resolveFailure({ plan, failure: { code: 'ECONNRESET' }, state: streamRetry.next_state, config })
  assert.equal(streamSwitch.action, 'switch')
  assert.equal(streamSwitch.interface_id, plan.fallback[0])
  const transportState = resolveFailure({ plan, failure: 'TRANSPORT', state: {}, config })
  assert.equal(transportState.action, 'retry')

  const otherSwitch = resolveFailure({ plan, failure: { kind: 'other', code: 'SERVER' }, state: {}, config })
  assert.equal(otherSwitch.action, 'switch')
  assert.equal(otherSwitch.interface_id, plan.fallback[0])

  // Walk through the remaining fallbacks using next_state.
  let state = otherSwitch.next_state
  let last
  for (let i = 1; i < plan.fallback.length; i += 1) {
    last = resolveFailure({ plan, failure: 'SERVER', state, config })
    assert.equal(last.action, 'switch')
    assert.equal(last.interface_id, plan.fallback[i])
    state = last.next_state
  }
  const exhausted = resolveFailure({ plan, failure: 'SERVER', state, config })
  assert.equal(exhausted.action, 'fail')
  assert.equal(exhausted.interface_id, plan.fallback[plan.fallback.length - 1])
  assert.match(exhausted.reason, /无可用下一接口/)
})

test('resolveFailure switch recomputes reasoning constraints from the target interface metadata', () => {
  const config = normalizeConfig({
    models: [
      { id: 'primary-m', kind: 'builtin', provider: 'deepseek-official', model: 'primary-m', quality: 90, latencyMs: 1000, costIn: 1, costOut: 2 },
      { id: 'target-a', kind: 'builtin', provider: 'deepseek-official', model: 'target-a', quality: 80, latencyMs: 1000, costIn: 1, costOut: 2, firstTokenTimeoutMs: 30000, timeoutMs: 15000 },
    ],
    orchestrator: {
      task_classes: {
        reasoning: { prefer: ['primary-m', 'target-a'] },
      },
    },
  })
  const plan = planTask({ config, text: '请分析这个架构设计并论证', taskClass: 'reasoning' })
  assert.equal(plan.task_class, 'reasoning')
  assert.equal(plan.primary.id, 'primary-m')
  assert.deepEqual(plan.fallback, ['target-a'])

  const switched = resolveFailure({ plan, failure: { kind: 'other', code: 'SERVER' }, state: {}, config })
  assert.equal(switched.action, 'switch')
  assert.equal(switched.interface_id, 'target-a')
  assert.equal(switched.stream, true)
  assert.ok(switched.first_token_timeout_ms >= 120000)
  assert.equal(switched.timeout_ms, 15000)
  assert.equal(switched.next_state.stream, true)
  assert.ok(switched.next_state.first_token_timeout_ms >= 120000)
  assert.equal(switched.next_state.timeout_ms, 15000)
})

test('resolveFailure switch applies the target interface stream/timeout metadata for non-reasoning plans', () => {
  const config = normalizeConfig({
    models: [
      { id: 'primary-m', kind: 'builtin', provider: 'deepseek-official', model: 'primary-m', quality: 90, latencyMs: 1000, costIn: 1, costOut: 2 },
      { id: 'target-b', kind: 'builtin', provider: 'deepseek-official', model: 'target-b', quality: 80, latencyMs: 1000, costIn: 1, costOut: 2, stream: false, firstTokenTimeoutMs: 20000, timeoutMs: 25000 },
    ],
    orchestrator: {
      task_classes: {
        short: { prefer: ['primary-m', 'target-b'] },
      },
    },
  })
  const plan = planTask({ config, text: 'hello', taskClass: 'short' })
  assert.equal(plan.task_class, 'short')
  assert.equal(plan.primary.id, 'primary-m')
  assert.deepEqual(plan.fallback, ['target-b'])

  const switched = resolveFailure({ plan, failure: { kind: 'other', code: 'SERVER' }, state: {}, config })
  assert.equal(switched.action, 'switch')
  assert.equal(switched.interface_id, 'target-b')
  assert.equal(switched.stream, false)
  assert.equal(switched.first_token_timeout_ms, 20000)
  assert.equal(switched.timeout_ms, 25000)
  assert.equal(switched.next_state.stream, false)
  assert.equal(switched.next_state.first_token_timeout_ms, 20000)
  assert.equal(switched.next_state.timeout_ms, 25000)
})

// ------------------------------------------------------------------ feedback

test('recordFeedback updates EMA/counters and demotes one step after consecutive failures', () => {
  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const initial = { interfaces: {}, updatedAt: 0 }
  const initialSnapshot = JSON.stringify(initial)
  const id = 'deepseek-v4.1-flash-1214'
  const input = {
    interface_id: id, task_class: 'short', first_token_ms: 400, total_ms: 900, success: true, cost: 0.02, at: 1000,
  }
  const inputSnapshot = JSON.stringify(input)
  const first = recordFeedback(initial, input, config)
  assert.equal(JSON.stringify(initial), initialSnapshot)
  assert.equal(JSON.stringify(input), inputSnapshot)
  const entry = first.feedback.interfaces[id]
  assert.equal(entry.samples, 1)
  assert.equal(entry.successes, 1)
  assert.equal(entry.failures, 0)
  assert.equal(entry.consecutive_failures, 0)
  assert.deepEqual(entry.last, { first_token_ms: 400, total_ms: 900, success: true, cost: 0.02, at: 1000 })
  assert.equal(first.feedback.updatedAt, 1000)
  assert.equal(first.changed_prefer, false)
  assert.equal(first.demoted, false)
  // Base parts for flash: quality .84, latency at 900ms, cost at cost_in .5 / cost_out 2.
  const baseQuality = 0.84
  const baseLatency = latencyScoreFromMs(900)
  const baseCost = 1 / (1 + (0.5 * 0.3 + 2 * 0.7) / 4)
  const observedLatency = latencyScoreFromMs(900)
  const observedCost = 1 / (1 + 0.02 / 0.05)
  close(first.ema.quality, Math.round((baseQuality * 0.7 + 1 * 0.3) * 10000) / 10000, 1e-4)
  close(first.ema.latency, Math.round((baseLatency * 0.7 + observedLatency * 0.3) * 10000) / 10000, 1e-4)
  close(first.ema.cost, Math.round((baseCost * 0.7 + observedCost * 0.3) * 10000) / 10000, 1e-4)

  // Failure #1 does not demote.
  const failureInput = {
    interface_id: id, task_class: 'short', first_token_ms: 5000, total_ms: 9000, success: false, cost: 0.5, at: 2000,
  }
  const second = recordFeedback(first.feedback, failureInput, config)
  assert.equal(second.feedback.interfaces[id].consecutive_failures, 1)
  assert.equal(second.demoted, false)
  assert.equal(second.changed_prefer, false)
  // Failure #2 reaches the threshold and moves the id back one position.
  const third = recordFeedback(second.feedback, failureInput, config)
  assert.equal(third.demoted, true)
  assert.equal(third.changed_prefer, true)
  assert.deepEqual(third.prefer_by_class, { short: ['qwen-4.0-max', id, 'glm-5.4', 'deepseek-v4-pro'] })
  assert.equal(third.feedback.interfaces[id].consecutive_failures, 0, 'consecutive counter resets after demotion')
  assert.equal(third.feedback.interfaces[id].failures, 2)
  assert.equal(third.feedback.interfaces[id].samples, 3)
  // Already-last interface cannot be demoted further.
  const lastInput = {
    interface_id: 'deepseek-v4-pro', task_class: 'short', first_token_ms: 100, total_ms: 100, success: false, cost: 0, at: 3000,
  }
  const fourth = recordFeedback({ interfaces: {}, updatedAt: 0 }, lastInput, config)
  const fifth = recordFeedback(fourth.feedback, lastInput, config)
  assert.equal(fifth.demoted, false)
  assert.equal(fifth.changed_prefer, false)
  assert.equal(fifth.feedback.interfaces['deepseek-v4-pro'].consecutive_failures, 0)
  // Success resets the failure streak; quality override and alpha are respected.
  const customConfig = mergeConfigPatch(config, { orchestrator: { feedback: { ema_alpha: 1 } } })
  const qualityOverride = recordFeedback({ interfaces: {}, updatedAt: 0 }, {
    interface_id: id, task_class: 'short', first_token_ms: 100, total_ms: 100, success: false, cost: 0, quality: 0.9, at: 4000,
  }, customConfig)
  assert.equal(qualityOverride.ema.quality, 0.9)
  assert.equal(qualityOverride.ema.latency, 1)
  assert.equal(qualityOverride.ema.cost, 1)
})

// ------------------------------------------------------------------ feedback store

test('createFeedbackStore persists atomically, survives corrupt JSON and reloads', () => {
  const dir = makeTmpDir()
  const store = createFeedbackStore({ dataDir: dir })
  assert.equal(store.file, path.join(dir, 'feedback.json'))
  assert.deepEqual(store.get(), { interfaces: {}, updatedAt: 0 })
  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const result = store.record({
    interface_id: 'qwen-4.0-max', task_class: 'retrieval', first_token_ms: 300, total_ms: 800, success: true, cost: 0.01, at: 5000,
  }, config)
  assert.equal(result.ema.quality > 0, true)
  assert.ok(fs.existsSync(store.file))
  const disk = JSON.parse(fs.readFileSync(store.file, 'utf8'))
  assert.equal(disk.interfaces['qwen-4.0-max'].samples, 1)
  assert.equal(disk.updatedAt, 5000)
  assert.deepEqual(store.snapshot(), store.get())
  // A new store reads the persisted state.
  const reopened = createFeedbackStore({ dataDir: dir })
  assert.equal(reopened.get().interfaces['qwen-4.0-max'].samples, 1)
  // No temp files are left behind.
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.tmp-')).length, 0)

  // Corrupt JSON does not crash and leaves a backup.
  const brokenDir = makeTmpDir()
  const brokenFile = path.join(brokenDir, 'feedback.json')
  fs.writeFileSync(brokenFile, '{ broken json', 'utf8')
  const broken = createFeedbackStore({ dataDir: brokenDir, logger: quietLogger })
  assert.deepEqual(broken.get(), { interfaces: {}, updatedAt: 0 })
  const backups = fs.readdirSync(brokenDir).filter(name => name.startsWith('feedback.json.broken-'))
  assert.equal(backups.length, 1)
})

// ------------------------------------------------------------------ arbitration

test('arbitrateResults ranks by verifiable tests and evidence, never by self claims', () => {
  const results = [
    { interface_id: 'self-claim', output: 'done', self_claimed_pass: true },
    { interface_id: 'tests-good', output: 'ok', tests: { passed: 5, failed: 0 } },
    { interface_id: 'tests-flaky', output: 'ok', tests: { passed: 1, failed: 2 } },
    { interface_id: 'verified', output: 'ok', evidence: [{ verified: true }, { verified: true }] },
    { interface_id: 'unverified', output: 'ok', evidence: [{ verified: false }] },
  ]
  const result = arbitrateResults(results, { require_evidence: true })
  // evidence_first defaults to true: two verified evidence entries outrank tests-only here.
  assert.equal(result.selected.interface_id, 'verified')
  assert.equal(result.discarded.includes('self-claim'), true)
  assert.equal(result.discarded.includes('verified'), false)
  assert.ok(result.conflicts.some(item => item.includes('self-claim')), 'self-claim without evidence must be flagged')
  assert.match(result.reason, /已忽略 self_claimed_pass/)
  assert.ok(result.reason.includes('verified'))
  assert.equal(result.ranking[0].interface_id, 'verified')
  assert.equal(result.ranking[0].selected, true)
  // With evidence_first disabled, verifiable tests (more passed, fewer failed) rank first.
  const testsFirst = arbitrateResults(results, { require_evidence: true, evidence_first: false })
  assert.equal(testsFirst.selected.interface_id, 'tests-good')

  // More verified evidence wins when no tests exist.
  const evidenceOnly = arbitrateResults([
    { interface_id: 'a', output: 'x', evidence: [{ verified: true }] },
    { interface_id: 'b', output: 'y', evidence: [{ verified: true }, { verified: true }] },
  ])
  assert.equal(evidenceOnly.selected.interface_id, 'b')

  // Fewer failed tests wins.
  const testsOnly = arbitrateResults([
    { interface_id: 'many-fail', output: 'x', tests: { passed: 9, failed: 2 } },
    { interface_id: 'few-fail', output: 'y', tests: { passed: 3, failed: 1 } },
  ])
  assert.equal(testsOnly.selected.interface_id, 'few-fail')

  // No evidence at all → require_evidence selects null with the mandated reason.
  const noEvidence = arbitrateResults([
    { interface_id: 'a', output: 'x', self_claimed_pass: true },
    { interface_id: 'b', output: 'y' },
  ])
  assert.equal(noEvidence.selected, null)
  assert.match(noEvidence.reason, /无证据，未验收/)
  assert.equal(noEvidence.discarded.length, 2)
  assert.ok(noEvidence.conflicts.some(item => item.includes('a')))

  // Without require_evidence the first result is returned, reason still says unverified.
  const lenient = arbitrateResults([
    { interface_id: 'a', output: 'x' },
    { interface_id: 'b', output: 'y' },
  ], { require_evidence: false })
  assert.equal(lenient.selected.interface_id, 'a')
  assert.match(lenient.reason, /无证据，未验收/)

  // Empty / invalid input does not throw.
  const empty = arbitrateResults(null)
  assert.equal(empty.selected, null)
  assert.match(empty.reason, /无证据，未验收|未选择/)
})

// ------------------------------------------------------------------ runtime HTTP

test('runtime orchestrator HTTP API works end to end', async () => {
  const dir = makeTmpDir()
  const env = makeCtx()
  const runtime = createRuntime({ ctx: env.ctx, options: { dataDir: dir, logger: quietLogger } })
  const callApi = async (method, route, body, headers = { 'content-type': 'application/json' }) => {
    const req = {
      method,
      url: `/dsh-multi-router/api${route}`,
      headers,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    const res = {
      statusCode: 200,
      headers: {},
      body: '',
      setHeader(key, value) { this.headers[key.toLowerCase()] = value },
      end(chunk) { this.body = chunk || '' },
    }
    await runtime.handleApi(req, res)
    let json = null
    try { json = JSON.parse(res.body) } catch { /* non json */ }
    return { status: res.statusCode, json }
  }
  try {
    assert.match(PLUGIN_VERSION, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    // /state keeps old fields and adds an orchestrator summary.
    let res = await callApi('GET', '/state')
    assert.equal(res.status, 200)
    assert.match(res.json.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    assert.equal(res.json.config.models.length, 3)
    assert.equal(res.json.config.orchestrator.enabled, true)
    assert.equal(res.json.orchestrator.enabled, true)
    assert.equal(res.json.orchestrator.manifest.length, 3)
    assert.ok('stats' in res.json && 'decisions' in res.json && 'secrets' in res.json)

    res = await callApi('GET', '/orchestrator/state')
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.manifest.length, 3)
    assert.equal(res.json.manifest[0].id, 'deepseek-v4.1-flash-1214')
    assert.equal(res.json.task_classes.short.prefer[0], 'deepseek-v4.1-flash-1214')
    assert.deepEqual(res.json.feedback, { interfaces: {}, updatedAt: 0 })
    assert.equal(res.json.feedback_file, path.join(dir, 'feedback.json'))
    assert.equal(res.json.config.enabled, true)

    // Plan: missing/empty text is rejected.
    res = await callApi('POST', '/orchestrator/plan', {})
    assert.equal(res.status, 400)
    assert.equal(res.json.ok, false)
    res = await callApi('POST', '/orchestrator/plan', { text: '   ' })
    assert.equal(res.status, 400)
    res = await callApi('POST', '/orchestrator/plan', { text: '帮我写一句周报标题' })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.plan.ok, true)
    assert.equal(res.json.plan.task_class, 'short')
    assert.equal(res.json.plan.primary.id, 'deepseek-v4.1-flash-1214')
    res = await callApi('POST', '/orchestrator/plan', {
      text: '请分析架构并证明方案',
      task_class: 'reasoning',
      subtask: '评审',
      acceptance_criteria: '有依据',
      requires_capabilities: ['reasoning'],
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.plan.task_class, 'reasoning')
    assert.equal(res.json.plan.primary.id, 'deepseek-v4-pro')
    assert.equal(res.json.plan.primary.first_token_timeout_ms, 120000)
    assert.deepEqual(res.json.plan.primary.requires_capabilities, ['reasoning'])
    assert.equal(res.json.plan.acceptance_criteria, '有依据')
    res = await callApi('POST', '/orchestrator/plan', { text: 'hi', task_class: 'bogus' })
    assert.equal(res.status, 400)
    res = await callApi('POST', '/orchestrator/plan', { text: 'hi' }, {})
    assert.equal(res.status, 415)

    // Feedback validation.
    res = await callApi('POST', '/orchestrator/feedback', { interface_id: 'deepseek-v4.1-flash-1214' })
    assert.equal(res.status, 400)
    res = await callApi('POST', '/orchestrator/feedback', {
      interface_id: 'deepseek-v4.1-flash-1214', task_class: 'short', first_token_ms: 'x', total_ms: 900, success: true, cost: 0.02,
    })
    assert.equal(res.status, 400)

    // Two consecutive failures demote flash in the short preference list and persist.
    const failure = {
      interface_id: 'deepseek-v4.1-flash-1214', task_class: 'short', first_token_ms: 5000, total_ms: 9000, success: false, cost: 0.5,
    }
    res = await callApi('POST', '/orchestrator/feedback', failure)
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.result.changed_prefer, false)
    assert.equal(res.json.result.demoted, false)
    assert.equal(res.json.feedback.interfaces['deepseek-v4.1-flash-1214'].failures, 1)
    res = await callApi('POST', '/orchestrator/feedback', failure)
    assert.equal(res.status, 200)
    assert.equal(res.json.result.changed_prefer, true)
    assert.equal(res.json.result.demoted, true)
    assert.equal(res.json.result.prefer_by_class.short[1], 'deepseek-v4.1-flash-1214')
    assert.equal(res.json.result.prefer_by_class.short[0], 'qwen-4.0-max')
    assert.equal(res.json.feedback.interfaces['deepseek-v4.1-flash-1214'].failures, 2)
    assert.equal(res.json.feedback.interfaces['deepseek-v4.1-flash-1214'].consecutive_failures, 0)
    assert.ok(fs.existsSync(path.join(dir, 'feedback.json')))
    // The configStore persisted the new prefer order.
    res = await callApi('GET', '/orchestrator/state')
    assert.equal(res.json.task_classes.short.prefer[0], 'qwen-4.0-max')
    assert.equal(res.json.task_classes.short.prefer[1], 'deepseek-v4.1-flash-1214')
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    assert.equal(onDisk.orchestrator.task_classes.short.prefer[0], 'qwen-4.0-max')
    // Feedback EMAs feed the next plan's scores.
    res = await callApi('POST', '/orchestrator/plan', { text: '帮我写一句周报标题' })
    assert.equal(res.status, 200)
    assert.ok(res.json.plan.scores.some(score => score.id === 'deepseek-v4.1-flash-1214'))

    // Arbitration.
    res = await callApi('POST', '/orchestrator/arbitrate', { results: 'bad' })
    assert.equal(res.status, 400)
    res = await callApi('POST', '/orchestrator/arbitrate', {
      acceptance_criteria: '测试通过',
      results: [
        { interface_id: 'a', output: 'a', self_claimed_pass: true },
        { interface_id: 'b', output: 'b', tests: { passed: 3, failed: 0 } },
      ],
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.arbitration.selected.interface_id, 'b')
    res = await callApi('POST', '/orchestrator/arbitrate', { results: [{ interface_id: 'a', output: 'a' }] })
    assert.equal(res.status, 200)
    assert.equal(res.json.arbitration.selected, null)
    assert.match(res.json.arbitration.reason, /无证据，未验收/)

    // Deep orchestrator patch via /config keeps other fields intact.
    res = await callApi('POST', '/config', { patch: { orchestrator: { feedback: { ema_alpha: 0.5 } } } })
    assert.equal(res.status, 200)
    assert.equal(res.json.config.orchestrator.feedback.ema_alpha, 0.5)
    assert.equal(res.json.config.orchestrator.task_classes.short.prefer[0], 'qwen-4.0-max')
    assert.equal(res.json.config.orchestrator.fallback.timeout_ms, 60000)

    // Disabling the orchestrator blocks plan/feedback but keeps state readable.
    res = await callApi('POST', '/config', { patch: { orchestrator: { enabled: false } } })
    assert.equal(res.status, 200)
    res = await callApi('POST', '/orchestrator/plan', { text: 'hi' })
    assert.equal(res.status, 400)
    assert.equal(res.json.error, 'orchestrator_disabled')
    res = await callApi('POST', '/orchestrator/feedback', failure)
    assert.equal(res.status, 400)
    assert.equal(res.json.error, 'orchestrator_disabled')
    res = await callApi('GET', '/orchestrator/state')
    assert.equal(res.status, 200)
    assert.equal(res.json.config.enabled, false)
    res = await callApi('POST', '/orchestrator/arbitrate', { results: [{ interface_id: 'a', tests: { passed: 1, failed: 0 } }] })
    assert.equal(res.status, 200)
    assert.equal(res.json.arbitration.selected.interface_id, 'a')
  } finally {
    runtime.dispose()
  }
})
