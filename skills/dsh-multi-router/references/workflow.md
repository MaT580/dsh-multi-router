# 跨平台工作流与宿主适配

## 1. 安装到不同平台

本目录遵循 Agent Skills 的通用布局：一个带 YAML frontmatter 的 `SKILL.md`，加上 `scripts/`、`references/`、`assets/`。安装时复制整个 `dsh-multi-router/` 目录（不要只复制 `SKILL.md`），并保证 `scripts/router.py` 与 `assets/`、`references/` 的相对位置不变。

常见位置（以平台当前文档为准；本仓库只在本地 Windows 环境实测了脚本，**没有在下列第三方平台逐一验证加载行为**）：

| 平台 | 常见 skills 目录 | 验证状态 |
| --- | --- | --- |
| DeepSeek Harness | `~/.dsh/skills/`、`<项目>/.dsh/skills/`、`~/.agents/skills/` | DSH 用户可参考；本 skill 的脚本已本地测试 |
| Codex | `~/.codex/skills/` | 常见位置，未在本仓库验证 |
| Claude Code | `~/.claude/skills/` | 常见位置，未在本仓库验证 |
| 其他支持 Agent Skills 的平台 | 按平台文档配置 | 未验证 |

OS 侧没有特殊依赖：

- 只使用跨平台 Python 标准库与 `pathlib`/JSON/UTF-8；当前在 Windows + Python 3.13.2 上实测，macOS/Linux 由仓库 CI 覆盖（推送后生效）。
- 需要 Python 3.9 或更高版本；没有第三方包，不需要 `pip install`。
- Windows 上可能用 `py -3` 或绝对路径调用 Python；macOS/Linux 通常用 `python3`。
- 文件读写统一 UTF-8，JSON 输出统一 UTF-8；脚本不会执行 shell 命令、不会写注册表、不会创建符号链接。
- 与 DSH 插件本身不同，这个技能目录不包含 Node 依赖，也不需要 DSH 运行时。

配置与反馈默认写到调用时的工作目录（`--out` 与 `feedback_file` 决定）；建议放在项目自己的配置目录，不要写进 skill 安装目录。DSH 运行中的会话不会热加载新安装的 skill；复制完成后请新开会话。其他平台同理，安装后重新加载或新开会话。

## 2. 与平台的模型选择能力对接

### 情况 A：平台支持为子智能体/子任务指定模型

1. 用 `router.py plan --json` 得到 `primary`。
2. 用 `plan.primary.model`（宿主实际模型标识）或 `plan.primary.id`（与宿主约定一致时）创建子智能体。
3. 把 `plan.fallback` 保存在主智能体上下文中，只在失败时按顺序换将。
4. 如果宿主有 allowlist，把允许的模型 id 传给 `plan --allowed`，并确保 `primary` 与 `fallback` 都在允许列表内。

示例（伪代码，具体工具名以宿主文档为准）：

```text
plan = run("python router.py plan --json ...")
spawn_subagent(model=map_to_host(plan.primary.model), prompt=plan.dispatch.rendered)
on failure: try fallback[i] sequentially
```

不要猜测宿主不存在的工具或参数。若宿主只允许"默认模型"而没有按子任务选模型的能力，见情况 B。

### 情况 B：平台不支持按子智能体选模型

仍可使用本技能做：

- 任务拆分与依赖排序；
- 上下文预算裁剪；
- 派单/回执契约与证据验收；
- 额度账与扩缩建议（只是建议，不实际扩缩）；
- 审核。

但不要声称某个子任务"由 `plan.primary` 执行"。应如实说明：模型选择不可用，规划仅作参考。可以在主智能体自己的模型上执行，并按同一套验收标准收证据。

### 情况 C：DSH 已安装 dsh-multi-router 插件

插件会通过 `agent/pre-step`、`agent/request` 自动完成路由与子智能体任务类派单，并按原生 `subagent`/Team 的边界运作。此时：

