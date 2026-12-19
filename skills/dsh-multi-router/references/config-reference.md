# 配置字段与计算规则

`scripts/router.py` 读取的是 JSON 配置（默认 `router.config.json`），格式与 `dsh-multi-router` 插件的 `config.json` 兼容：顶层 `models` 与 `orchestrator` 可以直接复用插件配置，插件专有的 `rules`、`agentOverrides`、`subagentPolicies`、`taskChains` 等字段会被忽略；审核器在存在 `taskChains`、`rules`、`agentOverrides` 时会额外核对相应路由。

## 1. 顶层字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `models` | array | 模型清单，见下节 |
| `orchestrator` | object | 编排与评分配置，见下节 |
| `feedback_file` | string | 反馈文件路径；相对路径相对配置文件所在目录，默认 `feedback.json` |
| `health` | object | 可选，`{ "<model-id>": { "ok": false, "reason": "..." } }`，用于把模型标为不可用 |
| `taskChains` | object | 可选，插件旧版任务链；仅用于审核 A2，不参与本 CLI 规划 |
| `rules` / `agentOverrides` / `subagentPolicies` | array | 可选，仅用于审核 A2/A4 |

## 2. `models[]`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `id` | 必填 | 唯一路由 id，`prefer`、反馈、额度账都引用它 |
| `name` | 同 `id` | 展示名 |
| `provider` | `host` | 可读标签，不参与评分 |
| `model` | 同 `id` | 宿主平台实际使用的模型标识；调用时用这个值 |
| `enabled` | `true` | `false` 时完全移出清单 |
| `available` | `true` | `false` 时保留在清单但不可选，原因记为 `marked_unavailable` |
| `stream` | `true` | 宿主是否支持流式；`reasoning` 任务会强制 `true` |
| `quality` | `70` | 0–100，除以 100 后参与评分 |
| `latencyMs` | `1500` | 典型首包/总延迟，毫秒 |
| `costIn` / `costOut` | `1` / `4` | 每百万 token 的相对价格，仅用于相对评分 |
| `capabilities` | `[]` | 能力标签，如 `coding`、`tools`、`vision`、`frontend`、`reasoning` |
| `catalogOnly` | `false` | 仅显式列入 `prefer` 时才可选用，永不进入自动回退 |
| `timeoutMs` | `60000` | 请求超时（规划结果透传） |
| `firstTokenTimeoutMs` | `30000` | 首包超时；`reasoning` 任务至少取 `reasoning_first_token_timeout_ms` |
| `apiLabel` | 空 | 可选，展示用接口标签 |

`health[id].ok === false` 时，该模型被标记为不可用（理由 `unhealthy:<reason>`）。

## 3. `orchestrator`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后插件不自动派单；本 CLI 的 `plan`/`validate` 不强制检查该字段 |
| `strict_policy` | `false` | `true` 时 prefer 无可用候选就失败，不自动回退 |
| `demote_penalty` | `0.15` | 带 `demoted` 标记的模型在评分中扣减的分数 |
| `task_classes` | 4 个内置类 | 每类 `{ weights, prefer, force_stream }`，可加自定义类 |
| `manifest_order` | `[]` | 清单排序；只列出已存在 id，其余按 `models` 顺序补齐 |
| `scaling` | 见下 | 扩缩建议参数 |
| `ledger` | `[]` | 手动额度账 |
| `capability_matrix` | `{}` | 按模型 id 覆盖 quality/latency_ms/cost |
| `context_budget` | `{ "max_subtask_input_tokens": 6000 }` | 上下文预算（1 字符 ≈ 1 token） |
| `fallback` | 见下 | 超时、429、重连与连续失败降权阈值 |
| `feedback` | `{ "enabled": true, "ema_alpha": 0.3 }` | EMA 反馈 |
| `arbitration` | `{ "require_evidence": true, "evidence_first": true }` | 证据仲裁策略 |
| `dispatch_template` | 见脚本默认 | 派单契约模板，占位符 `{{name}}` |
| `receipt_template` | 见脚本默认 | 回执模板 |
| `cost_guard` | `true` | 透传到规划约束 |

