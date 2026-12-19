/**
 * Session folding and handoff-summary generation. A summary is what a new
 * model sees when the router switches or a stalled agent asks for help; the
 * durable conversation history is never removed, so the summary adds context
 * rather than replacing it.
 */
import { randomUUID } from 'node:crypto'
import { PLUGIN_NAME } from './constants.js'

export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

export function isRealUserMessage(event) {
  const data = event?.data
  if (!data || (event.type !== 'user/message' && data.role !== 'user')) return false
  const source = data.source
  // Plugin/router notices and approval changes are context, not new tasks.
  if (source && typeof source.kind === 'string' && source.kind !== 'user') return false
  return contentText(data.content).trim() !== ''
}

function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) return usage.totalTokens
  return (usage.inputTokens || 0) + (usage.outputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
}

/**
 * Fold a Session's event array into the facts routing, stall detection and
 * handoff summaries need. Accepts plain events ({type,time,data}) so it is
 * trivially unit-testable.
 */
export function foldSession(events, now = Date.now()) {
  const fold = {
    now,
    turn: 0,
    turnStartedAt: null,
    stepStartedAt: null,
    stepsThisTurn: 0,
    stepStartTimes: [],
    assistantThisTurn: 0,
    hasToolCallThisTurn: false,
    firstUserText: '',
    lastUserText: '',
    currentTurnUserText: '',
    userTexts: [],
    userTextsThisTurn: [],
    toolCalls: [],
    lastToolName: '',
    lastErrorText: '',
    consecutiveToolErrors: 0,
    lastProgressAt: null,
    lastAssistantText: '',
    lastAssistantAt: null,
    lastLatencyMs: null,
    tokensThisTurn: 0,
    totalTokens: 0,
    turnEnded: false,
    turnEndedAt: null,
    lastEventAt: null,
    totalEvents: 0,
    modelCounts: {},
  }
  const byCallId = new Map()
  for (const event of events || []) {
    if (!event || typeof event.type !== 'string') continue
    fold.totalEvents += 1
    const time = typeof event.time === 'number' ? event.time : (fold.lastEventAt ?? now)
    fold.lastEventAt = time
    const data = event.data || {}
    switch (event.type) {
      case 'turn/start': {
        fold.turn = data.turn ?? fold.turn + 1
        fold.turnStartedAt = time
        fold.lastProgressAt = time
        fold.stepsThisTurn = 0
        fold.stepStartTimes = []
        fold.assistantThisTurn = 0
        fold.hasToolCallThisTurn = false
        fold.tokensThisTurn = 0
        fold.consecutiveToolErrors = 0
        fold.userTextsThisTurn = []
        fold.currentTurnUserText = ''
        fold.turnEnded = false
        fold.turnEndedAt = null
        fold.lastLatencyMs = null
        break
      }
      case 'step/start': {
        fold.stepsThisTurn += 1
        fold.stepStartedAt = time
        fold.stepStartTimes.push(time)
        break
      }
      case 'user/message': {
        if (!isRealUserMessage(event)) break
        const text = contentText(data.content).trim()
        if (!text) break
        fold.firstUserText ||= text
        fold.lastUserText = text
        fold.currentTurnUserText = text
        fold.userTexts.push(text)
        fold.userTextsThisTurn.push(text)
        if (fold.userTexts.length > 50) fold.userTexts.shift()
        break
      }
      case 'assistant/message': {
        const message = data.message || {}
        const usage = data.usage
        const tokens = usageTokens(usage)
        fold.tokensThisTurn += tokens
        fold.totalTokens += tokens
        if (tokens > 0 && fold.stepStartedAt !== null) fold.lastLatencyMs = Math.max(0, time - fold.stepStartedAt)
        fold.lastAssistantAt = time
        fold.assistantThisTurn += 1
        const source = message.source || {}
        if (source.provider || source.model) {
          const key = `${source.provider || '?'}/${source.model || '?'}`
          fold.modelCounts[key] = (fold.modelCounts[key] || 0) + 1
        }
        const blocks = Array.isArray(message.content) ? message.content : []
        const toolBlocks = blocks.filter(block => block && block.type === 'tool-call')
        if (toolBlocks.length > 0) {
          fold.hasToolCallThisTurn = true
        } else {
          const text = contentText(blocks).trim()
          if (text) {
            fold.lastAssistantText = text
            fold.lastProgressAt = time
          }
        }
        break
      }
      case 'tool/call': {
        const record = {
          callId: String(data.callId ?? ''),
          name: String(data.name ?? ''),
          args: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? ''),
          turn: data.turn ?? fold.turn,
          step: data.step ?? fold.stepsThisTurn,
          time,
          ok: undefined,
          error: '',
        }
        fold.toolCalls.push(record)
        if (fold.toolCalls.length > 80) fold.toolCalls.splice(0, fold.toolCalls.length - 80)
        byCallId.set(record.callId, record)
        break
      }
      case 'tool/result': {
        const message = data.message || {}
        const callId = String(message.toolCallId ?? message.source?.callId ?? data.callId ?? '')
        const record = byCallId.get(callId)
        const isError = message.isError === true || Boolean(data.error)
        if (record) {
          record.ok = !isError
          record.resultTime = time
          record.error = isError ? (contentText(message.content) || data.error?.message || 'tool error').slice(0, 160) : ''
          fold.lastToolName = record.name
        }
        if (isError) {
          fold.consecutiveToolErrors += 1
          fold.lastErrorText = (record?.error || contentText(message.content) || 'tool error').slice(0, 160)
        } else {
          fold.consecutiveToolErrors = 0
          fold.lastProgressAt = time
        }
        break
      }
      case 'turn/end': {
        fold.turnEnded = true
        fold.turnEndedAt = time
        break
      }
      default:
        break
    }
  }
  fold.timeSinceProgressMs = Math.max(0, now - (fold.lastProgressAt ?? fold.turnStartedAt ?? now))
  const reference = fold.lastProgressAt ?? fold.turnStartedAt ?? 0
  fold.stepsSinceProgress = fold.stepStartTimes.filter(time => time >= reference).length
  fold.toolsThisTurn = fold.toolCalls.filter(call => call.turn === fold.turn)
  return fold
}