- 不需要让主智能体重复调用本技能的 `plan` 去二次派单。
- 可以用本技能做离线预演、额度记录与审核；审核时把插件生成的 `decisions.jsonl`、`feedback.json` 交给 `audit`。
- 插件的任务类默认 `short/reasoning/frontend/retrieval`，与本技能一致；模型 id 不同，使用前把两边配置对齐。

## 3. 主智能体的标准操作顺序

1. **分类**：调用 `plan`，读取 `task_class`；如需强制任务类，用 `--task-class`（必须是已配置类）。
2. **检查候选**：读取 `scores`，确认 `primary` 在宿主允许列表内；如不在，重新以 `--allowed` 规划。
3. **裁剪上下文**：使用 `plan.context.summary`；`truncated=true` 时在派单里注明已截断。
4. **派单**：只把 `dispatch.rendered` 与必要文件路径交给子智能体，不把主会话全部历史转给它。
5. **等待回执**：子智能体必须返回结论、证据、置信度、token 用量、遗留问题与 `status`。
6. **验收**：主智能体运行测试/检查证据；有多个候选时用 `arbitrate`。自述通过不构成通过。
7. **反馈**：按结果调用 `feedback`（成功/失败、耗时、成本、可选质量）。
8. **扩缩**：`scaling` 只给建议；实际创建/停止子智能体由宿主原生工具决定。
9. **审核**：把决策日志、反馈、额度账交给 `audit`，按 A–E 处理打回项。

## 4. 派单契约模板

默认模板（可在 `orchestrator.dispatch_template` 中覆盖）：

```text
task_id: {{task_id}}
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
deliverable_format: 结论 + 证据 + 置信度（按回执模板）
```

填写要求：

- `assigned_model`：只能写 `primary.model` 或与宿主约定一致的 id；禁止写"由模型自行决定"。
- `fallback_chain`：来自 `plan.fallback`，子智能体不可自行改派；失败时回报 `failed`，由主智能体换将。
- `objective`：短目标，不要复述整份任务。
- `context_summary`：来自规划器的裁剪结果；截断时保留 `truncated` 标记。
- `acceptance_criteria`：可测试、可复现的验收条件；至少包含证据形式（测试、命令、文件、引用）。

## 5. 子智能体回执模板

```text
task_id: {{task_id}}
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
error_kind: null
```

审计要点：

- `model_used` 必须与派单的 `assigned_model` 一致；不一致时主智能体应记为路由违约并拒绝该回执。
- `status=failed` 时必须给 `error_kind`，不要伪造 `done`。
- `evidence` 每条都应可复现，例如测试命令与结果、文件路径与行号、引用来源；"我认为正确"不是证据。
- `truncated=true` 时主智能体应评估是否重新拆分任务，而不是直接接受。

## 6. 失败与重试策略

| 失败类型 | 主智能体动作 | 上限 |
| --- | --- | --- |
| 超时 / 504 | 同一接口先做一次流式宽超时重试（reasoning 至少 120 秒首包超时）；仍失败则换 `fallback` 下一个 | 同接口 1 次，换将按 fallback 数量 |
| 429 / 限流 | 退避（默认 2 秒）后同接口重试一次；仍失败则换下一个 | 同接口 1 次退避 |
| 流中断 / 连接重置 | 同接口重连一次；仍失败则换下一个 | 1 次重连 |
| 其他错误 | 直接换下一个；没有备选就报告失败 | 不重试 |

- 子智能体**不得**自行换模型；换将只由主智能体执行。
- 不无限重试；每一组失败的总尝试数受任务配置与宿主策略约束。
- 换将后若新模型仍失败，继续按 `fallback` 顺序；全部失败则失败，不越出策略链。
- 记录失败日志时尽量写入 `kind: "fallback"`、`failureCode`、`reason`、`sessionId/turn/step`，审核项 C1/C2/C4 才能核对。

