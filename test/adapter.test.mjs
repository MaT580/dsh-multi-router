import test from 'node:test'
import assert from 'node:assert/strict'
import {
  OpenAICompatAdapter, classifyBodyError, classifyHttpFailure, mapUsage,
} from '../lib/openai-adapter.js'
import { PROVIDER_ROUTE } from '../lib/constants.js'
import { jsonResponse, sseResponse } from './helpers.mjs'

const frame = obj => `data: ${JSON.stringify(obj)}\n\n`
const chunk = (delta, finishReason, extra = {}) => ({
  id: 'chatcmpl-test', object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finishReason === undefined ? null : finishReason }],
  ...extra,
})

function makeEntry(overrides = {}) {
  return {
    id: 'qwen-4.0-max', name: 'Qwen 4.0 Max', kind: 'openai', provider: PROVIDER_ROUTE, model: 'qwen-4.0-max',
    upstreamModel: 'qwen4-max', baseUrl: 'https://example.test/v1', apiKeyRef: 'AMAZON_BEDROCK_API_KEY',
    enabled: true, capabilities: ['ppt', 'vision'], contextWindow: 262144, maxOutput: 32768,
    efforts: [], defaultEffort: null, ...overrides,
  }
}

function makeAdapter(entry, fetchImpl, key = 'test-key') {
  const adapter = new OpenAICompatAdapter({
    getConfig: () => ({ models: [entry] }),
    resolveKey: async ref => (ref === 'MISSING_KEY' ? undefined : key),
    fetchImpl: fetchImpl || (async () => { throw new Error('fetch not mocked') }),
  })
  return adapter
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

async function runStream(adapter, entry, messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], extra = {}) {
  const prepared = await adapter.prepareCall(PROVIDER_ROUTE, entry.id)
  const options = { provider: PROVIDER_ROUTE, model: entry.id, messages, ...extra }
  return collect(prepared.stream(options))
}

test('mapUsage maps OpenAI usage including cache and reasoning tokens', () => {
  const usage = mapUsage({
    prompt_tokens: 100, completion_tokens: 30, total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 7 },
  })
  assert.deepEqual(usage, { inputTokens: 60, outputTokens: 30, totalTokens: 130, cacheReadTokens: 40, reasoningTokens: 7 })
  assert.equal(mapUsage(null), undefined)
  assert.equal(mapUsage({}), undefined)
  assert.deepEqual(mapUsage({ prompt_tokens: 10, completion_tokens: 5 }), { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
})

test('classifyHttpFailure maps provider errors to harness failure codes', () => {
  assert.equal(classifyHttpFailure(429, '{"error":{"message":"rate limit exceeded"}}').code, 'RATE_LIMIT')
  assert.equal(classifyHttpFailure(429, '{"error":{"message":"insufficient quota"}}').code, 'QUOTA')
  assert.equal(classifyHttpFailure(402, '{"error":{"message":"Insufficient Balance"}}').code, 'QUOTA')
  assert.equal(classifyHttpFailure(401, '{"error":{"message":"invalid api key"}}').code, 'AUTH')
  assert.equal(classifyHttpFailure(403, '{"error":{"message":"余额不足"}}').code, 'QUOTA')
  assert.equal(classifyHttpFailure(403, '{"error":{"message":"forbidden"}}').code, 'AUTH')
  assert.equal(classifyHttpFailure(404, '{"error":{"message":"Model not exist."}}').code, 'INVALID_MODEL')
  assert.equal(classifyHttpFailure(400, '{"error":{"message":"maximum context length exceeded"}}').code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifyHttpFailure(422, '{"error":{"message":"Unknown parameter: stream_options"}}').code, 'INVALID_REQUEST')
  assert.equal(classifyHttpFailure(500, 'oops').code, 'SERVER')
  assert.equal(classifyHttpFailure(504, 'timeout').code, 'TIMEOUT')
  assert.equal(classifyHttpFailure(418, 'teapot').code, 'TRANSPORT')
  const withRetry = classifyHttpFailure(429, 'slow down', { get: name => name === 'retry-after' ? '3' : null })
  assert.equal(withRetry.providerRetryAfterMs, 3000)
})

test('classifyBodyError maps HTTP-200 embedded error payloads', () => {
  assert.equal(classifyBodyError({ code: 'InvalidApiKey', message: 'bad key' }).code, 'AUTH')
  assert.equal(classifyBodyError({ message: 'Too many requests' }).code, 'RATE_LIMIT')
  assert.equal(classifyBodyError({ message: '账户余额不足' }).code, 'QUOTA')
  assert.equal(classifyBodyError({ message: 'Model not found' }).code, 'INVALID_MODEL')
  assert.equal(classifyBodyError({ message: 'maximum context length exceeded' }).code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(classifyBodyError({ message: 'bad parameter' }).code, 'INVALID_REQUEST')
  assert.equal(classifyBodyError({ message: 'internal exploded' }).code, 'SERVER')
  assert.equal(classifyBodyError('boom').message, 'boom')
})

test('adapter advertises and resolves models with provider metadata', async () => {
  const entry = makeEntry()
  const adapter = makeAdapter(entry)
  assert.equal(adapter.providerInfo(PROVIDER_ROUTE).id, PROVIDER_ROUTE)
  assert.ok(adapter.providerInfo(PROVIDER_ROUTE).name.length > 0)
  const policy = adapter.providerRetryPolicy()
  assert.equal(policy.maxRetries, 0)
  const models = await adapter.listModels(PROVIDER_ROUTE)
  assert.equal(models.length, 1)
  assert.equal(models[0].id, entry.id)
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])
  const info = await adapter.resolveModel(PROVIDER_ROUTE, entry.id)
  assert.equal(info.provider, PROVIDER_ROUTE)
  assert.equal(info.context.contextWindow, 262144)
  await assert.rejects(() => adapter.resolveModel(PROVIDER_ROUTE, 'nope'), err => err.code === 'INVALID_MODEL')
})