function truncate(text, max) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

const FILE_PATTERN = /(?:(?:[A-Za-z]:\\|\.{1,2}\/|\/)?[\w\u4e00-\u9fa5.@-]+(?:[\\/][\w\u4e00-\u9fa5.@-]+)*\.(?:md|txt|py|js|mjs|cjs|ts|tsx|jsx|json|ya?ml|html|css|java|sql|docx?|xlsx?|pptx?|pdf|zip|png|jpe?g|svg|sh|bat|ps1|csv))(?![A-Za-z0-9])/g

export function extractFiles(texts, limit = 6) {
  const seen = []
  for (const text of texts) {
    if (typeof text !== 'string' || !text) continue
    const matches = text.match(FILE_PATTERN) || []
    for (const raw of matches) {
      const file = raw.replace(/[.,;:，。；：)）\]]+$/, '')
      // Skip a bare basename when the same path with directories was already
      // captured (the regex matches the suffix separately).
      if (file.length < 3 || seen.some(item => item === file || item.endsWith(`/${file}`) || item.endsWith(`\\${file}`))) continue
      seen.push(file)
      if (seen.length >= limit) return seen
    }
  }
  return seen
}

export function extractConstraints(userTexts, limit = 3) {
  const out = []
  const pattern = /(必须|不要|禁止|别用|只能|一律|务必|千万|不可以|需要保证|保持.{0,12}|不能改|不得)/i
  for (const text of userTexts) {
    if (typeof text !== 'string') continue
    for (const part of text.split(/[。；;\n]/)) {
      const sentence = part.trim()
      if (!sentence || !pattern.test(sentence)) continue
      const clipped = truncate(sentence, 90)
      if (!out.includes(clipped)) out.push(clipped)
      if (out.length >= limit) return out
    }
  }
  return out
}

function describeToolCall(call) {
  let hint = ''
  try {
    const args = typeof call.args === 'string' ? JSON.parse(call.args || '{}') : (call.args || {})
    hint = args.command || args.file || args.file_path || args.path || args.query || args.url || args.description || ''
  } catch {
    hint = ''
  }
  if (!hint && typeof call.args === 'string') hint = call.args
  return `${call.name}${hint ? `(${truncate(hint, 64)})` : ''}`
}

