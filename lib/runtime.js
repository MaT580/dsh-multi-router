/**
 * Host-side runtime for dsh-multi-router: wires routing, collaboration,
 * stall intervention, fallback, usage accounting and the HTTP API into the
 * official DeepSeek Harness extension points.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  DATA_DIR_NAME,
  DECISIONS_FILE,
  OVERRIDE_FILE,
  PLUGIN_NAME,
  PROVIDER_ROUTE,
  TASK_TYPES,
} from './constants.js'
import {
  createConfigStore,
  findModel,
  normalizeConfig,
  readTempOverride,
  resolveDataDir,
} from './config.js'
import { classifyTask } from './classify.js'
import { RouterEngine, overrideMatches, presetInfo } from './router.js'
import {
  buildHandoffSummary,
  buildStallContext,
  buildSwitchNotice,
  contentText,
  foldSession,
  makePluginMessage,
  sessionPreset,
} from './handoff.js'
import { consultantModelFor, createStallState, detectStall, recordStallIntervention } from './stall.js'
import { StatsStore, presentBucket } from './stats.js'
import { OpenAICompatAdapter } from './openai-adapter.js'
import { discoverApiModels, mergeCatalogModels, summarizeCatalog } from './api-catalog.js'
import {
  arbitrateResults,
  auditRouting,
  buildManifest,
  classifyTaskClass,
  createFeedbackStore,
  decideScaling,
  planTask,
  summarizeLedger,
} from './orchestrator.js'

export const PLUGIN_VERSION = '0.5.11'
const API_PREFIX = '/dsh-multi-router/api'
const CATALOG_FILE = 'api-catalog.json'

const truncate = (text, max) => {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function routeLabelOf(provider, model) {
  return `${provider || '?'}/${model || '?'}`
}

function modelIdForRoute(config, provider, model) {
  const entry = (config.models || []).find(item => item.provider === provider && item.model === model)
  return entry ? entry.id : null
}

function eventsOf(agent) {
  try {
    const events = agent?.session?.events
    return Array.isArray(events) ? events : []
  } catch {
    return []
  }
}

function sessionIdOf(agent) {
  return agent?.session?.id || agent?.id || 'unknown'
}

function previousHeaderConfig(agent) {
  try {
    return agent?.session?.requestHeader?.()?.config || null
  } catch {
    return null
  }
}

function claimedUserText(messages) {
  const parts = []
  for (const message of messages || []) {
    if (!message || message.role !== 'user') continue
    const kind = message.source?.kind
    if (kind && kind !== 'user') continue
    const text = contentText(message.content).trim()
    if (text) parts.push(text)
  }
  return parts.join('\n').slice(0, 8000)
}

function sleepAbortable(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false)
    const timer = setTimeout(() => { cleanup(); resolve(true) }, ms)
    const onAbort = () => { cleanup(); resolve(false) }
    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    timer.unref?.()
  })
}

function combineSignals(signal, timeoutMs) {
  const list = []
  if (signal) list.push(signal)
  if (timeoutMs > 0) list.push(AbortSignal.timeout(timeoutMs))
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === 'function') {
    try { return AbortSignal.any(list) } catch { /* fall through to manual merge */ }
  }
  // Manual merge keeps the timeout effective on runtimes without AbortSignal.any.
  const controller = new AbortController()
  const abortFrom = source => controller.abort(source?.reason)
  for (const source of list) {
    if (source.aborted) { abortFrom(source); break }
    source.addEventListener?.('abort', () => abortFrom(source), { once: true })
  }
  return controller.signal
}

export function pickCandidateByJudge(text, count) {
  if (!text || count < 1) return -1
  const patterns = [
    /最佳编号\s*[=:：]?\s*(\d+)/i,
    /(?:best|winner|winning|selected)\D{0,8}(\d+)/i,
    /(?:选择|候选|最优|胜出)\s*(?:编号)?\s*[=:：]?\s*(\d+)/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(text)
    if (match) {
      const index = Number(match[1]) - 1
      if (index >= 0 && index < count) return index
    }
  }
  // Free-form prose without an explicit choice falls back to the heuristic
  // picker instead of latching onto an arbitrary number in the text.
  return -1
}

