/**
 * Stall detection. Pure: evaluates a folded session snapshot + per-agent
 * intervention state against the configured thresholds.
 */

export function createStallState() {
  return {
    turn: 0,
    interventions: 0,
    lastInterventionStep: -Infinity,
    lastInterventionAt: 0,
    lastAction: '',
  }
}

export function resetStallTurn(state, turn) {
  if (!state || state.turn === turn) return
  state.turn = turn
  state.interventions = 0
  state.lastInterventionStep = -Infinity
}

/**
 * @param {object} args
 * @param {object} args.fold    foldSession() result for the agent's session
 * @param {object} args.stall   normalized config.stall
 * @param {object} args.state   per-agent stall state
 * @param {number} args.step    upcoming step number
 * @param {number} [args.now]
 * @returns {{stalled: boolean, reasons: string[], action: 'consult'|'escalate'|'both'|null, strongModelId?: string, consultantModelId?: string}}
 */
export function detectStall({ fold, stall, state, step, now = Date.now() }) {
  const idle = { stalled: false, reasons: [], action: null }
  if (!stall || stall.enabled === false || !fold) return idle

  const currentTurn = fold.turn || 0
  if (state && state.turn !== currentTurn) resetStallTurn(state, currentTurn)
  // maxPerTurn = 0 means unlimited interventions (a positive value caps them).
  if (state && stall.maxPerTurn > 0 && state.interventions >= stall.maxPerTurn && state.turn === currentTurn) return idle
  if (state && Number.isFinite(state.lastInterventionStep)) {
    const withinTurn = state.turn === currentTurn
    if (withinTurn && step - state.lastInterventionStep < stall.cooldownSteps) return idle
  }

  const reasons = []
  const stepsThisTurn = fold.stepsThisTurn || 0
  const timeSinceProgress = Math.max(0, now - (fold.lastProgressAt ?? fold.turnStartedAt ?? now))
  if (stepsThisTurn > 1 && timeSinceProgress >= stall.windowSeconds * 1000) {
    reasons.push(`time:${Math.round(timeSinceProgress / 60000) || 1} 分钟无进展`)
  }
  const stepsSince = fold.stepsSinceProgress ?? 0
  if (stepsThisTurn >= 2 && stepsSince >= stall.maxStepsWithoutProgress) {
    reasons.push(`steps:${stepsSince} 步无进展`)
  }
  if ((fold.consecutiveToolErrors || 0) >= stall.maxToolErrors) {
    reasons.push(`errors:连续 ${fold.consecutiveToolErrors} 次工具错误`)
  }
  if (stall.maxTurnTokens > 0 && (fold.tokensThisTurn || 0) >= stall.maxTurnTokens) {
    reasons.push(`tokens:本回合已用 ${fold.tokensThisTurn} tokens`)
  }
  if (reasons.length === 0) return idle
  return {
    stalled: true,
    reasons,
    action: stall.action || 'both',
    strongModelId: stall.strongModelId || '',
    consultantModelId: stall.consultantModelId || '',
  }
}

export function recordStallIntervention(state, { turn, step, action, now = Date.now() }) {
  if (!state) return
  resetStallTurn(state, turn)
  state.interventions += 1
  state.lastInterventionStep = step
  state.lastInterventionAt = now
  state.lastAction = action
}

/**
 * Choose the model that should write the auxiliary consultation.
 * Prefer the configured consultant; fall back to the strong model.
 */
export function consultantModelFor(stall, config) {
  const candidates = [stall.consultantModelId, stall.strongModelId, 'deepseek-v4-pro']
  for (const id of candidates) {
    if (!id) continue
    const model = config.models.find(entry => entry.id === id && entry.enabled !== false)
    if (model) return model
  }
  const fallback = config.models.find(entry => entry.enabled !== false)
  return fallback || null
}
