import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../lib/runtime.js'
import { contentText } from '../lib/handoff.js'
import { ev, makeAgent, makeCtx, makeTmpDir } from './helpers.mjs'

const quietLogger = { info() {}, warn() {}, debug() {}, error() {} }

function setup({ streamImpl, now = 5000 } = {}) {
  const dir = makeTmpDir()
  const env = makeCtx({ streamImpl })
  const clock = { value: now }
  const runtime = createRuntime({ ctx: env.ctx, options: { dataDir: dir, logger: quietLogger, now: () => clock.value } })
  return { dir, env, clock, runtime }
}

const enter = messages => ({ kind: 'enter', messages })
const codingText = '帮我修复 src/app.ts 的 TypeScript 编译报错'

function simpleAgent(id, text, extraEvents = []) {
  const events = [ev.turnStart(1, 1000), ev.stepStart(1, 1, 1010), ev.user(text, 1020), ...extraEvents]
  return makeAgent(id, events)
}

test('two agents are routed to different models independently', async () => {
  const { runtime } = setup()
  try {
    runtime.configStore.update({
      agentOverrides: [
        { id: 'oa', name: 'A 用 Pro', match: { agentId: 'session-A' }, primary: 'deepseek-v4-pro' },
        { id: 'ob', name: 'B 用千问', match: { agentId: 'session-B' }, primary: 'qwen-4.0-max' },
      ],
    })
    const a = simpleAgent('session-A', codingText)
    const b = simpleAgent('session-B', codingText)
    const payloadA = { agent: a, messages: [], turn: 1, step: 1 }
    const payloadB = { agent: b, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(payloadA, enter([]))
    await runtime.handlePreStep(payloadB, enter([]))
    assert.equal(runtime.states.get('session-A').pending.route.modelId, 'deepseek-v4-pro')
    assert.equal(runtime.states.get('session-B').pending.route.modelId, 'qwen-4.0-max')

    const resolvedA = await runtime.handleRequest(payloadA, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    const resolvedB = await runtime.handleRequest(payloadB, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(resolvedA.provider, 'deepseek-official')
    assert.equal(resolvedA.model, 'deepseek-v4-pro')
    assert.equal(resolvedA.reasoningEffort, 'high')
    assert.equal(resolvedB.provider, 'dsh-multi-router')
    assert.equal(resolvedB.model, 'qwen-4.0-max')
    assert.equal('reasoningEffort' in resolvedB, false, 'OpenAI-compat model without efforts must drop inherited effort')
    assert.equal(runtime.states.size, 2)

    const state = await runtime.buildState()
    assert.equal(state.stats.byAgent['session-A'].requests, 1)
    assert.equal(state.stats.byAgent['session-B'].requests, 1)
    const routes = state.decisions.filter(d => d.kind === 'route')
    assert.ok(routes.some(d => d.agentId === 'session-A' && d.modelId === 'deepseek-v4-pro' && d.cascade === 'override'))
    assert.ok(routes.some(d => d.agentId === 'session-B' && d.modelId === 'qwen-4.0-max' && d.cascade === 'override'))
  } finally {
    runtime.dispose()
  }
})

test('first-step override matches claimed user text before it is persisted to the child session', async () => {
  const { runtime } = setup()
  try {
    runtime.configStore.update({
      agentOverrides: [
        { id: 'child-qwen', name: '子智能体用千问', match: { titleIncludes: '[opt-qwen]' }, primary: 'qwen-4.0-max' },
      ],
    })
    // A freshly spawned child has no user/message event yet at its first pre-step.
    const agent = makeAgent('child-1', [ev.turnStart(1, 1000), ev.stepStart(1, 1, 1010)])
    const message = {
      role: 'user',
      content: [{ type: 'text', text: '[opt-qwen] 修复一个边界问题' }],
      source: { kind: 'user' },
    }
    const payload = { agent, messages: [message], turn: 1, step: 1 }
    await runtime.handlePreStep(payload, enter([]))
    const route = runtime.states.get('child-1').pending.route
    assert.equal(route.modelId, 'qwen-4.0-max')
    assert.equal(route.cascade, 'override')
  } finally {
    runtime.dispose()
  }
})

test('policy-controlled fallback keeps its exhaustive chain and never escapes to an unlisted model', async () => {
  const { runtime } = setup({ now: 3000 })
  try {
    runtime.configStore.update({
      fallback: { enabled: true, baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 5 },
      subagentPolicies: [
        { id: 'p-two', name: '两个接口', enabled: true, order: ['deepseek-v4.1-flash-1214', 'deepseek-v4-pro'] },
      ],
      agentOverrides: [
        { id: 'o-policy', name: '策略子智能体', match: { agentId: 'session-POL' }, policyId: 'p-two', primary: 'deepseek-v4.1-flash-1214', chain: ['deepseek-v4-pro'] },
      ],
    })
    const agent = simpleAgent('session-POL', codingText)
    const payload = { agent, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(payload, enter([]))
    let route = runtime.states.get('session-POL').pending.route
    assert.equal(route.modelId, 'deepseek-v4.1-flash-1214')
    assert.equal(route.policyId, 'p-two')
    assert.deepEqual(route.chain, ['deepseek-v4.1-flash-1214', 'deepseek-v4-pro'])
    const first = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(first.model, 'deepseek-flash')

    const retry = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'deepseek-official',
      failure: { code: 'RATE_LIMIT', message: '429' }, signal: undefined,
    }, async () => 'delegated')
    assert.deepEqual(retry, { kind: 'retry' })
    assert.equal(runtime.states.get('session-POL').nextOverride.modelId, 'deepseek-v4-pro')

    const second = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(second.provider, 'deepseek-official')
    assert.equal(second.model, 'deepseek-v4-pro')
    route = runtime.states.get('session-POL').pending.route
    assert.equal(route.policyId, 'p-two')
    assert.deepEqual(route.chain, ['deepseek-v4.1-flash-1214', 'deepseek-v4-pro'])

    // Both policy entries are exhausted: delegate instead of falling through to Qwen.
    let delegated = false
    const exhausted = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'deepseek-official',
      failure: { code: 'RATE_LIMIT', message: '429 again' }, signal: undefined,
    }, async () => { delegated = true; return 'delegated' })
    assert.equal(delegated, true)
    assert.equal(exhausted, 'delegated')
  } finally {
    runtime.dispose()
  }
})