/** Build the compact handoff summary injected into the next model request. */
export function buildHandoffSummary(fold, { maxChars = 1800, reason = '', taskType = '', difficulty = '', advice = '' } = {}) {
  const goal = fold.currentTurnUserText || fold.lastUserText || fold.firstUserText || '（未记录到用户目标）'
  const lines = []
  lines.push('【dsh-multi-router 交接摘要】')
  lines.push(`- 目标：${truncate(goal, 220)}`)
  lines.push(`- 任务画像：${taskType || 'default'} / ${difficulty || 'medium'}`)
  lines.push(`- 当前进度：第 ${fold.turn || 0} 轮 · 第 ${fold.stepsThisTurn || 0} 步 · 本回合工具调用 ${fold.toolsThisTurn?.length || 0} 次 · 本回合 token ${fold.tokensThisTurn || 0}`)
  const recentSuccessful = (fold.toolCalls || []).filter(call => call.ok === true).slice(-4)
  lines.push(recentSuccessful.length > 0
    ? `- 已做：${recentSuccessful.map(describeToolCall).join('；')}`
    : '- 已做：尚无已成功的工具调用')
  const pending = fold.lastAssistantText ? truncate(fold.lastAssistantText, 240) : (fold.hasToolCallThisTurn ? '最近一轮助手发起了工具调用，等待工具结果。' : '任务仍在进行中，等待下一步。')
  lines.push(`- 未完成 / 当前状态：${pending}`)
  if (fold.consecutiveToolErrors > 0) {
    lines.push(`- 最近异常：连续 ${fold.consecutiveToolErrors} 次工具错误${fold.lastErrorText ? `（${truncate(fold.lastErrorText, 120)}）` : ''}`)
  }
  const constraints = extractConstraints(fold.userTextsThisTurn?.length ? fold.userTextsThisTurn : fold.userTexts)
  if (constraints.length > 0) lines.push(`- 约束：${constraints.join('；')}`)
  const files = extractFiles([fold.currentTurnUserText, fold.lastUserText, fold.lastAssistantText, ...(fold.toolCalls || []).slice(-6).map(call => call.args)])
  if (files.length > 0) lines.push(`- 关键文件：${files.join('、')}`)
  if (reason) lines.push(`- 触发原因：${reason}`)
  if (advice) lines.push(`- 辅助模型建议：${truncate(advice, Math.min(600, Math.max(200, maxChars - 700)))}`)
  const text = lines.join('\n')
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

/**
 * Canonical source for router-authored messages. Session V4+ rejects the
 * legacy `{kind:'plugin', plugin}` wrapper in favour of producer-owned kinds
 * (`plugin:<id>`); V3 and earlier still require the legacy shape.
 */
export function pluginMessageSource(sessionOrSource) {
  if (sessionOrSource && typeof sessionOrSource === 'object' && typeof sessionOrSource.kind === 'string') {
    return { ...sessionOrSource }
  }
  const version = Number(sessionOrSource?.header?.version ?? sessionOrSource?.version)
  // Current DSH sessions are V4; when the version cannot be read, prefer the
  // producer-owned kind the live runtime requires.
  if (Number.isFinite(version) && version > 0 && version <= 3) {
    return { kind: 'plugin', plugin: PLUGIN_NAME }
  }
  return { kind: `plugin:${PLUGIN_NAME}` }
}

export function makePluginMessage(text, sessionOrSource) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: pluginMessageSource(sessionOrSource),
  })
}

export function buildSwitchNotice({ from, to, reason, taskType, session }) {
  return makePluginMessage(
    `【dsh-multi-router】路由切换：${from || '（初始）'} → ${to}（原因：${reason}${taskType ? `；任务类型：${taskType}` : ''}）。上下文历史保持完整，请直接继续当前任务。`,
    session,
  )
}

export function buildStallContext({ fold, reason, summary, advice, escalatedTo, taskType, difficulty, session }) {
  const parts = [
    '【dsh-multi-router · 停滞协同】',
    `检测到进展停滞：${reason}。`,
    escalatedTo ? `本步骤将切换到更强的模型 ${escalatedTo} 继续。` : '',
    '下面的交接摘要由系统从对话历史自动生成；完整历史仍然保留，可继续引用。',
    summary || buildHandoffSummary(fold, { reason, taskType, difficulty, advice }),
    advice ? `辅助模型建议：\n${advice}` : '辅助模型未返回可用建议，请依据交接摘要自行推进。',
    '请先解决阻塞点，再继续完成用户任务。',
  ]
  return makePluginMessage(parts.filter(Boolean).join('\n'), session)
}

/** Extract the newest real user text from raw session events (routing input). */
export function latestUserText(events) {
  for (let index = (events?.length || 0) - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (isRealUserMessage(event)) {
      const text = contentText(event.data?.content).trim()
      if (text) return text
    }
  }
  return ''
}

/** Read the session's selected agent preset (header or latest event). */
export function sessionPreset(session) {
  try {
    const events = Array.isArray(session?.events) ? session.events : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') return event.data.agentPreset
    }
    if (typeof session?.header?.agentPreset === 'string') return session.header.agentPreset
  } catch { /* defensive */ }
  return ''
}