test('adapter streams text, reasoning, tool calls, usage and finish incrementally', async () => {
  const frames = [
    frame(chunk({ reasoning_content: '先想' })),
    frame(chunk({ content: '你' })),
    // Split one SSE line across two network chunks.
    frame(chunk({ content: '好' })).slice(0, 25),
    frame(chunk({ content: '好' })).slice(25),
    frame(chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] })),
    frame(chunk({ tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] })),
    frame(chunk({}, 'tool_calls', {
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 7 } },
    })),
    'data: [DONE]\n\n',
  ]
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return sseResponse(frames)
  }
  const entry = makeEntry()
  const adapter = makeAdapter(entry, fetchImpl)
  const chunks = await runStream(adapter, entry, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], {
    tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions')
  assert.equal(calls[0].init.headers.authorization, 'Bearer test-key')
  assert.ok(String(calls[0].init.headers['user-agent']).length > 0)
  assert.equal(calls[0].body.model, 'qwen4-max')
  assert.equal(calls[0].body.stream, true)
  assert.deepEqual(calls[0].body.stream_options, { include_usage: true })
  assert.equal(calls[0].body.tools[0].function.name, 'get_weather')

  const starts = chunks.filter(c => c.type === 'block-start')
  assert.deepEqual(starts.map(c => [c.index, c.blockType]), [[0, 'reasoning'], [1, 'text'], [2, 'tool-call']])
  const reasoningDeltas = chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text)
  assert.deepEqual(reasoningDeltas, ['先想'])
  const textDeltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text)
  assert.deepEqual(textDeltas, ['你', '好'])
  const toolDeltas = chunks.filter(c => c.type === 'tool-call-delta')
  assert.ok(toolDeltas.length >= 2)
  assert.equal(toolDeltas[0].id, 'call_1')
  assert.equal(toolDeltas[0].name, 'get_weather')
  assert.equal(toolDeltas.map(c => c.argumentsDelta).join(''), '{"city":"北京"}')
  const ends = chunks.filter(c => c.type === 'block-end')
  assert.deepEqual(ends.map(c => c.block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(ends[0].block.text, '先想')
  assert.equal(ends[1].block.text, '你好')
  assert.deepEqual(ends[2].block, { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"北京"}' })
  const usage = chunks.find(c => c.type === 'usage')
  assert.deepEqual(usage.usage, { inputTokens: 60, outputTokens: 30, totalTokens: 130, cacheReadTokens: 40, reasoningTokens: 7 })
  const finish = chunks[chunks.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('adapter emits first delta before the upstream stream finishes', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(frame(chunk({ content: '流' }))))
      await gate
      controller.enqueue(encoder.encode(frame(chunk({ content: '式' }, 'stop'))))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const entry = makeEntry()
  const adapter = makeAdapter(entry, fetchImpl)
  const prepared = await adapter.prepareCall(PROVIDER_ROUTE, entry.id)
  const iterator = prepared.stream({ provider: PROVIDER_ROUTE, model: entry.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  const timeout = ms => new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))
  const first = await Promise.race([iterator.next(), timeout(1000)])
  const second = await Promise.race([iterator.next(), timeout(1000)])
  assert.equal(first.value.type, 'block-start')
  assert.equal(second.value.type, 'text-delta')
  assert.equal(second.value.text, '流')
  release()
  const rest = []
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value)
  assert.ok(rest.some(c => c.type === 'block-end' && c.block.text === '流式'))
  assert.equal(rest[rest.length - 1].reason.kind, 'stop')
})

test('adapter closes open blocks and finishes aborted on signal abort', async () => {
  const encoder = new TextEncoder()
  const controllerRef = {}
  const ac = new AbortController()
  const stream = new ReadableStream({
    start(controller) {
      controllerRef.current = controller
      controller.enqueue(encoder.encode(frame(chunk({ content: '中' }))))
    },
  })
  const fetchImpl = async (url, init) => {
    init.signal.addEventListener('abort', () => {
      try { controllerRef.current.error(new DOMException('aborted', 'AbortError')) } catch { /* already closed */ }
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const entry = makeEntry()
  const adapter = makeAdapter(entry, fetchImpl)
  const prepared = await adapter.prepareCall(PROVIDER_ROUTE, entry.id)
  const iterator = prepared.stream({ provider: PROVIDER_ROUTE, model: entry.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], signal: ac.signal })
  const first = await iterator.next()
  const second = await iterator.next()
  assert.equal(first.value.type, 'block-start')
  assert.equal(second.value.type, 'text-delta')
  ac.abort()
  const rest = []
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value)
  const end = rest.find(c => c.type === 'block-end')
  assert.ok(end, 'open text block must be closed on abort')
  assert.equal(end.block.text, '中')
  const finish = rest[rest.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'aborted')
  assert.equal(finish.reason.failure.code, 'ABORTED')
})

test('adapter maps HTTP 429 with retry-after and HTTP-200 error frames', async () => {
  const entry = makeEntry()
  const rateLimitFetch = async () => jsonResponse({ error: { message: 'rate limit exceeded' } }, { status: 429, headers: { 'retry-after': '2' } })
  const limited = await runStream(makeAdapter(entry, rateLimitFetch), entry)
  assert.equal(limited.length, 1)
  assert.equal(limited[0].type, 'finish')
  assert.equal(limited[0].reason.kind, 'error')
  assert.equal(limited[0].reason.failure.code, 'RATE_LIMIT')
  assert.equal(limited[0].reason.failure.providerRetryAfterMs, 2000)

  const errorFrame = 'data: {"error":{"code":"InvalidApiKey","message":"bad key"}}\n\ndata: [DONE]\n\n'
  const authFetch = async () => sseResponse([errorFrame])
  const auth = await runStream(makeAdapter(entry, authFetch), entry)
  const finish = auth[auth.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AUTH')
})

test('adapter handles JSON responses without SSE content-type, empty and truncated streams', async () => {
  const entry = makeEntry()
  const jsonFetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'hello json' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  }), { status: 200, headers: {} })
  const jsonChunks = await runStream(makeAdapter(entry, jsonFetch), entry)
  assert.ok(jsonChunks.some(c => c.type === 'block-end' && c.block.text === 'hello json'))
  assert.equal(jsonChunks[jsonChunks.length - 1].reason.kind, 'stop')

  const emptyFetch = async () => sseResponse([frame(chunk({}, 'stop')), 'data: [DONE]\n\n'])
  const empty = await runStream(makeAdapter(entry, emptyFetch), entry)
  assert.equal(empty[empty.length - 1].reason.kind, 'error')
  assert.equal(empty[empty.length - 1].reason.failure.code, 'EMPTY_RESPONSE')

  const truncatedFetch = async () => sseResponse([frame(chunk({ content: '部分' }))])
  const truncated = await runStream(makeAdapter(entry, truncatedFetch), entry)
  assert.equal(truncated[truncated.length - 1].type, 'finish')
  assert.equal(truncated[truncated.length - 1].reason.kind, 'error')
  assert.equal(truncated[truncated.length - 1].reason.failure.code, 'TRANSPORT')
})

