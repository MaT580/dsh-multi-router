import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { mergeConfigPatch, normalizeConfig } from '../lib/config.js'
import { PRESET_MODELS } from '../lib/constants.js'
import {
  auditRouting,
  classifyTaskClass,
  decideScaling,
  planTask,
  recordFeedback,
  scoreInterface,
  summarizeLedger,
} from '../lib/orchestrator.js'
import { createRuntime } from '../lib/runtime.js'
import { ev, makeAgent, makeCtx, makeTmpDir } from './helpers.mjs'

const quietLogger = { info() {}, warn() {}, debug() {}, error() {} }

function catalogConfig(extra = {}) {
  return normalizeConfig({
    models: [
      { id: 'flash', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-flash', quality: 84, latencyMs: 900, costIn: 0.5, costOut: 2 },
      {
        id: 'cat-pro', name: 'deepseek-v4-pro', kind: 'openai', provider: 'dsh-multi-router',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyRef: 'AMAZON_BEDROCK_API_KEY',
        upstreamModel: 'deepseek-v4-pro', catalogOnly: true, apiLabel: '阿里云', quality: 99, latencyMs: 500, costIn: 0.1, costOut: 0.2,
      },
    ],
    orchestrator: { strict_policy: true, task_classes: { short: { prefer: ['cat-pro'] }, reasoning: { prefer: ['missing-model'] } } },
    ...extra,
  })
}

test('v0.5 orchestration: strict policies, catalog-only explicit routes and capability overrides', () => {
  assert.equal(classifyTaskClass('请写一个 React 前端组件页面'), 'frontend')
  const config = catalogConfig()
  const short = planTask({ config, text: '帮我写一句周报标题', taskClass: 'short' })
  assert.equal(short.ok, true)
  assert.equal(short.primary.id, 'cat-pro', 'catalogOnly models remain available when explicitly listed in prefer')
  assert.equal(short.candidate_source, 'prefer')
  assert.equal(short.scores[0].id, 'cat-pro')

  const strictMiss = planTask({ config, text: '需要推理', taskClass: 'reasoning' })
  assert.equal(strictMiss.ok, false)
  assert.equal(strictMiss.error, 'no_allowed_interface')

  const relaxed = mergeConfigPatch(config, { orchestrator: { strict_policy: false, task_classes: { short: { prefer: [] } } } })
  const auto = planTask({ config: relaxed, text: '你好', taskClass: 'short' })
  assert.equal(auto.ok, true)
  assert.equal(auto.primary.id, 'flash', 'automatic fallback must not pick catalogOnly models')
  assert.equal(auto.candidate_source, 'manifest')

  const filtered = planTask({ config: relaxed, text: '你好', taskClass: 'short', allowedModelIds: ['flash'] })
  assert.equal(filtered.primary.id, 'flash', 'native allow-list filters both prefer and manifest')

  const cap = scoreInterface(
    { quality: 50, latency_ms: 1000, costIn: 2, costOut: 4 },
    { quality: 0.5, latency: 0.3, cost: 0.2 },
    null,
    { quality: 0.9, latency_ms: 1000, cost: 0.1 },
  )
  assert.equal(cap.parts.quality, 0.9)
  assert.equal(cap.parts.cost, 0.9, 'capability cost is a single-call cost score')
})

test('v0.5 orchestration: EMA demotion penalty clears on success', () => {
  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const id = 'deepseek-v4.1-flash-1214'
  const fail = { interface_id: id, task_class: 'short', first_token_ms: 5000, total_ms: 9000, success: false, cost: 0.5, at: 1000 }
  const first = recordFeedback({ interfaces: {}, updatedAt: 0 }, fail, config)
  assert.equal(first.feedback.interfaces[id].demoted, false)
  const second = recordFeedback(first.feedback, fail, { ...config, orchestrator: { ...config.orchestrator, task_classes: { ...config.orchestrator.task_classes, short: { ...config.orchestrator.task_classes.short, prefer: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max'] } } } })
  assert.equal(second.feedback.interfaces[id].demoted, true)
  assert.equal(second.feedback.interfaces[id].consecutive_failures, 0)
  const plan = planTask({
    config: normalizeConfig({ models: structuredClone(PRESET_MODELS) }),
    text: '你好',
    taskClass: 'short',
    feedback: second.feedback,
  })
  const scored = plan.scores.find(item => item.id === id)
  assert.equal(scored.penalty, 0.15)
  assert.ok(Math.abs((scored.raw_score - scored.score) - 0.15) < 1e-6)

  const success = recordFeedback(second.feedback, {
    interface_id: id, task_class: 'short', first_token_ms: 100, total_ms: 200, success: true, cost: 0.01, at: 2000,
  }, config)
  assert.equal(success.feedback.interfaces[id].demoted, false)
})

test('v0.5 orchestration: scaling advice, ledger summary and audit are honest about missing data', () => {
  const cfg = { start: 2, growth: 2, max_cap: 16, pass_rate: 0.8, fail_rate: 0.3, low_quota_ratio: 0.2, wall_clock_gain_threshold: 1.0 }
  assert.deepEqual(decideScaling(2, { passRate: 0.9, failStreak: 0, remainingRatio: 0.8, wallClockGain: 1.6 }, cfg), {
    action: 'expand', agents: 4, reason: '验收通过率 90% 达标且并行墙钟收益 1.60 超过阈值 1',
  })
  assert.equal(decideScaling(4, { passRate: 0.9, failStreak: 0, remainingRatio: 0.8, wallClockGain: 1.0 }, cfg).action, 'hold')
  assert.equal(decideScaling(8, { passRate: 0.5, failStreak: 2, remainingRatio: 0.8, wallClockGain: 2 }, cfg).action, 'shrink')
  assert.equal(decideScaling(8, { passRate: 0.9, failStreak: 0, remainingRatio: 0.15, wallClockGain: 2 }, cfg).agents, 4)
  assert.equal(decideScaling(16, { passRate: 0.9, failStreak: 0, remainingRatio: 0.8, wallClockGain: 2 }, cfg).action, 'hold')

  const ledger = summarizeLedger([
    { id: 'a', kind: 'cny', remaining: 8, initial: 10 },
    { id: 'b', kind: 'tokens', remaining: 100, initial: 500 },
  ])
  assert.equal(ledger.configured, true)
  assert.equal(ledger.ratio, 0.2)

  const config = normalizeConfig({ models: structuredClone(PRESET_MODELS) })
  const empty = auditRouting({ config, decisions: [], feedback: {}, ledger: [], statsTotal: {} })
  assert.ok(empty.findings.some(item => item.code === 'A1' && item.status === 'UNVERIFIABLE'))
  assert.ok(empty.findings.some(item => item.code === 'B1' && item.status === 'UNVERIFIABLE'))
  assert.ok(empty.findings.some(item => item.code === 'D1' && item.status === 'UNVERIFIABLE'))
  assert.equal(empty.verdict, '待人工复核')

  const bad = auditRouting({
    config: mergeConfigPatch(config, { taskChains: { coding: ['deepseek-v4.1-flash-1214'] } }),
    decisions: [
      { kind: 'route', modelId: 'missing', cascade: 'score', taskType: 'coding' },
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'coding' },
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'coding' },
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'coding', context_tokens: 7000 },
    ],
    feedback: { interfaces: {} },
    ledger: [],
    statsTotal: { requests: 0 },
  })
  assert.ok(bad.findings.some(item => item.code === 'A1' && item.status === 'FAIL'))
  assert.ok(bad.findings.some(item => item.code === 'A2' && item.status === 'FAIL'))
  assert.ok(bad.findings.some(item => item.code === 'B1' && item.status === 'FAIL'))
  assert.equal(bad.verdict, '打回')
  const mono = auditRouting({
    config,
    decisions: [
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'coding' },
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'writing' },
      { kind: 'route', modelId: 'qwen-4.0-max', cascade: 'score', taskType: 'summary' },
    ],
  })
  assert.ok(mono.findings.some(item => item.code === 'A3' && item.status === 'FAIL'))
})

test('v0.5 runtime: API endpoints and subagent orchestration boundaries', async () => {
  const dir = makeTmpDir()
  const env = makeCtx()
  const parent = makeAgent('parent-1', [ev.header('deepseek-official', 'deepseek-flash')])
  const child = makeAgent('child-1', [ev.user('帮我写一句周报标题', 1000)])
  child.session.header = { version: 4, id: 'child-1', parentSession: 'parent-1', origin: 'subagent', isSeeded: false }
  child.options = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const nativeChild = makeAgent('child-2', [ev.user('帮我写一句周报标题', 1000)])
  nativeChild.session.header = { version: 4, id: 'child-2', parentSession: 'parent-1', origin: 'subagent', isSeeded: false }
  nativeChild.options = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const forkChild = makeAgent('child-3', [ev.user('帮我写一句周报标题', 1000)])
  forkChild.session.header = { version: 4, id: 'child-3', parentSession: 'parent-1', origin: 'subagent', isSeeded: true }
  forkChild.options = { provider: 'dsh-multi-router', model: 'qwen-4.0-max' }
  const agentMap = new Map([parent, child, nativeChild, forkChild].map(agent => [agent.id, agent]))
  env.services.agents.list = () => [parent, child, nativeChild, forkChild]
  env.services.agents.get = id => agentMap.get(id) || null

  const runtime = createRuntime({ ctx: env.ctx, options: { dataDir: dir, logger: quietLogger } })
  runtime.install()
  runtime.configStore.update({
    orchestrator: {
      strict_policy: true,
      native_selection_priority: true,
      respect_native_allowlist: false,
      apply_to_subagents: true,
      respect_fork_inheritance: true,
      task_classes: { short: { prefer: ['qwen-4.0-max'] } },
    },
  })
  const callApi = async (method, route, body) => {
    const req = {
      method,
      url: `/dsh-multi-router/api${route}`,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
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
    const fresh = await runtime.handleRequest({ agent: child, turn: 1, step: 1 }, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(fresh.provider, 'dsh-multi-router')
    assert.equal(fresh.model, 'qwen-4.0-max', 'unbound child is routed by the task-class orchestrator')
    assert.equal(runtime.states.get('child-1').lastDecision.cascade, 'orchestrator')
    assert.equal(runtime.states.get('child-1').lastDecision.taskClass, 'short')

    const explicit = await runtime.handleRequest({ agent: nativeChild, turn: 1, step: 1 }, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(explicit.provider, 'deepseek-official')
    assert.equal(explicit.model, 'deepseek-v4-pro', 'native explicit model selection is respected')
    assert.equal(runtime.states.get('child-2').lastDecision.cascade, 'native')

    const fork = await runtime.handleRequest({ agent: forkChild, turn: 1, step: 1 }, { provider: 'dsh-multi-router', model: 'qwen-4.0-max' })
    assert.equal(fork.provider, 'dsh-multi-router')
    assert.equal(fork.model, 'qwen-4.0-max', 'fork child keeps its inherited route')
    assert.equal(runtime.states.get('child-3').lastDecision || null, null)

    let res = await callApi('POST', '/orchestrator/scaling/preview', {
      current_agents: 2, pass_rate: 0.9, fail_streak: 0, wall_clock_gain: 1.5, remaining_ratio: 0.8,
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.decision.action, 'expand')

    res = await callApi('POST', '/orchestrator/audit', {})
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.ok(Array.isArray(res.json.audit.findings))

    res = await callApi('POST', '/config', {
      patch: {
        orchestrator: {
          scaling: { start: 3, growth: 2, max_cap: 12 },
          ledger: [{ id: 'qwen-4.0-max', kind: 'cny', remaining: 80, initial: 100 }],
          capability_matrix: { 'qwen-4.0-max': { quality: 0.9, latency_ms: 1500, cost: 0.02, samples: 3 } },
          dispatch_template: 'task {{task_id}}',
          task_classes: { custom: { prefer: ['qwen-4.0-max'], weights: { quality: 0.5, latency: 0.3, cost: 0.2 } } },
        },
      },
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.config.orchestrator.scaling.start, 3)
    assert.equal(res.json.config.orchestrator.ledger[0].ratio, undefined)
    assert.equal(res.json.config.orchestrator.ledger.length, 1)
    assert.equal(res.json.config.orchestrator.capability_matrix['qwen-4.0-max'].samples, 3)
    assert.equal(res.json.config.orchestrator.dispatch_template, 'task {{task_id}}')
    assert.equal(res.json.config.orchestrator.task_classes.custom.prefer[0], 'qwen-4.0-max')
    assert.ok(res.json.orchestrator.audit.findings)

    res = await callApi('POST', '/orchestrator/plan', { text: '你好', task_class: 'custom' })
    assert.equal(res.status, 200)
    assert.equal(res.json.plan.task_class, 'custom')
    assert.equal(res.json.plan.primary.id, 'qwen-4.0-max')
  } finally {
    runtime.dispose()
  }
})

test('v0.5 runtime: native allowedModels filters child orchestrator routes', async () => {
  const dir = makeTmpDir()
  const env = makeCtx()
  const parent = makeAgent('parent-2', [ev.header('deepseek-official', 'deepseek-flash')])
  const child = makeAgent('child-4', [
    ev.user('帮我写一句周报标题', 1000),
    { type: 'subagent/model-selection-policy', time: 900, data: { allowedModels: [{ provider: 'dsh-multi-router', model: 'qwen-4.0-max' }] } },
  ])
  child.session.header = { version: 4, id: 'child-4', parentSession: 'parent-2', origin: 'subagent', isSeeded: false }
  child.options = { provider: 'deepseek-official', model: 'deepseek-flash' }
  env.services.agents.list = () => [parent, child]
  env.services.agents.get = id => (id === 'parent-2' ? parent : id === 'child-4' ? child : null)
  // The session's recorded policy (qwen) must win over the broader global setting.
  env.services.subagentModelSelection = {
    current: () => ({ enabled: true, allowedModels: [{ provider: 'deepseek-official', model: 'deepseek-flash' }] }),
  }
  const runtime = createRuntime({ ctx: env.ctx, options: { dataDir: dir, logger: quietLogger } })
  runtime.install()
  runtime.configStore.update({
    orchestrator: {
      strict_policy: false,
      respect_native_allowlist: true,
      apply_to_subagents: true,
      task_classes: { short: { prefer: ['deepseek-v4.1-flash-1214'] } },
    },
  })
  try {
    const route = await runtime.handleRequest({ agent: child, turn: 1, step: 1 }, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(route.provider, 'dsh-multi-router')
    assert.equal(route.model, 'qwen-4.0-max', 'the only natively allowed model is selected')
  } finally {
    runtime.dispose()
  }
})
