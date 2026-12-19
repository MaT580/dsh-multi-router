/**
 * Capability-aware, weight-driven routing engine. Pure: every input is passed
 * in, every result carries a full decision trace for logs and tests.
 */
import { TASK_CAPABILITY, WEIGHT_KEYS, PRESETS } from './constants.js'
import { matchRule } from './classify.js'

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

export function scoreModel(model, taskType, weights) {
  const quality = clamp((model.quality ?? 70) / 100, 0, 1)
  // 500 ms → 1.0, 15 s → 0.05.
  const speed = clamp(1 - Math.max(0, (model.latencyMs ?? 1500) - 500) / 14500, 0.05, 1)
  // Blended ¥/1M cost; cheaper models score higher on a smooth 0..1 curve.
  const blendedCost = (model.costIn ?? 0) * 0.3 + (model.costOut ?? 0) * 0.7
  const cost = 1 / (1 + blendedCost / 4)
  const context = clamp(Math.log10(Math.max(model.contextWindow ?? 32000, 1000) / 32000) / 1.5, 0, 1)
  const capability = TASK_CAPABILITY[taskType]
  let specialty
  if (capability) specialty = Array.isArray(model.capabilities) && model.capabilities.includes(capability) ? 1 : 0.15
  else specialty = Array.isArray(model.capabilities) && model.capabilities.includes('long-context') ? 0.6 : 0.5
  const parts = { quality, speed, cost, context, specialty }
  let weighted = 0
  for (const key of WEIGHT_KEYS) weighted += (weights?.[key] ?? 0) * parts[key]
  return { weighted: round(weighted), parts: roundParts(parts) }
}

const round = value => Math.round(value * 10000) / 10000
const roundParts = parts => Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, round(value)]))

function priorityBonus(position, length) {
  // Chain order is a meaningful but breakable preference: first +0.12, last 0.
  // It lets a drag reorder flip close models while strong weight changes can
  // still override the chain's first pick.
  if (length <= 1) return 0.12
  return round(0.12 * (1 - position / (length - 1)))
}

/** Rank `models` (already filtered to enabled) using weights + chain priority. */
export function rankModels(models, taskType, weights, chainIds = []) {
  const byId = new Map(models.map(model => [model.id, model]))
  const chain = []
  for (const id of chainIds) {
    const model = byId.get(id)
    if (model && !chain.includes(model)) chain.push(model)
  }
  const chainLength = chain.length
  const ranked = []
  for (let index = 0; index < chain.length; index += 1) {
    const model = chain[index]
    const scored = scoreModel(model, taskType, weights)
    const bonus = priorityBonus(index, chainLength)
    ranked.push({
      modelId: model.id,
      chainIndex: index,
      weighted: scored.weighted,
      bonus,
      total: round(scored.weighted + bonus),
      parts: scored.parts,
    })
  }
  const others = models.filter(model => !chain.includes(model)).map(model => {
    const scored = scoreModel(model, taskType, weights)
    return { modelId: model.id, chainIndex: -1, weighted: scored.weighted, bonus: 0, total: round(scored.weighted), parts: scored.parts }
  }).sort((left, right) => right.total - left.total)
  ranked.sort((left, right) => right.total - left.total || left.chainIndex - right.chainIndex)
  return [...ranked, ...others]
}

function criterionMatches(expected, actual, { wildcard = false } = {}) {
  if (!expected) return true
  if (typeof actual !== 'string') return false
  if (wildcard && expected.endsWith('*')) return actual.startsWith(expected.slice(0, -1))
  return actual === expected
}

export function overrideMatches(override, sessionInfo = {}) {
  if (!override || override.enabled === false) return false
  const match = override.match || {}
  const criteria = [match.agentId, match.preset, match.titleIncludes].filter(Boolean)
  if (criteria.length === 0) return false
  if (match.agentId && !criterionMatches(match.agentId, sessionInfo.agentId, { wildcard: true })) return false
  if (match.preset && !criterionMatches(match.preset, sessionInfo.preset)) return false
  if (match.titleIncludes) {
    const title = (sessionInfo.title || sessionInfo.firstUserText || '').toLowerCase()
    if (!title.includes(match.titleIncludes.toLowerCase())) return false
  }
  return true
}

function summarizeScore(rank) {
  const parts = rank.parts || {}
  return `得分 ${rank.total}（质量 ${parts.quality} · 速度 ${parts.speed} · 成本 ${parts.cost} · 上下文 ${parts.context} · 专项 ${parts.specialty} · 顺位加分 ${rank.bonus}）`
}

export class RouterEngine {
  /**
   * @param {{ getConfig: () => object, getModelStats?: (modelId: string) => {avgLatencyMs?: number, requests?: number, failures?: number} | undefined }} deps
   */
  constructor({ getConfig, getModelStats } = {}) {
    this.getConfig = getConfig
    this.getModelStats = getModelStats || (() => undefined)
  }