test('adapter rejects broken tool calls instead of returning executable blocks', async () => {
  const failFetch = async () => sseResponse([
    frame(chunk({ tool_calls: [{ index: 0, id: 'bad_1', type: 'function', function: { name: 'foo', arguments: '{"a":' } }] })),
    frame(chunk({}, 'tool_calls')),
    'data: [DONE]\n\n',
  ])
  const entry = makeEntry()
  const chunks = await runStream(makeAdapter(entry, failFetch), entry)
  assert.equal(chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').length, 0)
  const finish = chunks[chunks.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'SERVER')
})

test('adapter retries once without stream_options on HTTP 400/422 and reports missing credentials', async () => {
  const entry = makeEntry()
  const requests = []
  const retryFetch = async (url, init) => {
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) return jsonResponse({ error: { message: 'Unsupported parameter: stream_options' } }, { status: 400 })
    return sseResponse([frame(chunk({ content: 'ok' }, 'stop')), 'data: [DONE]\n\n'])
  }
  const chunks = await runStream(makeAdapter(entry, retryFetch), entry)
  assert.equal(requests.length, 2)
  assert.ok(requests[0].stream_options)
  assert.equal(requests[1].stream_options, undefined)
  assert.ok(chunks.some(c => c.type === 'block-end' && c.block.text === 'ok'))

  const missingEntry = makeEntry({ apiKeyRef: 'MISSING_KEY' })
  let fetchCalled = false
  const missingFetch = async () => { fetchCalled = true; return sseResponse([]) }
  const missing = await runStream(makeAdapter(missingEntry, missingFetch), missingEntry)
  assert.equal(fetchCalled, false)
  assert.equal(missing[missing.length - 1].reason.failure.code, 'MISSING_CREDENTIAL')
})