### 3.1 任务类

内置任务类的 `prefer` 引用模型 id。每个任务类可以有自己的权重与顺序，例如：

```json
{
  "reasoning": {
    "weights": { "quality": 0.9, "latency": 0.05, "cost": 0.05 },
    "prefer": ["deep-reasoner", "balanced-pro", "fast-chat"],
    "force_stream": true
  }
}
```

- 自定义任务类只在显式 `--task-class <name>` 时使用；自动分类只输出 `short / reasoning / frontend / retrieval`。
- `prefer` 为空且 `strict_policy=false` 时，从清单中可用且非 `catalogOnly` 的模型里自动选择。
- `force_stream=true` 或任务类为 `reasoning` 时，`primary.stream` 强制为 `true`。

### 3.2 `fallback`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否允许 fallback |
| `reasoning_stream` | `true` | reasoning 任务强制流式 |
| `reasoning_first_token_timeout_ms` | `120000` | reasoning 首包超时下限 |
| `default_first_token_timeout_ms` | `30000` | 其他任务首包超时 |
| `timeout_ms` | `60000` | 默认总超时 |
| `backoff_429_ms` | `2000` | 429 退避 |
| `stream_reconnect_attempts` | `1` | 流中断同接口重连次数 |
| `demote_after_consecutive_failures` | `2` | 连续失败几次后降权并后移 prefer 一位 |

### 3.3 `scaling`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `start` | `2` | 初始并行数 |
| `growth` | `2` | 扩容倍数 / 缩容除数 |
| `max_cap` | `16` | 并发上限 |
| `hard_cap_ratio` | `0.3` | 保留字段，未在建议算法中使用 |
| `pass_rate` | `0.8` | 通过率达到此值才考虑扩容 |
| `fail_rate` | `0.3` | 失败率超过此值建议缩容 |
| `low_quota_ratio` | `0.2` | 剩余额度比例低于此值建议缩容 |
| `wall_clock_gain_threshold` | `1.0` | 并行墙钟收益必须**大于**此值才扩容 |

判定顺序：额度不足 → 缩容；失败率超限或连续失败 ≥2 → 缩容；达到上限 → 保持；通过率达标且墙钟收益超过阈值 → 扩容（不超过 `max_cap`）；其余保持。`hard_cap_ratio` 目前只是配置保留项。

### 3.4 `ledger[]`

每行 `{ "id", "label", "apiLabel", "kind": "cny"|"tokens", "remaining", "initial", "expires": "YYYY-MM-DD", "note" }`。所有数值由人工维护；`scaling` 未传 `--remaining-ratio` 时取各行 `remaining/initial` 的最短板。`remaining` 或 `initial` 为空的行不参与比例计算。

### 3.5 `capability_matrix`

```json
{
  "deep-reasoner": {
    "quality": 0.96,
    "latency_ms": 3000,
    "cost": 0.4,
    "success_rate": 0.98,
    "samples": 12,
    "note": "同题实测"
  }
}
```

- `quality`（0–1）、`latency_ms`、`cost`（被转成 `1 - cost` 的分数）覆盖模型基线；
- 若反馈中已有该模型的 `ema`，EMA 优先于矩阵；
- `success_rate`、`samples`、`note` 目前仅作记录，不直接进入评分。

## 4. 评分与分类公式

### 分类

1. `--task-type reasoning` 直接返回 `reasoning`。
2. 统计文本中包含的三组关键词数量：reasoning、retrieval、frontend（关键词列表与插件 `lib/orchestrator.js` 一致）。
3. 前端命中数 > reasoning 且 >= retrieval → `frontend`；否则命中更多者胜出；reasoning 与 retrieval 同为 0 时，长度 ≤160 为 `short`，否则 `reasoning`。

显式 `--task-class` 会跳过分类，但该名称必须存在于配置的 `task_classes` 中，否则返回 `unknown_task_class`。

### 评分

设权重归一化后为 `wq, wl, wc`：