  /**
   * Resolve the route for one request.
   * Precedence: forceModel (stall/budget/relay/fallback) → per-agent override →
   * matching rule → weighted score inside the task chain.
   */
  route({ sessionInfo = {}, taskInfo, text = '', forceModelId, forceReason, excludeIds = [] } = {}) {
    const config = this.getConfig()
    const enabled = config.models.filter(model => model.enabled !== false && !excludeIds.includes(model.id))
    const byId = new Map(enabled.map(model => [model.id, model]))
    const taskType = taskInfo?.type || 'default'
    const chains = config.taskChains || {}
    const taskChain = (chains[taskType] || chains.default || []).filter(id => byId.has(id))
    // API-discovered models are available for explicit selection only. They
    // never enter the weighted score pool or an implicit fallback chain.
    const automaticIds = enabled.filter(model => model.catalogOnly !== true).map(model => model.id)
    const fallbackIds = taskChain.length > 0 ? taskChain : automaticIds

    const buildChain = (primaryId, extraOrder = [], exact = false) => {
      const preferred = [primaryId, ...extraOrder].filter(id => byId.has(id))
      // Policy-controlled overrides are exhaustive: models omitted from the
      // policy must not be appended from the default task chain.
      const ordered = exact
        ? preferred
        : [...preferred, ...taskChain, ...automaticIds]
      return [...new Set(ordered.filter(id => byId.has(id)))]
    }

    const decision = (model, reason, extra = {}, exactChain = false) => ({
      modelId: model.id,
      provider: model.provider,
      model: model.model,
      entry: model,
      taskType,
      difficulty: taskInfo?.difficulty || 'medium',
      chain: buildChain(model.id, extra.overrideChain || [], exactChain),
      reason,
      ...extra,
    })

    // 1) A transient forced route (stall escalation, budget downgrade, relay phase, fallback retry).
    if (forceModelId) {
      const forced = byId.get(forceModelId) || config.models.find(model => model.id === forceModelId && model.enabled !== false)
      if (forced) {
        return decision(forced, forceReason || `force:${forceModelId}`, { cascade: 'force' })
      }
    }

    // 2) Per-agent override. A valid policyId takes precedence over the
    // override's own primary/chain and makes the ordered policy exhaustive.
    for (const override of config.agentOverrides || []) {
      if (!overrideMatches(override, { ...sessionInfo, agentId: sessionInfo.agentId })) continue
      if (override.primary === '__passthrough__') {
        return { passthrough: true, reason: `agent-override:${override.name || override.id}（不接管，沿用 DSH 当前模型选择）`, cascade: 'passthrough', taskType }
      }
      const policy = override.policyId
        ? (config.subagentPolicies || []).find(item => item && item.id === override.policyId && item.enabled !== false)
        : null
      const policyOrder = policy
        ? (policy.order || []).filter(id => byId.has(id))
        : []
      if (policyOrder.length > 0) {
        const primary = byId.get(policyOrder[0])
        return decision(primary, `agent-override:${override.name || override.id} policy:${policy.name || policy.id}`, {
          cascade: 'override',
          overrideChain: policyOrder.slice(1),
          policyId: policy.id,
          policyName: policy.name || policy.id,
        }, true)
      }
      const primary = byId.get(override.primary) || (override.chain || []).map(id => byId.get(id)).find(Boolean)
      if (primary) {
        return decision(primary, `agent-override:${override.name || override.id}`, {
          cascade: 'override',
          overrideChain: (override.chain || []).filter(id => id !== primary.id),
        })
      }
    }

    // 3) Rule match (first enabled matching rule wins).
    for (const rule of config.rules || []) {
      if (!matchRule(rule, taskInfo || { type: taskType, text }, text)) continue
      const target = byId.get(rule.targetModelId)
      if (!target) continue
      return decision(target, `rule:${rule.name}`, { cascade: 'rule', ruleId: rule.id })
    }

    // 4) Weighted scoring inside the task chain.
    if (fallbackIds.length === 0) return null
    const ranked = rankModels(fallbackIds.map(id => byId.get(id)).filter(Boolean), taskType, config.weights, fallbackIds)
    if (ranked.length === 0) return null
    const top = ranked[0]
    const model = byId.get(top.modelId)
    // The failover chain follows the configured task-chain order (primary first),
    // not the score ranking; `ranked` only picks the primary model.
    return {
      ...decision(model, `score:${taskType} ${summarizeScore(top)}`, { cascade: 'score' }),
      score: top.total,
      parts: top.parts,
    }
  }

  /** Next enabled model in the decision chain not yet tried on this step. */
  nextFallback(decision, triedIds = []) {
    if (!decision) return null
    const config = this.getConfig()
    for (const id of decision.chain || []) {
      if (triedIds.includes(id)) continue
      const model = config.models.find(item => item.id === id && item.enabled !== false)
      if (model) {
        return {
          ...decision,
          modelId: model.id,
          provider: model.provider,
          model: model.model,
          entry: model,
          reason: `fallback:${decision.reason}`,
          cascade: 'fallback',
        }
      }
    }
    return null
  }

  /** Weighted score snapshot for the UI/CLI (no side effects). */
  scoreboard(taskType = 'default') {
    const config = this.getConfig()
    const chain = config.taskChains?.[taskType] || config.taskChains?.default || []
    return rankModels(
      config.models.filter(model => model.enabled !== false && (model.catalogOnly !== true || chain.includes(model.id))),
      taskType,
      config.weights,
      chain,
    )
  }
}

export function presetInfo() {
  return Object.fromEntries(Object.entries(PRESETS).map(([key, preset]) => [key, {
    name: preset.name,
    description: preset.description,
    weights: preset.weights,
  }]))
}