test('PPT task hits the configured rule and routes to Qwen 4.0 Max', async () => {
  const { runtime } = setup()
  try {
    const agent = simpleAgent('session-P', '帮我做一份产品发布会的 PPT')
    const payload = { agent, messages: [], turn: 1, step: 1 }
    const decision = await runtime.handlePreStep(payload, enter([]))
    assert.equal(decision.kind, 'enter')
    const route = runtime.states.get('session-P').pending.route
    assert.equal(route.modelId, 'qwen-4.0-max')
    assert.equal(route.cascade, 'rule')
    assert.equal(route.ruleId, 'rule-ppt-qwen')
    const resolved = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', maxTokens: 1234 })
    assert.equal(resolved.provider, 'dsh-multi-router')
    assert.equal(resolved.model, 'qwen-4.0-max')
    assert.equal(resolved.maxTokens, 1234)
    assert.equal('reasoningEffort' in resolved, false)
    const state = await runtime.buildState()
    const routeLog = state.decisions.find(d => d.kind === 'route')
    assert.equal(routeLog.modelId, 'qwen-4.0-max')
    assert.equal(routeLog.cascade, 'rule')
    assert.equal(routeLog.ruleId, 'rule-ppt-qwen')
    assert.equal(state.config.models.length, 3)
    assert.equal(state.config.models.find(model => model.id === 'qwen-4.0-max').apiKeyRef, 'DASHSCOPE_API_KEY')
    assert.equal(state.scores.ppt[0].modelId, 'qwen-4.0-max')
  } finally {
    runtime.dispose()
  }
})

