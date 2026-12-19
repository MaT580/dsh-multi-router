import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyTask, matchRule } from '../lib/classify.js'
import { RouterEngine, rankModels, scoreModel } from '../lib/router.js'
import { normalizeConfig, normalizeWeights, applyPreset, mergeConfigPatch, upsertModel, removeModel } from '../lib/config.js'
import { DEFAULT_WEIGHTS, PRESET_MODELS } from '../lib/constants.js'

function makeConfig(patch = {}) {
  return mergeConfigPatch(normalizeConfig({ models: structuredClone(PRESET_MODELS) }), patch)
}

test('classifyTask distinguishes the main task types', () => {
  assert.equal(classifyTask('帮我做一份产品发布会的 PPT').type, 'ppt')
  assert.equal(classifyTask('修复 TypeScript 编译报错').type, 'coding')
  assert.equal(classifyTask('把刚才的对话总结成要点').type, 'summary')
  assert.equal(classifyTask('写一篇关于秋天的公众号文案').type, 'writing')
  const reasoning = classifyTask('证明勾股定理并给出完整推导')
  assert.equal(reasoning.type, 'reasoning')
  assert.equal(reasoning.difficulty, 'high')
  assert.equal(classifyTask('看这张截图里写了什么').type, 'multimodal')
  assert.equal(classifyTask('把这段英文翻译成中文').type, 'simple')
})

test('classifyTask uses tool activity as coding evidence', () => {
  const plain = classifyTask('继续处理刚才的问题', { recentToolCount: 0, stepCount: 1 })
  const withTools = classifyTask('继续处理刚才的问题', { recentToolCount: 4, stepCount: 3 })
  assert.notEqual(plain.type, 'coding')
  assert.equal(withTools.type, 'coding')
  assert.ok(withTools.signals.includes('#recent-tools'))
})

test('matchRule applies AND across populated groups and ignores case', () => {
  const rule = { enabled: true, when: { taskTypes: ['ppt'], keywords: ['PPT', '幻灯片'], regex: [] }, targetModelId: 'qwen-4.0-max' }
  assert.equal(matchRule(rule, { type: 'ppt', text: '帮我做一份ppt' }, '帮我做一份ppt'), true)
  assert.equal(matchRule(rule, { type: 'ppt', text: '帮我做一份幻灯片' }, '帮我做一份幻灯片'), true)
  assert.equal(matchRule(rule, { type: 'coding', text: '用 python 生成幻灯片' }, '用 python 生成幻灯片'), false)
  assert.equal(matchRule(rule, { type: 'ppt', text: '帮我做一份汇报材料' }, '帮我做一份汇报材料'), false)
  const typeOnly = { enabled: true, when: { taskTypes: ['ppt'] }, targetModelId: 'qwen-4.0-max' }
  assert.equal(matchRule(typeOnly, { type: 'ppt', text: '无关文本' }, '无关文本'), true)
  const keywordOnly = { enabled: true, when: { keywords: ['幻灯片'] }, targetModelId: 'qwen-4.0-max' }
  assert.equal(matchRule(keywordOnly, { type: 'coding', text: '做一个幻灯片' }, '做一个幻灯片'), true)
  const regexRule = { enabled: true, when: { regex: ['^做.{0,4}PPT'] }, targetModelId: 'qwen-4.0-max' }
  assert.equal(matchRule(regexRule, { type: 'ppt', text: '做一份PPT' }, '做一份PPT'), true)
  assert.equal(matchRule({ ...rule, enabled: false }, { type: 'ppt', text: 'ppt' }, 'ppt'), false)
})

test('weights normalize to sum 1 and detect percentage scale globally', () => {
  const w = normalizeWeights({ quality: 60, speed: 10, cost: 10, context: 10, specialty: 10 })
  assert.ok(Math.abs(w.quality - 0.6) < 1e-6)
  const mixed = normalizeWeights({ quality: 1, speed: 50, cost: 50, context: 0, specialty: 0 })
  assert.ok(Math.abs(mixed.quality - 0.0099) < 0.001, `quality=${mixed.quality}`)
  const fraction = normalizeWeights({ quality: 2, speed: 2, cost: 2, context: 2, specialty: 2 })
  for (const key of Object.keys(DEFAULT_WEIGHTS)) assert.ok(Math.abs(fraction[key] - 0.2) < 1e-6)
})

