/**
 * API model discovery and catalog helpers for dsh-multi-router.
 *
 * The catalog answers one question before model selection: which chat models
 * can actually be called through each configured API endpoint right now?
 * Discovery first lists each endpoint's models, then sends one minimal chat
 * request per candidate. Only callable chat models become `catalogOnly` model
 * entries; those entries are available for explicit choices (policies,
 * overrides, rules, task chains) but never enter automatic weighted routing.
 */
import { PROVIDER_ROUTE } from './constants.js'

const NON_CHAT_NAME = /(tts|asr|speech|embedding|embed|rerank|realtime|livetranslate|s2s|image|wan2|z-image|video|omni-flash-realtime|audio)/i
const API_PROBE_TIMEOUT_MS = 25000
const API_LIST_TIMEOUT_MS = 15000
const PROBE_CONCURRENCY = 6

/** Host -> short API label used after a duplicated model name. */
export function apiLabelForEndpoint({ kind, provider, baseUrl, providerName } = {}) {
  if (kind !== 'openai') {
    if (provider === 'deepseek-official') return '官方'
    return providerName || provider || '内置'
  }
  let host = ''
  try { host = new URL(String(baseUrl || '')).hostname.toLowerCase() } catch { host = '' }
  if (!host) return 'API'
  if (host === 'dashscope.aliyuncs.com' || host.endsWith('.aliyuncs.com')) return '阿里云'
  if (host === 'api.moonshot.cn' || host.endsWith('.moonshot.cn')) return 'Moonshot'
  if (host === 'open.bigmodel.cn' || host.endsWith('.bigmodel.cn')) return '智谱'
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return '官方'
  if (host === 'api.openai.com') return 'OpenAI'
  return host
}

function slugify(value, fallback = 'api') {
  const slug = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || fallback
}

/** Short stable API slug used in generated catalog model ids. */
export function apiSlugForEndpoint({ kind, provider, baseUrl, label } = {}) {
  const apiLabel = label || apiLabelForEndpoint({ kind, provider, baseUrl })
  const byLabel = {
    '官方': 'official',
    '阿里云': 'aliyun',
    'Moonshot': 'moonshot',
    '智谱': 'zhipu',
    'OpenAI': 'openai',
  }
  if (byLabel[apiLabel]) return byLabel[apiLabel]
  let host = ''
  try { host = new URL(String(baseUrl || '')).hostname.toLowerCase() } catch { host = '' }
  return slugify(host || apiLabel || provider, 'api')
}

export function apiIdForEndpoint({ kind, provider, baseUrl } = {}) {
  if (kind !== 'openai') return `builtin:${provider || 'unknown'}`
  return `openai:${normalizeBaseUrl(baseUrl)}`
}

export function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '')
}

/** API label for one configured model entry (manual or catalog-discovered). */
export function apiLabelForModel(model = {}) {
  if (model.apiLabel) return model.apiLabel
  return apiLabelForEndpoint({
    kind: model.kind === 'openai' ? 'openai' : 'builtin',
    provider: model.provider,
    baseUrl: model.baseUrl,
  })
}

export function isNonChatModel(modelId) {
  return NON_CHAT_NAME.test(String(modelId || ''))
}

export function guessCapabilities(modelId) {
  const text = String(modelId || '')
  const caps = []
  if (/(coder|code)/i.test(text)) caps.push('coding')
  if (/(vision|(^|[-_])vl([-_]|$)|\bomni\b)/i.test(text)) caps.push('vision')
  if (/(reason|thinking|r1\b|\bpro\b|\bmax\b)/i.test(text)) caps.push('reasoning')
  if (/(flash|mini|fast|turbo|speed)/i.test(text)) caps.push('speed')
  if (/(long|1m|128k)/i.test(text)) caps.push('long-context')
  return [...new Set(caps)]
}

function routeKey(apiId, model) {
  return `${apiId}\u0000${model}`
}

function manualRouteKeys(model) {
  if (!model || model.catalogOnly) return []
  if (model.kind === 'openai') {
    if (!model.baseUrl) return []
    const apiId = apiIdForEndpoint({ kind: 'openai', baseUrl: model.baseUrl })
    return [routeKey(apiId, model.upstreamModel || model.model || model.id)]
  }
  const apiId = apiIdForEndpoint({ kind: 'builtin', provider: model.provider })
  return [routeKey(apiId, model.model || model.id)]
}

function uniqueCatalogId(base, reserved) {
  let candidate = base
  let n = 2
  while (reserved.has(candidate)) {
    candidate = `${base}-${n}`
    n += 1
  }
  reserved.add(candidate)
  return candidate
}

