import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildHandoffSummary, buildStallContext, buildSwitchNotice, contentText, extractConstraints, extractFiles,
  foldSession, isRealUserMessage, latestUserText, makePluginMessage, pluginMessageSource, sessionPreset,
} from '../lib/handoff.js'
import { normalizeConfig } from '../lib/config.js'
import { ev, makeAgent } from './helpers.mjs'

function sampleEvents() {
  return [
    ev.turnStart(1, 1000),
    ev.stepStart(1, 1, 1010),
    ev.user('帮我修复 src/app.ts 的编译错误，必须保留现有接口', 1020),
    ev.header('deepseek-official', 'deepseek-flash', 1030),
    ev.assistantTool(1, 1, [{ id: 'c1', name: 'read_file', arguments: { file_path: 'src/app.ts' } }], 1100),
    ev.toolCall(1, 1, 'c1', 'read_file', { file_path: 'src/app.ts' }, 1105),
    ev.toolResult(1, 1, 'c1', { isError: false, text: 'file content' }, 1150),
    ev.stepStart(1, 2, 1200),
    ev.assistantTool(1, 2, [{ id: 'c2', name: 'bash', arguments: { command: 'npm test' } }], 1300),
    ev.toolCall(1, 2, 'c2', 'bash', { command: 'npm test' }, 1310),
    ev.toolResult(1, 2, 'c2', { isError: true, text: 'TS2322 type error' }, 1400),
    ev.pluginUser('【dsh-multi-router】路由切换通知', 1450),
  ]
}

test('foldSession folds turns, steps, tokens, tools and errors', () => {
  const events = sampleEvents()
  const fold = foldSession(events, 2000)
  assert.equal(fold.turn, 1)
  assert.equal(fold.stepsThisTurn, 2)
  assert.equal(fold.turnStartedAt, 1000)
  assert.equal(fold.totalTokens, 120)
  assert.equal(fold.tokensThisTurn, 120)
  assert.equal(fold.toolCalls.length, 2)
  assert.equal(fold.toolCalls[0].name, 'read_file')
  assert.equal(fold.toolCalls[0].ok, true)
  assert.equal(fold.toolCalls[1].ok, false)
  assert.equal(fold.consecutiveToolErrors, 1)
  assert.equal(fold.lastErrorText, 'TS2322 type error')
  assert.equal(fold.lastProgressAt, 1150)
  assert.equal(fold.timeSinceProgressMs, 850)
  assert.equal(fold.stepsSinceProgress, 1)
  assert.equal(fold.lastLatencyMs, 100)
  assert.equal(fold.firstUserText, '帮我修复 src/app.ts 的编译错误，必须保留现有接口')
  assert.equal(fold.currentTurnUserText, '帮我修复 src/app.ts 的编译错误，必须保留现有接口')
  assert.equal(fold.lastToolName, 'bash')
  assert.equal(isRealUserMessage(events[2]), true)
  assert.equal(isRealUserMessage(events[11]), false, 'plugin notices are not real user messages')
  assert.equal(latestUserText(events), '帮我修复 src/app.ts 的编译错误，必须保留现有接口')
  assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb')
})