test('rankModels and scoreModel respond to weights and chain order', () => {
  const config = makeConfig()
  const byId = new Map(config.models.map(m => [m.id, m]))
  const coding = config.taskChains.coding.map(id => byId.get(id))
  const balanced = rankModels(coding, 'coding', config.weights, config.taskChains.coding)
  assert.equal(balanced[0].modelId, 'deepseek-v4.1-flash-1214')
  const qualityOnly = rankModels(coding, 'coding', { quality: 1, speed: 0, cost: 0, context: 0, specialty: 0 }, config.taskChains.coding)
  assert.notEqual(qualityOnly[0].modelId, balanced[0].modelId, 'a quality-only weighting must be able to change the top model')
  const qwen = scoreModel(byId.get('qwen-4.0-max'), 'ppt', config.weights)
  assert.equal(qwen.parts.specialty, 1)
})

test('RouterEngine routes PPT to Qwen by rule and scores otherwise', () => {
  const engine = new RouterEngine({ getConfig: () => makeConfig() })
  const ppt = engine.route({
    sessionInfo: { agentId: 'a' },
    taskInfo: classifyTask('帮我做一份产品发布会的 PPT'),
    text: '帮我做一份产品发布会的 PPT',
  })
  assert.equal(ppt.modelId, 'qwen-4.0-max')
  assert.equal(ppt.provider, 'dsh-multi-router')
  assert.equal(ppt.model, 'qwen-4.0-max')
  assert.equal(ppt.cascade, 'rule')
  assert.equal(ppt.ruleId, 'rule-ppt-qwen')

  const codingText = '修复 TypeScript 编译报错'
  const coding = engine.route({ sessionInfo: { agentId: 'a' }, taskInfo: classifyTask(codingText), text: codingText })
  assert.equal(coding.modelId, 'deepseek-v4.1-flash-1214')
  assert.equal(coding.cascade, 'score')
  assert.deepEqual(coding.chain.slice(0, 3), ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'])
})

test('weights and task chain edits change the next route immediately', () => {
  let config = makeConfig()
  const engine = new RouterEngine({ getConfig: () => config })
  const summaryText = '把刚才的对话总结成要点'
  const taskInfo = { type: 'summary', difficulty: 'medium' }
  assert.equal(engine.route({ sessionInfo: { agentId: 'a' }, taskInfo, text: summaryText }).modelId, 'deepseek-v4.1-flash-1214')

  config = mergeConfigPatch(config, { weights: { quality: 1, speed: 0, cost: 0, context: 0, specialty: 0 } })
  assert.equal(engine.route({ sessionInfo: { agentId: 'a' }, taskInfo, text: summaryText }).modelId, 'qwen-4.0-max')

  // Restore balanced weights, then drag Flash to the front of the writing chain.
  config = applyPreset(config, 'balanced')
  const writingText = '写一篇关于秋天的公众号文案'
  const writingInfo = classifyTask(writingText)
  assert.equal(writingInfo.type, 'writing')
  const before = engine.route({ sessionInfo: { agentId: 'a' }, taskInfo: writingInfo, text: writingText })
  assert.equal(before.modelId, 'qwen-4.0-max')
  config = mergeConfigPatch(config, { taskChains: { ...config.taskChains, writing: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'] } })
  const after = engine.route({ sessionInfo: { agentId: 'a' }, taskInfo: writingInfo, text: writingText })
  assert.equal(after.modelId, 'deepseek-v4.1-flash-1214')
  assert.equal(after.cascade, 'score')
})

test('per-agent overrides take precedence over rules and support passthrough and wildcards', () => {
  const config = makeConfig({
    agentOverrides: [
      { id: 'o1', match: { agentId: 'session-a' }, primary: 'deepseek-v4-pro' },
      { id: 'o2', match: { agentId: 'session-b-*' }, primary: '__passthrough__' },
      { id: 'o3', match: { preset: 'coder' }, primary: 'qwen-4.0-max', chain: ['deepseek-v4.1-flash-1214'] },
    ],
  })
  const engine = new RouterEngine({ getConfig: () => config })
  const taskInfo = classifyTask('帮我做一份 PPT')
  const a = engine.route({ sessionInfo: { agentId: 'session-a' }, taskInfo, text: '帮我做一份 PPT' })
  assert.equal(a.modelId, 'deepseek-v4-pro')
  assert.equal(a.cascade, 'override')
  const b = engine.route({ sessionInfo: { agentId: 'session-b-123' }, taskInfo, text: '帮我做一份 PPT' })
  assert.equal(b.passthrough, true)
  const c = engine.route({ sessionInfo: { agentId: 'session-c', preset: 'coder' }, taskInfo, text: '随便聊聊' })
  assert.equal(c.modelId, 'qwen-4.0-max')
  assert.deepEqual(c.chain.slice(0, 2), ['qwen-4.0-max', 'deepseek-v4.1-flash-1214'])
  const d = engine.route({ sessionInfo: { agentId: 'session-d' }, taskInfo, text: '帮我做一份 PPT' })
  assert.equal(d.modelId, 'qwen-4.0-max')
  assert.equal(d.cascade, 'rule')
})

test('sub-agent policies apply a strict exhaustive call order and fall back when disabled or empty', () => {
  const config = makeConfig({
    subagentPolicies: [
      { id: 'p-free', name: '免费优先', enabled: true, order: ['qwen-4.0-max', 'deepseek-v4-pro'] },
      { id: 'p-off', name: '已停用', enabled: false, order: ['deepseek-v4-pro', 'qwen-4.0-max'] },
      { id: 'p-empty', name: '空策略', enabled: true, order: [] },
    ],
    agentOverrides: [
      { id: 'o-policy', name: '子智能体-策略', match: { agentId: 'child-p' }, policyId: 'p-free', primary: 'deepseek-v4.1-flash-1214', chain: ['qwen-4.0-max'] },
      { id: 'o-off', name: '子智能体-停用', match: { agentId: 'child-off' }, policyId: 'p-off', primary: 'deepseek-v4.1-flash-1214', chain: ['qwen-4.0-max'] },
      { id: 'o-empty', name: '子智能体-空', match: { agentId: 'child-empty' }, policyId: 'p-empty', primary: 'deepseek-v4.1-flash-1214', chain: ['qwen-4.0-max'] },
    ],
  })
  const engine = new RouterEngine({ getConfig: () => config })
  const taskInfo = classifyTask('继续处理当前子任务')
  const policyRoute = engine.route({ sessionInfo: { agentId: 'child-p' }, taskInfo, text: '继续处理当前子任务' })
  assert.equal(policyRoute.modelId, 'qwen-4.0-max')
  assert.equal(policyRoute.cascade, 'override')
  assert.equal(policyRoute.policyId, 'p-free')
  // The policy is exhaustive: the task chain's Flash model must not be appended.
  assert.deepEqual(policyRoute.chain, ['qwen-4.0-max', 'deepseek-v4-pro'])
  assert.equal(engine.nextFallback(policyRoute, ['qwen-4.0-max']).modelId, 'deepseek-v4-pro')
  assert.equal(engine.nextFallback(policyRoute, ['qwen-4.0-max', 'deepseek-v4-pro']), null)
  // Disabled policy falls back to the override's legacy primary/chain.
  const offRoute = engine.route({ sessionInfo: { agentId: 'child-off' }, taskInfo, text: '继续处理当前子任务' })
  assert.equal(offRoute.modelId, 'deepseek-v4.1-flash-1214')
  assert.ok(offRoute.chain.includes('qwen-4.0-max'))
  assert.equal(offRoute.policyId, undefined)
  // Empty policy also falls back to legacy fields; this keeps old configs editable.
  const emptyRoute = engine.route({ sessionInfo: { agentId: 'child-empty' }, taskInfo, text: '继续处理当前子任务' })
  assert.equal(emptyRoute.modelId, 'deepseek-v4.1-flash-1214')
  assert.ok(emptyRoute.chain.includes('qwen-4.0-max'))
  // When the policy order references only disabled/missing models, routing does not crash.
  const disabledModel = makeConfig({
    models: structuredClone(PRESET_MODELS).map(m => m.id === 'qwen-4.0-max' ? { ...m, enabled: false } : m),
    subagentPolicies: [{ id: 'p-disabled', name: '仅停用模型', enabled: true, order: ['qwen-4.0-max', 'missing-model'] }],
    agentOverrides: [{ id: 'o-disabled', name: '子智能体-仅停用', match: { agentId: 'child-disabled' }, policyId: 'p-disabled', primary: 'deepseek-v4.1-flash-1214', chain: ['deepseek-v4-pro'] }],
  })
  const disabledEngine = new RouterEngine({ getConfig: () => disabledModel })
  const disabledRoute = disabledEngine.route({ sessionInfo: { agentId: 'child-disabled' }, taskInfo, text: '继续处理当前子任务' })
  assert.equal(disabledRoute.modelId, 'deepseek-v4.1-flash-1214')
})

test('catalogOnly models are explicit-only: usable in a policy but excluded from automatic routing', () => {
  const base = makeConfig()
  const catalog = {
    id: 'api-aliyun--deepseek-v4-pro', name: 'deepseek-v4-pro', kind: 'openai',
    upstreamModel: 'deepseek-v4-pro', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyRef: 'AMAZON_BEDROCK_API_KEY', quality: 100, capabilities: ['coding', 'reasoning'],
    catalogOnly: true, apiId: 'openai:https://dashscope.aliyuncs.com/compatible-mode/v1', apiLabel: '阿里云',
  }
  const config = makeConfig({
    models: [...base.models, catalog],
    subagentPolicies: [{ id: 'p-cat', name: '阿里云优先', enabled: true, order: ['api-aliyun--deepseek-v4-pro', 'deepseek-v4.1-flash-1214'] }],
    agentOverrides: [{ id: 'o-cat', name: '子智能体-阿里云', match: { agentId: 'child-cat' }, policyId: 'p-cat', primary: 'deepseek-v4.1-flash-1214', chain: [] }],
  })
  assert.equal(config.taskChains.coding.includes(catalog.id), false, 'discovered models must not be appended to task chains')
  const engine = new RouterEngine({ getConfig: () => config })
  const taskInfo = classifyTask('修复 TypeScript 编译报错')
  const normal = engine.route({ sessionInfo: { agentId: 'user-cat' }, taskInfo, text: '修复 TypeScript 编译报错' })
  assert.notEqual(normal.modelId, catalog.id)
  assert.equal(normal.chain.includes(catalog.id), false, 'automatic route and fallback must not pick catalogOnly models')
  assert.equal(engine.scoreboard('coding').some(row => row.modelId === catalog.id), false)
  const child = engine.route({ sessionInfo: { agentId: 'child-cat' }, taskInfo, text: '修复 TypeScript 编译报错' })
  assert.equal(child.modelId, catalog.id)
  assert.equal(child.cascade, 'override')
  assert.equal(child.policyId, 'p-cat')
  assert.equal(engine.nextFallback(child, [catalog.id]).modelId, 'deepseek-v4.1-flash-1214')
})

test('force route and exclusion drive fallback selection', () => {
  const config = makeConfig()
  const engine = new RouterEngine({ getConfig: () => config })
  const taskInfo = classifyTask('帮我做一份 PPT')
  const forced = engine.route({ sessionInfo: {}, taskInfo, text: '帮我做一份 PPT', forceModelId: 'deepseek-v4-pro', forceReason: 'test' })
  assert.equal(forced.modelId, 'deepseek-v4-pro')
  assert.equal(forced.cascade, 'force')

  const excluded = engine.route({ sessionInfo: {}, taskInfo, text: '帮我做一份 PPT', excludeIds: ['qwen-4.0-max'] })
  assert.equal(excluded.modelId, 'deepseek-v4.1-flash-1214')

  const decision = engine.route({ sessionInfo: {}, taskInfo: classifyTask('修复 TypeScript 编译报错'), text: '修复 TypeScript 编译报错' })
  assert.equal(engine.nextFallback(decision, ['deepseek-v4.1-flash-1214']).modelId, 'qwen-4.0-max')
  assert.equal(engine.nextFallback(decision, ['deepseek-v4.1-flash-1214', 'qwen-4.0-max']).modelId, 'deepseek-v4-pro')
  assert.equal(engine.nextFallback(decision, ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro']), null)
  // A disabled model is skipped in the fallback chain.
  const disabled = makeConfig()
  disabled.models = disabled.models.map(m => m.id === 'qwen-4.0-max' ? { ...m, enabled: false } : m)
  const engine2 = new RouterEngine({ getConfig: () => disabled })
  const d2 = engine2.route({ sessionInfo: {}, taskInfo: classifyTask('修复 TypeScript 编译报错'), text: '修复 TypeScript 编译报错' })
  assert.equal(engine2.nextFallback(d2, ['deepseek-v4.1-flash-1214']).modelId, 'deepseek-v4-pro')
})

test('config normalization repairs bad shapes and keeps registry consistent', () => {
  const base = normalizeConfig({})
  assert.equal(base.models.length, 3)
  assert.ok(base.taskChains.coding.includes('deepseek-v4.1-flash-1214'))
  // A partial config with no models keeps the previous registry.
  const custom = upsertModel(base, { id: 'my-model', kind: 'openai', upstreamModel: 'x', baseUrl: 'https://example.test/v1', apiKeyRef: 'X_KEY' })
  const partial = normalizeConfig({ weights: { quality: 1, speed: 0, cost: 0, context: 0, specialty: 0 } }, custom)
  assert.ok(partial.models.some(m => m.id === 'my-model'))
  // Invalid patch types are rejected with 400.
  assert.throws(() => mergeConfigPatch(base, { models: { id: 'x' } }), err => err.statusCode === 400)
  assert.throws(() => mergeConfigPatch(base, { taskChains: null }), err => err.statusCode === 400)
  // Removing a model clears references everywhere.
  const removed = removeModel(base, 'deepseek-v4-pro')
  assert.ok(!removed.models.some(m => m.id === 'deepseek-v4-pro'))
  assert.ok(!removed.taskChains.reasoning.includes('deepseek-v4-pro'))
  assert.equal(removed.stall.strongModelId, '')
  assert.equal(removed.stall.consultantModelId, '')
  assert.equal(removed.collaboration.relay.planModelId, '')
  assert.equal(removed.collaboration.parallel.judgeModelId === 'deepseek-v4-pro', false)
  // Applying a preset keeps rules and models.
  const preset = applyPreset(base, 'thrifty')
  assert.equal(preset.rules.length, base.rules.length)
  assert.equal(preset.weights.cost, 0.45)
  // A partial percentage weights patch must not crush the other stored fractions.
  const partialPct = mergeConfigPatch(base, { weights: { quality: 80 } })
  assert.ok(partialPct.weights.speed > 0.05, `speed collapsed: ${JSON.stringify(partialPct.weights)}`)
  assert.ok(Math.abs(partialPct.weights.quality - 0.5333) < 0.01, `quality=${partialPct.weights.quality}`)
  // Deleting the last remaining model is rejected instead of silently resurrected.
  const single = mergeConfigPatch(base, { models: [base.models[0]] })
  assert.throws(() => removeModel(single, base.models[0].id), err => err.statusCode === 400)
  // removeModel clears parallel/stall/budget references as well.
  const linked = mergeConfigPatch(base, {
    collaboration: { relay: { planModelId: 'deepseek-v4-pro' }, parallel: { modelIds: ['deepseek-v4-pro', 'qwen-4.0-max'], judgeModelId: 'deepseek-v4-pro' } },
    budget: { cheapModelId: 'deepseek-v4-pro' },
  })
  const cleaned = removeModel(linked, 'deepseek-v4-pro')
  assert.equal(cleaned.collaboration.parallel.judgeModelId, '')
  assert.deepEqual(cleaned.collaboration.parallel.modelIds, ['qwen-4.0-max'])
  assert.equal(cleaned.budget.cheapModelId, '')
})
