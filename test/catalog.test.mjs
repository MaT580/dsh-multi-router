import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeConfig } from '../lib/config.js'
import { createRuntime } from '../lib/runtime.js'
import { makeCtx, makeTmpDir, waitFor } from './helpers.mjs'
import {
  apiLabelForEndpoint,
  apiSlugForEndpoint,
  discoverApiModels,
  mergeCatalogModels,
  summarizeCatalog,
} from '../lib/api-catalog.js'

function baseConfig() {
  return normalizeConfig({
    models: [
      { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1-Flash-1214', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      { id: 'qwen-4.0-max', name: 'Qwen 4.0 Max', kind: 'openai', upstreamModel: 'qwen4-max', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyRef: 'AMAZON_BEDROCK_API_KEY' },
      { id: 'glm-5.4', name: 'GLM-5.4', kind: 'openai', upstreamModel: 'glm-5.4', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyRef: 'AMAZON_BEDROCK_API_KEY' },
      { id: 'kimi-k3', name: 'Kimi K3（Moonshot CN）', kind: 'openai', upstreamModel: 'kimi-k3', baseUrl: 'https://api.moonshot.cn/v1', apiKeyRef: 'KIMI_CODING_API_KEY' },
    ],
  })
}

function apiResult(overrides = {}) {
  return {
    id: 'openai:https://dashscope.aliyuncs.com/compatible-mode/v1',
    label: '阿里云',
    slug: 'aliyun',
    kind: 'openai',
    provider: 'dsh-multi-router',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyRef: 'AMAZON_BEDROCK_API_KEY',
    listOk: true,
    authoritative: true,
    listedModelIds: [],
    models: [],
    ...overrides,
  }
}

test('catalog labels map API endpoints to short names and stable slugs', () => {
  assert.equal(apiLabelForEndpoint({ kind: 'builtin', provider: 'deepseek-official' }), '官方')
  assert.equal(apiLabelForEndpoint({ kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }), '阿里云')
  assert.equal(apiLabelForEndpoint({ kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1' }), 'Moonshot')
  assert.equal(apiLabelForEndpoint({ kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }), '智谱')
  assert.equal(apiLabelForEndpoint({ kind: 'openai', baseUrl: 'https://api.deepseek.com' }), '官方')
  assert.equal(apiSlugForEndpoint({ kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', label: '阿里云' }), 'aliyun')
})

test('mergeCatalogModels keeps manual routes, adds only callable catalog entries, and labels their API', () => {
  const config = baseConfig()
  const official = apiResult({
    id: 'builtin:deepseek-official',
    label: '官方',
    slug: 'official',
    kind: 'builtin',
    provider: 'deepseek-official',
    baseUrl: null,
    keyRef: null,
    listedModelIds: ['deepseek-flash', 'deepseek-v4-pro'],
    models: [
      { model: 'deepseek-flash', ok: true, status: 200, latencyMs: 800 },
      { model: 'deepseek-v4-pro', ok: true, status: 200, latencyMs: 1900 },
    ],
  })
  const aliyun = apiResult({
    listedModelIds: ['deepseek-v4.1-flash-1214', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1017', 'qwen4-max', 'glm-5.4', 'qwen-image'],
    models: [
      { model: 'deepseek-v4.1-flash-1214', ok: true, status: 200, latencyMs: 900 },
      { model: 'deepseek-v4-pro', ok: true, status: 200, latencyMs: 2000 },
      { model: 'deepseek-v4.1-flash-1017', ok: true, status: 200, latencyMs: 850 },
      { model: 'qwen4-max', ok: true, status: 200, latencyMs: 2100 },
      { model: 'glm-5.4', ok: true, status: 200, latencyMs: 3000 },
      { model: 'qwen-image', ok: false, status: 400, error: 'not a chat model' },
    ],
  })
  const moonshot = apiResult({
    id: 'openai:https://api.moonshot.cn/v1',
    label: 'Moonshot',
    slug: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    keyRef: 'KIMI_CODING_API_KEY',
    listedModelIds: ['kimi-k3', 'kimi-k2.6'],
    models: [
      { model: 'kimi-k3', ok: true, status: 200, latencyMs: 1500 },
      { model: 'kimi-k2.6', ok: true, status: 200, latencyMs: 1400 },
    ],
  })
  const merged = mergeCatalogModels(config.models, [official, aliyun, moonshot])
  const catalog = merged.models.filter(model => model.catalogOnly)
  // qwen4-max / glm-5.4 / kimi-k3 / both official models already have manual routes.
  assert.deepEqual(catalog.map(model => model.upstreamModel || model.model).sort(), [
    'deepseek-v4-pro',
    'deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-1214',
    'kimi-k2.6',
  ])
  const aliyunFlash = catalog.find(model => (model.upstreamModel || model.model) === 'deepseek-v4.1-flash-1214')
  assert.equal(aliyunFlash.kind, 'openai')
  assert.equal(aliyunFlash.provider, 'dsh-multi-router')
  assert.equal(aliyunFlash.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1')
  assert.equal(aliyunFlash.apiLabel, '阿里云')
  assert.equal(aliyunFlash.catalogOnly, true)
  assert.equal(aliyunFlash.enabled, true)
  const officialPro = catalog.find(model => (model.upstreamModel || model.model) === 'deepseek-v4-pro')
  assert.equal(officialPro.apiLabel, '阿里云')
  assert.notEqual(officialPro.id, 'deepseek-v4-pro')
  // The explicitly configured official route is never rewritten.
  assert.equal(merged.models.find(model => model.id === 'deepseek-v4-pro').kind, 'builtin')
  assert.equal(merged.models.find(model => model.id === 'qwen-4.0-max').catalogOnly, undefined)
  assert.equal(merged.removed, 0)
})

test('refresh disables gone/definitively unavailable catalog routes but keeps transient failures', () => {
  const config = baseConfig()
  const first = apiResult({
    listedModelIds: ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017', 'deepseek-v4-pro'],
    models: [
      { model: 'deepseek-v4.1-flash-1214', ok: true, status: 200, latencyMs: 900 },
      { model: 'deepseek-v4.1-flash-1017', ok: true, status: 200, latencyMs: 850 },
      { model: 'deepseek-v4-pro', ok: true, status: 200, latencyMs: 2000 },
    ],
  })
  let current = mergeCatalogModels(config.models, [first]).models
  assert.equal(current.filter(model => model.catalogOnly && model.enabled).length, 3)

  const second = apiResult({
    listedModelIds: ['deepseek-v4.1-flash-1017', 'deepseek-v4-pro'],
    models: [
      // 400 is definitive: the endpoint refuses the chat call.
      { model: 'deepseek-v4.1-flash-1017', ok: false, status: 400, error: 'model not enabled' },
      // 429 is transient: keep the previously callable route enabled.
      { model: 'deepseek-v4-pro', ok: false, status: 429, error: 'rate limited' },
    ],
  })
  const refreshed = mergeCatalogModels(current, [second])
  current = refreshed.models
  const flash1214 = current.find(model => model.catalogOnly && model.upstreamModel === 'deepseek-v4.1-flash-1214')
  const flash1017 = current.find(model => model.catalogOnly && model.upstreamModel === 'deepseek-v4.1-flash-1017')
  const pro = current.find(model => model.catalogOnly && model.upstreamModel === 'deepseek-v4-pro')
  assert.equal(flash1214.enabled, false, 'model missing from a successful list is disabled')
  assert.equal(flash1017.enabled, false, 'definitive 400 disables the route')
  assert.equal(pro.enabled, true, '429 must not erase a previously working route')
})

test('discoverApiModels lists models, probes minimal chat calls, and reports duplicates per API', async () => {
  const config = baseConfig()
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body, headers: options.headers })
    const method = options.method || 'GET'
    if (method === 'GET' && url.endsWith('/models')) {
      if (url.startsWith('https://dashscope')) {
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-1214' }, { id: 'deepseek-v4-pro' }, { id: 'qwen4-max' }, { id: 'qwen-image' }] }),
        }
      }
      if (url.startsWith('https://api.moonshot.cn')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'kimi-k3' }, { id: 'kimi-k2.6' }] }) }
      }
    }
    if (method === 'POST' && url.endsWith('/chat/completions')) {
      const body = JSON.parse(options.body)
      if (url.startsWith('https://dashscope') && body.model === 'deepseek-v4-pro') {
        return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'model disabled' } }) }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }] }) }
    }
    throw new Error(`unexpected request ${method} ${url}`)
  }
  const ctx = {
    llm: {
      async listModels(provider) {
        assert.equal(provider, 'deepseek-official')
        return [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }]
      },
    },
  }
  const progress = []
  const result = await discoverApiModels({
    config: { models: config.models },
    ctx,
    providers: [
      { id: 'deepseek-official', name: 'DeepSeek' },
      { id: 'dsh-multi-router', name: 'router' },
    ],
    fetchImpl,
    resolveKey: async ref => ({ AMAZON_BEDROCK_API_KEY: 'dash-key', KIMI_CODING_API_KEY: 'kimi-key' }[ref] || ''),
    probeBuiltin: async entry => ({ failure: entry.model === 'deepseek-v4-pro' ? null : null }),
    verify: true,
    now: () => 1700000000000,
    onProgress: p => progress.push(p),
  })
  assert.equal(result.apis.length, 3)
  const byLabel = Object.fromEntries(result.apis.map(api => [api.label, api]))
  assert.deepEqual(Object.keys(byLabel).sort(), ['Moonshot', '官方', '阿里云'].sort())
  const official = byLabel['官方']
  assert.equal(official.kind, 'builtin')
  assert.equal(official.listOk, true)
  assert.equal(official.authoritative, true)
  assert.deepEqual(official.models.map(item => item.model).sort(), ['deepseek-flash', 'deepseek-v4-pro'])
  const aliyun = byLabel['阿里云']
  assert.equal(aliyun.listOk, true)
  assert.equal(aliyun.authoritative, true)
  assert.equal(aliyun.skippedNonChat, 1, 'qwen-image is filtered out')
  assert.equal(aliyun.models.find(item => item.model === 'deepseek-v4-pro').ok, false)
  assert.equal(aliyun.models.find(item => item.model === 'deepseek-v4.1-flash-1214').ok, true)
  const moonshot = byLabel['Moonshot']
  assert.deepEqual(moonshot.models.map(item => item.model).sort(), ['kimi-k2.6', 'kimi-k3'])
  assert.ok(progress.some(p => p.phase === 'probing' && p.total === 7))
  // Builtin probes go through ctx.llm.stream; HTTP probes cover 3 DashScope + 2 Moonshot models.
  const chatCalls = calls.filter(call => call.url.endsWith('/chat/completions'))
  assert.equal(chatCalls.length, 5)
  assert.equal(chatCalls[0].method, 'POST')
  assert.ok(chatCalls.every(call => call.body.includes('"max_tokens":8')))
  const summary = summarizeCatalog(result)
  assert.equal(summary.generatedAt, result.generatedAt)
  assert.equal(summary.apis.find(api => api.label === '阿里云').callableCount, 2)
  assert.equal(summary.apis.find(api => api.label === '阿里云').failedCount, 1)
})