function catalogFieldsForApi(api) {
  const isOpenai = api.kind === 'openai'
  return {
    kind: isOpenai ? 'openai' : 'builtin',
    provider: isOpenai ? PROVIDER_ROUTE : api.provider,
    ...(isOpenai
      ? { upstreamModel: api.model, baseUrl: api.baseUrl, apiKeyRef: api.keyRef || '', endpoint: api.baseUrl }
      : {}),
  }
}

/**
 * Merge discovery results into the model registry.
 *
 * - Existing manual models are never rewritten.
 * - A callable (api, model) route that already has a manual model does not
 *   create a duplicate catalog entry.
 * - New callable routes become `catalogOnly` + enabled model entries.
 * - Previously catalog-discovered routes are disabled only when a successful
 *   model list proves the route is gone, or the API answered with a definitive
 *   "model unavailable" status. Transient failures keep the previous state.
 */
export function mergeCatalogModels(existingModels = [], apis = []) {
  const models = Array.isArray(existingModels) ? existingModels : []
  const apiList = Array.isArray(apis) ? apis : []
  const manual = models.filter(model => model && !model.catalogOnly)
  const manualKeys = new Set(manual.flatMap(manualRouteKeys))
  const apiById = new Map(apiList.map(api => [api.id, api]))
  const callable = new Map()
  for (const api of apiList) {
    for (const item of api.models || []) {
      if (!item || !item.ok || isNonChatModel(item.model)) continue
      callable.set(routeKey(api.id, item.model), { api, item })
    }
  }

  const next = []
  const emitted = new Set()
  const reserved = new Set(manual.map(model => model.id))
  let added = 0
  let updated = 0
  let disabled = 0
  let removed = 0

  function shouldDisable(api, modelId) {
    if (!api || api.authoritative !== true) return false
    const listed = new Set(api.listedModelIds || [])
    if (!listed.has(modelId)) return true
    const item = (api.models || []).find(entry => entry.model === modelId)
    if (!item || item.ok) return false
    const status = Number(item.status || 0)
    // 400/401/403/404/405/422 mean the endpoint answered definitively that the
    // model cannot be called. Timeouts, transport errors, 429 and 5xx are
    // transient and must not erase a previously working model.
    return [400, 401, 403, 404, 405, 422].includes(status)
  }

  function emitUpdated(existing, api, model) {
    const base = catalogFieldsForApi({ ...api, model })
    const merged = {
      ...existing,
      ...base,
      name: existing.name || model,
      enabled: true,
      catalogOnly: true,
      catalogCallable: true,
      apiId: api.id,
      apiLabel: api.label,
      notes: existing.notes || `API 自动发现（${api.label}）；仅用于策略/规则/Agent 覆盖等显式选择，不参与自动评分。`,
    }
    // Keep an already-recorded measured latency; update it only when the
    // existing entry has none.
    if (existing.latencyMs == null || existing.latencyMs === 1500) {
      const item = (api.models || []).find(entry => entry.model === model)
      if (item && Number.isFinite(item.latencyMs)) merged.latencyMs = item.latencyMs
    }
    return merged
  }

  for (const model of models) {
    if (!model) continue
    if (!model.catalogOnly) {
      next.push(model)
      continue
    }
    const api = apiById.get(model.apiId)
    const apiModel = model.upstreamModel || model.model || model.id
    const key = routeKey(model.apiId, apiModel)
    if (manualKeys.has(key)) {
      removed += 1
      continue
    }
    const hit = callable.get(key)
    if (hit) {
      const merged = emitUpdated(model, hit.api, apiModel)
      next.push(merged)
      emitted.add(key)
      reserved.add(merged.id)
      updated += 1
      continue
    }
    if (shouldDisable(api, apiModel)) {
      if (model.enabled !== false) disabled += 1
      next.push({ ...model, enabled: false, catalogCallable: false })
      reserved.add(model.id)
      continue
    }
    next.push(model)
    reserved.add(model.id)
  }

  for (const api of apiList) {
    for (const item of api.models || []) {
      if (!item || !item.ok || isNonChatModel(item.model)) continue
      const key = routeKey(api.id, item.model)
      if (manualKeys.has(key) || emitted.has(key)) continue
      if (next.some(model => routeKey(model.apiId, model.upstreamModel || model.model || model.id) === key)) continue
      const base = `api-${slugify(api.slug || api.label || api.id, 'api')}--${slugify(item.model, 'model')}`
      const id = uniqueCatalogId(base, reserved)
      const fields = catalogFieldsForApi({ ...api, model: item.model })
      const entry = {
        id,
        name: item.model,
        ...fields,
        enabled: true,
        capabilities: guessCapabilities(item.model),
        quality: 70,
        contextWindow: 131072,
        maxOutput: 16384,
        costIn: 1,
        costOut: 4,
        latencyMs: Number.isFinite(item.latencyMs) ? item.latencyMs : 1500,
        efforts: [],
        limits: { rpm: null, tpm: null, max_concurrency: null },
        stream: true,
        timeoutMs: 60000,
        firstTokenTimeoutMs: 30000,
        catalogOnly: true,
        catalogCallable: true,
        apiId: api.id,
        apiLabel: api.label,
        notes: `API 自动发现（${api.label}）；仅用于策略/规则/Agent 覆盖等显式选择，不参与自动评分。`,
      }
      next.push(entry)
      emitted.add(key)
      added += 1
    }
  }

  return { models: next, added, updated, disabled, removed }
}

