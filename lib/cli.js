/**
 * Small file-level CLI for dsh-multi-router. It edits the same config/override
 * files the host plugin watches, so changes take effect immediately (config
 * hot reload; override checked on every step).
 */
import fs from 'node:fs'
import path from 'node:path'
import { OVERRIDE_FILE, PRESETS, TASK_LABELS } from './constants.js'
import { createConfigStore, resolveDataDir } from './config.js'

function fmtTime(ms) {
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }) } catch { return String(ms) }
}

function writeOverride(dataDir, override) {
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dataDir, OVERRIDE_FILE)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(override, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

function readStats(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'stats.json'), 'utf8')) } catch { return null }
}

function usage() {
  return [
    '用法：dsh-multi-router <命令> [参数]',
    '',
    '命令：',
    '  status                          查看当前配置、模型与用量概览',
    '  models                          列出所有已注册模型',
    '  weights                         查看权重',
    '  weights <quality=0.4,speed=0.1,cost=0.2,context=0.15,specialty=0.15>  修改权重（热生效）',
    '  preset <thrifty|balanced|quality>  应用预设权重与任务链',
    '  use <模型id> [--minutes 30] [--agent <id|*>] [--reason 文本]  临时强制走某模型',
    '  clear                           清除临时覆盖',
    '  enable | disable                启用/停用路由接管',
    '  logs [条数]                     查看最近的决策日志',
    '  path                            打印数据目录',
    '',
    '说明：插件需要已安装并在 DSH 中运行；配置文件修改后由宿主热加载。',
  ].join('\n')
}

