/**
 * Local, deterministic task profiling for routing. Everything here is
 * rule + keyword based so a decision costs a few hundred microseconds and
 * never waits for a remote model. `classifyTask` is pure and cacheable by the
 * caller; `matchRule` is pure except for its compiled-regex cache.
 */

const TYPE_PATTERNS = [
  ['multimodal', [
    ['图片', 1.4], ['图像', 1.4], ['截图', 1.6], ['照片', 1.2], ['多模态', 1.8], ['视觉', 1.2],
    ['vision', 1.4], ['image', 1.0], ['screenshot', 1.6], ['ocr', 1.6], ['看图', 1.8], ['识图', 1.8],
    ['视频理解', 1.4],
  ]],
  ['ppt', [
    ['ppt', 2.6], ['幻灯片', 2.6], ['演示文稿', 2.6], ['演示', 1.4], ['slides', 2.0], ['slide', 1.2],
    ['keynote', 2.0], ['汇报材料', 2.2], ['路演', 2.0], ['答辩', 1.4], ['beamer', 1.8], ['思维导图', 1.4],
  ]],
  ['coding', [
    ['代码', 1.5], ['编程', 1.8], ['函数', 1.0], ['接口', 0.8], ['报错', 1.5], ['异常', 1.0], ['堆栈', 1.6],
    ['编译', 1.4], ['重构', 1.8], ['调试', 1.6], ['debug', 1.6], ['python', 1.2], ['java', 1.0],
    ['javascript', 1.4], ['typescript', 1.4], ['react', 1.2], ['vue', 1.2], ['node', 0.6], ['sql', 1.0],
    ['数据库', 1.0], ['脚本', 1.2], ['单元测试', 1.6], ['测试', 0.8], ['组件', 1.0], ['算法', 1.0],
    ['docker', 1.2], ['k8s', 1.2], ['部署', 1.0], ['依赖', 0.8], ['npm', 1.0], ['pnpm', 1.0],
    ['命令行', 1.0], ['正则', 1.0], ['bug', 1.4], ['git', 1.0], ['api', 0.6],
  ]],
  ['data', [
    ['数据分析', 2.2], ['数据清洗', 2.0], ['统计', 1.4], ['报表', 1.8], ['表格', 1.4], ['excel', 1.8],
    ['xlsx', 1.6], ['csv', 1.4], ['指标', 1.2], ['图表', 1.4], ['可视化', 1.6], ['汇总', 1.2],
    ['透视', 1.4], ['对账', 1.6], ['pandas', 1.6], ['numpy', 1.4], ['财报', 1.4], ['数据', 0.6],
  ]],
  ['summary', [
    ['总结', 1.8], ['摘要', 1.8], ['概括', 1.8], ['提炼', 1.6], ['要点', 1.4], ['归纳', 1.6],
    ['summary', 1.8], ['summarize', 1.8], ['tl;dr', 2.0], ['回顾一下', 1.4], ['整理成要点', 1.6],
    ['大纲', 1.2],
  ]],
  ['writing', [
    ['写一篇', 1.8], ['文案', 1.8], ['公众号', 1.6], ['推文', 1.6], ['作文', 1.8], ['创意写作', 2.0],
    ['故事', 1.4], ['诗', 0.8], ['小说', 1.6], ['营销', 1.4], ['宣传语', 1.8], ['演讲稿', 1.8],
    ['致辞', 1.6], ['邮件', 1.2], ['简历', 1.2], ['软文', 1.8], ['剧本', 1.6], ['台词', 1.2],
    ['开场白', 1.4], ['撰写', 1.2],
  ]],
  ['reasoning', [
    ['推理', 1.8], ['证明', 1.8], ['逻辑', 1.4], ['数学', 1.4], ['微积分', 1.6], ['线性代数', 1.4],
    ['博弈', 1.6], ['架构设计', 2.0], ['系统设计', 2.0], ['方案设计', 1.6], ['深入分析', 1.6],
    ['为什么', 1.4], ['原因分析', 1.6], ['根因', 1.6], ['评审', 1.6], ['review', 1.4], ['审查', 1.4],
    ['复盘', 1.4], ['优化方案', 1.4], ['难题', 1.4], ['分析一下', 1.2], ['对比方案', 1.4],
    ['权衡', 1.4], ['设计一个', 1.0],
  ]],
  ['simple', [
    ['翻译', 1.6], ['格式转换', 1.8], ['转换格式', 1.8], ['提取', 1.2], ['重命名', 1.6], ['列个清单', 1.6],
    ['列表', 1.0], ['排序', 1.2], ['去重', 1.4], ['批量', 1.4], ['拼写', 1.6], ['纠错', 1.4],
    ['规范化', 1.2], ['替换', 1.0], ['生成目录', 1.4], ['找一下', 1.0], ['查找', 0.8], ['改成', 0.8],
  ]],
]