test('openai-compat model usage is attributed and duplicate success events are ignored', async () => {
  const { runtime, env } = setup({ now: 4000 })
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'DASHSCOPE_API_KEY')
  const oldEnv = process.env.DASHSCOPE_API_KEY
  delete process.env.DASHSCOPE_API_KEY
  try {
    const agent = simpleAgent('session-Q', '帮我做一份产品发布会的 PPT')
    const payload = { agent, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(payload, enter([]))
    const resolved = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(resolved.provider, 'dsh-multi-router')
    const event = {
      type: 'assistant/message', time: 4300,
      data: {
        turn: 1, step: 1,
        message: { source: { kind: 'model', provider: 'dsh-multi-router', model: 'qwen-4.0-max' }, content: [] },
        usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      },
    }
    runtime.onSessionEvent(agent.session, event)
    runtime.onSessionEvent(agent.session, event)
    const state = await runtime.buildState()
    const bucket = state.stats.byModel['qwen-4.0-max']
    assert.equal(bucket.requests, 1)
    assert.equal(bucket.successes, 1, 'duplicate assistant/message events must not double count')
    assert.equal(bucket.inputTokens, 200)
    assert.equal(bucket.outputTokens, 100)
    assert.equal(bucket.avgLatencyMs, 300)
    assert.ok(Math.abs(bucket.cost - 0.00096) < 1e-9, `cost=${bucket.cost}`)

    // Credentials are resolved strictly by the configured ref (no alias fallback).
    assert.equal(await runtime.resolveKey('DASHSCOPE_API_KEY', { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }), undefined)
    assert.equal(await runtime.resolveKey('AMAZON_BEDROCK_API_KEY', { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }), 'test-dashscope-key')
    assert.equal(env.credentials.values.get('DASHSCOPE_API_KEY'), undefined)
  } finally {
    if (hadEnv) process.env.DASHSCOPE_API_KEY = oldEnv
    runtime.dispose()
  }
})

test('stalled coding agent consults a helper model, escalates and keeps full context', async () => {
  const { runtime, env, clock } = setup({ now: 1600 })
  try {
    const events = [
      ev.turnStart(1, 1000),
      ev.stepStart(1, 1, 1010),
      ev.user(codingText, 1020),
      ev.header('deepseek-official', 'deepseek-flash', 1030),
      ev.assistantTool(1, 1, [{ id: 'c1', name: 'read_file', arguments: { file_path: 'src/app.ts' } }], 1100),
      ev.toolCall(1, 1, 'c1', 'read_file', { file_path: 'src/app.ts' }, 1105),
      ev.toolResult(1, 1, 'c1', { isError: true, text: 'TS2322 type error' }, 1150),
      ev.stepStart(1, 2, 1200),
      ev.assistantTool(1, 2, [{ id: 'c2', name: 'bash', arguments: { command: 'npm test' } }], 1250),
      ev.toolCall(1, 2, 'c2', 'bash', { command: 'npm test' }, 1255),
      ev.toolResult(1, 2, 'c2', { isError: true, text: 'TS2322 again' }, 1300),
      ev.stepStart(1, 3, 1400),
      ev.assistantTool(1, 3, [{ id: 'c3', name: 'bash', arguments: { command: 'npm test' } }], 1450),
      ev.toolCall(1, 3, 'c3', 'bash', { command: 'npm test' }, 1455),
      ev.toolResult(1, 3, 'c3', { isError: true, text: 'TS2322 third' }, 1500),
    ]
    const agent = makeAgent('session-S', events)
    const claimed = ev.user('（新消息占位）', 1510)
    const before = { id: 'claimed-1', role: 'user', content: [{ type: 'text', text: '原始用户消息' }], source: { kind: 'user' } }
    const payload = { agent, messages: [], turn: 1, step: 3, signal: undefined }
    const decision = await runtime.handlePreStep(payload, enter([before]))
    assert.ok(decision.messages.length >= 2, `expected stall context + switch notice, got ${decision.messages.length}`)
    assert.equal(decision.messages[0], before, 'pre-step must append, never drop, existing messages')
    const stallMessage = decision.messages.find(m => contentText(m.content).includes('停滞协同'))
    assert.ok(stallMessage, 'stall context message missing')
    const stallText = contentText(stallMessage.content)
    assert.match(stallText, /连续 3 次工具错误/)
    assert.match(stallText, /目标：帮我修复 src\/app\.ts 的 TypeScript 编译报错/)
    assert.match(stallText, /src\/app\.ts/)
    assert.match(stallText, /辅助模型建议：/)
    assert.match(stallText, /建议：先检查报错日志/)
    assert.equal(stallMessage.source.kind, 'plugin:dsh-multi-router', 'V4 session messages must use producer-owned kind')
    assert.equal(env.streamCalls.length, 1)
    assert.equal(env.streamCalls[0].provider, 'deepseek-official')
    assert.equal(env.streamCalls[0].model, 'deepseek-v4-pro')
    assert.ok(contentText(env.streamCalls[0].messages[0].content).includes('交接摘要'))
    const notice = decision.messages.find(m => contentText(m.content).includes('路由切换'))
    assert.ok(notice, 'switch notice missing')
    assert.match(contentText(notice.content), /deepseek-v4-pro/)

    const resolved = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high', maxTokens: 4096 })
    assert.equal(resolved.provider, 'deepseek-official')
    assert.equal(resolved.model, 'deepseek-v4-pro')
    assert.equal(resolved.reasoningEffort, 'high')
    assert.equal(resolved.maxTokens, 4096)

    let state = await runtime.buildState()
    assert.equal(state.stats.total.stalls, 1)
    assert.equal(state.stats.total.consultCalls, 1)
    assert.equal(state.stats.byAgent['session-S'].stalls, 1)
    assert.ok(state.decisions.some(d => d.kind === 'stall' && d.agentId === 'session-S' && d.modelId === 'deepseek-v4-pro'))
    assert.ok(env.streamCalls[0].messages.length === 1)

    // Usage accounting via session/event uses the routed model and measured latency.
    clock.value = 1700
    runtime.onSessionEvent(agent.session, {
      type: 'assistant/message', time: 1700,
      data: {
        turn: 1, step: 3,
        message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-pro' }, content: [{ type: 'text', text: 'fixed' }] },
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      },
    })
    state = await runtime.buildState()
    const bucket = state.stats.byModel['deepseek-v4-pro']
    assert.equal(bucket.requests, 1)
    assert.equal(bucket.successes, 1)
    // 120/62 includes the helper-model consultation usage (20 in / 12 out) that
    // was billed to the same model bucket before the main success.
    assert.equal(bucket.inputTokens, 120)
    assert.equal(bucket.outputTokens, 62)
    assert.equal(bucket.avgLatencyMs, 100)
    assert.ok(Math.abs(bucket.cost - (0.0009 + 0.000204)) < 1e-9, `cost=${bucket.cost}`)
  } finally {
    runtime.dispose()
  }
})

