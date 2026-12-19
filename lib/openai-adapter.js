/**
 * OpenAI-compatible LlmAdapter for custom models managed by dsh-multi-router.
 *
 * The adapter registers one provider route (PROVIDER_ROUTE). Each registry
 * entry routed here maps a logical model id to an upstream model name, an
 * OpenAI-compatible base URL and a credential reference. It implements the
 * public LlmAdapter contract structurally — no `@deepseek-ai/*` value import
 * is needed (attribution is passed in by the runtime).
 */
import { PROVIDER_ROUTE } from './constants.js'
import { repairToolPairing, toChatMessages, toToolDefs } from './messages.js'

const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text', 'thinking']

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const prompt = finite(usage.prompt_tokens ?? usage.input_tokens)
  const completion = finite(usage.completion_tokens ?? usage.output_tokens)
  const cached = finite(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens) ?? 0
  const reasoning = finite(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens)
  if (prompt === undefined && completion === undefined) return undefined
  const out = {
    inputTokens: Math.max(0, (prompt ?? 0) - cached),
    outputTokens: completion ?? 0,
    totalTokens: (prompt ?? 0) + (completion ?? 0),
  }
  if (cached > 0) out.cacheReadTokens = cached
  if (reasoning > 0) out.reasoningTokens = reasoning
  return out
}

const QUOTA_TEXT = /insufficient[\s_-]+quota|quota.*(exceeded|exhausted)|balance.*(exhausted|insufficient)|欠费|余额不足|额度不足|billing/i
const AUTH_TEXT = /invalid[\s_-]*api[\s_-]*key|incorrect api key|unauthori[sz]ed|authentication|invalidapikey|令牌.*(失效|无效)|密钥.*(无效|错误)|鉴权失败/i
const RATE_TEXT = /rate[\s_-]*limit|too many requests|throttl|qps\b|tpm\b|rpm\b|请求.*(频繁|过多)|限流/i
const CONTEXT_TEXT = /context[\s_-]*(length|window)|too (long|large)|maximum context|上下文.*(超|过长)/i
const MODEL_TEXT = /not[\s_-]*found|does not exist|not\s+exist|unsupported model|model_not_found|模型.*(不存在|不支持)/i

/** Map an HTTP-style failure payload to a harness failure code. */
export function classifyHttpFailure(status, bodyText, headers) {
  const text = typeof bodyText === 'string' ? bodyText : ''
  const detail = text.slice(0, 600)
  let code = 'TRANSPORT'
  if (status === 402) code = 'QUOTA'
  else if (status === 401 || status === 403) code = QUOTA_TEXT.test(text) ? 'QUOTA' : 'AUTH'
  else if (status === 429) code = QUOTA_TEXT.test(text) ? 'QUOTA' : 'RATE_LIMIT'
  else if (status === 404) code = MODEL_TEXT.test(text) ? 'INVALID_MODEL' : 'INVALID_REQUEST'
  else if (status === 408 || status === 504) code = 'TIMEOUT'
  else if (status >= 500) code = 'SERVER'
  else if (status === 400 || status === 422) {
    if (CONTEXT_TEXT.test(text)) code = 'CONTEXT_WINDOW_EXCEEDED'
    else if (MODEL_TEXT.test(text)) code = 'INVALID_MODEL'
    else if (AUTH_TEXT.test(text)) code = 'AUTH'
    else if (RATE_TEXT.test(text)) code = 'RATE_LIMIT'
    else if (QUOTA_TEXT.test(text)) code = 'QUOTA'
    else code = 'INVALID_REQUEST'
  }
  const failure = { message: detail.trim() || `HTTP ${status}`, code, status }
  let retryAfter = null
  try {
    const header = headers?.get?.('retry-after')
    if (header) {
      const seconds = Number(header)
      if (Number.isFinite(seconds) && seconds > 0) retryAfter = Math.round(seconds * 1000)
    }
  } catch { /* ignore */ }
  if (retryAfter !== null) failure.providerRetryAfterMs = retryAfter
  return failure
}