/** Compact, secret-free catalog summary returned by the state API. */
export function summarizeCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.apis)) {
    return { generatedAt: catalog?.generatedAt || null, apis: [] }
  }
  return {
    generatedAt: catalog.generatedAt || null,
    apis: catalog.apis.map(api => {
      const items = Array.isArray(api.models) ? api.models : []
      const callable = items.filter(item => item && item.ok && !isNonChatModel(item.model))
      return {
        id: api.id,
        label: api.label,
        slug: api.slug,
        kind: api.kind,
        provider: api.provider,
        baseUrl: api.baseUrl || null,
        providerName: api.providerName || null,
        keyRef: api.keyRef || null,
        listOk: api.listOk !== false,
        authoritative: api.authoritative === true,
        status: api.status ?? null,
        listedCount: api.listedCount ?? (api.listedModelIds || []).length,
        skippedNonChat: api.skippedNonChat || 0,
        callableCount: callable.length,
        failedCount: items.length - callable.length,
        error: api.error || null,
        checkedAt: api.checkedAt || null,
        models: callable.map(item => ({ model: item.model, latencyMs: item.latencyMs ?? null })),
      }
    }),
  }
}

// ------------------------------------------------------------------ discovery

function timeoutSignal(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms)
  timer.unref?.()
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function parseErrorBody(text) {
  try {
    const json = JSON.parse(text)
    const error = json?.error ?? json?.message ?? json
    if (typeof error === 'string') return error
    return String(error?.message ?? error?.msg ?? JSON.stringify(error))
  } catch {
    return String(text || '').slice(0, 240)
  }
}

async function requestJson(fetchFn, url, options, timeoutMs, retries = 0) {
  let last = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const { signal, clear } = timeoutSignal(timeoutMs)
    try {
      const res = await fetchFn(url, { ...options, signal })
      const text = await res.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      last = { res, text, json, error: null }
      const status = Number(res.status || 0)
      if ((status === 429 || status >= 500) && attempt < retries) {
        await sleep(800 * (attempt + 1))
        continue
      }
      return last
    } catch (error) {
      last = { res: null, text: '', json: null, error }
      if (attempt < retries) {
        await sleep(800 * (attempt + 1))
        continue
      }
      return last
    } finally {
      clear()
    }
  }
  return last
}