test('stall still escalates when the helper model call fails', async () => {
  const { runtime } = setup({
    streamImpl: async function* () { throw new Error('helper down') },
    now: 1600,
  })
  try {
    const events = [
      ev.turnStart(1, 1000), ev.stepStart(1, 1, 1010), ev.user(codingText, 1020),
      ev.stepStart(1, 2, 1100), ev.stepStart(1, 3, 1200),
      ev.toolCall(1, 3, 'c1', 'bash', {}, 1210), ev.toolResult(1, 3, 'c1', { isError: true, text: 'e1' }, 1220),
      ev.toolCall(1, 3, 'c2', 'bash', {}, 1230), ev.toolResult(1, 3, 'c2', { isError: true, text: 'e2' }, 1240),
      ev.toolCall(1, 3, 'c3', 'bash', {}, 1250), ev.toolResult(1, 3, 'c3', { isError: true, text: 'e3' }, 1260),
    ]
    const agent = makeAgent('session-ES', events)
    const payload = { agent, messages: [], turn: 1, step: 4 }
    const decision = await runtime.handlePreStep(payload, enter([]))
    const stallMessage = decision.messages && decision.messages.find(m => contentText(m.content).includes('停滞协同'))
    assert.ok(stallMessage, 'escalation handoff missing')
    assert.match(contentText(stallMessage.content), /辅助模型未返回可用建议/)
    assert.match(contentText(stallMessage.content), /切换到更强的模型/)
    assert.equal(runtime.states.get('session-ES').pending.route.modelId, 'deepseek-v4-pro')
  } finally {
    runtime.dispose()
  }
})

