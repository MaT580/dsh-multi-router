import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runCli } from '../lib/cli.js'
import { makeTmpDir } from './helpers.mjs'

function run(argv, dataDir, now = 10_000) {
  const out = []
  const err = []
  const code = runCli(argv, { dataDir, now: () => now, stdout: text => out.push(text), stderr: text => err.push(text), env: {} })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

test('CLI status, models, weights and preset edit the shared config file', () => {
  const dir = makeTmpDir()
  let result = run(['status'], dir)
  assert.equal(result.code, 0)
  assert.match(result.out, /路由接管：已启用/)
  assert.match(result.out, /模型：3\/3 个启用/)

  result = run(['models'], dir)
  assert.equal(result.code, 0)
  assert.match(result.out, /deepseek-v4\.1-flash-1214/)
  assert.match(result.out, /qwen-4\.0-max/)

  result = run(['weights', 'quality=0.5,speed=0.1,cost=0.1,context=0.1,specialty=0.2'], dir)
  assert.equal(result.code, 0)
  assert.match(result.out, /quality=0\.5/)
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
  assert.ok(Math.abs(config.weights.quality - 0.5) < 1e-6)

  result = run(['preset', 'thrifty'], dir)
  assert.equal(result.code, 0)
  assert.match(result.out, /省钱模式/)
  const preset = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
  assert.equal(preset.weights.cost, 0.45)

  result = run(['preset', 'nope'], dir)
  assert.equal(result.code, 1)
  assert.match(result.err, /未知预设/)
})

test('CLI use writes an expiring temp override and clear removes it', () => {
  const dir = makeTmpDir()
  let result = run(['use', 'qwen-4.0-max', '--minutes', '10', '--reason', 'ppt'], dir, 10_000)
  assert.equal(result.code, 0)
  const override = JSON.parse(fs.readFileSync(path.join(dir, 'override.json'), 'utf8'))
  assert.equal(override.modelId, 'qwen-4.0-max')
  assert.equal(override.agentId, '*')
  assert.equal(override.reason, 'cli:ppt')
  assert.equal(override.expiresAt, 10_000 + 600_000)

  result = run(['status'], dir, 20_000)
  assert.match(result.out, /临时覆盖：qwen-4\.0-max/)

  result = run(['use', 'not-a-model'], dir)
  assert.equal(result.code, 1)
  assert.match(result.err, /未注册/)

  result = run(['clear'], dir)
  assert.equal(result.code, 0)
  assert.equal(fs.existsSync(path.join(dir, 'override.json')), false)
})

test('CLI enable/disable and logs work', () => {
  const dir = makeTmpDir()
  let result = run(['disable'], dir)
  assert.equal(result.code, 0)
  let config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
  assert.equal(config.enabled, false)
  result = run(['enable'], dir)
  assert.equal(result.code, 0)
  config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
  assert.equal(config.enabled, true)

  result = run(['logs'], dir)
  assert.equal(result.code, 0)
  assert.match(result.out, /暂无决策日志/)
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), `${JSON.stringify({ time: 5000, kind: 'route', taskType: 'ppt', agentId: 'a', modelId: 'qwen-4.0-max', cascade: 'rule', reason: 'rule:PPT → Qwen' })}\n`, 'utf8')
  result = run(['logs', '5'], dir)
  assert.match(result.out, /qwen-4\.0-max/)
  assert.match(result.out, /rule:PPT/)

  result = run(['help'], dir)
  assert.match(result.out, /用法/)
  result = run(['bogus'], dir)
  assert.equal(result.code, 2)
})
