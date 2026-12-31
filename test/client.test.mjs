import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { RouterEngine } from '../lib/router.js'
import { normalizeConfig } from '../lib/config.js'
import { TASK_TYPES } from '../lib/constants.js'
import { PLUGIN_VERSION } from '../lib/runtime.js'
import { makeCtx, makeTmpDir } from './helpers.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

function loadClient() {
  let definition = null
  const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def } } }, console }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client must call window.__ModuleLoader__.load')
  assert.equal(definition.id, 'dsh-multi-router')
  return definition
}

function fakeReact() {
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) } },
    useState(init) { return [typeof init === 'function' ? init() : init, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useRef(value) { return { current: value } },
  }
  return React
}

test('client module loads through the DSH module loader and registers settings + plugin-page config', () => {
  const definition = loadClient()
  const exports = definition.factory(name => {
    assert.equal(name, 'react')
    return fakeReact()
  })
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(Array.from(exports.inject), ['slots'])
  assert.equal(typeof exports.MultiRouterPanel, 'function')
  assert.equal(typeof exports.PluginConfigPage, 'function')
  const registered = []
  const ctx = {
    effect(fn) { fn() },
    slots: {
      inject(name, factory) { return factory() },
      register(spec, component) { registered.push({ spec, component }); return () => {} },
    },
  }
  exports.apply(ctx)
  const byName = Object.fromEntries(registered.map(entry => [entry.spec.name, entry]))
  assert.equal(byName['settings.section'].spec.id, 'dsh-multi-router')
  assert.equal(byName['settings.section'].spec.label(), '多模型路由')
  assert.equal(byName['settings.section'].component, exports.MultiRouterPanel)
  assert.equal(byName['plugins.bundle.config'].spec.key, 'dsh-multi-router')
  assert.equal(byName['plugins.bundle.config'].component, exports.PluginConfigPage)
  assert.equal(byName['plugins.row.config'].spec.key, 'dsh-multi-router#dsh-multi-router')
  assert.equal(byName['plugins.row.config'].component, exports.PluginConfigPage)
  // The DSH Plugins page calls config slots with view=summary/page.
  assert.match(exports.PluginConfigPage({ view: 'summary' }), /多模型路由/)
  const page = exports.PluginConfigPage({ view: 'page' })
  assert.equal(page.type, exports.MultiRouterPanel)
})

test('package metadata carries localized plugin titles and icon for the DSH Plugins page', () => {
  const root = path.join(here, '..')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(PLUGIN_VERSION, pkg.version, 'runtime version must stay in sync with package.json')
  const routerPy = fs.readFileSync(path.join(root, 'skills', 'dsh-multi-router', 'scripts', 'router.py'), 'utf8')
  const routerVersion = /^VERSION = "([^"]+)"/m.exec(routerPy)?.[1]
  assert.equal(routerVersion, pkg.version, 'skill router.py version must stay in sync with package.json')
  assert.equal(pkg.icon, 'icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.ok(pkg.files.includes('locale') && pkg.files.includes('icon.svg'))
  assert.ok(fs.existsSync(path.join(root, 'icon.svg')))
  for (const lang of ['zh', 'en']) {
    const dict = JSON.parse(fs.readFileSync(path.join(root, 'locale', `${lang}.json`), 'utf8'))
    assert.ok(dict.meta.title.length > 0)
    assert.ok(dict.meta.description.length > 0)
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8')).meta.title, '多模型路由与协同')
})