export function runCli(argv, options = {}) {
  const env = options.env || process.env
  const dataDir = options.dataDir || resolveDataDir({ dshHome: env.DSH_HOME })
  const now = options.now || (() => Date.now())
  const out = options.stdout || (text => process.stdout.write(`${text}\n`))
  const err = options.stderr || (text => process.stderr.write(`${text}\n`))
  const [command = 'help', ...rest] = argv
  if (command === 'help' || command === '--help' || command === '-h') { out(usage()); return 0 }

  let store = null
  const getStore = () => {
    if (!store) store = createConfigStore({ dataDir, logger: { warn: message => err(message) } })
    return store
  }
  try {
    switch (command) {
      case 'path':
        out(dataDir)
        return 0
      case 'status': {
        const config = getStore().get()
        const stats = readStats(dataDir)
        const total = stats?.total || {}
        out(`路由接管：${config.enabled ? '已启用' : '已停用'}`)
        out(`模型：${config.models.filter(model => model.enabled !== false).length}/${config.models.length} 个启用`)
        out(`权重：${Object.entries(config.weights).map(([key, value]) => `${key}=${value}`).join(' ')}`)
        out(`数据目录：${dataDir}`)
        const tempFile = path.join(dataDir, OVERRIDE_FILE)
        try {
          const temp = JSON.parse(fs.readFileSync(tempFile, 'utf8'))
          const active = !temp.expiresAt || temp.expiresAt > now()
          out(`临时覆盖：${temp.modelId}${temp.agentId ? `（Agent ${temp.agentId}）` : ''}${active ? ` 至 ${fmtTime(temp.expiresAt)}` : '（已过期）'}`)
        } catch { /* no override */ }
        out(`累计请求：${total.requests || 0}，成功 ${total.successes || 0}，失败 ${total.failures || 0}，估算成本 ¥${total.cost || 0}，切换 ${total.switches || 0}，停滞 ${total.stalls || 0}`)
        const models = stats?.byModel ? Object.entries(stats.byModel) : []
        if (models.length > 0) {
          out('按模型：')
          for (const [id, bucket] of models) {
            out(`  ${id}: 请求 ${bucket.requests || 0}，成功 ${bucket.successes || 0}，失败 ${bucket.failures || 0}，输入 ${bucket.inputTokens || 0}，输出 ${bucket.outputTokens || 0}，成本 ¥${bucket.cost || 0}`)
          }
        }
        return 0
      }
      case 'models': {
        const config = getStore().get()
        for (const model of config.models) {
          out(`${model.enabled === false ? '停用' : '启用'}  ${model.id}  [${model.kind}] ${model.provider}/${model.model}  质量=${model.quality}  成本=${model.costIn}/${model.costOut}  能力=${(model.capabilities || []).join(',') || '-'}`)
        }
        return 0
      }
      case 'weights': {
        const storeNow = getStore()
        if (rest.length === 0) {
          out(Object.entries(storeNow.get().weights).map(([key, value]) => `${key}=${value}`).join(' '))
          return 0
        }
        const weights = {}
        for (const part of rest.join(' ').split(/[,\s]+/)) {
          const [key, raw] = part.split('=')
          if (!key || raw === undefined) throw new Error(`无法解析 "${part}"，应为 key=value`)
          weights[key.trim()] = Number(raw)
        }
        const next = storeNow.update({ weights })
        out(`权重已更新：${Object.entries(next.weights).map(([key, value]) => `${key}=${value}`).join(' ')}`)
        return 0
      }
      case 'preset': {
        const name = rest[0]
        if (!name || !PRESETS[name]) throw new Error(`未知预设 "${name || ''}"，可选：${Object.keys(PRESETS).join(' / ')}`)
        const storeNow = getStore()
        const next = storeNow.applyPreset(name)
        out(`已应用预设「${PRESETS[name].name}」：权重与任务链已更新`)
        out(`权重：${Object.entries(next.weights).map(([key, value]) => `${key}=${value}`).join(' ')}`)
        return 0
      }
      case 'use': {
        const modelId = rest[0]
        if (!modelId) throw new Error('缺少模型 id；可用 `dsh-multi-router models` 查看')
        const config = getStore().get()
        if (!config.models.some(model => model.id === modelId)) {
          throw new Error(`模型 "${modelId}" 未注册；可用：${config.models.map(model => model.id).join(', ')}`)
        }
        let minutes = 30
        let agentId = '*'
        let reason = 'cli'
        for (let i = 1; i < rest.length; i += 1) {
          const key = rest[i]
          if (key === '--minutes') { minutes = Number(rest[++i]); continue }
          if (key === '--agent') { agentId = rest[++i] || '*'; continue }
          if (key === '--reason') { reason = rest[++i] || 'cli'; continue }
        }
        if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes 必须是正数')
        const createdAt = now()
        writeOverride(dataDir, {
          modelId,
          agentId,
          reason: `cli:${reason}`,
          createdAt,
          expiresAt: createdAt + Math.round(minutes * 60_000),
        })
        out(`已临时指定模型 "${modelId}"（Agent ${agentId}，${minutes} 分钟后自动失效）`)
        return 0
      }
      case 'clear': {
        const file = path.join(dataDir, OVERRIDE_FILE)
        try { fs.rmSync(file, { force: true }) } catch { /* ignore */ }
        out('已清除临时覆盖')
        return 0
      }
      case 'enable':
      case 'disable': {
        const storeNow = getStore()
        storeNow.update({ enabled: command === 'enable' })
        out(`路由接管已${command === 'enable' ? '启用' : '停用'}`)
        return 0
      }
      case 'logs': {
        const limit = Math.max(1, Math.min(200, Number(rest[0] || 20)))
        const file = path.join(dataDir, 'decisions.jsonl')
        let lines = []
        try { lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).slice(-limit) } catch { /* none */ }
        if (lines.length === 0) { out('暂无决策日志'); return 0 }
        for (const line of lines) {
          try {
            const entry = JSON.parse(line)
            const label = entry.taskType && TASK_LABELS[entry.taskType] ? `${entry.taskType}` : (entry.kind || '-')
            out(`${fmtTime(entry.time)} [${entry.kind || '-'}] ${label} agent=${entry.agentId || '-'} -> ${entry.modelId || '-'} (${entry.cascade || '-'}) ${entry.reason || ''}`)
          } catch { /* skip corrupt line */ }
        }
        return 0
      }
      default:
        err(`未知命令：${command}`)
        err(usage())
        return 2
    }
  } catch (error) {
    err(`错误：${error?.message || error}`)
    return 1
  } finally {
    try { store?.dispose() } catch { /* ignore */ }
  }
}