const HIGH_DIFFICULTY = /(证明|架构设计|系统设计|深入分析|根因|为什么|复杂|难题|权衡|设计一个|推导|博弈|算法优化|长文|全面|系统性)/i

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function classifyTask(rawText, context = {}) {
  const text = typeof rawText === 'string' ? rawText : ''
  const clipped = text.slice(0, 8000)
  const lower = clipped.toLowerCase()
  const scores = {}
  const signals = {}
  for (const [type, patterns] of TYPE_PATTERNS) {
    let score = 0
    const hits = []
    for (const [word, weight] of patterns) {
      if (lower.includes(word)) {
        score += weight
        hits.push(word)
      }
    }
    if (score > 0) {
      scores[type] = Math.round(score * 100) / 100
      signals[type] = hits.slice(0, 6)
    }
  }
  // Tool activity in the current turn is strong evidence of a coding task.
  const toolHeavy = context.toolHeavy === true || (context.recentToolCount || 0) >= 3
  if (toolHeavy) {
    scores.coding = (scores.coding || 0) + 2.2
    signals.coding = [...(signals.coding || []), '#recent-tools']
  }
  if (clipped.length < 24 && (context.stepCount || 0) <= 1) {
    scores.simple = (scores.simple || 0) + 0.35
  }
  // Short one-line requests that only match the simple bucket stay simple even
  // when the tiny-length bonus above pushed it just over other weak signals.
  if (clipped.length < 24 && scores.simple >= 1.4 && (scores.coding || 0) < 1.4 && (scores.writing || 0) < 1.4) {
    scores.simple += 0.6
  }

  const ranked = Object.entries(scores).sort((left, right) => {
    if (right[1] !== left[1]) return right[1] - left[1]
    const order = TYPE_PATTERNS.findIndex(([type]) => type === left[0]) - TYPE_PATTERNS.findIndex(([type]) => type === right[0])
    return order
  })
  const [type, score] = ranked[0] || ['default', 0]

  let difficulty = 'medium'
  if (HIGH_DIFFICULTY.test(clipped) || clipped.length > 600 || (context.stepCount || 0) > 6) difficulty = 'high'
  else if (type === 'simple' || clipped.length < 28) difficulty = 'simple'

  return {
    type,
    difficulty,
    score: score || 0,
    scores,
    signals: signals[type] || [],
    text: clipped,
  }
}

const regexCache = new Map()
function compilePattern(pattern) {
  let compiled = regexCache.get(pattern)
  if (compiled === undefined) {
    try { compiled = new RegExp(pattern, 'i') } catch { compiled = null }
    regexCache.set(pattern, compiled)
  }
  return compiled
}

/** Rule semantics: every populated condition group must match (AND). */
export function matchRule(rule, taskInfo, text) {
  if (!rule || rule.enabled === false) return false
  const when = rule.when || {}
  const types = Array.isArray(when.taskTypes) ? when.taskTypes : []
  if (types.length > 0 && !types.includes(taskInfo.type)) return false
  const keywords = Array.isArray(when.keywords) ? when.keywords : []
  const regex = Array.isArray(when.regex) ? when.regex : []
  if (keywords.length === 0 && regex.length === 0) return types.length > 0
  const hay = (typeof text === 'string' ? text : taskInfo.text || '').toLowerCase()
  if (keywords.some(keyword => typeof keyword === 'string' && keyword.trim() !== '' && hay.includes(keyword.toLowerCase()))) {
    return true
  }
  const raw = typeof text === 'string' ? text : taskInfo.text || ''
  return regex.some(pattern => {
    const compiled = compilePattern(pattern)
    return compiled !== null && compiled.test(raw)
  })
}

/** Human-readable task label helper shared by the UI/API payloads. */
export function describeTask(taskInfo) {
  return `${taskInfo.type}/${taskInfo.difficulty}${taskInfo.signals?.length ? ` [${taskInfo.signals.join(', ')}]` : ''}`
}