/** Map an error object embedded in an HTTP-200 body or SSE frame. */
export function classifyBodyError(error, status = 200) {
  const codeText = typeof error?.code === 'string' || typeof error?.code === 'number'
    ? String(error.code)
    : (typeof error?.type === 'string' ? error.type : '')
  const message = typeof error === 'string'
    ? error
    : String(error?.message ?? error?.msg ?? error?.error_msg ?? JSON.stringify(error ?? {}))
  const text = `${codeText} ${message}`
  let code = 'SERVER'
  if (AUTH_TEXT.test(text)) code = 'AUTH'
  else if (RATE_TEXT.test(text)) code = 'RATE_LIMIT'
  else if (QUOTA_TEXT.test(text)) code = 'QUOTA'
  else if (CONTEXT_TEXT.test(text)) code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (MODEL_TEXT.test(text)) code = 'INVALID_MODEL'
  else if (/invalid|bad[\s_-]*(request|param)|参数/i.test(text)) code = 'INVALID_REQUEST'
  const failure = { message: (message || 'upstream error').slice(0, 600), code, status }
  if (codeText) failure.providerCode = codeText
  return failure
}

function mintToolId() {
  return `call_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
}

class BlockSink {
  constructor(emit) {
    this.emit = emit
    this.nextIndex = 0
    this.open = new Map()
    this.lastToolKey = null
    this.brokenToolCall = false
    this.sawText = false
    this.sawToolCall = false
    this.sawReasoning = false
  }

  slot(key, kind) {
    let block = this.open.get(key)
    if (block) return block
    const index = this.nextIndex++
    block = { index, kind, text: '', args: '', id: '', name: '', emittedStart: false }
    this.open.set(key, block)
    // block-start is emitted lazily so an empty text field never creates a block.
    return block
  }

  ensureStart(block) {
    if (block.emittedStart) return
    block.emittedStart = true
    const blockType = block.kind === 'reasoning' ? 'reasoning' : block.kind === 'tool-call' ? 'tool-call' : 'text'
    this.emit({ type: 'block-start', index: block.index, blockType })
  }

  text(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.sawText = true
    const block = this.slot('text', 'text')
    this.ensureStart(block)
    block.text += delta
    this.emit({ type: 'text-delta', index: block.index, text: delta })
  }

  reasoning(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.sawReasoning = true
    const block = this.slot('reasoning', 'reasoning')
    this.ensureStart(block)
    block.text += delta
    this.emit({ type: 'reasoning-delta', index: block.index, text: delta })
  }

  toolKey(call) {
    if (call && call.index !== undefined && call.index !== null) {
      this.lastToolKey = `c${call.index}`
      return this.lastToolKey
    }
    if (call && typeof call.id === 'string' && call.id !== '') {
      for (const [key, block] of this.open) {
        if (block.kind === 'tool-call' && block.id === call.id) { this.lastToolKey = key; return key }
      }
      this.lastToolKey = `cid:${call.id}`
      return this.lastToolKey
    }
    return this.lastToolKey || 'c0'
  }

  toolStart(key, id, name) {
    this.sawToolCall = true
    const block = this.slot(key, 'tool-call')
    this.ensureStart(block)
    if (id) block.id = id
    if (name) block.name = name
    if (!block.id) block.id = mintToolId()
    this.emit({ type: 'tool-call-delta', index: block.index, id: block.id, ...(block.name ? { name: block.name } : {}), argumentsDelta: '' })
  }

  toolArgs(key, delta) {
    this.sawToolCall = true
    const block = this.slot(key, 'tool-call')
    this.ensureStart(block)
    if (!block.id) block.id = mintToolId()
    if (typeof delta === 'string' && delta !== '') block.args += delta
    this.emit({ type: 'tool-call-delta', index: block.index, id: block.id, ...(block.name ? { name: block.name } : {}), argumentsDelta: delta || '' })
  }

  closeAll() {
    for (const block of this.open.values()) {
      if (block.kind === 'text' && block.text !== '') {
        this.ensureStart(block)
        this.emit({ type: 'block-end', index: block.index, block: { type: 'text', text: block.text } })
      } else if (block.kind === 'reasoning' && block.text !== '') {
        this.ensureStart(block)
        this.emit({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } })
      } else if (block.kind === 'tool-call') {
        this.ensureStart(block)
        const args = block.args === '' ? '{}' : block.args
        let valid = Boolean(block.name)
        try { JSON.parse(args) } catch { valid = false }
        if (!valid) {
          // Never emit a tool-call block whose arguments cannot be executed;
          // the caller turns brokenToolCall into an error finish instead.
          this.brokenToolCall = true
          continue
        }
        this.emit({
          type: 'block-end',
          index: block.index,
          block: { type: 'tool-call', id: block.id || mintToolId(), name: block.name, arguments: args },
        })
      }
    }
    this.open.clear()
  }
}

function reasoningOf(delta) {
  for (const field of REASONING_FIELDS) {
    const value = delta?.[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function finishReason(token) {
  if (token === 'tool_calls' || token === 'tool_use' || token === 'function_call') return { kind: 'tool-calls' }
  if (token === 'length' || token === 'max_tokens' || token === 'max_output_tokens') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

export class OpenAICompatAdapter {
  constructor({ getConfig, resolveKey, fetchImpl, logger, attributionUserAgent, providerRoute = PROVIDER_ROUTE } = {}) {
    this.getConfig = getConfig
    this.resolveKey = resolveKey
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args))
    this.logger = logger
    this.attributionUserAgent = attributionUserAgent || (() => 'deepseek-harness/0.2 (+https://github.com/deepseek-ai/deepseek-harness)')
    this.providerRoute = providerRoute
  }

  providerInfo(provider) {
    return { id: provider, name: '多模型路由（OpenAI 兼容）' }
  }

  /** Let the router own retries/fallback; the generic retry plugin stays out of the way. */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: Object.freeze(['EMPTY_RESPONSE']),
      initialDelayMs: 500,
      maxDelayMs: 1000,
      jitterRatio: 0,
    })
  }

  findEntry(provider, model) {
    const config = this.getConfig()
    return (config?.models || []).find(entry => entry.kind === 'openai' && entry.provider === provider && entry.id === model)
  }

  modelInfo(provider, entry) {
    const info = {
      provider,
      id: entry.id,
      name: entry.name || entry.id,
      inputModalities: Array.isArray(entry.capabilities) && entry.capabilities.includes('vision') ? ['text', 'image'] : ['text'],
      context: { contextWindow: Math.max(1, entry.contextWindow || 131072) },
      defaultMaxTokens: Math.max(1, entry.maxOutput || 16384),
    }
    if (Array.isArray(entry.efforts) && entry.efforts.length > 0) {
      info.reasoning = {
        efforts: entry.efforts.map(id => ({ id, name: id })),
        ...(entry.defaultEffort && entry.efforts.includes(entry.defaultEffort) ? { defaultEffort: entry.defaultEffort } : {}),
      }
    }
    return info
  }

  async listModels(provider) {
    const config = this.getConfig()
    return (config?.models || [])
      .filter(entry => entry.kind === 'openai' && entry.provider === provider && entry.enabled !== false && entry.catalogOnly !== true)
      .map(entry => ({
        provider,
        id: entry.id,
        name: entry.name || entry.id,
        inputModalities: Array.isArray(entry.capabilities) && entry.capabilities.includes('vision') ? ['text', 'image'] : ['text'],
      }))
  }

  async resolveModel(provider, model) {
    const entry = this.findEntry(provider, model)
    if (!entry) throw Object.assign(new Error(`model "${model}" is not configured in dsh-multi-router`), { code: 'INVALID_MODEL' })
    return this.modelInfo(provider, entry)
  }

  async prepareCall(provider, model, signal) {
    const entry = this.findEntry(provider, model)
    if (!entry) throw Object.assign(new Error(`model "${model}" is not configured in dsh-multi-router`), { code: 'INVALID_MODEL' })
    const snapshot = structuredClone(entry)
    return {
      model: this.modelInfo(provider, snapshot),
      stream: options => this.streamWithEntry(options, snapshot),
    }
  }

  /** Used by direct callers (LlmRuntime.stream) without prepareCall. */
  stream(options) {
    const entry = this.findEntry(options.provider, options.model)
    return this.streamWithEntry(options, entry ? structuredClone(entry) : null)
  }

  async resolveCredential(entry) {
    if (!entry.apiKeyRef) return undefined
    try {
      const value = await this.resolveKey(entry.apiKeyRef, { baseUrl: entry.baseUrl })
      return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    } catch {
      return undefined
    }
  }

  buildPayload(entry, options, warnings) {
    const messages = repairToolPairing(options.messages || [])
    const body = {
      model: entry.upstreamModel || entry.id,
      messages: toChatMessages(messages, warnings, { passthroughReasoning: entry.passthroughReasoning === true }),
      stream: true,
      stream_options: { include_usage: true },
    }
    const tools = toToolDefs(options.tools)
    if (tools.length > 0) body.tools = tools
    if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) body.temperature = options.temperature
    if (typeof options.maxTokens === 'number' && options.maxTokens > 0) body.max_tokens = options.maxTokens
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
    if (options.reasoningEffort && Array.isArray(entry.efforts) && entry.efforts.includes(options.reasoningEffort)) {
      body.reasoning_effort = options.reasoningEffort
    }
    if (entry.extraBody && typeof entry.extraBody === 'object' && !Array.isArray(entry.extraBody)) {
      const reserved = new Set(['model', 'messages', 'stream', 'stream_options', 'tools'])
      for (const [key, value] of Object.entries(entry.extraBody)) {
        if (!reserved.has(key)) body[key] = value
      }
    }
    return body
  }

  endpoint(entry) {
    const base = String(entry.baseUrl || '').replace(/\/+$/, '')
    if (!base) throw new Error('baseUrl 未配置')
    return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
  }

  async * streamWithEntry(options, entry) {
    const failure = (code, message, extra = {}) => ({
      type: 'finish',
      reason: { kind: 'error', failure: { code, message: String(message).slice(0, 600), ...extra } },
    })
    if (!entry) {
      yield failure('INVALID_MODEL', `模型 "${options.model}" 不在 dsh-multi-router 注册表中`)
      return
    }
    if (entry.enabled === false) {
      yield failure('INVALID_MODEL', `模型 "${entry.name || entry.id}" 已禁用`)
      return
    }
    if (options.signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } }
      return
    }
    const warnings = []
    const payload = this.buildPayload(entry, options, warnings)
    const key = await this.resolveCredential(entry)
    if (!key) {
      yield failure('MISSING_CREDENTIAL', `模型 "${entry.name || entry.id}" 缺少 API Key：请为密钥引用 ${entry.apiKeyRef || '（未设置）'} 配置值`)
      return
    }
    let url
    try {
      url = this.endpoint(entry)
    } catch (error) {
      yield failure('INVALID_REQUEST', error.message)
      return
    }
    let userAgent = 'deepseek-harness/0.2 (+https://github.com/deepseek-ai/deepseek-harness)'
    try {
      const value = await this.attributionUserAgent()
      if (typeof value === 'string' && value) userAgent = value
    } catch { /* fall back to literal */ }

    let response
    const doFetch = async body => this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        authorization: `Bearer ${key}`,
        'user-agent': userAgent,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })

    try {
      response = await doFetch(payload)
      if ([400, 422].includes(response.status) && typeof response.clone === 'function') {
        const cloneText = await response.clone().text()
        if (/stream_options|include_usage/i.test(cloneText)) {
          // Some OpenAI-compatible servers reject stream_options; retry once without it.
          const { stream_options: _ignored, ...fallbackBody } = payload
          warnings.push('stream_options-retried')
          response = await doFetch(fallbackBody)
        } else if (/reasoning_content/i.test(cloneText) && payload.messages.some(message => message.reasoning_content !== undefined)) {
          // Strict gateways reject reasoning_content on assistant history; drop it and retry once.
          const strippedBody = {
            ...payload,
            messages: payload.messages.map(message => {
              if (message.reasoning_content === undefined) return message
              const { reasoning_content: _ignoredReasoning, ...rest } = message
              return rest
            }),
          }
          warnings.push('reasoning_content-stripped')
          response = await doFetch(strippedBody)
        }
      }
    } catch (error) {
      if (options.signal?.aborted || error?.name === 'AbortError') {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } }
        return
      }
      yield failure('TRANSPORT', error?.message || 'network error')
      return
    }

    if (!response.ok) {
      let text = ''
      try { text = await response.text() } catch { /* ignore */ }
      yield { type: 'finish', reason: { kind: 'error', failure: classifyHttpFailure(response.status, text, response.headers) } }
      return
    }

    const pending = []
    const liveSink = new BlockSink(chunk => { pending.push(chunk) })
    let usage
    let finishToken
    let sawDone = false
    let streamFailure = null

    const handlePayload = parsed => {
      if (streamFailure || parsed === null || typeof parsed !== 'object') return
      if (parsed.error) {
        streamFailure = classifyBodyError(parsed.error, 200)
        return
      }
      // Some servers emit `event: error` frames like {"code":"...","message":"..."}
      // without an `error` wrapper and without any choices/usage fields.
      if (parsed.choices === undefined && parsed.usage === undefined && parsed.object === undefined
        && (parsed.code !== undefined || parsed.type !== undefined || parsed.error_msg !== undefined)) {
        streamFailure = classifyBodyError(parsed, 200)
        return
      }
      if (parsed.usage) usage = mapUsage(parsed.usage) || usage
      for (const choice of parsed.choices || []) {
        const delta = choice.delta || choice.message || {}
        const reasoning = reasoningOf(delta)
        if (reasoning) liveSink.reasoning(reasoning)
        if (typeof delta.content === 'string') liveSink.text(delta.content)
        else if (Array.isArray(delta.content)) {
          for (const part of delta.content) {
            if (part && typeof part.text === 'string') liveSink.text(part.text)
          }
        }
        for (const call of delta.tool_calls || []) {
          const key = liveSink.toolKey(call)
          const name = call.function?.name
          if (typeof name === 'string' && name !== '') liveSink.toolStart(key, call.id || '', name)
          else if (call.id) liveSink.toolStart(key, call.id, '')
          if (call.function?.arguments) liveSink.toolArgs(key, call.function.arguments)
        }
        if (choice.finish_reason) finishToken = choice.finish_reason
      }
    }

    // Drain blocks emitted by the synchronous payload handler so callers see
    // text/reasoning/tool deltas as they arrive instead of after stream end.
    const flush = function* () {
      while (pending.length > 0) yield pending.shift()
    }
    let sawDataLine = false
    const handleLine = function* (line) {
      if (!line.startsWith('data:')) return
      sawDataLine = true
      const data = line.slice(5).trim()
      if (data === '[DONE]') { sawDone = true; return }
      if (!data) return
      try { handlePayload(JSON.parse(data)) } catch { /* ignore malformed SSE frame */ }
      yield* flush()
    }

    try {
      const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
      if (contentType.includes('text/event-stream') && typeof response.body?.getReader === 'function') {
        const reader = response.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let buffer = ''
        let rawText = ''
        let stop = false
        try {
          while (!stop && !streamFailure) {
            const step = await reader.read()
            if (step.done) break
            const decoded = decoder.decode(step.value, { stream: true })
            rawText += decoded
            buffer += decoded
            let newline
            while ((newline = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, newline).replace(/\r$/, '')
              buffer = buffer.slice(newline + 1)
              yield* handleLine(line)
              if (sawDone || streamFailure) { stop = true; break }
            }
          }
          // Flush any multi-byte character split across the last network chunk.
          const tailDecoded = decoder.decode()
          rawText += tailDecoded
          buffer += tailDecoded
          if (!stop && !streamFailure) {
            for (const line of buffer.split(/\r?\n/)) yield* handleLine(line)
          }
          if (!stop && !streamFailure && !sawDataLine && rawText.trim().startsWith('{')) {
            // Some proxies keep the SSE content-type while returning a plain JSON error/body.
            try { handlePayload(JSON.parse(rawText)) } catch { /* leave as empty/truncated response */ }
            yield* flush()
          }
        } finally {
          try { await reader.cancel?.() } catch { /* ignore */ }
        }
      } else {
        const text = await response.text()
        const trimmed = text.trim()
        if (trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
          // Proxy stripped the SSE content-type; parse line by line.
          for (const line of trimmed.split(/\r?\n/)) {
            yield* handleLine(line)
            if (sawDone || streamFailure) break
          }
        } else {
          let parsed
          try { parsed = JSON.parse(trimmed) } catch { parsed = null }
          if (parsed !== null) handlePayload(parsed)
          else if (!streamFailure) streamFailure = { code: 'TRANSPORT', message: '上游返回了无法解析的响应体', status: 200 }
          yield* flush()
        }
      }
    } catch (error) {
      liveSink.closeAll()
      yield* flush()
      if (options.signal?.aborted || error?.name === 'AbortError') {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } }
      } else yield failure('TRANSPORT', error?.message || 'stream interrupted')
      return
    }

    if (streamFailure) {
      liveSink.closeAll()
      yield* flush()
      yield { type: 'finish', reason: { kind: 'error', failure: streamFailure } }
      return
    }

    liveSink.closeAll()
    yield* flush()
    const hasContent = liveSink.sawText || liveSink.sawToolCall || liveSink.sawReasoning
    if (liveSink.brokenToolCall) {
      yield failure('SERVER', '模型返回的 tool_call 参数不是合法 JSON，已拒绝执行')
      return
    }
    if (!hasContent) {
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: '模型返回了空响应' } } }
      return
    }
    if (!finishToken && !sawDone) {
      if (usage) yield { type: 'usage', usage }
      yield failure('TRANSPORT', '上游流提前结束（既没有 finish_reason 也没有 [DONE]）')
      return
    }
    if (usage) yield { type: 'usage', usage }
    yield { type: 'finish', reason: finishReason(finishToken) }
  }
}

export { PROVIDER_ROUTE }
