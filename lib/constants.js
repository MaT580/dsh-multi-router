/**
 * Shared vocabulary and default configuration for dsh-multi-router.
 * Pure data — safe to import from host, tests and the CLI.
 */

export const PLUGIN_NAME = 'dsh-multi-router'
export const PROVIDER_ROUTE = 'dsh-multi-router'
export const DATA_DIR_NAME = 'multi-router'
export const CONFIG_FILE = 'config.json'
export const STATS_FILE = 'stats.json'
export const DECISIONS_FILE = 'decisions.jsonl'
export const OVERRIDE_FILE = 'override.json'
export const FEEDBACK_FILE = 'feedback.json'

/** Built-in task classes used by the orchestrator planner. */
export const TASK_CLASSES = ['short', 'reasoning', 'frontend', 'retrieval']

/** Safe custom task-class names accepted from config/UI. */
export const TASK_CLASS_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

/** Scoring weights for the orchestrator interface score (quality/latency/cost). */
export const INTERFACE_WEIGHT_KEYS = ['quality', 'latency', 'cost']

export const DEFAULT_DISPATCH_TEMPLATE = `task_id: {{task_id}}
task_class: {{task_class}}
assigned_model: {{assigned_model}}
fallback_chain: [{{fallback_chain}}]
context_budget: {{context_budget}}
first_token_timeout_s: {{first_token_timeout_s}}
objective: {{objective}}
context_summary: |
  {{context_summary}}
acceptance_criteria:
  - {{acceptance_criteria}}
deliverable_format: 结论 + 证据 + 置信度（按回执模板）`

export const DEFAULT_RECEIPT_TEMPLATE = `task_id: {{task_id}}
model_used: {{assigned_model}}
status: done | partial | failed
summary: {{summary}}
evidence:
  - {{evidence}}
confidence: high | medium | low
tokens_in: 0
tokens_out: 0
truncated: false
risks: []
open_questions: []
error_kind: null`