test('rate-limited primary switches to the next model and logs the fallback', async () => {
  const { runtime } = setup({ now: 3000 })
  try {
    runtime.configStore.update({ fallback: { enabled: true, baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 5 } })
    const agent = simpleAgent('session-R', codingText)
    const payload = { agent, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(payload, enter([]))
    const first = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(first.model, 'deepseek-flash')
    assert.equal(runtime.states.get('session-R').currentRequest.modelId, 'deepseek-v4.1-flash-1214')

    const delegate = async () => 'delegated'
    const retry = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'deepseek-official',
      failure: { code: 'RATE_LIMIT', message: '429 rate limited' }, signal: undefined,
    }, delegate)
    assert.deepEqual(retry, { kind: 'retry' })
    assert.equal(runtime.states.get('session-R').nextOverride.modelId, 'qwen-4.0-max')

    // If the host happens to rerun pre-step for the retried step, the fallback target must survive.
    const rerun = await runtime.handlePreStep(payload, enter([]))
    assert.equal(rerun.kind, 'enter')
    assert.equal(runtime.states.get('session-R').pending.route.modelId, 'qwen-4.0-max')

    const second = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    assert.equal(second.provider, 'dsh-multi-router')
    assert.equal(second.model, 'qwen-4.0-max')
    assert.equal('reasoningEffort' in second, false)

    const retry2 = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'dsh-multi-router',
      failure: { code: 'RATE_LIMIT', message: '429 again' }, signal: undefined,
    }, delegate)
    assert.deepEqual(retry2, { kind: 'retry' })
    assert.equal(runtime.states.get('session-R').nextOverride.modelId, 'deepseek-v4-pro')
    const third = await runtime.handleRequest(payload, { provider: 'dsh-multi-router', model: 'qwen-4.0-max' })
    assert.equal(third.provider, 'deepseek-official')
    assert.equal(third.model, 'deepseek-v4-pro')

    // All three models tried: the hook delegates to the rest of the chain instead of looping.
    const exhausted = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'deepseek-official',
      failure: { code: 'RATE_LIMIT', message: '429 thrice' }, signal: undefined,
    }, delegate)
    assert.equal(exhausted, 'delegated')

    const state = await runtime.buildState()
    assert.equal(state.stats.total.failures, 3)
    assert.ok(state.stats.total.switches >= 2)
    const fallbacks = state.decisions.filter(d => d.kind === 'fallback')
    assert.equal(fallbacks.length, 2)
    assert.equal(fallbacks[0].failureCode, 'RATE_LIMIT')
    assert.equal(fallbacks[0].modelId, 'qwen-4.0-max')
    assert.equal(fallbacks[1].modelId, 'deepseek-v4-pro')
  } finally {
    runtime.dispose()
  }
})

test('non-retryable failure codes delegate without switching', async () => {
  const { runtime } = setup({ now: 3000 })
  try {
    runtime.configStore.update({ fallback: { enabled: true, baseDelayMs: 0, maxDelayMs: 0 } })
    const agent = simpleAgent('session-NR', codingText)
    const payload = { agent, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(payload, enter([]))
    await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash' })
    const result = await runtime.handleRequestError({
      agent, turn: 1, step: 1, provider: 'deepseek-official',
      failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' }, signal: undefined,
    }, async () => 'delegated')
    assert.equal(result, 'delegated')
    assert.equal(runtime.states.get('session-NR').nextOverride, null)
  } finally {
    runtime.dispose()
  }
})

test('budget downgrade forces the cheap model even when a rule matches', async () => {
  const { runtime } = setup({ now: 2000 })
  try {
    runtime.configStore.update({ budget: { perTurnTokens: 100, action: 'downgrade', cheapModelId: 'deepseek-v4.1-flash-1214' } })
    const events = [
      ev.turnStart(1, 1000), ev.stepStart(1, 1, 1010), ev.user('帮我做一份产品发布会的 PPT', 1020),
      ev.assistantText(1, 1, '先整理大纲', 1100, { usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500 } }),
      ev.stepStart(1, 2, 1200),
    ]
    const agent = makeAgent('session-BG', events)
    const payload = { agent, messages: [], turn: 1, step: 2 }
    const decision = await runtime.handlePreStep(payload, enter([]))
    assert.equal(decision.kind, 'enter')
    const route = runtime.states.get('session-BG').pending.route
    assert.equal(route.modelId, 'deepseek-v4.1-flash-1214')
    assert.equal(route.cascade, 'force')
    assert.match(route.reason, /budget-downgrade/)
    const resolved = await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(resolved.model, 'deepseek-flash')
  } finally {
    runtime.dispose()
  }
})