```text
quality = clamp(quality_override or model.quality / 100, 0, 1)
latency_score = clamp(1 - max(0, latency_ms - 500) / 14500, 0.05, 1)
cost_score = capability.cost ? clamp(1 - cost, 0, 1)
             : 1 / (1 + (costIn * 0.3 + costOut * 0.7) / 4)
score = wq * quality + wl * latency_score + wc * cost_score
```

- 若 `feedback.interfaces[id].ema` 存在，用其 `quality/latency/cost` 三项替换基础分。
- 若 `feedback.interfaces[id].demoted === true`，最终分再减去 `demote_penalty`，下限为 0。
- 排序：`score` 降序 → `prefer` 顺序 → 清单顺序。
- 同分、严格策略、`catalogOnly` 的行为见 SKILL.md「路由规则摘要」。

### 上下文预算

按字符数估算 token；超过预算时取开头与结尾、中间插入 `…[已截断摘要]…`，并保证总字符数不超过预算。预算 ≤ 标记长度时直接截取开头。

## 5. EMA 反馈

一次反馈样本包含：`interface_id`、`task_class`、`success`、可选 `first_token_ms`、`total_ms`、`cost`、`quality`（0–1）、`at`。

```text
observed_quality = quality ?? (success ? 1 : 0)
observed_latency_ms = total_ms ?? first_token_ms ?? model.latencyMs ?? 1500
observed_latency = latency_score(observed_latency_ms)
observed_cost = 1 / (1 + max(0, cost) / 0.05)
ema_new = round4(ema_old * (1 - alpha) + observed * alpha)
```

- 连续失败达到 `demote_after_consecutive_failures` 时，若该模型在任务类 `prefer` 中且不是最后一位，与后一位交换；然后连续失败数清零，并保持 `demoted=true` 直到一次成功。
- 成功会清零连续失败并清除 `demoted`。
- 反馈文件原子写入；配置仅在 `prefer` 实际变化时回写。`feedback.enabled=false` 不会阻止显式 CLI 调用，但审核 E2 会判 FAIL。

## 6. CLI 参考

| 命令 | 关键参数 | 输出 |
| --- | --- | --- |
| `init` | `--out`、`--force` | 写入示例配置 |
| `validate` | `--config`、`--json` | 模型/任务类数量、未知引用、额度行数 |
| `plan` | `--text` 或 `--text-file`、`--context`、`--subtask`、`--accept`、`--task-class`、`--task-type`、`--capabilities`、`--allowed`、`--feedback`、`--task-id`、`--json` | 主模型、备选、分数、上下文、渲染后的派单契约 |
| `feedback` | `--interface`、`--task-class`、`--success`/`--failure`、`--first-token-ms`、`--total-ms`、`--cost`、`--quality`、`--at`、`--json` | EMA、降权、prefer 变更 |
| `scaling` | `--current`、`--pass-rate`、`--fail-streak`、`--remaining-ratio`、`--wall-clock-gain`、`--json` | 建议动作与并发 |
| `ledger` | 无更新参数时展示；`--id` + `--label/--kind/--remaining/--initial/--expires/--note` 更新 | 各行比例、最短板 |
| `audit` | `--decisions`、`--feedback`、`--stats`、`--json` | A–E 结论、判定、逐项详情 |
| `arbitrate` | `--results`、`--allow-unverified`、`--tests-first`、`--json` | 选中结果、冲突、排名 |
| `demo` | 无 | 用示例配置跑一遍规划/扩缩/额度 |

退出码：成功 `0`；配置/参数/文件错误或无法规划 `2`；统一捕获后输出 `error: ...`。

## 7. 与插件的差异

- 本 CLI 不读取 DSH 的插件配置目录，路径完全由 `--config`/`--feedback` 决定。
- 模型清单不检查 `baseUrl`、`apiKeyRef`；可用性由 `enabled`/`available`/`health` 表示，真实调用与凭据由宿主负责。
- 不提供 HTTP 服务、不自动创建/停止子智能体、不调用模型，也不写 `decisions.jsonl`；决策日志由宿主或主智能体自行记录后交给 `audit`。
- 审核器缺少插件的原生路由、实时统计等数据时，会把对应项标为 `UNVERIFIABLE`，不会猜测。