test('adapter cancels the upstream reader on early consumer termination', async () => {
  let cancelled = false
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(frame(chunk({ content: 'a' }))))
      controller.enqueue(encoder.encode(frame(chunk({ content: 'b' }))))
    },
    cancel() { cancelled = true },
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const entry = makeEntry()
  const adapter = makeAdapter(entry, fetchImpl)
  const prepared = await adapter.prepareCall(PROVIDER_ROUTE, entry.id)
  const iterator = prepared.stream({ provider: PROVIDER_ROUTE, model: entry.id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  await iterator.next()
  await iterator.next()
  await iterator.return()
  assert.equal(cancelled, true, 'reader.cancel must run when the consumer stops early')
})

test('adapter handles SSE content-type with a plain JSON error body and top-level error frames', async () => {
  const entry = makeEntry()
  const jsonErrorFetch = async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const jsonError = await runStream(makeAdapter(entry, jsonErrorFetch), entry)
  let finish = jsonError[jsonError.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AUTH')

  const topLevelErrorFetch = async () => sseResponse(['data: {"code":"invalid_api_key","message":"bad key"}\n\n'])
  const topLevel = await runStream(makeAdapter(entry, topLevelErrorFetch), entry)
  finish = topLevel[topLevel.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AUTH')
})

test('adapter closes open blocks before an error finish after partial content', async () => {
  const fetchImpl = async () => sseResponse([
    frame(chunk({ content: '部分' })),
    'data: {"error":{"code":"invalid_api_key","message":"bad key"}}\n\n',
  ])
  const entry = makeEntry()
  const chunks = await runStream(makeAdapter(entry, fetchImpl), entry)
  const end = chunks.find(c => c.type === 'block-end' && c.block.type === 'text')
  assert.ok(end, 'open text block must be closed on embedded error')
  assert.equal(end.block.text, '部分')
  const finish = chunks[chunks.length - 1]
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.failure.code, 'AUTH')
})

test('extraBody cannot override reserved chat-completions fields', async () => {
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body))
    return sseResponse([frame(chunk({ content: 'ok' }, 'stop')), 'data: [DONE]\n\n'])
  }
  const entry = makeEntry({ extraBody: { stream: false, model: 'hacked', messages: [], enable_thinking: false, temperature: 0.1 } })
  const chunks = await runStream(makeAdapter(entry, fetchImpl), entry)
  assert.equal(bodies[0].stream, true)
  assert.equal(bodies[0].model, 'qwen4-max')
  assert.equal(bodies[0].messages.length, 1)
  assert.equal(bodies[0].enable_thinking, false)
  assert.equal(bodies[0].temperature, 0.1)
  assert.equal(chunks[chunks.length - 1].reason.kind, 'stop')
})

test('adapter retries once without reasoning_content when a gateway rejects it', async () => {
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body))
    if (bodies.length === 1) {
      return jsonResponse({ error: { message: 'Unknown field: reasoning_content' } }, { status: 400 })
    }
    return sseResponse([frame(chunk({ content: 'ok' }, 'stop')), 'data: [DONE]\n\n'])
  }
  const entry = makeEntry({ passthroughReasoning: true })
  const messages = [
    { role: 'assistant', content: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hello' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  const chunks = await runStream(makeAdapter(entry, fetchImpl), entry, messages)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].messages[0].reasoning_content, 'think')
  assert.equal(bodies[1].messages[0].reasoning_content, undefined)
  assert.ok(chunks.some(c => c.type === 'block-end' && c.block.text === 'ok'))
})

test('adapter payload passes reasoning_content only when the model opts in', async () => {
  const messages = [
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'thinking' },
      { type: 'text', text: 'ok' },
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' },
    ] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body))
    return sseResponse([frame(chunk({ content: 'done' }, 'stop')), 'data: [DONE]\n\n'])
  }
  const entry = makeEntry({ passthroughReasoning: true })
  await runStream(makeAdapter(entry, fetchImpl), entry, messages)
  assert.equal(bodies[0].messages[0].reasoning_content, 'thinking')
  assert.equal(bodies[0].messages[0].tool_calls[0].id, 'c1')
  const entry2 = makeEntry({ id: 'other-model', upstreamModel: 'other', passthroughReasoning: false })
  await runStream(makeAdapter(entry2, fetchImpl), entry2, messages)
  assert.equal(bodies[1].messages[0].reasoning_content, undefined)
})