test('foldSession resets per-turn counters at turn/start', () => {
  const events = [
    ev.turnStart(1, 1000), ev.stepStart(1, 1, 1001), ev.user('任务一', 1002),
    ev.assistantText(1, 1, '完成', 1100, { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
    ev.turnEnd(1, 1150),
    ev.turnStart(2, 2000), ev.stepStart(2, 1, 2001), ev.user('任务二', 2002),
  ]
  const fold = foldSession(events, 2100)
  assert.equal(fold.turn, 2)
  assert.equal(fold.stepsThisTurn, 1)
  assert.equal(fold.assistantThisTurn, 0)
  assert.equal(fold.tokensThisTurn, 0)
  assert.equal(fold.totalTokens, 15)
  assert.equal(fold.currentTurnUserText, '任务二')
  assert.equal(fold.lastUserText, '任务二')
  assert.equal(fold.firstUserText, '任务一')
})

test('handoff summary carries goal, progress, constraints, files and advice', () => {
  const fold = foldSession(sampleEvents(), 2000)
  const summary = buildHandoffSummary(fold, { maxChars: 1800, reason: 'stall:errors', taskType: 'coding', difficulty: 'medium', advice: '先看 TS2322 报错' })
  assert.match(summary, /【dsh-multi-router 交接摘要】/)
  assert.match(summary, /目标：帮我修复 src\/app\.ts 的编译错误/)
  assert.match(summary, /任务画像：coding \/ medium/)
  assert.match(summary, /第 1 轮 · 第 2 步/)
  assert.match(summary, /已做：read_file\(src\/app\.ts\)/)
  assert.match(summary, /最近异常：连续 1 次工具错误/)
  assert.match(summary, /约束：.*必须保留现有接口/)
  assert.match(summary, /关键文件：src\/app\.ts/)
  assert.match(summary, /辅助模型建议：先看 TS2322 报错/)
  const clipped = buildHandoffSummary(fold, { maxChars: 220, reason: 'x' })
  assert.ok(clipped.length <= 220)
  assert.ok(clipped.endsWith('…'))
})

test('extractFiles and extractConstraints are bounded and deduplicated', () => {
  const files = extractFiles(['改 src/a.ts 和 src\\b.py，再看 a.ts 和 report.docx', 'main.js'], 3)
  assert.deepEqual(files, ['src/a.ts', 'src\\b.py', 'report.docx'])
  const constraints = extractConstraints(['必须保留接口。不要改数据库；普通句子。禁止引入新依赖'], 2)
  assert.equal(constraints.length, 2)
  assert.ok(constraints[0].includes('必须保留接口'))
  assert.ok(constraints[1].includes('不要改数据库'))
})

test('plugin message sources follow Session V4 producer-owned kind rules', () => {
  assert.deepEqual(pluginMessageSource({ header: { version: 4 } }), { kind: 'plugin:dsh-multi-router' })
  assert.deepEqual(pluginMessageSource({ header: { version: 3 } }), { kind: 'plugin', plugin: 'dsh-multi-router' })
  assert.deepEqual(pluginMessageSource(undefined), { kind: 'plugin:dsh-multi-router' })
  assert.deepEqual(pluginMessageSource({ kind: 'custom:source' }), { kind: 'custom:source' })
  const msg = makePluginMessage('hello', { header: { version: 4 } })
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'plugin:dsh-multi-router')
  assert.deepEqual(msg.content, [{ type: 'text', text: 'hello' }])
  assert.ok(msg.id)
  const notice = buildSwitchNotice({ from: 'deepseek-official/deepseek-flash', to: 'dsh-multi-router/qwen-4.0-max', reason: 'rule:PPT', taskType: 'ppt', session: { header: { version: 4 } } })
  assert.match(contentText(notice.content), /路由切换/)
  assert.equal(notice.source.kind, 'plugin:dsh-multi-router')
  const stall = buildStallContext({
    fold: foldSession(sampleEvents(), 2000), reason: 'errors', advice: '检查类型', escalatedTo: 'DeepSeek V4 Pro',
    taskType: 'coding', difficulty: 'medium', session: { header: { version: 4 } },
  })
  const text = contentText(stall.content)
  assert.match(text, /停滞协同/)
  assert.match(text, /切换到更强的模型 DeepSeek V4 Pro/)
  assert.match(text, /辅助模型建议：\n检查类型/)
})

test('sessionPreset reads the latest agent-preset/selected event then header', () => {
  const session = {
    header: { version: 4, agentPreset: 'cordis' },
    events: [
      { type: 'agent-preset/selected', data: { agentPreset: 'coder' } },
      { type: 'agent-preset/selected', data: { agentPreset: 'writer' } },
    ],
  }
  assert.equal(sessionPreset(session), 'writer')
  assert.equal(sessionPreset({ header: { agentPreset: 'cordis' }, events: [] }), 'cordis')
  assert.equal(sessionPreset({}), '')
})

test('foldSession works on a live session fixture', () => {
  const events = sampleEvents()
  const agent = makeAgent('session-x', events)
  const fold = foldSession(agent.session.events, 2000)
  assert.equal(fold.totalEvents, events.length)
  assert.equal(normalizeConfig({}).stall.maxToolErrors, 3)
})