## 7. 上下文预算

- 预算键：`orchestrator.context_budget.max_subtask_input_tokens`，默认 6000。
- 估算：1 字符 ≈ 1 token（保守）；`plan.context` 返回 `estimated_tokens`、`budget_tokens`、`truncated` 与 `summary`。
- 超预算时保留开头 + `…[已截断摘要]…` + 结尾；不保证语义完整，因此派单中应提示子智能体：需要被截断部分时先回报，不要猜测。
- 子智能体回执的 `truncated=true` 表示它自己又做过裁剪；主智能体应据此决定是否重拆。

## 8. 证据验收与仲裁

`arbitrate` 的输入示例：

```json
[
  {
    "interface_id": "deep-reasoner",
    "self_claimed_pass": true,
    "tests": { "passed": 0, "failed": 0 },
    "evidence": []
  },
  {
    "interface_id": "balanced-pro",
    "tests": { "passed": 12, "failed": 0 },
    "evidence": [{ "verified": true, "note": "npm test 输出" }]
  }
]
```

规则：

- 只有 `tests` 可验证或 `evidence[].verified === true` 的结果才参与选择；
- 默认 `evidence_first=true`：verified 证据数优先，其次测试失败数、通过数；
- `self_claimed_pass` 完全忽略；若自述通过与证据冲突，写入 `conflicts`；
- 默认要求证据（`require_evidence=true`）；没有证据时返回 `selected=null`，表示"未验收"；
- `--allow-unverified` 仅在明确需要保留第一个候选时使用，此时理由中仍会写明"无证据，未验收"。

## 9. 可审计的决策日志字段

如果希望 `audit` 能核对更多项目，主智能体或宿主应记录以下字段（JSONL，每行一个对象）：

| 字段 | 说明 |
| --- | --- |
| `kind` | `route` / `fallback` |
| `cascade` | `orchestrator` / `score` / `override` / `rule` / `force` 等 |
| `modelId` | 实际使用的模型 id |
| `taskClass` / `taskType` | 用于核对是否落在任务类 prefer 链 |
| `candidateSource` | `prefer` 或 `manifest` |
| `reason` | 选择理由；覆盖类路由必须非空 |
| `context_tokens` | 实际上下文 token；缺失则 B1 不可核对 |
| `failureCode` | 失败码；用于 C1/C2 |
| `sessionId` / `turn` / `step` | 用于 C4 重试分组 |

日志缺失的字段不会被猜成 PASS。B2（并发上限）、B3（验收前不扩）、B4（不为清额度降验收）、D1–D4（验收证据）通常需要人工补充材料。

## 10. 常见问题

**问：为什么 `plan` 选了一个不是 prefer 第一位的模型？**
答：`prefer` 是候选池，最终按权重评分；同一个池里质量更高但更慢的模型可能胜出。若希望固定顺序，把 `weights` 设为对顺序无影响的值，或把其他模型移出 `prefer`。

**问：为什么 `catalogOnly` 模型没有被自动选中？**
答：这是有意设计。自动发现/目录模型只用于显式选择；把它写进某任务类的 `prefer` 才会参与该任务类，且不会进入自动回退。

**问：反馈后为什么没有降权？**
答：需要连续失败达到 `demote_after_consecutive_failures`（默认 2），且该模型在任务类 `prefer` 中、不是最后一位；失败时若模型不在 `prefer` 中，只会记录失败数，不会移动顺序。

**问：额度账为什么不是真实余额？**
答：宿主不提供统一的余额/到期日接口，`ledger` 是人工记录，用来做提醒与扩缩建议；它不代表账户真实余额。

**问：审核为什么总是"待人工复核"？**
答：日志没有记录 `context_tokens`、并发水位、验收证据、置信等级等字段时会标为 `UNVERIFIABLE`。补齐日志或提供人工材料后才能得到"通过"。