test('runtime catalog refresh persists results and adds callable discovered routes to the registry', async () => {
  const dir = makeTmpDir()
  const env = makeCtx()
  const logger = { info() {}, warn() {}, debug() {}, error() {} }
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || 'GET') === 'GET' && url === 'https://api.example.test/v1/models') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }) }
    }
    if ((options.method || 'GET') === 'POST' && url === 'https://api.example.test/v1/chat/completions') {
      const body = JSON.parse(options.body)
      if (body.model === 'm2') return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'no such model' } }) }
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }] }) }
    }
    throw new Error(`unexpected ${url}`)
  }
  const runtime = createRuntime({
    ctx: env.ctx,
    options: { dataDir: dir, logger, now: () => 1700000000000, fetchImpl },
  })
  try {
    runtime.configStore.update({
      models: [
        { id: 'ds-flash', name: 'DeepSeek Flash', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-flash' },
        { id: 'test-manual', name: 'Test Manual', kind: 'openai', upstreamModel: 'm0', baseUrl: 'https://api.example.test/v1', apiKeyRef: 'AMAZON_BEDROCK_API_KEY' },
      ],
    })
    const job = runtime.startCatalogRefresh({ verify: true })
    assert.equal(job.running, true)
    const finished = await waitFor(async () => {
      const state = await runtime.buildState()
      return Boolean(state.apiCatalog && state.apiCatalog.job && state.apiCatalog.job.running === false)
    }, { timeoutMs: 6000 })
    assert.equal(finished, true, 'catalog job should finish')
    const state = await runtime.buildState()
    assert.equal(state.apiCatalog.job.phase, 'done')
    assert.equal(state.apiCatalog.generatedAt, new Date(1700000000000).toISOString())
    assert.equal(state.apiCatalog.apis.length, 2)
    assert.equal(state.apiCatalog.apis.find(api => api.label === '官方').callableCount, 1)
    const aliyunLike = state.apiCatalog.apis.find(api => api.baseUrl === 'https://api.example.test/v1')
    assert.equal(aliyunLike.callableCount, 1)
    const catalogModels = state.config.models.filter(model => model.catalogOnly)
    assert.equal(catalogModels.length, 1)
    assert.equal(catalogModels[0].upstreamModel, 'm1')
    assert.equal(catalogModels[0].apiLabel, 'api.example.test')
    assert.equal(catalogModels[0].id.startsWith('api-api-example-test--'), true)
    // Manual models keep working and are not marked as catalog entries.
    assert.equal(state.config.models.find(model => model.id === 'test-manual').catalogOnly, undefined)
    assert.equal(fs.existsSync(path.join(dir, 'api-catalog.json')), true)
  } finally {
    runtime.dispose()
  }
})