export function collectDiscoveryEndpoints(config, providers = []) {
  const models = Array.isArray(config?.models) ? config.models : []
  const providerById = new Map((providers || []).filter(p => p && p.id).map(p => [p.id, p]))
  const endpoints = []
  const builtinIds = []
  const openaiByUrl = new Map()

  for (const model of models) {
    if (!model) continue
    if (model.kind === 'openai') {
      const baseUrl = normalizeBaseUrl(model.baseUrl)
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue
      let endpoint = openaiByUrl.get(baseUrl)
      if (!endpoint) {
        const label = apiLabelForEndpoint({ kind: 'openai', baseUrl })
        endpoint = {
          id: apiIdForEndpoint({ kind: 'openai', baseUrl }),
          kind: 'openai',
          provider: PROVIDER_ROUTE,
          label,
          slug: apiSlugForEndpoint({ kind: 'openai', baseUrl, label }),
          baseUrl,
          keyRefs: [],
          configuredModels: [],
        }
        openaiByUrl.set(baseUrl, endpoint)
        endpoints.push(endpoint)
      }
      const upstream = model.upstreamModel || model.model || model.id
      if (upstream && !endpoint.configuredModels.includes(upstream)) endpoint.configuredModels.push(upstream)
      if (model.apiKeyRef && !endpoint.keyRefs.includes(model.apiKeyRef)) endpoint.keyRefs.push(model.apiKeyRef)
      continue
    }
    const provider = model.provider || 'deepseek-official'
    if (!provider || provider === PROVIDER_ROUTE) continue
    if (builtinIds.includes(provider)) continue
    builtinIds.push(provider)
    const info = providerById.get(provider)
    const label = apiLabelForEndpoint({ kind: 'builtin', provider, providerName: info?.name })
    endpoints.push({
      id: apiIdForEndpoint({ kind: 'builtin', provider }),
      kind: 'builtin',
      provider,
      providerName: info?.name || provider,
      label,
      slug: apiSlugForEndpoint({ kind: 'builtin', provider, label }),
      baseUrl: null,
      keyRefs: [],
      configuredModels: [],
    })
  }
  // Configured builtin models are already covered by the provider list; this
  // second pass only fills in case a provider was somehow skipped above.
  for (const model of models) {
    if (!model || model.kind === 'openai') continue
    const endpoint = endpoints.find(item => item.kind === 'builtin' && item.provider === model.provider)
    if (!endpoint) continue
    const modelId = model.model || model.id
    if (modelId && !endpoint.configuredModels.includes(modelId)) endpoint.configuredModels.push(modelId)
  }
  return endpoints
}

function extractModelIds(json) {
  const data = Array.isArray(json?.data) ? json.data
    : Array.isArray(json?.models) ? json.models
      : Array.isArray(json?.result?.models) ? json.result.models
        : []
  const ids = []
  for (const item of data) {
    const id = typeof item === 'string' ? item : (item?.id || item?.name || item?.model)
    if (typeof id === 'string' && id.trim() && !ids.includes(id.trim())) ids.push(id.trim())
  }
  return ids
}

/**
 * Discover chat-callable models for every endpoint referenced by the current
 * registry. `probeBuiltin` is supplied by the runtime and uses ctx.llm.stream;
 * OpenAI-compatible endpoints are probed with direct non-streaming calls.
 */