test('all client tabs render with a realistic state snapshot', () => {
  const definition = loadClient()
  const React = fakeReact()
  const exports = definition.factory(() => React)
  const config = normalizeConfig({})
  const engine = new RouterEngine({ getConfig: () => config })
  const state = {
    ok: true, version: '0.1.0', enabled: true, config,
    secrets: { AMAZON_BEDROCK_API_KEY: { configured: true, source: 'file', writable: true } },
    agents: [{ id: 'session-1', status: 'idle', preset: 'cordis', title: '测试会话' }],
    providers: [{ id: 'deepseek-official', name: 'DeepSeek' }],
    scores: Object.fromEntries(TASK_TYPES.map(type => [type, engine.scoreboard(type)])),
    stats: {
      total: { requests: 3, successes: 2, failures: 1, switches: 1, stalls: 1, consultCalls: 1, parallelCalls: 0, inputTokens: 120, outputTokens: 60, cacheReadTokens: 0, cost: 0.0012, avgLatencyMs: 350, successRate: 0.667 },
      byModel: { 'qwen-4.0-max': { requests: 2, successes: 2, failures: 0, successRate: 1, inputTokens: 80, outputTokens: 40, cost: 0.0004, avgLatencyMs: 300, switches: 1 } },
      byAgent: {}, byTask: { ppt: { requests: 2, successes: 2, failures: 0, cost: 0.0004 } },
    },
    decisions: [
      { time: 1000, kind: 'route', taskType: 'ppt', agentId: 'session-1', modelId: 'qwen-4.0-max', cascade: 'rule', reason: 'rule:PPT → Qwen 4.0 Max' },
      { time: 1100, kind: 'fallback', taskType: 'coding', agentId: 'session-1', modelId: 'deepseek-v4-pro', cascade: 'fallback', reason: 'fallback:RATE_LIMIT', failureCode: 'RATE_LIMIT', failureMessage: '429' },
    ],
    presets: { thrifty: { name: '省钱模式', description: 'd', weights: {} }, balanced: { name: '均衡模式', description: 'd', weights: {} } },
    health: { 'qwen-4.0-max': { ok: true, latencyMs: 1234, checkedAt: 1000 } },
    meta: { dataDir: 'C:/data', configFile: 'C:/data/config.json', decisionsFile: 'C:/data/decisions.jsonl', overrideFile: 'C:/data/override.json', tempOverride: null },
  }
  const post = async () => null
  for (const [name, Tab] of Object.entries(exports.__tabs)) {
    let element
    assert.doesNotThrow(() => { element = Tab({ data: state, post, busy: '' }) }, `tab ${name} threw while rendering`)
    assert.equal(element.type, 'div', `tab ${name} should return a container`)
    assert.ok(Array.isArray(element.children) && element.children.length > 0, `tab ${name} rendered no children`)
  }
  // Events in rendered trees reference real handlers (buttons in the Models tab).
  const modelsTree = exports.__tabs.ModelsTab({ data: state, post, busy: '' })
  assert.ok(JSON.stringify(modelsTree).includes('qwen-4.0-max'))
  // Top-level navigation is condensed to four primary tabs.
  assert.equal(JSON.stringify(exports.__panelTabs), JSON.stringify([
    ['models', '模型与密钥'], ['routing', '路由策略'], ['agents', '子智能体'], ['monitor', '运行监控'],
  ]))
  // The central key manager sits inside the first tab and lists each apiKeyRef once.
  const keysTree = exports.__tabs.SecretManager({ data: state, post, busy: '' })
  const keysJson = JSON.stringify(keysTree)
  assert.ok(keysJson.includes('API 密钥（改一次，主智能体与子智能体全部生效）'))
  assert.ok(keysJson.includes('DASHSCOPE_API_KEY'))
  assert.ok(keysJson.includes('更换密钥'))
  assert.ok(clientSource.includes("type: 'password'"), 'key input must be masked')
  // Advanced sections stay reachable, but folded.
  assert.ok(JSON.stringify(exports.__tabs.RoutingTab({ data: state, post, busy: '' })).includes('任务链排序（高级）'))
  assert.ok(JSON.stringify(exports.__tabs.AgentsTab({ data: state, post, busy: '' })).includes('子智能体编排（高级）'))
  assert.ok(JSON.stringify(exports.__tabs.MonitorHubTab({ data: state, post, busy: '' })).includes('协同与容错（高级）'))
})

