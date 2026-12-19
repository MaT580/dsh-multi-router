import test from 'node:test'
import assert from 'node:assert/strict'
import { consultantModelFor, createStallState, detectStall, recordStallIntervention } from '../lib/stall.js'
import { normalizeConfig } from '../lib/config.js'

function fold(overrides = {}) {
  return {
    turn: 1, turnStartedAt: 1000, lastProgressAt: 1000, stepsThisTurn: 2, stepsSinceProgress: 2,
    consecutiveToolErrors: 0, tokensThisTurn: 0, toolsThisTurn: [], ...overrides,
  }
}

test('detectStall triggers on tool errors, time, steps and token thresholds', () => {
  const config = normalizeConfig({})
  const stall = config.stall
  const errors = detectStall({ fold: fold({ consecutiveToolErrors: 3 }), stall, state: createStallState(), step: 4, now: 5000 })
  assert.equal(errors.stalled, true)
  assert.ok(errors.reasons.some(r => r.startsWith('errors:')))
  assert.equal(errors.action, 'both')

  const timed = detectStall({ fold: fold({ stepsThisTurn: 3, lastProgressAt: 1000 }), stall, state: createStallState(), step: 4, now: 1000 + 181000 })
  assert.equal(timed.stalled, true)
  assert.ok(timed.reasons.some(r => r.startsWith('time:')))

  const manySteps = detectStall({
    fold: fold({ stepsThisTurn: 10, stepsSinceProgress: 8, lastProgressAt: 1000 }),
    stall: { ...stall, windowSeconds: 100000 }, state: createStallState(), step: 11, now: 5000,
  })
  assert.equal(manySteps.stalled, true)
  assert.ok(manySteps.reasons.some(r => r.startsWith('steps:')))

  const tokens = detectStall({
    fold: fold({ tokensThisTurn: 5000 }), stall: { ...stall, maxTurnTokens: 4000 }, state: createStallState(), step: 2, now: 5000,
  })
  assert.equal(tokens.stalled, true)
  assert.ok(tokens.reasons.some(r => r.startsWith('tokens:')))

  const healthy = detectStall({
    fold: fold({ consecutiveToolErrors: 0, tokensThisTurn: 100 }), stall, state: createStallState(), step: 2, now: 1500,
  })
  assert.equal(healthy.stalled, false)
  assert.deepEqual(healthy.reasons, [])
})

test('detectStall respects disabled config, cooldown and maxPerTurn', () => {
  const stall = normalizeConfig({}).stall
  const state = createStallState()
  const faulty = fold({ consecutiveToolErrors: 5 })
  assert.equal(detectStall({ fold: faulty, stall: { ...stall, enabled: false }, state, step: 3, now: 3000 }).stalled, false)
  const first = detectStall({ fold: faulty, stall: { ...stall, maxPerTurn: 2, cooldownSteps: 6 }, state, step: 3, now: 3000 })
  assert.equal(first.stalled, true)
  recordStallIntervention(state, { turn: 1, step: 3, action: 'both', now: 3000 })
  // Within the cooldown window.
  assert.equal(detectStall({ fold: faulty, stall: { ...stall, cooldownSteps: 6 }, state, step: 5, now: 3200 }).stalled, false)
  // After cooldown, the second intervention is allowed.
  const second = detectStall({ fold: faulty, stall: { ...stall, maxPerTurn: 2, cooldownSteps: 6 }, state, step: 9, now: 4000 })
  assert.equal(second.stalled, true)
  recordStallIntervention(state, { turn: 1, step: 9, action: 'both', now: 4000 })
  // maxPerTurn reached.
  assert.equal(detectStall({ fold: faulty, stall: { ...stall, maxPerTurn: 2, cooldownSteps: 0 }, state, step: 20, now: 5000 }).stalled, false)
  // maxPerTurn = 0 means unlimited, not disabled.
  const unlimited = createStallState()
  const ok = detectStall({ fold: faulty, stall: { ...stall, maxPerTurn: 0, cooldownSteps: 0 }, state: unlimited, step: 3, now: 3000 })
  assert.equal(ok.stalled, true)
})

test('detectStall resets intervention budget on a new turn', () => {
  const stall = normalizeConfig({}).stall
  const state = createStallState()
  const faulty = fold({ consecutiveToolErrors: 5, turn: 1 })
  recordStallIntervention(state, { turn: 1, step: 3, action: 'both', now: 1000 })
  recordStallIntervention(state, { turn: 1, step: 4, action: 'both', now: 1100 })
  assert.equal(detectStall({ fold: faulty, stall: { ...stall, maxPerTurn: 2, cooldownSteps: 0 }, state, step: 5, now: 1200 }).stalled, false)
  const turn2 = fold({ consecutiveToolErrors: 5, turn: 2, turnStartedAt: 5000 })
  const next = detectStall({ fold: turn2, stall: { ...stall, maxPerTurn: 2, cooldownSteps: 0 }, state, step: 1, now: 5100 })
  assert.equal(next.stalled, true)
  assert.equal(state.turn, 2)
})

test('consultantModelFor prefers consultant, then strong, then first enabled', () => {
  const config = normalizeConfig({})
  config.models = config.models.map(m => ({ ...m, enabled: m.id !== 'deepseek-v4-pro' ? m.enabled : false }))
  assert.equal(consultantModelFor(config.stall, config).id, 'deepseek-v4.1-flash-1214')
  config.models = config.models.map(m => ({ ...m, enabled: true }))
  assert.equal(consultantModelFor(config.stall, config).id, 'deepseek-v4-pro')
  config.stall.consultantModelId = 'qwen-4.0-max'
  assert.equal(consultantModelFor(config.stall, config).id, 'qwen-4.0-max')
  config.models = config.models.map(m => ({ ...m, enabled: false }))
  assert.equal(consultantModelFor(config.stall, config), null)
})
