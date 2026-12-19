import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createConfigStore, normalizeConfig, mergeConfigPatch, removeModel, readTempOverride } from '../lib/config.js'
import { makeTmpDir, waitFor } from './helpers.mjs'

test('config store creates defaults, persists updates and notifies listeners', () => {
  const dir = makeTmpDir()
  const store = createConfigStore({ dataDir: dir })
  try {
    assert.ok(fs.existsSync(path.join(dir, 'config.json')))
    assert.equal(store.get().models.length, 3)
    const seen = []
    const off = store.onChange((config, reason) => seen.push(reason))
    const next = store.update({ weights: { quality: 0.5, speed: 0.1, cost: 0.1, context: 0.1, specialty: 0.2 } })
    assert.ok(Math.abs(next.weights.quality - 0.5) < 1e-6)
    assert.deepEqual(seen, ['patch'])
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    assert.ok(Math.abs(disk.weights.quality - 0.5) < 1e-6)
    off()
    store.update({ weights: { quality: 0.4, speed: 0.15, cost: 0.15, context: 0.15, specialty: 0.15 } })
    assert.equal(seen.length, 1)
  } finally {
    store.dispose()
  }
})

test('config store preserves a custom registry across partial edits and reload', () => {
  const dir = makeTmpDir()
  const store = createConfigStore({ dataDir: dir })
  try {
    store.upsertModel({ id: 'custom-model', name: 'Custom', kind: 'openai', upstreamModel: 'm', baseUrl: 'https://example.test/v1', apiKeyRef: 'CUSTOM_KEY' })
    assert.ok(store.get().models.some(m => m.id === 'custom-model'))
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ weights: { quality: 0.6, speed: 0.1, cost: 0.1, context: 0.1, specialty: 0.1 } }), 'utf8')
    const reloaded = store.reload()
    assert.ok(reloaded.models.some(m => m.id === 'custom-model'), 'partial config must not reset custom models')
    assert.ok(Math.abs(reloaded.weights.quality - 0.6) < 1e-6)
  } finally {
    store.dispose()
  }
})

test('config store never overwrites a corrupt config and keeps a backup', () => {
  const dir = makeTmpDir()
  const file = path.join(dir, 'config.json')
  const broken = '{ this is not valid json'
  fs.writeFileSync(file, broken, 'utf8')
  const store = createConfigStore({ dataDir: dir, logger: { warn() {} } })
  try {
    assert.equal(fs.readFileSync(file, 'utf8'), broken, 'broken file must remain untouched')
    assert.equal(store.get().models.length, 3, 'runtime falls back to defaults in memory')
    const backups = fs.readdirSync(dir).filter(name => name.startsWith('config.json.broken-'))
    assert.equal(backups.length, 1)
  } finally {
    store.dispose()
  }
})

test('config store hot-reloads external edits, including after an intermediate bad write', async () => {
  const dir = makeTmpDir()
  const file = path.join(dir, 'config.json')
  const store = createConfigStore({ dataDir: dir, logger: { warn() {} } })
  try {
    await new Promise(resolve => setTimeout(resolve, 1200))
    fs.writeFileSync(file, '{"weights": {"quality": ', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 50))
    const valid = JSON.stringify({ weights: { quality: 0.6, speed: 0.1, cost: 0.1, context: 0.1, specialty: 0.1 } })
    fs.writeFileSync(file, valid, 'utf8')
    const ok = await waitFor(() => Math.abs(store.get().weights.quality - 0.6) < 1e-6, { timeoutMs: 5000, intervalMs: 100 })
    assert.equal(ok, true, `weights did not hot reload: ${JSON.stringify(store.get().weights)}`)
  } finally {
    store.dispose()
  }
})

test('sub-agent policies normalize, persist multiple names and clean model references', () => {
  const base = normalizeConfig({})
  assert.deepEqual(base.subagentPolicies, [])
  const patched = mergeConfigPatch(base, {
    subagentPolicies: [
      {
        id: 'p-qwen',
        name: 'Qwen 优先',
        order: ['qwen-4.0-max', 'deepseek-v4-pro', 'qwen-4.0-max', 'missing-model'],
      },
      { id: 'p-auto', order: ['deepseek-v4.1-flash-1214'] },
      { id: 'p-qwen', name: '重复 id 被忽略', order: ['qwen-4.0-max'] },
      'not-a-policy',
    ],
    agentOverrides: [
      { id: 'o-policy', name: '子智能体策略', match: { agentId: 'sub-1' }, policyId: 'p-qwen' },
      { id: 'o-legacy', name: '旧覆盖', match: { agentId: 'sub-2' }, primary: 'deepseek-v4-pro', chain: ['qwen-4.0-max'] },
    ],
  })
  assert.equal(patched.subagentPolicies.length, 2)
  assert.deepEqual(patched.subagentPolicies[0].order, ['qwen-4.0-max', 'deepseek-v4-pro'])
  assert.equal(patched.subagentPolicies[0].enabled, true)
  assert.equal(patched.subagentPolicies[1].name, '策略 2')
  assert.equal(patched.agentOverrides.length, 2)
  assert.equal(patched.agentOverrides[0].policyId, 'p-qwen')
  assert.equal(patched.agentOverrides[0].primary, '')
  assert.equal(patched.agentOverrides[1].policyId, '')
  // A policy can be disabled without deleting its saved order.
  const disabled = mergeConfigPatch(patched, { subagentPolicies: patched.subagentPolicies.map(p => p.id === 'p-qwen' ? { ...p, enabled: false } : p) })
  assert.equal(disabled.subagentPolicies.find(p => p.id === 'p-qwen').enabled, false)
  // A partial external edit must not wipe saved policies.
  const partial = normalizeConfig({ weights: { quality: 0.6, speed: 0.1, cost: 0.1, context: 0.1, specialty: 0.1 } }, patched)
  assert.equal(partial.subagentPolicies.length, 2)
  // Invalid policy patch type is rejected.
  assert.throws(() => mergeConfigPatch(base, { subagentPolicies: { id: 'x' } }), err => err.statusCode === 400)
  // Removing a model strips it from every policy order but keeps the policy itself.
  const removed = removeModel(patched, 'qwen-4.0-max')
  assert.deepEqual(removed.subagentPolicies[0].order, ['deepseek-v4-pro'])
  assert.equal(removed.subagentPolicies.length, 2)
  assert.ok(removed.agentOverrides.some(o => o.id === 'o-policy'), 'policy-only override must survive model removal')
})

test('temp override expires automatically and tolerates bad files', () => {
  const dir = makeTmpDir()
  const file = path.join(dir, 'override.json')
  assert.equal(readTempOverride(dir, 1000), null)
  fs.writeFileSync(file, JSON.stringify({ modelId: 'deepseek-v4-pro', agentId: '*', createdAt: 1000, expiresAt: 5000 }), 'utf8')
  assert.equal(readTempOverride(dir, 4999).modelId, 'deepseek-v4-pro')
  assert.equal(readTempOverride(dir, 5001), null)
  fs.writeFileSync(file, 'not json', 'utf8')
  assert.equal(readTempOverride(dir, 2000), null)
})