test('budget warn injects a single reminder per turn and respects disabled routing', async () => {
  const { runtime } = setup({ now: 2000 })
  try {
    runtime.configStore.update({ budget: { perTurnTokens: 100, action: 'warn' } })
    const events = [
      ev.turnStart(1, 1000), ev.stepStart(1, 1, 1010), ev.user(codingText, 1020),
      ev.assistantText(1, 1, 'x', 1100, { usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500 } }),
      ev.stepStart(1, 2, 1200),
    ]
    const agent = makeAgent('session-BW', events)
    const payload = { agent, messages: [], turn: 1, step: 2 }
    const first = await runtime.handlePreStep(payload, enter([]))
    assert.ok(first.messages.some(m => contentText(m.content).includes('用量提醒')))
    const payload3 = { agent, messages: [], turn: 1, step: 3 }
    const second = await runtime.handlePreStep(payload3, enter([]))
    assert.equal((second.messages || []).some(m => contentText(m.content).includes('用量提醒')), false)

    runtime.configStore.update({ enabled: false })
    const disabledDecision = await runtime.handlePreStep({ agent, messages: [], turn: 1, step: 4 }, enter([{ id: 'm', role: 'user', content: [], source: { kind: 'user' } }]))
    assert.equal(disabledDecision.messages.length, 1)
    const resolved = await runtime.handleRequest({ agent, turn: 1, step: 4 }, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(resolved.provider, 'deepseek-official')
    assert.equal(resolved.model, 'deepseek-v4-pro')
  } finally {
    runtime.dispose()
  }
})