export const DEFAULT_ORCHESTRATOR = {
  enabled: true,
  strict_policy: false,
  native_selection_priority: true,
  respect_native_allowlist: true,
  apply_to_subagents: true,
  respect_fork_inheritance: true,
  demote_penalty: 0.15,
  task_classes: {
    short: {
      weights: { quality: 0.35, latency: 0.45, cost: 0.20 },
      prefer: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'glm-5.4', 'deepseek-v4-pro'],
      force_stream: false,
    },
    reasoning: {
      weights: { quality: 0.90, latency: 0.05, cost: 0.05 },
      prefer: ['glm-5.4', 'qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro'],
      force_stream: true,
    },
    frontend: {
      weights: { quality: 0.50, latency: 0.20, cost: 0.30 },
      prefer: ['qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'glm-5.4', 'deepseek-v4-pro'],
      force_stream: false,
    },
    retrieval: {
      weights: { quality: 0.70, latency: 0.15, cost: 0.15 },
      prefer: ['qwen-4.0-max', 'glm-5.4', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro'],
      force_stream: false,
    },
  },
  manifest_order: [],
  scaling: {
    start: 2,
    growth: 2,
    max_cap: 16,
    hard_cap_ratio: 0.3,
    pass_rate: 0.8,
    fail_rate: 0.3,
    low_quota_ratio: 0.2,
    wall_clock_gain_threshold: 1.0,
  },
  ledger: [],
  capability_matrix: {},
  dispatch_template: DEFAULT_DISPATCH_TEMPLATE,
  receipt_template: DEFAULT_RECEIPT_TEMPLATE,
  fallback: {
    enabled: true,
    reasoning_stream: true,
    reasoning_first_token_timeout_ms: 120000,
    default_first_token_timeout_ms: 30000,
    timeout_ms: 60000,
    backoff_429_ms: 2000,
    stream_reconnect_attempts: 1,
    demote_after_consecutive_failures: 2,
  },
  feedback: {
    enabled: true,
    ema_alpha: 0.3,
  },
  context_budget: {
    max_subtask_input_tokens: 6000,
  },
  arbitration: {
    require_evidence: true,
    evidence_first: true,
  },
  cost_guard: true,
}

export const TASK_TYPES = [
  'coding',
  'ppt',
  'data',
  'summary',
  'writing',
  'reasoning',
  'multimodal',
  'simple',
  'default',
]

export const TASK_LABELS = {
  coding: '编程 / 调试 / 重构',
  ppt: 'PPT / 演示 / 文档',
  data: '数据分析',
  summary: '总结 / 摘要',
  writing: '创意写作 / 文案',
  reasoning: '重度推理 / 长文',
  multimodal: '多模态 / 图片',
  simple: '简单重复任务',
  default: '通用',
}

/** Capability tag that gives a model a specialty bonus for each task type. */
export const TASK_CAPABILITY = {
  coding: 'coding',
  ppt: 'ppt',
  data: 'data',
  summary: 'summary',
  writing: 'writing',
  reasoning: 'reasoning',
  multimodal: 'vision',
  simple: 'speed',
  default: null,
}

export const CAPABILITY_TAGS = [
  'coding',
  'ppt',
  'data',
  'summary',
  'writing',
  'reasoning',
  'vision',
  'speed',
  'tools',
  'long-context',
  'review',
  'doc',
  'simple',
]

export const WEIGHT_KEYS = ['quality', 'speed', 'cost', 'context', 'specialty']

export const DEFAULT_WEIGHTS = {
  quality: 0.3,
  speed: 0.2,
  cost: 0.2,
  context: 0.15,
  specialty: 0.15,
}

const BALANCED_CHAINS = {
  default: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
  coding: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
  ppt: ['qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro'],
  data: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
  summary: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
  writing: ['qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro'],
  reasoning: ['deepseek-v4-pro', 'qwen-4.0-max', 'deepseek-v4.1-flash-1214'],
  multimodal: ['qwen-4.0-max', 'deepseek-v4.1-flash-1214', 'deepseek-v4-pro'],
  simple: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
}

export const PRESETS = {
  thrifty: {
    name: '省钱模式',
    description: '优先低成本与速度；简单、重复任务交给最便宜的模型。',
    weights: { quality: 0.15, speed: 0.25, cost: 0.45, context: 0.1, specialty: 0.05 },
    taskChains: {
      default: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      coding: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      ppt: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      data: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      summary: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      writing: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      reasoning: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      multimodal: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
      simple: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
    },
  },
  balanced: {
    name: '均衡模式',
    description: '质量、速度、成本兼顾：编程走 Flash，PPT/写作走千问，重度推理走 Pro。',
    weights: { ...DEFAULT_WEIGHTS },
    taskChains: cloneChains(BALANCED_CHAINS),
  },
  quality: {
    name: '质量模式',
    description: '优先质量与专项能力：重度任务交给最强模型。',
    weights: { quality: 0.45, speed: 0.1, cost: 0.1, context: 0.15, specialty: 0.2 },
    taskChains: {
      default: ['deepseek-v4-pro', 'qwen-4.0-max', 'deepseek-v4.1-flash-1214'],
      coding: ['deepseek-v4-pro', 'deepseek-v4.1-flash-1214', 'qwen-4.0-max'],
      ppt: ['qwen-4.0-max', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1214'],
      data: ['deepseek-v4-pro', 'deepseek-v4.1-flash-1214', 'qwen-4.0-max'],
      summary: ['qwen-4.0-max', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1214'],
      writing: ['qwen-4.0-max', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1214'],
      reasoning: ['deepseek-v4-pro', 'qwen-4.0-max', 'deepseek-v4.1-flash-1214'],
      multimodal: ['qwen-4.0-max', 'deepseek-v4-pro', 'deepseek-v4.1-flash-1214'],
      simple: ['deepseek-v4.1-flash-1214', 'qwen-4.0-max', 'deepseek-v4-pro'],
    },
  },
}

function cloneChains(chains) {
  return Object.fromEntries(Object.entries(chains).map(([key, list]) => [key, [...list]]))
}

/**
 * Default registry. Cost numbers are editable estimates (¥ / 1M tokens) used
 * only for relative scoring and cost reporting — they are not a billing feed.
 */
export const PRESET_MODELS = [
  {
    id: 'deepseek-v4.1-flash-1214',
    name: 'DeepSeek V4.1-Flash-1214',
    kind: 'builtin',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    enabled: true,
    capabilities: ['coding', 'tools', 'speed', 'simple', 'long-context', 'data', 'summary', 'vision'],
    quality: 84,
    contextWindow: 1048576,
    maxOutput: 393216,
    costIn: 0.5,
    costOut: 2,
    latencyMs: 900,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    notes: '代码/调工具主力；API 模型 id 为 deepseek-flash（badge 1214）。',
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    kind: 'builtin',
    provider: 'deepseek-official',
    model: 'deepseek-v4-pro',
    enabled: true,
    capabilities: ['reasoning', 'long-context', 'coding', 'review', 'data', 'summary'],
    quality: 95,
    contextWindow: 1048576,
    maxOutput: 393216,
    costIn: 3,
    costOut: 12,
    latencyMs: 2600,
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    notes: '重度推理 / 长文 / 卡壳时的换将首选。',
  },
  {
    id: 'qwen-4.0-max',
    name: 'Qwen 4.0 Max',
    kind: 'openai',
    provider: PROVIDER_ROUTE,
    model: 'qwen-4.0-max',
    upstreamModel: 'qwen4-max',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyRef: 'DASHSCOPE_API_KEY',
    enabled: true,
    capabilities: ['ppt', 'writing', 'doc', 'reasoning', 'long-context', 'vision', 'data', 'summary'],
    quality: 92,
    contextWindow: 262144,
    maxOutput: 32768,
    costIn: 1.6,
    costOut: 6.4,
    latencyMs: 2200,
    efforts: [],
    defaultEffort: null,
    notes: 'PPT / 文档 / 演示与写作主力；经 OpenAI 兼容接口调用千问官方 qwen4-max。',
  },
]

export const DEFAULT_RULES = [
  {
    id: 'rule-ppt-qwen',
    name: 'PPT / 演示 / 幻灯片 → Qwen 4.0 Max',
    enabled: true,
    when: {
      taskTypes: ['ppt'],
      keywords: ['ppt', '幻灯片', '演示文稿', '演示', 'slides', 'slide', 'keynote', '汇报材料', '路演', '答辩'],
    },
    targetModelId: 'qwen-4.0-max',
  },
]

export const DEFAULT_CONFIG = {
  version: 1,
  enabled: true,
  weights: { ...DEFAULT_WEIGHTS },
  models: PRESET_MODELS,
  taskChains: cloneChains(BALANCED_CHAINS),
  rules: DEFAULT_RULES,
  agentOverrides: [],
  subagentPolicies: [],
  collaboration: {
    relay: {
      enabled: false,
      planModelId: 'deepseek-v4-pro',
      executeModelId: 'deepseek-v4.1-flash-1214',
      reviewModelId: 'deepseek-v4-pro',
      reviewKeywords: ['评审', '审查', 'review', '复盘', '检查方案', '代码评审'],
    },
    parallel: {
      enabled: false,
      taskTypes: ['writing'],
      modelIds: ['qwen-4.0-max', 'deepseek-v4-pro'],
      judgeModelId: 'deepseek-v4.1-flash-1214',
      maxTokens: 1200,
    },
    consult: {
      maxTokens: 800,
      timeoutMs: 30000,
    },
    handoff: {
      maxChars: 1800,
    },
  },
  stall: {
    enabled: true,
    windowSeconds: 180,
    maxStepsWithoutProgress: 8,
    maxToolErrors: 3,
    cooldownSteps: 6,
    maxPerTurn: 2,
    action: 'both',
    strongModelId: 'deepseek-v4-pro',
    consultantModelId: 'deepseek-v4-pro',
    maxTurnTokens: 0,
  },
  fallback: {
    enabled: true,
    codes: ['RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'SERVER', 'EMPTY_RESPONSE', 'QUOTA'],
    maxAttempts: 3,
    baseDelayMs: 300,
    maxDelayMs: 4000,
  },
  budget: {
    perSessionTokens: 0,
    perTurnTokens: 0,
    action: 'warn',
    cheapModelId: 'deepseek-v4.1-flash-1214',
  },
  stats: {
    enabled: true,
  },
  orchestrator: DEFAULT_ORCHESTRATOR,
}

export const EXECUTABLE_FAILURE_CODES = new Set([
  'RATE_LIMIT',
  'TIMEOUT',
  'TRANSPORT',
  'SERVER',
  'EMPTY_RESPONSE',
  'AUTH',
  'MISSING_CREDENTIAL',
  'QUOTA',
])

export const RETRYABLE_EXCLUDED = new Set(['CONTEXT_WINDOW_EXCEEDED', 'ABORTED', 'UNSUPPORTED_REASONING_EFFORT'])