export async function discoverApiModels({
  config,
  ctx,
  providers = [],
  fetchImpl,
  resolveKey,
  probeBuiltin,
  verify = true,
  concurrency = PROBE_CONCURRENCY,
  now = () => Date.now(),
  onProgress = () => {},
} = {}) {
  const fetchFn = fetchImpl || globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('当前运行环境没有可用的 fetch')
  const endpoints = collectDiscoveryEndpoints(config, providers)
  const startedAt = now()
  onProgress({ phase: 'listing', done: 0, total: 0, current: '' })

  const results = []
  for (const endpoint of endpoints) {
    const api = {
      id: endpoint.id,
      label: endpoint.label,
      slug: endpoint.slug,
      kind: endpoint.kind,
      provider: endpoint.provider,
      providerName: endpoint.providerName || null,
      baseUrl: endpoint.baseUrl || null,
      keyRef: null,
      listOk: false,
      authoritative: false,
      status: null,
      listedCount: 0,
      listedModelIds: [],
      skippedNonChat: 0,
      configuredModels: endpoint.configuredModels.slice(),
      error: null,
      checkedAt: now(),
      models: [],
    }
    let listed = []
    let listOk = false
    let fallbackUsed = false
    let listError = null
    if (endpoint.kind === 'builtin') {
      try {
        const list = typeof ctx?.llm?.listModels === 'function'
          ? await ctx.llm.listModels(endpoint.provider)
          : null
        if (Array.isArray(list)) {
          listed = list.map(item => (typeof item === 'string' ? item : item?.id)).filter(Boolean)
          listOk = true
        } else {
          listError = '当前 DSH 未提供模型目录接口'
        }
      } catch (error) {
        listError = String(error?.message || error)
      }
      api.providerName = endpoint.providerName || endpoint.provider
      if (!listOk || listed.length === 0) {
        listed = endpoint.configuredModels.slice()
        fallbackUsed = true
      }
    } else {
      let key = ''
      for (const ref of endpoint.keyRefs) {
        try {
          const value = await resolveKey?.(ref, { baseUrl: endpoint.baseUrl })
          if (typeof value === 'string' && value.trim()) { key = value.trim(); api.keyRef = ref; break }
        } catch { /* try next ref */ }
      }
      if (!key) {
        listError = '没有可用的 API 密钥'
      } else {
        const request = await requestJson(fetchFn, `${endpoint.baseUrl}/models`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${key}` },
        }, API_LIST_TIMEOUT_MS, 0)
        if (request.error) {
          listError = `请求失败：${String(request.error?.message || request.error)}`
        } else if (!request.res.ok) {
          listError = `HTTP ${request.res.status} ${parseErrorBody(request.text)}`.trim()
        } else if (!request.json) {
          listError = '模型列表不是合法 JSON'
        } else {
          listed = extractModelIds(request.json)
          listOk = true
        }
      }
      if (!listOk || listed.length === 0) {
        listed = endpoint.configuredModels.slice()
        fallbackUsed = true
      }
    }
    api.listOk = listOk
    api.status = listOk ? 200 : null
    api.listedModelIds = listed.slice()
    api.listedCount = listed.length
    api.authoritative = listOk && !fallbackUsed
    api.error = listError
    api.fallbackUsed = fallbackUsed
    const candidates = listed.filter(id => !isNonChatModel(id))
    api.skippedNonChat = listed.length - candidates.length
    api.candidates = candidates
    results.push(api)
  }

  const tasks = []
  for (const api of results) {
    for (const model of api.candidates || []) tasks.push({ api, model })
  }
  let done = 0
  const total = tasks.length
  onProgress({ phase: 'probing', done: 0, total, current: '' })

  const probeOne = async task => {
    const { api, model } = task
    const started = now()
    if (!verify) {
      return { model, ok: true, status: 200, latencyMs: null, unverified: true }
    }
    if (api.kind === 'builtin') {
      if (typeof probeBuiltin !== 'function') {
        return { model, ok: false, status: 0, latencyMs: now() - started, errorCode: 'NO_PROBE', error: '未提供内置模型探测函数' }
      }
      try {
        const result = await probeBuiltin({
          id: `builtin:${api.provider}:${model}`,
          name: model,
          kind: 'builtin',
          provider: api.provider,
          model,
        })
        return {
          model,
          ok: !result?.failure,
          status: 200,
          latencyMs: now() - started,
          ...(result?.failure ? { errorCode: result.failure.code || 'ERROR', error: String(result.failure.message || result.failure.code || '').slice(0, 240) } : {}),
        }
      } catch (error) {
        return { model, ok: false, status: 0, latencyMs: now() - started, errorCode: error?.code || 'ERROR', error: String(error?.message || error).slice(0, 240) }
      }
    }
    let key = ''
    try {
      if (api.keyRef) key = String(await resolveKey?.(api.keyRef, { baseUrl: api.baseUrl }) || '')
    } catch { key = '' }
    if (!key) return { model, ok: false, status: 0, latencyMs: now() - started, errorCode: 'MISSING_CREDENTIAL', error: '没有可用的 API 密钥' }
    if (!key) return { model, ok: false, status: 0, latencyMs: now() - started, errorCode: 'MISSING_CREDENTIAL', error: '没有可用的 API 密钥' }
    const request = await requestJson(fetchFn, `${api.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false }),
    }, API_PROBE_TIMEOUT_MS, 1)
    if (request.error) {
      return { model, ok: false, status: 0, latencyMs: now() - started, errorCode: 'TRANSPORT', error: String(request.error?.message || request.error).slice(0, 240) }
    }
    const { res, json, text } = request
    const failure = !res.ok || !json || Boolean(json.error)
    if (!failure) {
      return { model, ok: true, status: Number(res.status || 200), latencyMs: now() - started }
    }
    const error = json?.error
    return {
      model,
      ok: false,
      status: Number(res.status || 0),
      latencyMs: now() - started,
      errorCode: error?.code ?? json?.code ?? null,
      error: parseErrorBody(text).slice(0, 240),
    }
  }

  const probeResults = new Array(tasks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, tasks.length)) }, async () => {
    while (cursor < tasks.length) {
      const index = cursor
      cursor += 1
      const task = tasks[index]
      const result = await probeOne(task)
      probeResults[index] = result
      done += 1
      onProgress({ phase: 'probing', done, total, current: `${task.api.label}/${task.model}` })
    }
  })
  await Promise.all(workers)
  for (let i = 0; i < tasks.length; i += 1) { tasks[i].api.models.push(probeResults[i]) }
  for (const api of results) {
    delete api.candidates
    api.models.sort((a, b) => String(a.model).localeCompare(String(b.model)))
    api.checkedAt = now()
  }
  return {
    generatedAt: new Date(now()).toISOString(),
    startedAt: new Date(startedAt).toISOString(),
    endpoints: results.length,
    apis: results,
  }
}