test('parallel best-of-n drafts are generated, judged and injected', async () => {
  const streamImpl = async function* (options) {
    const prompt = String(options.messages.map(m => contentText(m.content)).join('\n'))
    let text
    if (prompt.includes('最佳编号')) text = '最佳编号=1 理由=内容更完整'
    else if (options.provider === 'dsh-multi-router') text = '千问草稿：秋天的公众号文案正文'
    else text = 'Flash 草稿：另一个版本的文案'
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'usage', usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const { runtime, env } = setup({ streamImpl, now: 2000 })
  try {
    runtime.configStore.update({
      collaboration: {
        parallel: {
          enabled: true, taskTypes: ['writing'],
          modelIds: ['qwen-4.0-max', 'deepseek-v4.1-flash-1214'],
          judgeModelId: 'deepseek-v4.1-flash-1214', maxTokens: 300,
        },
      },
    })
    const agent = simpleAgent('session-PL', '写一篇关于秋天的公众号文案')
    const payload = { agent, messages: [], turn: 1, step: 1 }
    const decision = await runtime.handlePreStep(payload, enter([]))
    const parallelMsg = decision.messages && decision.messages.find(m => contentText(m.content).includes('并行对比'))
    assert.ok(parallelMsg, 'parallel draft message missing')
    const text = contentText(parallelMsg.content)
    assert.match(text, /千问草稿/)
    assert.match(text, /最佳草稿（来源：Qwen 4.0 Max）|来源：Qwen 4\.0 Max/)
    assert.equal(env.streamCalls.length, 3, 'two drafts + one judge call')
    assert.ok(env.streamCalls.some(call => call.provider === 'dsh-multi-router' && call.model === 'qwen-4.0-max'))
    const state = await runtime.buildState()
    assert.equal(state.stats.total.parallelCalls, 2)
    const decisionLog = state.decisions.find(d => d.kind === 'parallel')
    assert.equal(decisionLog.modelId, 'qwen-4.0-max')
    // Only the first step of a turn triggers parallel drafts.
    await runtime.handleRequest(payload, { provider: 'deepseek-official', model: 'deepseek-flash' })
    const step2 = { agent, messages: [], turn: 1, step: 2 }
    await runtime.handlePreStep(step2, enter([]))
    assert.equal(env.streamCalls.length, 3)
  } finally {
    runtime.dispose()
  }
})

test('relay mode routes plan then execute steps to their models', async () => {
  const { runtime } = setup({ now: 2000 })
  try {
    runtime.configStore.update({
      collaboration: {
        relay: { enabled: true, planModelId: 'deepseek-v4-pro', executeModelId: 'deepseek-v4.1-flash-1214', reviewModelId: 'deepseek-v4-pro', reviewKeywords: ['评审'] },
      },
    })
    const agent = simpleAgent('session-RL', codingText)
    const p1 = { agent, messages: [], turn: 1, step: 1 }
    await runtime.handlePreStep(p1, enter([]))
    assert.equal(runtime.states.get('session-RL').pending.route.modelId, 'deepseek-v4-pro')
    assert.match(runtime.states.get('session-RL').pending.route.reason, /relay:plan/)
    const r1 = await runtime.handleRequest(p1, { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(r1.model, 'deepseek-v4-pro')
    const p2 = { agent, messages: [], turn: 1, step: 2 }
    await runtime.handlePreStep(p2, enter([]))
    assert.match(runtime.states.get('session-RL').pending.route.reason, /relay:execute/)
    const r2 = await runtime.handleRequest(p2, { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    assert.equal(r2.model, 'deepseek-flash')
  } finally {
    runtime.dispose()
  }
})

test('install registers hooks, adapter, API and the HTTP handler works end to end', async () => {
  const { runtime, env } = setup({ now: 2000 })
  try {
    runtime.install()
    assert.equal(env.adapters.length, 1)
    assert.deepEqual(env.adapters[0].routes, ['dsh-multi-router'])
    assert.ok(env.adapters[0].adapter.providerInfo('dsh-multi-router').name.length > 0)
    for (const name of ['agent/pre-step', 'agent/request', 'agent/request-error', 'session/event']) {
      assert.ok((env.hooks.get(name) || []).length >= 1, `hook ${name} not registered`)
    }
    assert.equal(env.apiRoutes.length, 1)
    assert.equal(env.apiRoutes[0].path, '/dsh-multi-router/api')
    assert.equal(typeof env.apiRoutes[0].handler, 'function')

    // The installed hooks work in waterfall order, including prepended request-error.
    const agent = simpleAgent('session-H', '帮我做一份产品发布会的 PPT')
    const decision = await env.runWaterfall('agent/pre-step', { agent, messages: [], turn: 1, step: 1, signal: undefined }, async () => enter([]))
    assert.equal(decision.kind, 'enter')
    // Simulate an agent-scoped model-selection listener registered after install:
    // because our request hook is prepended (outermost) it must transform that
    // listener's result rather than being overwritten by it.
    env.ctx.on('agent/request', async () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }))
    const routed = await env.runWaterfall('agent/request', { agent, turn: 1, step: 1, signal: undefined }, async () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }))
    assert.equal(routed.provider, 'dsh-multi-router')
    assert.equal(routed.model, 'qwen-4.0-max')
    const retry = await env.runWaterfall('agent/request-error', {
      agent, turn: 1, step: 1, provider: 'dsh-multi-router',
      failure: { code: 'RATE_LIMIT', message: '429' }, signal: undefined,
    }, async () => 'delegated')
    assert.deepEqual(retry, { kind: 'retry' })

    // HTTP API helper.
    const callApi = async (method, path, body, headers = { 'content-type': 'application/json' }) => {
      const req = {
        method, url: `/dsh-multi-router/api${path}`, headers,
        async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) },
      }
      const res = {
        statusCode: 200, headers: {}, body: '',
        setHeader(key, value) { this.headers[key.toLowerCase()] = value },
        end(chunk) { this.body = chunk || '' },
      }
      await runtime.handleApi(req, res)
      let json = null
      try { json = JSON.parse(res.body) } catch { /* non json */ }
      return { status: res.statusCode, json }
    }
    let res = await callApi('GET', '/state')
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.config.models.length, 3)
    res = await callApi('POST', '/config', { patch: { enabled: false } })
    assert.equal(res.status, 200)
    assert.equal(res.json.config.enabled, false)
    res = await callApi('POST', '/config', { patch: { models: { bad: true } } })
    assert.equal(res.status, 400)
    assert.equal(res.json.ok, false)
    res = await callApi('POST', '/config', {})
    assert.equal(res.status, 400, 'empty patch must be rejected')
    res = await callApi('POST', '/config', { patch: { enabled: true } }, {})
    assert.equal(res.status, 415, 'non-JSON content-type must be rejected')
    res = await callApi('POST', '/config', { patch: { enabled: true } })
    res = await callApi('POST', '/config', { patch: { enabled: true } })
    res = await callApi('POST', '/preset', { name: 'thrifty' })
    assert.equal(res.status, 200)
    assert.ok(Math.abs(res.json.config.weights.cost - 0.45) < 1e-9)
    res = await callApi('POST', '/secret', { ref: 'TEST_NEW_KEY', value: 'secret-value' })
    assert.equal(res.status, 200)
    assert.equal(env.credentials.values.get('TEST_NEW_KEY'), 'secret-value')
    res = await callApi('POST', '/models', { model: { id: 'bad-url', kind: 'openai', baseUrl: 'file:///etc/passwd', apiKeyRef: 'X' } })
    assert.equal(res.status, 400)
    res = await callApi('POST', '/models', { model: { id: 'glm-bad', kind: 'builtin', provider: 'dsh-multi-router', model: 'glm-5.4', apiKeyRef: 'GLM_BAD_SECRET', apiKeyValue: 'should-not-be-written' } })
    assert.equal(res.status, 400, 'builtin model must not use the plugin route as its provider')
    assert.match(res.json.error, /dsh-multi-router/)
    assert.equal(env.credentials.values.has('GLM_BAD_SECRET'), false, 'secret must not be written when the model is rejected')
    res = await callApi('POST', '/models', { model: { id: 'glm-official', name: 'GLM 5.4', kind: 'openai', upstreamModel: 'glm-5.4', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyRef: 'TEST_NEW_KEY', capabilities: ['reasoning'], quality: 95 } })
    assert.equal(res.status, 200)
    const glm = res.json.config.models.find(m => m.id === 'glm-official')
    assert.equal(glm.kind, 'openai')
    assert.equal(glm.provider, 'dsh-multi-router')
    assert.equal(glm.baseUrl, 'https://open.bigmodel.cn/api/paas/v4')
    assert.equal(glm.endpoint, 'https://open.bigmodel.cn/api/paas/v4')
    res = await callApi('POST', '/models', { model: { id: 'my-qwen', name: 'My Qwen', kind: 'openai', upstreamModel: 'qwen4-max', baseUrl: 'https://example.test/v1', apiKeyRef: 'TEST_NEW_KEY', capabilities: ['coding'], quality: 90, contextWindow: 131072, maxOutput: 8192, costIn: 1, costOut: 2, latencyMs: 1000 } })
    assert.equal(res.status, 200)
    assert.ok(res.json.config.models.some(m => m.id === 'my-qwen'))
    assert.ok(res.json.config.taskChains.coding.includes('my-qwen'))
    assert.equal(res.json.secrets.TEST_NEW_KEY.configured, true)
    assert.equal(env.adapters[0].replaced.length >= 1, true, 'adapter catalog should refresh when models change')
    res = await callApi('POST', '/models/test', { id: 'deepseek-v4.1-flash-1214', prompt: '只回复 OK' })
    assert.equal(res.status, 200)
    assert.equal(res.json.result.ok, true)
    assert.equal(res.json.result.latencyMs, 0)
    res = await callApi('POST', '/models/delete', { id: 'my-qwen' })
    assert.equal(res.status, 200)
    assert.ok(!res.json.config.models.some(m => m.id === 'my-qwen'))
    res = await callApi('GET', '/nope')
    assert.equal(res.status, 404)

    runtime.dispose()
    assert.equal(runtime.states.size, 0)
    assert.equal(env.hooks.get('agent/pre-step').length, 0, 'dispose must remove hook listeners')
  } finally {
    runtime.dispose()
  }
})