test('sub-agent policies tab and policy-backed override render saved strategies', () => {
  const definition = loadClient()
  const React = fakeReact()
  const exports = definition.factory(() => React)
  const config = normalizeConfig({})
  config.subagentPolicies = [
    { id: 'p-free', name: '免费优先', enabled: true, order: ['qwen-4.0-max', 'deepseek-v4-pro'] },
    { id: 'p-review', name: '审查专用', enabled: true, order: ['deepseek-v4-pro', 'deepseek-v4.1-flash-1214'] },
  ]
  config.agentOverrides = [
    { id: 'o-1', name: '子智能体A', enabled: true, match: { agentId: 'sub-1' }, policyId: 'p-free', primary: 'qwen-4.0-max', chain: ['deepseek-v4-pro'] },
  ]
  const state = { config }
  const policiesTree = exports.__tabs.PoliciesTab({ data: state, post: async () => null, busy: '' })
  const policiesJson = JSON.stringify(policiesTree)
  assert.ok(policiesJson.includes('免费优先'))
  assert.ok(policiesJson.includes('审查专用'))
  assert.ok(policiesJson.includes('保存全部策略'))
  const overridesTree = exports.__tabs.OverridesTab({ data: state, post: async () => null, busy: '' })
  const overridesJson = JSON.stringify(overridesTree)
  assert.ok(overridesJson.includes('调取策略'))
  assert.ok(overridesJson.includes('免费优先'))
  assert.ok(overridesJson.includes('策略顺序'))
})

