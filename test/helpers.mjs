import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function makeTmpDir(prefix = 'dmr-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function event(type, time, data) {
  return { type, time, data }
}

let seq = 0
export const ev = {
  user(text, time = 1000, id = 'u1') {
    seq += 1
    return event('user/message', time, { id: id || `u-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  },
  pluginUser(text, time = 1050) {
    seq += 1
    return event('user/message', time, { id: `p-${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'plugin:other' } })
  },
  turnStart(turn, time = 1000) {
    return event('turn/start', time, { turn })
  },
  stepStart(turn, step, time = 1000) {
    return event('step/start', time, { turn, step })
  },
  assistantText(turn, step, text, time = 1100, opts = {}) {
    return event('assistant/message', time, {
      turn,
      step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: opts.provider || 'deepseek-official', model: opts.model || 'deepseek-flash' },
      },
      usage: opts.usage || { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      stream: [],
    })
  },
  assistantTool(turn, step, calls, time = 1100, opts = {}) {
    const content = calls.map(call => ({
      type: 'tool-call', id: call.id, name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}),
    }))
    if (opts.text) content.unshift({ type: 'text', text: opts.text })
    return event('assistant/message', time, {
      turn,
      step,
      message: { role: 'assistant', content, source: { kind: 'model', provider: opts.provider || 'deepseek-official', model: opts.model || 'deepseek-flash' } },
      usage: opts.usage || { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      stream: [],
    })
  },
  toolCall(turn, step, callId, name, args, time = 1120) {
    return event('tool/call', time, { turn, step, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) })
  },
  toolResult(turn, step, callId, { isError = false, text = 'ok' } = {}, time = 1130) {
    return event('tool/result', time, {
      turn,
      step,
      message: {
        role: 'tool', toolCallId: callId, isError,
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId },
      },
    })
  },
  header(provider, model, time = 1150, config = {}) {
    return event('request/header', time, { header: { config: { provider, model, ...config }, tools: [] }, reason: 'change' })
  },
  turnEnd(turn, time = 1200, reason = { kind: 'completed' }) {
    return event('turn/end', time, { turn, reason })
  },
}

export function makeAgent(id, events = []) {
  const session = {
    id,
    header: { version: 4, id },
    events,
    requestHeader() {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const item = events[i]
        if (item.type === 'request/header') return item.data.header
      }
      return undefined
    },
  }
  return { id, session, status: 'idle', ctx: {} }
}

export function makeCtx({ streamImpl } = {}) {
  const hooks = new Map()
  const adapters = []
  const apiRoutes = []
  const services = {}
  const credentialValues = new Map([
    ['AMAZON_BEDROCK_API_KEY', 'test-dashscope-key'],
    ['ANT_LING_API_KEY', 'test-zhipu-key'],
    ['DEEPSEEK_API_KEY', 'test-deepseek-key'],
  ])
  const credentials = {
    values: credentialValues,
    async resolve(ref) {
      return credentialValues.has(ref) ? { value: credentialValues.get(ref), source: 'file' } : undefined
    },
    async describe(ref) {
      const configured = credentialValues.has(ref)
      return { configured, source: configured ? 'file' : null, writable: true }
    },
    async set(ref, value) { credentialValues.set(ref, value) },
  }
  const streamCalls = []
  services.credentials = credentials
  services.webServer = {
    register(def) { apiRoutes.push(def); return () => {} },
  }
  services.agents = { list: () => [] }

  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    llm: {
      registerAdapter(routes, adapter) {
        adapters.push({ routes, adapter, replaced: [] })
        const handle = () => {}
        handle.replace = next => { adapters[adapters.length - 1].replaced.push(next) }
        return handle
      },
      async * stream(options) {
        streamCalls.push(options)
        if (streamImpl) { yield* streamImpl(options); return }
        yield { type: 'text-delta', index: 0, text: '建议：先检查报错日志，再修复类型声明并重新编译。' }
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      listProviders() {
        return [
          { id: 'deepseek-official', name: 'DeepSeek' },
          { id: 'dsh-multi-router', name: '多模型路由（OpenAI 兼容）' },
        ]
      },
    },
    get(name) { return services[name] },
    on(name, handler, opts) {
      if (!hooks.has(name)) hooks.set(name, [])
      if (opts && opts.prepend) hooks.get(name).unshift(handler)
      else hooks.get(name).push(handler)
      return () => {
        const list = hooks.get(name) || []
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    inject(names, callback) { callback(ctx) },
    effect(fn) { fn() },
    credentials,
    webServer: services.webServer,
    agents: services.agents,
  }

  async function runWaterfall(name, payload, fallback) {
    const list = hooks.get(name) || []
    const dispatch = async (index) => {
      if (index >= list.length) return fallback(payload)
      return list[index](payload, () => dispatch(index + 1))
    }
    return dispatch(0)
  }

  return { ctx, hooks, adapters, apiRoutes, services, credentials, streamCalls, runWaterfall }
}

export async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 50 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  return false
}

export function sseResponse(events, { status = 200, headers = { 'content-type': 'text/event-stream' } } = {}) {
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of events) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status, headers })
}

export function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
}