function parseJsonBody(text) {
  if (!text) return {}
  const value = JSON.parse(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object')
  return value
}

export function createRuntime({ ctx, pluginConfig = {}, options = {} } = {}) {
  const logger = options.logger || ctx?.logger || { info() {}, warn() {}, debug() {} }
  const dataDir = options.dataDir || pluginConfig.dataDir || resolveDataDir()
  fs.mkdirSync(dataDir, { recursive: true })
  const fetchImpl = options.fetchImpl || (typeof options.fetch === 'function' ? options.fetch : undefined)
  const now = options.now || (() => Date.now())
  const health = new Map()
  const agentStates = new Map()
  const classifyCache = new Map()
  const disposers = []

  const configStore = createConfigStore({ dataDir, logger })
  const feedbackStore = createFeedbackStore({ dataDir, logger })
  let stats = new StatsStore({ dataDir, logger, getModel: id => findModel(configStore.get(), id) })
  const engine = new RouterEngine({ getConfig: () => configStore.get() })
  let apiCatalog = loadApiCatalog()
  let catalogJob = null

  const credentialsService = () => {
    try { return ctx?.get?.('credentials') || ctx?.credentials || null } catch { return null }
  }

  async function resolveKey(ref, context = {}) {
    if (!ref) return undefined
    try {
      const credentials = credentialsService()
      if (credentials?.resolve) {
        const hit = await credentials.resolve(ref)
        if (hit && typeof hit.value === 'string' && hit.value.trim() !== '') return hit.value
      }
    } catch { /* fall through to environment */ }
    const env = process.env?.[ref]
    if (typeof env === 'string' && env.trim() !== '') return env.trim()
    return undefined
  }

  const adapter = new OpenAICompatAdapter({
    getConfig: () => configStore.get(),
    resolveKey,
    fetchImpl,
    logger,
  })

  // ---------------------------------------------------------------- state
  function stateOf(agent) {
    // Session id is the key onSessionEvent receives; agent.id equals it in the
    // live runtime, but prefer the session id so both paths always agree.
    const id = sessionIdOf(agent) || agent?.id || 'unknown'
    let state = agentStates.get(id)
    if (!state) {
      state = {
        agentId: agent?.id || id,
        stall: createStallState(),
        pending: null,
        nextOverride: null,
        escalated: null,
        triedModels: [],
        stepKey: '',
        lastCountedStepKey: '',
        fallbackAttempts: { key: '', count: 0 },
        parallelDoneTurn: -1,
        budgetWarnTurn: -1,
        budgetWarnSession: false,
        requestStartedAt: new Map(),
        successCounted: new Set(),
        currentRequest: null,
        lastDecision: null,
        lastDecisionKey: '',
        lastRequestedRoute: null,
      }
      agentStates.set(id, state)
    }
    return state
  }

  function resetStepState(state, turn, step) {
    const key = `${turn}:${step}`
    if (state.stepKey !== key) {
      state.stepKey = key
      state.triedModels = []
      state.fallbackAttempts = { key, count: 0 }
    }
  }

  function classifyCached(agent, text, fold) {
    const tools = fold.toolsThisTurn?.length || 0
    // Turn/step context changes tool evidence and therefore the classification;
    // keeping them in the key stops a stale "coding" result leaking into a new turn.
    const key = `${agent.id}|${fold.turn || 0}|${fold.stepsThisTurn || 0}|${text.length}|${text.slice(0, 80)}|${text.slice(-40)}|${Math.min(tools, 5)}`
    let cached = classifyCache.get(key)
    if (!cached) {
      cached = classifyTask(text, { recentToolCount: tools, stepCount: fold.stepsThisTurn })
      if (classifyCache.size > 500) {
        const first = classifyCache.keys().next().value
        classifyCache.delete(first)
      }
      classifyCache.set(key, cached)
    }
    return cached
  }

  // ---------------------------------------------------------------- model helpers
  function entryRoute(entry) {
    return { entry, provider: entry.provider, model: entry.model, modelId: entry.id }
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function taskClassNamesOf(config) {
    const classes = config?.orchestrator?.task_classes
    return isPlainObject(classes) ? Object.keys(classes) : []
  }

  function isChildAgent(agent) {
    return Boolean(agent?.session?.header?.parentSession || Number(agent?.options?.subagentDepth) > 0)
  }

  function isForkChild(agent) {
    return Boolean(agent?.session?.header?.parentSession && agent?.session?.header?.isSeeded === true)
  }

  function parentAgentOf(agent) {
    const parentId = agent?.session?.header?.parentSession
    if (!parentId || typeof agentsService?.get !== 'function') return null
    try { return agentsService.get(parentId) || null } catch { return null }
  }

  function routeOfAgent(agent) {
    const route = previousHeaderConfig(agent) || agent?.options
    if (route && typeof route.provider === 'string' && typeof route.model === 'string') {
      return { provider: route.provider, model: route.model }
    }
    return null
  }

  function modelEntryForRoute(config, route) {
    if (!route) return null
    return (config.models || []).find(model => model && model.enabled !== false
      && model.provider === route.provider
      && (model.model === route.model || model.id === route.model)) || null
  }

  function hasOverrideMatch(config, sessionInfo) {
    return (config.agentOverrides || []).some(override => overrideMatches(override, sessionInfo))
  }

  function nativeAllowedModelIds(config, agent) {
    if (config.orchestrator.respect_native_allowlist === false) return null
    let allowedModels = null
    // DSH records the session's exact policy in a `subagent/model-selection-policy`
    // event. Prefer it over the global setting because a session keeps the
    // policy captured at creation even if settings change later.
    try {
      const events = eventsOf(agent)
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event?.type === 'subagent/model-selection-policy' && Array.isArray(event.data?.allowedModels)) {
          allowedModels = event.data.allowedModels
          break
        }
      }
    } catch { allowedModels = null }
    if (allowedModels === null) {
      let current = null
      try {
        const service = ctx?.get?.('subagentModelSelection') || ctx?.subagentModelSelection
        if (service) {
          if (typeof service.current === 'function') current = service.current()
          else if (isPlainObject(service.config)) current = { enabled: service.config.enabled, allowedModels: service.config.allowedModels }
        }
      } catch {
        return null
      }
      if (!isPlainObject(current) || current.enabled !== true) return null
      allowedModels = current.allowedModels
    }
    if (!Array.isArray(allowedModels) || allowedModels.length === 0) return null
    const ids = new Set()
    for (const model of config.models || []) {
      if (!model || model.enabled === false) continue
      if (allowedModels.some(route => route.provider === model.provider && (route.model === model.model || route.model === model.id))) {
        ids.add(model.id)
      }
    }
    return ids
  }

  function nativeSelectedRoute(config, agent, resolvedRoute) {
    if (config.orchestrator.native_selection_priority === false) return null
    if (!isChildAgent(agent)) return null
    const parent = parentAgentOf(agent)
    if (!parent) return null
    const parentRoute = routeOfAgent(parent)
    if (!parentRoute) return null
    const childRoute = resolvedRoute?.provider && resolvedRoute?.model
      ? { provider: resolvedRoute.provider, model: resolvedRoute.model }
      : routeOfAgent(agent)
    if (!childRoute) return null
    if (childRoute.provider === parentRoute.provider && childRoute.model === parentRoute.model) return null
    return childRoute
  }

  /**
   * Apply the DSH-native / skill boundaries to a subagent route:
   *  - native explicit selection wins unless a plugin override/policy is bound;
   *  - fork children keep the parent route unless an override is bound;
   *  - automatic plugin routing for other children uses the orchestrator task
   *    class and respects DSH's subagent allow-list when available;
   *  - top-level agents keep the original RouterEngine behaviour.
   */
  function resolveEffectiveRoute({ config, agent, sessionInfo, taskInfo, text, baseRoute, resolvedRoute }) {
    const orchestrator = config.orchestrator
    const child = isChildAgent(agent)
    const overrideMatched = hasOverrideMatch(config, sessionInfo)
    if (child && !overrideMatched) {
      if (orchestrator.respect_fork_inheritance !== false && isForkChild(agent)) {
        return { passthrough: true, reason: 'fork-inherit: 沿用原生 fork 继承路由' }
      }
      const native = nativeSelectedRoute(config, agent, resolvedRoute)
      if (native) {
        const entry = modelEntryForRoute(config, native)
        if (entry) {
          return {
            modelId: entry.id,
            provider: entry.provider,
            model: entry.model,
            entry,
            taskType: taskInfo?.type || 'default',
            difficulty: taskInfo?.difficulty || 'medium',
            chain: [entry.id],
            reason: `native-selection:${native.provider}/${native.model}`,
            cascade: 'native',
            catalogExplicit: entry.catalogOnly === true,
          }
        }
        return { passthrough: true, reason: `native-selection:${native.provider}/${native.model} 未在插件注册表中` }
      }
    }
    if (!baseRoute || baseRoute.passthrough) return baseRoute
    if (!(child && orchestrator.apply_to_subagents !== false && orchestrator.enabled && baseRoute.cascade === 'score')) {
      return baseRoute
    }
    const allowed = nativeAllowedModelIds(config, agent)
    const taskClass = classifyTaskClass(text, { taskType: taskInfo?.type })
    const plan = planTask({
      config,
      text,
      taskClass,
      taskType: taskInfo?.type,
      health: Object.fromEntries(health),
      feedback: feedbackStore.get(),
      allowedModelIds: allowed || undefined,
    })
    if (!plan.ok) {
      if (allowed !== null) return { passthrough: true, reason: `native-allowlist: 没有允许的插件路由（${plan.error}）` }
      return baseRoute
    }
    const entry = modelEntryForRoute(config, plan.primary)
    if (!entry) return allowed !== null ? { passthrough: true, reason: 'native-allowlist: 首选模型不在注册表' } : baseRoute
    return {
      modelId: entry.id,
      provider: entry.provider,
      model: entry.model,
      entry,
      taskType: taskInfo?.type || 'default',
      difficulty: taskInfo?.difficulty || 'medium',
      chain: [entry.id, ...plan.fallback],
      reason: `orchestrator:${plan.task_class} ${plan.reason}`,
      cascade: 'orchestrator',
      taskClass: plan.task_class,
      candidateSource: plan.candidate_source,
      catalogExplicit: entry.catalogOnly === true,
      orchestrator: {
        task_class: plan.task_class,
        weights: plan.weights,
        score: plan.scores?.[0]?.score ?? null,
      },
    }
  }

  async function simpleCompletion({ entry, promptText, maxTokens, timeoutMs, signal, purpose = 'aux' }) {
    const signalCombined = combineSignals(signal, timeoutMs)
    const effort = Array.isArray(entry.efforts) && entry.efforts.includes(entry.defaultEffort) ? entry.defaultEffort : undefined
    let text = ''
    let usage
    let failure = null
    try {
      for await (const chunk of ctx.llm.stream({
        provider: entry.provider,
        model: entry.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptText }] }],
        maxTokens,
        signal: signalCombined,
        ...(effort ? { reasoningEffort: effort } : {}),
      })) {
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage
        else if (chunk.type === 'finish') {
          if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
            failure = { code: chunk.reason.failure?.code || chunk.reason.kind, message: chunk.reason.failure?.message || chunk.reason.kind }
          }
        }
      }
    } catch (error) {
      failure = { code: error?.code || 'ERROR', message: error?.message || String(error) }
    }
    void purpose
    return { text, usage, failure }
  }

  async function consultModel({ agent, fold, taskInfo, reason, config, signal }) {
    const entry = consultantModelFor(config.stall, config)
    if (!entry) return { text: '', entry: null }
    const summary = buildHandoffSummary(fold, {
      maxChars: Math.min(1000, config.collaboration.handoff.maxChars),
      reason,
      taskType: taskInfo.type,
      difficulty: taskInfo.difficulty,
    })
    const promptText = [
      '你是多模型协同中的辅助评审模型。主模型在任务中长时间没有进展，请基于下面的交接摘要用简洁的中文要点给出：',
      '1) 阻塞点；2) 下一步可立即执行的具体行动（可含命令/代码）；3) 要避免的坑。',
      '不要重写整个任务，不要编造未提供的文件内容。',
      '',
      summary,
    ].join('\n')
    const result = await simpleCompletion({
      entry,
      promptText,
      maxTokens: config.collaboration.consult.maxTokens,
      timeoutMs: config.collaboration.consult.timeoutMs,
      signal,
      purpose: 'consult',
    })
    if (result.usage) stats.recordAux('consult', entry.id, result.usage)
    else stats.recordAux('consult', entry.id)
    if (result.text.trim()) logger.info?.(`[dsh-multi-router] 辅助模型 ${entry.name || entry.id} 已返回建议（${result.text.length} 字）`)
    return { text: result.text.trim(), entry, failure: result.failure }
  }

  async function runParallel({ agent, fold, taskInfo, text, config, signal, turn, step }) {
    const parallel = config.collaboration.parallel
    const entries = []
    for (const id of parallel.modelIds) {
      const model = config.models.find(item => item.id === id && item.enabled !== false)
      if (model && !entries.some(entry => entry.id === model.id)) entries.push(model)
    }
    if (entries.length < 2) return null
    const summary = buildHandoffSummary(fold, {
      maxChars: 1000,
      reason: '并行草稿上下文',
      taskType: taskInfo.type,
      difficulty: taskInfo.difficulty,
    })
    const promptText = [
      '你是候选模型之一。请针对下面的用户任务直接给出完整、可采用的回答草稿（纯文本，不要提及你是候选模型）。',
      '',
      `用户任务：\n${truncate(text, 2500)}`,
      '',
      `上下文摘要：\n${summary}`,
    ].join('\n')
    const settled = await Promise.allSettled(entries.map(async entry => {
      const result = await simpleCompletion({
        entry,
        promptText,
        maxTokens: parallel.maxTokens,
        timeoutMs: 90000,
        signal,
        purpose: 'parallel',
      })
      if (result.usage) stats.recordAux('parallel', entry.id, result.usage)
      else stats.recordAux('parallel', entry.id)
      return { entry, ...result }
    }))
    const viable = settled
      .filter(item => item.status === 'fulfilled' && item.value.text.trim().length > 0)
      .map(item => item.value)
    if (viable.length === 0) return null
    let chosen = null
    let how = 'heuristic'
    const judge = parallel.judgeModelId ? config.models.find(item => item.id === parallel.judgeModelId && item.enabled !== false) : null
    if (judge && viable.length > 1) {
      const judgePrompt = [
        '下面是多个模型针对同一任务给出的草稿，请选出最适合直接采用的一份。',
        '只输出一行：最佳编号=<数字> 理由=<不超过 40 字>',
        '',
        viable.map((item, index) => `【候选 ${index + 1}｜${item.entry.name || item.entry.id}】\n${truncate(item.text, 1400)}`).join('\n\n'),
      ].join('\n')
      const judged = await simpleCompletion({
        entry: judge,
        promptText: judgePrompt,
        maxTokens: 256,
        timeoutMs: 45000,
        signal,
        purpose: 'judge',
      })
      if (judged.usage) stats.recordAux('judge', judge.id, judged.usage)
      else stats.recordAux('judge', judge.id)
      const index = pickCandidateByJudge(judged.text, viable.length)
      if (index >= 0) {
        chosen = viable[index]
        how = `judge:${judge.name || judge.id}`
      }
    }
    if (!chosen) chosen = viable.slice().sort((left, right) => right.text.length - left.text.length)[0]
    stats.addDecision({
      kind: 'parallel',
      agentId: agent.id,
      sessionId: sessionIdOf(agent),
      turn,
      step,
      taskType: taskInfo.type,
      difficulty: taskInfo.difficulty,
      modelId: chosen.entry.id,
      modelName: chosen.entry.name,
      provider: chosen.entry.provider,
      model: chosen.entry.model,
      cascade: 'parallel',
      reason: `best-of-${entries.length}（${how}，候选：${viable.map(item => item.entry.id).join('、')}）`,
      inputSummary: truncate(text, 90),
    })
    return {
      chosen,
      message: makePluginMessage([
        `【dsh-multi-router · 并行对比】已让 ${viable.map(item => item.entry.name || item.entry.id).join('、')} 并行为本任务生成草稿，${how} 选出最佳草稿（来源：${chosen.entry.name || chosen.entry.id}）。`,
        '以下为草稿，请在它的基础上审查、修正并继续推进：',
        '',
        truncate(chosen.text, Math.max(400, Math.min(1800, parallel.maxTokens * 2))),
      ].join('\n'), agent.session),
    }
  }

  // ---------------------------------------------------------------- hook handlers
  async function handlePreStep(payload, decision) {
    if (!decision || decision.kind === 'reject' || payload?.signal?.aborted) return decision
    const agent = payload?.agent
    if (!agent) return decision
    const config = configStore.get()
    if (!config.enabled) return decision
    const state = stateOf(agent)
    const currentNow = now()
    const fold = foldSession(eventsOf(agent), currentNow)
    const turn = payload.turn ?? fold.turn ?? 0
    const step = payload.step ?? fold.stepsThisTurn ?? 1
    resetStepState(state, turn, step)
    if (state.escalated && state.escalated.turn !== turn) state.escalated = null
    if (state.nextOverride && (state.nextOverride.turn !== turn || state.nextOverride.step !== step)) state.nextOverride = null

    const claimed = claimedUserText(payload.messages)
    const text = claimed || fold.currentTurnUserText || fold.lastUserText || fold.firstUserText || ''
    const taskInfo = classifyCached(agent, text, fold)
    const extra = []
    // If the host reruns pre-step for a retried step, honour the fallback target
    // chosen by handleRequestError; otherwise the fresh score could overwrite it.
    const retryOverride = state.nextOverride && state.nextOverride.turn === turn && state.nextOverride.step === step
      ? state.nextOverride
      : null

    // -- stall detection + escalation / consultation
    const stallResult = detectStall({ fold, stall: config.stall, state: state.stall, step, now: currentNow })
    if (stallResult.stalled) {
      const reasonText = stallResult.reasons.join('；')
      const wantsConsult = stallResult.action === 'consult' || stallResult.action === 'both'
      const wantsEscalate = stallResult.action === 'escalate' || stallResult.action === 'both'
      let advice = ''
      let consultantEntry = null
      if (wantsConsult) {
        // A failed auxiliary call must never swallow escalation / the handoff.
        try {
          const answered = await consultModel({ agent, fold, taskInfo, reason: reasonText, config, signal: payload.signal })
          advice = answered.text || ''
          consultantEntry = answered.entry || null
        } catch (error) {
          logger.warn?.(`[dsh-multi-router] 辅助模型咨询失败：${error?.message || error}`)
        }
      }
      let escalatedTo = null
      if (wantsEscalate) {
        const strong = config.models.find(model => model.id === config.stall.strongModelId && model.enabled !== false)
        if (strong) {
          state.escalated = { turn, modelId: strong.id, reason: `stall:${reasonText}` }
          escalatedTo = strong.name || strong.id
        }
      }
      recordStallIntervention(state.stall, { turn, step, action: stallResult.action, now: currentNow })
      const summary = buildHandoffSummary(fold, {
        maxChars: config.collaboration.handoff.maxChars,
        reason: reasonText,
        taskType: taskInfo.type,
        difficulty: taskInfo.difficulty,
        advice,
      })
      extra.push(buildStallContext({
        fold,
        reason: reasonText,
        summary,
        advice,
        escalatedTo,
        taskType: taskInfo.type,
        difficulty: taskInfo.difficulty,
        session: agent.session,
      }))
      stats.recordStall({ agentId: agent.id })
      stats.addDecision({
        kind: 'stall',
        agentId: agent.id,
        sessionId: sessionIdOf(agent),
        turn,
        step,
        taskType: taskInfo.type,
        difficulty: taskInfo.difficulty,
        modelId: wantsEscalate ? (config.stall.strongModelId || '') : (consultantEntry?.id || ''),
        modelName: escalatedTo || consultantEntry?.name || '',
        provider: '',
        model: '',
        cascade: 'stall',
        reason: `stall:${reasonText}（action=${stallResult.action}${consultantEntry ? `，辅助=${consultantEntry.id}` : ''}）`,
        inputSummary: truncate(text, 90),
      })
    }

    // -- optional best-of-n parallel drafts for configured task types
    const parallel = config.collaboration.parallel
    if (parallel.enabled
      && (parallel.taskTypes || []).includes(taskInfo.type)
      && fold.assistantThisTurn === 0
      && state.parallelDoneTurn !== turn) {
      state.parallelDoneTurn = turn
      try {
        const batch = await runParallel({ agent, fold, taskInfo, text, config, signal: payload.signal, turn, step })
        if (batch?.message) extra.push(batch.message)
      } catch (error) {
        logger.warn?.(`[dsh-multi-router] 并行草稿失败：${error.message}`)
      }
    }

    // -- choose the route for the upcoming request
    const sessionInfo = {
      agentId: agent.id,
      preset: sessionPreset(agent.session),
      // A freshly spawned child has no persisted user event at its first pre-step:
      // `payload.messages` (claimed) is the only reliable user-text source there.
      // Without this fallback, titleIncludes agentOverrides never match first requests.
      title: fold.firstUserText || fold.lastUserText || text || '',
      firstUserText: fold.firstUserText || text || '',
    }
    let force = null
    const temp = readTempOverride(configStore.dir, currentNow)
    if (temp && temp.modelId) {
      const matches = !temp.agentId || temp.agentId === '*' || temp.agentId === agent.id
      if (matches) force = { modelId: temp.modelId, reason: temp.reason || 'cli-temp-override' }
    }
    if (!force && state.escalated && state.escalated.turn === turn) {
      force = { modelId: state.escalated.modelId, reason: state.escalated.reason }
    }
    // -- budget check (uses full session log tokens for accuracy)
    const budget = config.budget
    const sessionExceeded = budget.perSessionTokens > 0 && fold.totalTokens >= budget.perSessionTokens
    const turnExceeded = budget.perTurnTokens > 0 && fold.tokensThisTurn >= budget.perTurnTokens
    if (sessionExceeded || turnExceeded) {
      const which = sessionExceeded ? `会话 ${fold.totalTokens} tokens` : `本回合 ${fold.tokensThisTurn} tokens`
      if (budget.action === 'downgrade') {
        const cheap = config.models.find(model => model.id === budget.cheapModelId && model.enabled !== false)
        if (cheap) force = { modelId: cheap.id, reason: `budget-downgrade:${which}` }
      } else {
        const sessionWarn = sessionExceeded && !state.budgetWarnSession
        const turnWarn = turnExceeded && state.budgetWarnTurn !== turn
        if (sessionWarn || turnWarn) {
          if (sessionExceeded) state.budgetWarnSession = true
          if (turnExceeded) state.budgetWarnTurn = turn
          extra.push(makePluginMessage(`【dsh-multi-router】用量提醒：${which} 已超过预算上限。请在完成当前任务后考虑切换省钱模式或提高预算。`, agent.session))
          stats.addDecision({
            kind: 'budget',
            agentId: agent.id,
            sessionId: sessionIdOf(agent),
            turn,
            step,
            taskType: taskInfo.type,
            difficulty: taskInfo.difficulty,
            modelId: '',
            cascade: 'budget',
            reason: `预算提醒：${which}`,
            inputSummary: truncate(text, 90),
          })
        }
      }
    }
    // -- optional serial relay
    const relay = config.collaboration.relay
    if (!force && relay.enabled) {
      let phase = 'execute'
      let modelId = relay.executeModelId
      if (step === 1) { phase = 'plan'; modelId = relay.planModelId }
      else if ((relay.reviewKeywords || []).some(word => text.toLowerCase().includes(String(word).toLowerCase()))) {
        phase = 'review'
        modelId = relay.reviewModelId
      }
      const relayEntry = modelId ? config.models.find(model => model.id === modelId && model.enabled !== false) : null
      if (relayEntry) force = { modelId: relayEntry.id, reason: `relay:${phase}` }
    }

    if (retryOverride) force = { modelId: retryOverride.modelId, reason: retryOverride.reason }
    const baseRoute = engine.route({
      sessionInfo,
      taskInfo,
      text,
      forceModelId: force?.modelId,
      forceReason: force?.reason,
      excludeIds: state.triedModels,
    })
    const route = force ? baseRoute : resolveEffectiveRoute({
      config,
      agent,
      sessionInfo,
      taskInfo,
      text,
      baseRoute,
    })
    state.pending = {
      turn,
      step,
      route,
      taskInfo,
      text,
      textSummary: truncate(text, 120),
    }

    if (route && !route.passthrough) {
      const prev = previousHeaderConfig(agent) || state.lastRequestedRoute
      if (prev && (prev.provider !== route.provider || prev.model !== route.model)) {
        const toLabel = route.entry?.name && route.entry.name !== route.model
          ? `${routeLabelOf(route.provider, route.model)}（${route.entry.name}）`
          : routeLabelOf(route.provider, route.model)
        extra.push(buildSwitchNotice({
          from: routeLabelOf(prev.provider, prev.model),
          to: toLabel,
          reason: route.reason,
          taskType: route.taskType,
          session: agent.session,
        }))
      }
    }

    if (extra.length === 0) return decision
    return { ...decision, messages: [...(decision.messages || []), ...extra] }
  }

  function composeConfig(resolved, route) {
    const next = { ...resolved, provider: route.provider, model: route.model }
    const efforts = Array.isArray(route.entry?.efforts) ? route.entry.efforts : []
    if (efforts.length > 0) {
      const wanted = efforts.includes(resolved.reasoningEffort)
        ? resolved.reasoningEffort
        : (route.entry.defaultEffort && efforts.includes(route.entry.defaultEffort) ? route.entry.defaultEffort : undefined)
      if (wanted) next.reasoningEffort = wanted
      else delete next.reasoningEffort
    } else {
      delete next.reasoningEffort
    }
    return next
  }

  async function handleRequest(payload, resolved) {
    const agent = payload?.agent
    if (!agent) return resolved
    const config = configStore.get()
    if (!config.enabled) return resolved
    const state = stateOf(agent)
    const turn = payload.turn ?? 0
    const step = payload.step ?? 0
    const key = `${turn}:${step}`
    const stepChanged = state.stepKey !== key
    resetStepState(state, turn, step)
    if (state.escalated && state.escalated.turn !== turn) state.escalated = null

    let pending = state.pending && state.pending.turn === turn && state.pending.step === step ? state.pending : null
    let route
    let taskInfo
    let text
    let textSummary
    if (pending) {
      route = pending.route
      taskInfo = pending.taskInfo
      text = pending.text
      textSummary = pending.textSummary
    } else {
      const currentNow = now()
      const fold = foldSession(eventsOf(agent), currentNow)
      text = fold.currentTurnUserText || fold.lastUserText || fold.firstUserText || ''
      taskInfo = classifyCached(agent, text, fold)
      textSummary = truncate(text, 120)
      const sessionInfo = {
        agentId: agent.id,
        preset: sessionPreset(agent.session),
        title: fold.firstUserText || fold.lastUserText || text || '',
        firstUserText: fold.firstUserText || text || '',
      }
      const temp = readTempOverride(configStore.dir, currentNow)
      const tempForce = temp && temp.modelId && (!temp.agentId || temp.agentId === '*' || temp.agentId === agent.id)
        ? { modelId: temp.modelId, reason: temp.reason || 'cli-temp-override' }
        : null
      const escForce = !tempForce && state.escalated && state.escalated.turn === turn
        ? { modelId: state.escalated.modelId, reason: state.escalated.reason }
        : null
      const force = tempForce || escForce
      const baseRoute = engine.route({
        sessionInfo,
        taskInfo,
        text,
        forceModelId: force?.modelId,
        forceReason: force?.reason,
        excludeIds: state.triedModels,
      })
      route = force ? baseRoute : resolveEffectiveRoute({
        config,
        agent,
        sessionInfo,
        taskInfo,
        text,
        baseRoute,
        resolvedRoute: resolved,
      })
    }
    if (!route) return resolved
    if (route.passthrough) {
      state.currentRequest = null
      return resolved
    }
    if (state.nextOverride && state.nextOverride.turn === turn && state.nextOverride.step === step) {
      // A policy-controlled route keeps its exhaustive chain/policy identity
      // across fallbacks; otherwise the forced route would rebuild the default
      // chain and could escape to a model outside the policy.
      const policyContext = state.lastDecision?.policyId
        ? {
          chain: state.lastDecision.chain,
          policyId: state.lastDecision.policyId,
          ...(state.lastDecision.policyName ? { policyName: state.lastDecision.policyName } : {}),
        }
        : null
      const forced = engine.route({
        sessionInfo: { agentId: agent.id },
        taskInfo: taskInfo || { type: 'default', difficulty: 'medium' },
        text: text || '',
        forceModelId: state.nextOverride.modelId,
        forceReason: state.nextOverride.reason,
      })
      if (forced && !forced.passthrough) {
        route = policyContext ? { ...forced, ...policyContext } : forced
        state.nextOverride = null
        if (state.pending) state.pending.route = route
      } else {
        // The fallback target vanished (disabled/deleted between error and retry):
        // re-route while excluding models already attempted this step.
        state.nextOverride = null
        const reRouted = engine.route({
          sessionInfo: { agentId: agent.id },
          taskInfo: taskInfo || { type: 'default', difficulty: 'medium' },
          text: text || '',
          excludeIds: state.triedModels,
        })
        if (!reRouted || reRouted.passthrough) return resolved
        route = reRouted
        if (state.pending) state.pending.route = reRouted
      }
    }

    const next = route.cascade === 'native' ? { ...resolved } : composeConfig(resolved, route)
    const sessionId = sessionIdOf(agent)
    const taskType = taskInfo?.type || route.taskType || 'default'
    if (!state.triedModels.includes(route.modelId)) state.triedModels.push(route.modelId)
    state.currentRequest = {
      turn,
      step,
      modelId: route.modelId,
      provider: route.provider,
      model: route.model,
      taskType,
      sessionId,
      textSummary,
      text: (text || '').slice(0, 8000),
    }
    state.lastDecision = route
    state.lastRequestedRoute = { provider: route.provider, model: route.model, modelId: route.modelId }
    state.requestStartedAt.set(key, { time: now(), modelId: route.modelId, taskType })
    if (state.requestStartedAt.size > 64) {
      const oldest = state.requestStartedAt.keys().next().value
      state.requestStartedAt.delete(oldest)
    }
    stats.recordRequest({ modelId: route.modelId, agentId: agent.id, taskType, sessionId })
    if (state.lastCountedStepKey !== key) {
      state.lastCountedStepKey = key
      if (resolved.provider !== route.provider || resolved.model !== route.model) {
        stats.recordSwitch({
          fromModelId: modelIdForRoute(config, resolved.provider, resolved.model),
          toModelId: route.modelId,
          agentId: agent.id,
          sessionId,
        })
      }
    }
    const decisionKey = `${key}|${route.modelId}|${route.cascade}|${route.ruleId || ''}|${route.reason}`
    if (state.lastDecisionKey !== decisionKey) {
      state.lastDecisionKey = decisionKey
      stats.addDecision({
        kind: 'route',
        agentId: agent.id,
        sessionId,
        turn,
        step,
        taskType,
        difficulty: taskInfo?.difficulty || route.difficulty || 'medium',
        modelId: route.modelId,
        modelName: route.entry?.name || route.modelId,
        provider: route.provider,
        model: route.model,
        cascade: route.cascade || 'score',
        ruleId: route.ruleId || null,
        taskClass: route.taskClass || null,
        candidateSource: route.candidateSource || null,
        catalogExplicit: route.catalogExplicit === true,
        orchestrator: route.orchestrator || null,
        reason: route.reason,
        inputSummary: truncate(textSummary || text || '', 100),
        score: route.orchestrator?.score ?? route.score ?? null,
      })
    }
    void stepChanged
    return next
  }

  async function handleRequestError(payload, next) {
    const agent = payload?.agent
    if (!agent) return next()
    const config = configStore.get()
    if (!config.enabled || !config.fallback.enabled) return next()
    const state = stateOf(agent)
    const turn = payload.turn ?? 0
    const step = payload.step ?? 0
    const current = state.currentRequest
    if (!current || current.turn !== turn || current.step !== step) return next()
    const failure = payload.failure || {}
    const code = String(failure.code || 'UNKNOWN')
    stats.recordFailure({ modelId: current.modelId, agentId: agent.id, taskType: current.taskType, sessionId: current.sessionId })
    if (!(config.fallback.codes || []).includes(code)) return next()
    const key = `${turn}:${step}`
    if (state.fallbackAttempts.key !== key) state.fallbackAttempts = { key, count: 0 }
    if (state.fallbackAttempts.count >= config.fallback.maxAttempts) return next()
    if (!state.triedModels.includes(current.modelId)) state.triedModels.push(current.modelId)
    let nextRoute = engine.nextFallback(state.lastDecision, state.triedModels)
    if (!nextRoute && !state.lastDecision?.policyId) {
      // The last decision might have been a force route whose chain came from a stale task; retry from a fresh route.
      // Policy-controlled (exact) chains must not fall through to unrelated models.
      const text = current.text || current.textSummary || ''
      const fresh = engine.route({
        sessionInfo: { agentId: agent.id },
        taskInfo: { type: current.taskType || 'default', difficulty: 'medium' },
        text,
        excludeIds: state.triedModels,
      })
      if (fresh) nextRoute = engine.nextFallback(fresh, state.triedModels)
    }
    if (!nextRoute) return next()
    const attempts = state.fallbackAttempts.count
    state.fallbackAttempts.count += 1
    const delay = Math.min(config.fallback.maxDelayMs, config.fallback.baseDelayMs * (2 ** attempts))
    if (delay > 0) {
      const waited = await sleepAbortable(delay, payload.signal)
      if (!waited) return next()
    }
    // Marking nextRoute as tried is deferred to handleRequest (when the retry is
    // actually dispatched); an aborted backoff must not poison the tried list.
    state.nextOverride = { turn, step, modelId: nextRoute.modelId, reason: `fallback:${code}` }
    stats.recordSwitch({ fromModelId: current.modelId, toModelId: nextRoute.modelId, agentId: agent.id, sessionId: current.sessionId })
    stats.addDecision({
      kind: 'fallback',
      agentId: agent.id,
      sessionId: current.sessionId,
      turn,
      step,
      taskType: current.taskType,
      difficulty: state.lastDecision?.difficulty || 'medium',
      modelId: nextRoute.modelId,
      modelName: nextRoute.entry?.name || nextRoute.modelId,
      provider: nextRoute.provider,
      model: nextRoute.model,
      cascade: 'fallback',
      reason: `fallback:${code}（${current.modelId} 失败 → ${nextRoute.modelId}）`,
      failureCode: code,
      failureMessage: truncate(failure.message || '', 160),
      inputSummary: truncate(current.textSummary || '', 100),
    })
    return { kind: 'retry' }
  }

  function onSessionEvent(session, event) {
    if (!event || typeof event !== 'object') return
    if (event.type !== 'assistant/message') return
    try {
      const data = event.data || {}
      const source = data.message?.source || {}
      const config = configStore.get()
      const sessionId = session?.id || 'unknown'
      const state = agentStates.get(sessionId)
      const key = `${data.turn}:${data.step}`
      if (state?.successCounted?.has(key)) return
      const started = state?.requestStartedAt?.get(key)
      if (started) state.requestStartedAt.delete(key)
      // Prefer the route actually recorded when the request was dispatched:
      // it survives duplicate provider/model names and identifies OpenAI-compat
      // adapter models unambiguously.
      const modelId = started?.modelId || modelIdForRoute(config, source.provider, source.model)
      if (!modelId) return
      const latencyMs = started ? Math.max(0, (typeof event.time === 'number' ? event.time : now()) - started.time) : undefined
      if (state?.successCounted) {
        state.successCounted.add(key)
        if (state.successCounted.size > 256) {
          const oldest = state.successCounted.values().next().value
          state.successCounted.delete(oldest)
        }
      }
      stats.recordSuccess({
        modelId,
        agentId: sessionId,
        taskType: started?.taskType || state?.lastDecision?.taskType || 'default',
        sessionId,
        usage: data.usage,
        latencyMs,
      })
    } catch (error) {
      logger.warn?.(`[dsh-multi-router] 记录用量失败：${error.message}`)
    }
  }

  // ---------------------------------------------------------------- API model catalog
  function loadApiCatalog() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, CATALOG_FILE), 'utf8'))
      if (raw && typeof raw === 'object' && Array.isArray(raw.apis)) return raw
    } catch { /* first run */ }
    return { generatedAt: null, apis: [] }
  }

  function saveApiCatalog() {
    try {
      fs.writeFileSync(path.join(dataDir, CATALOG_FILE), `${JSON.stringify(apiCatalog, null, 2)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`[dsh-multi-router] 保存 API 模型目录失败：${error.message}`)
    }
  }

  function catalogState() {
    return {
      ...summarizeCatalog(apiCatalog),
      job: catalogJob ? { ...catalogJob } : null,
    }
  }

  function applyCatalogToRegistry() {
    const config = configStore.get()
    const merged = mergeCatalogModels(config.models || [], apiCatalog.apis || [])
    if (JSON.stringify(merged.models) !== JSON.stringify(config.models)) {
      configStore.update({ models: merged.models })
      try { refreshAdapterCatalog() } catch { /* adapter is reloaded on next request */ }
    }
    return merged
  }

  function startCatalogRefresh({ verify = true } = {}) {
    if (catalogJob?.running) return catalogJob
    const job = {
      running: true,
      startedAt: now(),
      finishedAt: null,
      phase: 'listing',
      done: 0,
      total: 0,
      current: '',
      error: '',
    }
    catalogJob = job
    let providers = []
    try {
      providers = (ctx?.llm?.listProviders?.() || []).map(provider => ({ id: provider.id, name: provider.name }))
    } catch { providers = [] }
    const config = configStore.get()
    discoverApiModels({
      config,
      ctx,
      providers,
      fetchImpl,
      resolveKey,
      verify,
      now,
      onProgress: progress => {
        if (progress && typeof progress === 'object') {
          if (progress.phase) job.phase = progress.phase
          if (Number.isFinite(progress.done)) job.done = progress.done
          if (Number.isFinite(progress.total)) job.total = progress.total
          if (typeof progress.current === 'string') job.current = progress.current
        }
      },
      probeBuiltin: entry => simpleCompletion({
        entry,
        promptText: 'ping',
        maxTokens: 8,
        timeoutMs: 25000,
        purpose: 'health',
      }),
    }).then(result => {
      apiCatalog = result
      saveApiCatalog()
      try { applyCatalogToRegistry() } catch (error) {
        job.error = `目录已保存，但同步模型注册表失败：${error.message}`
        logger.warn?.(`[dsh-multi-router] ${job.error}`)
      }
      job.running = false
      job.finishedAt = now()
      job.phase = 'done'
      job.current = ''
      job.done = job.total
    }).catch(error => {
      job.running = false
      job.finishedAt = now()
      job.phase = 'error'
      job.current = ''
      job.error = String(error?.message || error)
    })
    return job
  }

  // ---------------------------------------------------------------- health test
  async function testModel(id, prompt) {
    const config = configStore.get()
    const entry = findModel(config, id)
    if (!entry) throw Object.assign(new Error(`未找到模型 "${id}"`), { statusCode: 404 })
    const started = now()
    const result = await simpleCompletion({
      entry,
      promptText: typeof prompt === 'string' && prompt.trim() ? prompt : '只回复 OK，不要输出其他内容。',
      maxTokens: 512,
      timeoutMs: 60000,
      signal: undefined,
      purpose: 'health',
    })
    const latencyMs = now() - started
    const ok = !result.failure
    const record = {
      ok,
      latencyMs,
      checkedAt: now(),
      sample: truncate(result.text, 80),
      ...(result.failure ? { errorCode: result.failure.code, error: truncate(result.failure.message, 200) } : {}),
    }
    health.set(id, record)
    saveHealth()
    return record
  }

  function saveHealth() {
    try {
      fs.writeFileSync(
        path.join(dataDir, 'health.json'),
        `${JSON.stringify(Object.fromEntries(health), null, 2)}\n`,
        'utf8',
      )
    } catch { /* ignore */ }
  }

  function loadHealth() {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'health.json'), 'utf8'))
      for (const [key, value] of Object.entries(raw || {})) health.set(key, value)
    } catch { /* first run */ }
  }

  // ---------------------------------------------------------------- HTTP API state
  async function describeSecrets(config) {
    const refs = [...new Set(config.models.filter(model => model.kind === 'openai' && model.apiKeyRef).map(model => model.apiKeyRef))]
    const out = {}
    const credentials = credentialsService()
    for (const ref of refs) {
      try {
        if (credentials?.describe) {
          const info = await credentials.describe(ref)
          out[ref] = { configured: Boolean(info?.configured), source: info?.source || null, writable: info?.writable ?? null }
        } else if (credentials?.resolve) {
          out[ref] = { configured: Boolean((await credentials.resolve(ref))?.value), source: null, writable: null }
        } else {
          out[ref] = { configured: Boolean(process.env?.[ref]), source: process.env?.[ref] ? 'env' : null, writable: false }
        }
      } catch {
        out[ref] = { configured: false, source: null, writable: null, error: true }
      }
    }
    return out
  }

  let agentsService = null
  function liveAgents() {
    try {
      if (!agentsService?.list) return []
      return agentsService.list().map(agent => {
        const fold = foldSession(eventsOf(agent), now())
        return {
          id: agent.id,
          status: agent.status,
          preset: sessionPreset(agent.session),
          title: truncate(fold.firstUserText || fold.lastUserText || '', 60),
        }
      })
    } catch { return [] }
  }

  function auditNow(config = configStore.get(), decisions = null) {
    return auditRouting({
      config,
      decisions: Array.isArray(decisions) ? decisions : stats.decisions(500),
      feedback: feedbackStore.get(),
      ledger: config.orchestrator.ledger,
      statsTotal: stats.snapshot().total,
    })
  }

  async function buildState() {
    const config = configStore.get()
    const statsState = stats.snapshot()
    const healthObj = Object.fromEntries(health)
    let providers = []
    try {
      providers = (ctx?.llm?.listProviders?.() || []).map(provider => ({ id: provider.id, name: provider.name }))
    } catch { /* ignore */ }
    return {
      ok: true,
      version: PLUGIN_VERSION,
      enabled: config.enabled,
      config,
      secrets: await describeSecrets(config),
      agents: liveAgents(),
      providers,
      scores: Object.fromEntries(TASK_TYPES.map(type => [type, engine.scoreboard(type)])),
      stats: {
        total: presentBucket(statsState.total),
        byModel: Object.fromEntries(Object.entries(statsState.byModel).map(([key, value]) => [key, presentBucket(value)])),
        byAgent: Object.fromEntries(Object.entries(statsState.byAgent).map(([key, value]) => [key, presentBucket(value)])),
        byTask: Object.fromEntries(Object.entries(statsState.byTask).map(([key, value]) => [key, presentBucket(value)])),
      },
      decisions: stats.decisions(90),
      presets: presetInfo(),
      health: healthObj,
      apiCatalog: catalogState(),
      orchestrator: {
        enabled: config.orchestrator.enabled,
        manifest: buildManifest(config, { health: healthObj }),
        feedback: feedbackStore.get(),
        audit: auditNow(config),
        ledger_summary: summarizeLedger(config.orchestrator.ledger),
      },
      meta: {
        dataDir: configStore.dir,
        configFile: configStore.file,
        decisionsFile: path.join(dataDir, DECISIONS_FILE),
        overrideFile: path.join(dataDir, OVERRIDE_FILE),
        catalogFile: path.join(dataDir, CATALOG_FILE),
        tempOverride: readTempOverride(configStore.dir, now()),
      },
    }
  }

  // ---------------------------------------------------------------- API handler
  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > 1_000_000) {
        try { req.destroy?.() } catch { /* ignore */ }
        throw Object.assign(new Error('请求体过大'), { statusCode: 413 })
      }
      chunks.push(buffer)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    try {
      return parseJsonBody(text)
    } catch (error) {
      throw Object.assign(new Error(`请求体不是合法 JSON：${error?.message || error}`), { statusCode: 400 })
    }
  }

  function sendJson(res, status, value) {
    res.statusCode = status
    res.setHeader?.('content-type', 'application/json; charset=utf-8')
    res.setHeader?.('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  }

  async function setSecret(ref, value) {
    if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
      throw Object.assign(new Error('密钥引用名必须是合法的环境变量名（字母/数字/下划线，不能以数字开头）'), { statusCode: 400 })
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw Object.assign(new Error('密钥值不能为空'), { statusCode: 400 })
    }
    const credentials = credentialsService()
    if (!credentials?.set) throw Object.assign(new Error('当前宿主没有 credentials 服务，无法保存密钥'), { statusCode: 501 })
    await credentials.set(ref, value.trim())
  }

  async function handleApi(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
        sendJson(res, 404, { ok: false, error: 'not found' })
        return
      }
      const route = url.pathname.slice(API_PREFIX.length) || '/'
      const method = (req.method || 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        const rawHeaders = req.headers || {}
        const contentType = String(
          rawHeaders['content-type'] || (typeof rawHeaders.get === 'function' ? rawHeaders.get('content-type') : '') || '',
        ).toLowerCase()
        if (!contentType.includes('application/json')) {
          sendJson(res, 415, { ok: false, error: 'Content-Type 必须是 application/json' })
          return
        }
      }
      const state = () => buildState()
      if (method === 'GET' && route === '/state') {
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/config') {
        const body = await readBody(req)
        const patch = body.patch !== undefined ? body.patch : body
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw Object.assign(new Error('patch 必须是 JSON 对象'), { statusCode: 400 })
        }
        if (Object.keys(patch).length === 0) {
          throw Object.assign(new Error('配置补丁不能为空'), { statusCode: 400 })
        }
        configStore.update(patch)
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/preset') {
        const body = await readBody(req)
        if (typeof body?.name !== 'string') throw Object.assign(new Error('缺少 preset name'), { statusCode: 400 })
        configStore.applyPreset(body.name)
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/models') {
        const body = await readBody(req)
        const model = body?.model
        if (!model || typeof model !== 'object') throw Object.assign(new Error('缺少 model'), { statusCode: 400 })
        const copy = structuredClone(model)
        const secretValue = copy.apiKeyValue
        delete copy.apiKeyValue
        const willBeOpenai = copy.kind === 'openai' || (!copy.kind && Boolean(copy.baseUrl))
        if (!willBeOpenai && copy.provider === PROVIDER_ROUTE) {
          throw Object.assign(new Error('内置模型的 provider 不能是 dsh-multi-router（插件自身路由名）。要接官方 API，请把类型改为「OpenAI 兼容官方接口」并填 baseUrl 与密钥引用。'), { statusCode: 400 })
        }
        if (willBeOpenai) {
          let parsedUrl = null
          try { parsedUrl = new URL(String(copy.baseUrl || '')) } catch { parsedUrl = null }
          if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
            throw Object.assign(new Error('OpenAI 兼容模型的 baseUrl 必须是合法的 http(s) 地址'), { statusCode: 400 })
          }
        }
        if (typeof secretValue === 'string' && secretValue.trim() !== '') {
          if (!copy.apiKeyRef) throw Object.assign(new Error('填写密钥值前需要先给出密钥引用名 apiKeyRef'), { statusCode: 400 })
          await setSecret(copy.apiKeyRef, secretValue)
        }
        configStore.upsertModel(copy)
        refreshAdapterCatalog()
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/models/delete') {
        const body = await readBody(req)
        if (typeof body?.id !== 'string') throw Object.assign(new Error('缺少模型 id'), { statusCode: 400 })
        configStore.removeModel(body.id)
        refreshAdapterCatalog()
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/models/test') {
        const body = await readBody(req)
        if (typeof body?.id !== 'string') throw Object.assign(new Error('缺少模型 id'), { statusCode: 400 })
        const record = await testModel(body.id, body.prompt)
        sendJson(res, 200, { ok: true, result: record, state: await state() })
        return
      }
      if (method === 'GET' && (route === '/models/catalog' || route === '/models/catalog/status')) {
        sendJson(res, 200, { ok: true, catalog: catalogState() })
        return
      }
      if (method === 'POST' && route === '/models/catalog/refresh') {
        const body = await readBody(req)
        const job = startCatalogRefresh({ verify: body?.verify !== false })
        sendJson(res, 202, { ok: true, job: { ...job }, catalog: catalogState() })
        return
      }
      if (method === 'POST' && route === '/secret') {
        const body = await readBody(req)
        await setSecret(body?.ref, body?.value)
        sendJson(res, 200, await state())
        return
      }
      if (method === 'POST' && route === '/stats/reset') {
        stats.reset()
        sendJson(res, 200, await state())
        return
      }
      if (method === 'GET' && route === '/orchestrator/state') {
        const config = configStore.get()
        sendJson(res, 200, {
          ok: true,
          manifest: buildManifest(config, { health: Object.fromEntries(health) }),
          task_classes: config.orchestrator.task_classes,
          feedback: feedbackStore.get(),
          feedback_file: feedbackStore.file,
          config: config.orchestrator,
          audit: auditNow(config),
          ledger: config.orchestrator.ledger,
          ledger_summary: summarizeLedger(config.orchestrator.ledger),
          capability_matrix: config.orchestrator.capability_matrix,
          scaling: config.orchestrator.scaling,
          templates: {
            dispatch_template: config.orchestrator.dispatch_template,
            receipt_template: config.orchestrator.receipt_template,
          },
        })
        return
      }
      if (method === 'POST' && route === '/orchestrator/plan') {
        const body = await readBody(req)
        const config = configStore.get()
        if (!config.orchestrator.enabled) {
          throw Object.assign(new Error('orchestrator_disabled'), { statusCode: 400 })
        }
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) throw Object.assign(new Error('缺少 text'), { statusCode: 400 })
        const readString = (value, name) => {
          if (value === undefined || value === null) return ''
          if (typeof value !== 'string') throw Object.assign(new Error(`${name} 必须是字符串`), { statusCode: 400 })
          return value
        }
        const context = readString(body.context, 'context')
        const subtask = readString(body.subtask, 'subtask')
        const acceptanceCriteria = readString(body.acceptance_criteria, 'acceptance_criteria')
        let taskType
        if (body.task_type !== undefined && body.task_type !== null) {
          if (typeof body.task_type !== 'string') throw Object.assign(new Error('task_type 必须是字符串'), { statusCode: 400 })
          taskType = body.task_type
        }
        const taskClassNames = taskClassNamesOf(config)
        let taskClass
        if (body.task_class !== undefined && body.task_class !== null) {
          if (typeof body.task_class !== 'string' || !taskClassNames.includes(body.task_class)) {
            throw Object.assign(new Error(`task_class 必须是 ${taskClassNames.join('|')}`), { statusCode: 400 })
          }
          taskClass = body.task_class
        }
        let requiresCapabilities = []
        if (body.requires_capabilities !== undefined && body.requires_capabilities !== null) {
          if (!Array.isArray(body.requires_capabilities) || body.requires_capabilities.some(item => typeof item !== 'string')) {
            throw Object.assign(new Error('requires_capabilities 必须是字符串数组'), { statusCode: 400 })
          }
          requiresCapabilities = body.requires_capabilities
        }
        const plan = planTask({
          config,
          text,
          context,
          subtask,
          acceptanceCriteria,
          taskClass,
          taskType,
          requiresCapabilities,
          health: Object.fromEntries(health),
          feedback: feedbackStore.get(),
        })
        sendJson(res, 200, { ok: true, plan })
        return
      }
      if (method === 'POST' && route === '/orchestrator/feedback') {
        const body = await readBody(req)
        const config = configStore.get()
        if (!config.orchestrator.enabled) {
          throw Object.assign(new Error('orchestrator_disabled'), { statusCode: 400 })
        }
        const interfaceId = typeof body.interface_id === 'string' ? body.interface_id.trim() : ''
        if (!interfaceId) throw Object.assign(new Error('缺少 interface_id'), { statusCode: 400 })
        const taskClass = typeof body.task_class === 'string' ? body.task_class.trim() : ''
        if (!taskClass) throw Object.assign(new Error('缺少 task_class'), { statusCode: 400 })
        const taskClassNames = taskClassNamesOf(config)
        if (!taskClassNames.includes(taskClass)) {
          throw Object.assign(new Error(`task_class 必须是 ${taskClassNames.join('|')}`), { statusCode: 400 })
        }
        const readNonNegative = (value, name) => {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw Object.assign(new Error(`${name} 必须是非负数字`), { statusCode: 400 })
          }
          return value
        }
        const firstTokenMs = readNonNegative(body.first_token_ms, 'first_token_ms')
        const totalMs = readNonNegative(body.total_ms, 'total_ms')
        if (typeof body.success !== 'boolean') {
          throw Object.assign(new Error('success 必须是布尔值'), { statusCode: 400 })
        }
        const cost = readNonNegative(body.cost, 'cost')
        let quality
        if (body.quality !== undefined && body.quality !== null) {
          if (typeof body.quality !== 'number' || !Number.isFinite(body.quality)) {
            throw Object.assign(new Error('quality 必须是 0-1 数字'), { statusCode: 400 })
          }
          quality = body.quality
        }
        const input = {
          interface_id: interfaceId,
          task_class: taskClass,
          first_token_ms: firstTokenMs,
          total_ms: totalMs,
          success: body.success,
          cost,
          ...(quality !== undefined ? { quality } : {}),
        }
        const result = feedbackStore.record(input, config)
        if (result.changed_prefer) {
          const taskClassesPatch = {}
          for (const [className, prefer] of Object.entries(result.prefer_by_class)) {
            taskClassesPatch[className] = { prefer }
          }
          configStore.update({ orchestrator: { task_classes: taskClassesPatch } })
        }
        sendJson(res, 200, { ok: true, result, feedback: feedbackStore.get() })
        return
      }
      if (method === 'POST' && route === '/orchestrator/audit') {
        const body = await readBody(req)
        const config = configStore.get()
        let decisions = null
        if (body.decisions !== undefined && body.decisions !== null) {
          if (!Array.isArray(body.decisions)) throw Object.assign(new Error('decisions 必须是数组'), { statusCode: 400 })
          decisions = body.decisions
        }
        sendJson(res, 200, { ok: true, audit: auditNow(config, decisions) })
        return
      }
      if (method === 'POST' && route === '/orchestrator/scaling/preview') {
        const body = await readBody(req)
        const config = configStore.get()
        const scaling = config.orchestrator.scaling
        const readNumber = (value, name, fallback, { min = -Infinity, max = Infinity } = {}) => {
          if (value === undefined || value === null) return fallback
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw Object.assign(new Error(`${name} 必须是数字`), { statusCode: 400 })
          }
          if (value < min || value > max) throw Object.assign(new Error(`${name} 超出范围`), { statusCode: 400 })
          return value
        }
        const currentAgents = readNumber(body.current_agents, 'current_agents', scaling.start, { min: 1, max: 1000 })
        const passRate = readNumber(body.pass_rate, 'pass_rate', 1, { min: 0, max: 1 })
        const failStreak = readNumber(body.fail_streak, 'fail_streak', 0, { min: 0, max: 1000 })
        const wallClockGain = readNumber(body.wall_clock_gain, 'wall_clock_gain', 1, { min: 0, max: 1000 })
        const ledger = summarizeLedger(config.orchestrator.ledger)
        const remainingRatio = body.remaining_ratio === undefined || body.remaining_ratio === null
          ? ledger.ratio
          : readNumber(body.remaining_ratio, 'remaining_ratio', null, { min: 0, max: 1 })
        const decision = decideScaling(currentAgents, {
          passRate,
          failStreak,
          remainingRatio,
          wallClockGain,
        }, scaling)
        sendJson(res, 200, {
          ok: true,
          decision,
          context: {
            current_agents: Math.max(1, Math.round(currentAgents)),
            pass_rate: passRate,
            fail_streak: failStreak,
            wall_clock_gain: wallClockGain,
            remaining_ratio: remainingRatio,
            ledger_ratio: ledger.ratio,
            note: '仅给出建议并发，不会自动创建或停止子智能体',
          },
        })
        return
      }
      if (method === 'POST' && route === '/orchestrator/arbitrate') {
        const body = await readBody(req)
        if (!Array.isArray(body.results)) {
          throw Object.assign(new Error('results 必须是数组'), { statusCode: 400 })
        }
        if (body.acceptance_criteria !== undefined && body.acceptance_criteria !== null && typeof body.acceptance_criteria !== 'string') {
          throw Object.assign(new Error('acceptance_criteria 必须是字符串'), { statusCode: 400 })
        }
        const config = configStore.get()
        const arbitration = arbitrateResults(body.results, {
          require_evidence: config.orchestrator.arbitration.require_evidence,
          evidence_first: config.orchestrator.arbitration.evidence_first,
        })
        sendJson(res, 200, { ok: true, arbitration })
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      const status = typeof error?.statusCode === 'number' ? error.statusCode : 500
      sendJson(res, status, { ok: false, error: error?.message || String(error) })
    }
  }

  // ---------------------------------------------------------------- adapters/config sync
  let registration = null
  let lastCatalogSignature = ''
  function catalogSignature() {
    const config = configStore.get()
    return JSON.stringify(config.models.filter(model => model.kind === 'openai').map(model => [
      model.id, model.name, model.enabled, model.capabilities, model.efforts, model.upstreamModel, model.baseUrl, model.apiKeyRef,
    ]))
  }
  function refreshAdapterCatalog() {
    if (!registration?.replace) return
    const signature = catalogSignature()
    if (signature === lastCatalogSignature) return
    lastCatalogSignature = signature
    try { registration.replace([PROVIDER_ROUTE]) } catch (error) { logger.warn?.(`[dsh-multi-router] 刷新模型目录失败：${error.message}`) }
  }

  function install() {
    loadHealth()
    registration = ctx.llm.registerAdapter([PROVIDER_ROUTE], adapter)
    lastCatalogSignature = catalogSignature()
    const onConfigChange = () => { try { refreshAdapterCatalog() } catch { /* ignore */ } }
    const stopConfig = configStore.onChange(onConfigChange)
    disposers.push(stopConfig)

    // All three agent hooks must be outermost (prepend). Agent-scoped handlers
    // such as DSH's own model-selection listener are registered when the agent
    // is created; a plugin loaded later (HMR / pre-existing sessions) would
    // otherwise sit inside them and its route would be overwritten by
    // model-selection's result. Outermost means we transform their final config.
    const listeners = [
      ['agent/pre-step', async (payload, next) => {
        const decision = await next()
        try { return await handlePreStep(payload, decision) } catch (error) {
          logger.warn?.(`[dsh-multi-router] pre-step 处理失败：${error?.message || error}`)
          return decision
        }
      }, { prepend: true }],
      ['agent/request', async (payload, next) => {
        const resolved = await next()
        try { return await handleRequest(payload, resolved) } catch (error) {
          logger.warn?.(`[dsh-multi-router] request 路由失败：${error?.message || error}`)
          return resolved
        }
      }, { prepend: true }],
      ['agent/request-error', async (payload, next) => {
        try { return await handleRequestError(payload, next) } catch (error) {
          logger.warn?.(`[dsh-multi-router] 故障转移处理失败：${error?.message || error}`)
          return next()
        }
      }, { prepend: true }],
    ]
    for (const [event, handler, opts] of listeners) {
      const dispose = opts ? ctx.on(event, handler, opts) : ctx.on(event, handler)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    if (typeof ctx.on === 'function') {
      const disposeSession = ctx.on('session/event', (session, event) => onSessionEvent(session, event))
      if (typeof disposeSession === 'function') disposers.push(disposeSession)
    }
    // The API and live-agent list are optional: a headless composition keeps routing without them.
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer', 'agents'], scoped => {
        try { agentsService = scoped.agents || null } catch { agentsService = null }
        try {
          const server = scoped.webServer
          if (!server?.register) return
          if (typeof scoped.effect === 'function') {
            // Tied to the injected scope so a replaced webServer service cannot
            // leave a stale route registered.
            scoped.effect(() => server.register({ kind: 'prefix', path: API_PREFIX, handler: handleApi }), 'dsh-multi-router: api routes')
          } else {
            const dispose = server.register({ kind: 'prefix', path: API_PREFIX, handler: handleApi })
            if (typeof dispose === 'function') disposers.push(dispose)
          }
        } catch (error) {
          logger.warn?.(`[dsh-multi-router] 注册 HTTP API 失败：${error.message}`)
        }
      })
    }
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => dispose(), 'dsh-multi-router: runtime')
    }
    return runtime
  }

  function dispose() {
    for (const disposer of disposers.splice(0)) {
      try { disposer() } catch { /* ignore */ }
    }
    try { configStore.dispose() } catch { /* ignore */ }
    try { feedbackStore.dispose?.() } catch { /* ignore */ }
    try { stats.dispose() } catch { /* ignore */ }
    try { registration?.() } catch { /* ignore */ }
    agentStates.clear()
    classifyCache.clear()
    agentsService = null
  }

  const runtime = {
    pluginName: PLUGIN_NAME,
    dataDir,
    configStore,
    feedbackStore,
    stats,
    engine,
    adapter,
    health,
    install,
    dispose,
    handlePreStep,
    handleRequest,
    handleRequestError,
    onSessionEvent,
    testModel,
    buildState,
    handleApi,
    startCatalogRefresh,
    // test hooks
    states: agentStates,
    resolveKey,
    setSecret,
    replaceStatsForTests(store) { stats = store },
  }
  return runtime
}

export { API_PREFIX, routeLabelOf }