test('duplicate models across APIs are labeled with their API interface in selectors', () => {
  const definition = loadClient()
  const React = fakeReact()
  const exports = definition.factory(() => React)
  const dash = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
  const config = normalizeConfig({
    models: [
      { id: 'ds-flash', name: 'DeepSeek V4.1-Flash-1214', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-flash' },
      { id: 'ds-pro', name: 'DeepSeek V4 Pro', kind: 'builtin', provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      { id: 'api-aliyun--deepseek-v4-1-flash-1214', name: 'deepseek-v4.1-flash-1214', kind: 'openai', upstreamModel: 'deepseek-v4.1-flash-1214', baseUrl: dash, apiKeyRef: 'AMAZON_BEDROCK_API_KEY', catalogOnly: true, apiId: 'openai:' + dash, apiLabel: '阿里云' },
      { id: 'api-aliyun--deepseek-v4-pro', name: 'deepseek-v4-pro', kind: 'openai', upstreamModel: 'deepseek-v4-pro', baseUrl: dash, apiKeyRef: 'AMAZON_BEDROCK_API_KEY', catalogOnly: true, apiId: 'openai:' + dash, apiLabel: '阿里云' },
    ],
    subagentPolicies: [{ id: 'p', name: '测试策略', enabled: true, order: ['ds-flash'] }],
  })
  const state = {
    config,
    apiCatalog: {
      generatedAt: '2026-12-18T12:00:00.000Z',
      apis: [
        { id: 'openai:' + dash, label: '阿里云', baseUrl: dash, listedCount: 2, callableCount: 2, failedCount: 0, skippedNonChat: 0, models: [{ model: 'deepseek-v4.1-flash-1214' }, { model: 'deepseek-v4-pro' }] },
      ],
      job: null,
    },
  }
  const policiesTree = exports.__tabs.PoliciesTab({ data: state, post: async () => null, busy: '' })
  const policiesJson = JSON.stringify(policiesTree)
  assert.ok(policiesJson.includes('DeepSeek V4.1-Flash-1214（官方）'), 'manual official route gets the API suffix')
  assert.ok(policiesJson.includes('DeepSeek V4.1-Flash-1214（阿里云）'), 'duplicate route gets its own API selector entry')
  assert.ok(policiesJson.includes('DeepSeek V4 Pro（官方）'))
  assert.ok(policiesJson.includes('DeepSeek V4 Pro（阿里云）'))
  // The catalog entry is selectable by policy even though it is not an automatic model.
  assert.ok(policiesJson.includes('api-aliyun--deepseek-v4-pro'))

  const modelsTree = exports.__tabs.ModelsTab({ data: state, post: async () => null, busy: '', reload: async () => {} })
  const modelsJson = JSON.stringify(modelsTree)
  assert.ok(modelsJson.includes('API 可调用模型（先探测，再整理名单）'))
  assert.ok(modelsJson.includes('DeepSeek V4.1-Flash-1214（官方）'))
  // Catalog-only rows stay out of the manual registry table.
  assert.equal(modelsJson.includes('api-aliyun--deepseek-v4-pro'), false)
})

test('subagent orchestration tab renders routing, ledger, capability, template and audit cards', () => {
  const definition = loadClient()
  const React = fakeReact()
  const exports = definition.factory(() => React)
  const config = normalizeConfig({
    orchestrator: {
      strict_policy: true,
      task_classes: {
        short: { prefer: ['qwen-4.0-max'], weights: { quality: 0.3, latency: 0.4, cost: 0.3 } },
        custom: { prefer: ['qwen-4.0-max'], weights: { quality: 0.5, latency: 0.3, cost: 0.2 } },
      },
      ledger: [{ id: 'qwen-4.0-max', kind: 'cny', remaining: 80, initial: 100, expires: '2027-01-31' }],
      capability_matrix: { 'qwen-4.0-max': { quality: 0.9, latency_ms: 1200, cost: 0.02, samples: 4 } },
    },
  })
  const state = {
    config,
    orchestrator: {
      feedback: { interfaces: { 'qwen-4.0-max': { samples: 4, successes: 4, failures: 0, ema: { quality: 0.9, latency: 0.8, cost: 0.6 } } }, updatedAt: 1000 },
      audit: {
        verdict: '待人工复核',
        summary: { total: 2, pass: 1, fail: 0, unverifiable: 1 },
        findings: [
          { code: 'A1', label: '路由落在模型清单内', status: 'PASS', detail: '2 次指派均在已启用模型内' },
          { code: 'B1', label: '子任务上下文不超预算', status: 'UNVERIFIABLE', detail: '日志未记录 context_tokens' },
        ],
      },
    },
  }
  const tree = exports.__tabs.OrchestrationTab({ data: state, post: async () => null, busy: '' })
  const json = JSON.stringify(tree)
  assert.ok(json.includes('任务类路由'))
  assert.ok(json.includes('派单与验收边界'))
  assert.ok(json.includes('渐进扩缩与额度'))
  assert.ok(json.includes('额度账'))
  assert.ok(json.includes('能力矩阵'))
  assert.ok(json.includes('派单 / 回执模板'))
  assert.ok(json.includes('编排审核'))
  assert.ok(json.includes('custom'))
  assert.ok(json.includes('待人工复核'))
  assert.ok(json.includes('不可核对'))
})

test('plugin host entry exports name/inject and installs the runtime', async () => {
  const mod = await import('../index.js')
  assert.equal(mod.name, 'dsh-multi-router')
  assert.deepEqual(mod.inject, ['llm'])
  assert.equal(typeof mod.apply, 'function')
  const env = makeCtx()
  const runtime = mod.apply(env.ctx, { dataDir: makeTmpDir() })
  try {
    assert.ok(runtime && typeof runtime.dispose === 'function')
    assert.equal(env.adapters.length, 1)
    assert.ok((env.hooks.get('agent/pre-step') || []).length === 1)
    assert.ok((env.hooks.get('agent/request') || []).length === 1)
    assert.ok((env.hooks.get('agent/request-error') || []).length === 1)
    assert.equal(env.apiRoutes.length, 1)
    assert.equal(env.apiRoutes[0].kind, 'prefix')
    assert.equal(env.apiRoutes[0].path, '/dsh-multi-router/api')
  } finally {
    runtime.dispose()
  }
})
