# dsh-multi-router

**DeepSeek Harness 的多模型路由、子智能体编排与容错插件。**

按任务类型、权重评分、路由规则和 Agent 覆盖动态选择模型；支持子智能体调用策略库、子智能体多模型编排（任务类派单、额度账、能力矩阵、扩缩建议、派单/回执模板与审核）、API 可调用模型探测与多接口去重标注、停滞协同换将、故障转移、用量成本统计，并提供桌面端 9 页签设置面板。

> 版本：`0.5.0` · 运行环境：DeepSeek Harness `0.2.0-rc.2`（Node.js ≥ 22.19）· 许可证：MIT
>
> 本项目不修改 DSH 核心代码，只使用其公开扩展点；仓库同时提供可脱离 DSH 运行的标准 Agent Skills 包（`skills/dsh-multi-router/`）。

## 目录

- [1. 功能特性](#1-功能特性)
- [2. 架构总览](#2-架构总览)
- [3. 项目逻辑](#3-项目逻辑)
- [4. 运行逻辑](#4-运行逻辑)
- [5. 安装](#5-安装)
- [6. 配置](#6-配置)
- [7. 控制面板](#7-控制面板)
- [8. HTTP API 与 CLI](#8-http-api-与-cli)
- [9. 跨平台 Skill 包](#9-跨平台-skill-包)
- [10. 测试与验证](#10-测试与验证)
- [11. 安全与隐私](#11-安全与隐私)
- [12. 已知限制](#12-已知限制)
- [13. 许可证](#13-许可证)

## 1. 功能特性

| 能力 | 说明 |
| --- | --- |
| 顶层 Agent 动态路由 | `RouterEngine` 按 `coding / ppt / data / summary / writing / reasoning / multimodal / simple / default` 分类，综合质量、速度、成本、上下文、专项五维评分，支持任务链顺位加分、规则与 Agent 覆盖 |
| 两个 Agent 绑定不同模型 | `agentOverrides` 按真实 `agentId`、`preset` 或标题包含匹配；`primary: "__passthrough__"` 表示完全沿用 DSH 当前模型 |
| 子智能体调用策略库 | `subagentPolicies` 保存多个命名策略，每个策略是一个**完整且严格**的接口优先顺序；Agent 覆盖通过 `policyId` 引用，策略外模型不会被调用 |
| 子智能体多模型编排 | 未绑定覆盖的子智能体按任务类（`short / reasoning / frontend / retrieval` 或自定义类）在 `prefer` 链内评分派单；内置 A–E 审核、手动额度账、能力矩阵、扩缩建议与派单/回执模板 |
| API 可调用模型探测 | 先读取每个已配置 API 的模型列表，再逐个发最小 Chat 请求验证可调用性；同一模型可由多个 API 调用时显示为 `模型名（API）`，自动发现模型只用于显式选择 |
| 停滞检测与换将 | 连续工具错误、长时间无进展、步数过多或单回合 token 超限时触发；调用辅助模型给出建议，把交接摘要注入上下文，必要时切换更强模型继续同一任务 |
| 故障转移 | 监听请求失败，命中 `RATE_LIMIT / TIMEOUT / TRANSPORT / SERVER / EMPTY_RESPONSE / QUOTA` 时按任务链换将重试当前 step，原消息历史保留 |
| 成本与预算 | 按模型单价估算成本；会话/回合 token 预算支持 `warn` 提醒或 `downgrade` 降级到便宜模型 |
| 单 Agent 内多模型协同 | 串行接力（规划 → 执行 → 评审）、并行 best-of-n 草稿加裁判挑选（默认关闭）、停滞咨询 |
| 9 页签桌面面板 | 模型管理、权重评分、任务链排序、子智能体策略、Agent 覆盖、路由规则、协同容错、监控日志、子智能体编排；修改写入配置并立即生效 |
| 跨平台 Skill 包 | 同一套编排规则的可移植实现，Python 标准库、零网络依赖，可在其他支持 Agent Skills 的平台上离线规划与审核 |

## 2. 架构总览

```mermaid
flowchart TD
    U[用户请求 / 子智能体请求] --> H[DSH Agent Loop]
    H --> P[agent/pre-step 钩子]
    P --> C{请求类型}
    C -->|顶层 Agent| R[RouterEngine 路由]
    C -->|未绑定覆盖的子智能体| O[Orchestrator 任务类派单]
    C -->|显式原生选模 / fork / 已绑定覆盖| N[原生或覆盖路由]
    R --> A[agent/request]
    O --> A
    N --> A
    A --> L[DSH 模型或插件自带适配器]
    L -->|成功| S[session/event 统计]
    L -->|失败| E[agent/request-error 换将/重试]
    E --> A
    S --> D[decisions.jsonl / stats.json]
    P --> D
    D --> G[监控页与 A–E 审核]
    O --> F[feedback.json / 额度账 / 能力矩阵]
```

### 模块

| 文件 | 职责 |
| --- | --- |
| `index.js` | 宿主入口：导出 `name`、`inject`、`apply`，创建并安装 runtime |
| `client.js` | 浏览器半身：注册设置页与插件页配置页，实现 9 页签面板 |
| `lib/constants.js` | 任务类型、权重、默认模型/规则、编排器默认值、模板 |
| `lib/config.js` | 配置归一化、局部 patch 深合并、热加载、损坏保护 |
| `lib/classify.js` | 顶层任务分类（关键词 + 工具活动证据） |
| `lib/router.js` | 五维评分、规则/覆盖/强制路由、降级链 |
| `lib/openai-adapter.js` | 自建 OpenAI 兼容 `LlmAdapter`（SSE、工具调用、usage、abort） |
| `lib/api-catalog.js` | API 模型枚举、最小请求验证、目录合并、多 API 标签 |
| `lib/messages.js` | DSH 消息投影为 OpenAI Chat Completions（图片、tool call、reasoning） |
| `lib/handoff.js` | 会话折叠、交接摘要、切换通知、V4 消息 source |
| `lib/stall.js` | 停滞检测（时间、步数、错误、token） |
| `lib/stats.js` | 用量、成本、`stats.json`、`decisions.jsonl` |
| `lib/orchestrator.js` | 编排纯函数：分类、清单、评分、规划、故障决策、EMA、仲裁、扩缩、额度、审核 |
| `lib/runtime.js` | 扩展点接线、请求路由、协同流程、HTTP API、审计/扩缩端点 |
| `lib/cli.js` / `cli.js` | 命令行工具 |
| `skills/dsh-multi-router/` | 跨平台 Agent Skill 包（Python 标准库实现） |
| `test/` | 104 项 `node:test` 单元与集成测试 |

### 仓库结构

```text
dsh-multi-router/
├── index.js                 # 宿主入口
├── client.js                # 9 页签浏览器面板
├── cli.js / lib/cli.js      # 命令行
├── cordis.patch.yml         # bundle 挂载声明
├── locale/                  # 插件列表展示元数据
├── lib/                     # 路由、适配器、编排、配置、统计
├── test/                    # 104 项 Node 测试
├── skills/dsh-multi-router/ # 可脱离 DSH 的 Agent Skill（Python 标准库）
├── dist/                    # 由 build-skill-package.py 生成的 skill 压缩包
├── scripts/                 # 维护脚本（生成 skill 包）
├── .github/workflows/ci.yml # 三平台测试矩阵
├── README.md
├── LICENSE
└── package.json
```

## 3. 项目逻辑

### 3.1 两种路由层

项目有两套互补的路由逻辑：

1. **`RouterEngine`**：顶层 Agent 的主路由。按任务类型分类，在任务链内按五维权重评分，规则与 Agent 覆盖优先于评分。
2. **`Orchestrator`**：子智能体编排层。只负责**未绑定覆盖、且原生基线路由为权重评分**的子智能体；按任务类在 `prefer` 链内用质量/延迟/成本三维评分派单。

两者都不接管 DSH 原生显式选模，也不创建或停止子智能体。

### 3.2 顶层路由优先级

```text
临时 CLI 覆盖 / 重试换将
  > 停滞升级
  > 预算降级
  > 串行接力阶段
  > Agent 覆盖（primary 可为 __passthrough__）
  > 规则（按顺序取第一条命中的）
  > 权重评分（任务链内模型 + 顺位加分：首位 +0.12，依次递减至 0）
```

- **任务类型**：`coding / ppt / data / summary / writing / reasoning / multimodal / simple / default`，由本地关键词与工具活动证据分类，不调用外部模型。
- **权重维度**：`quality / speed / cost / context / specialty`，保存时归一化到合计 1。
- **规则语义**：`when.taskTypes` 与 `when.keywords/regex` 同时填写时为 AND；只填一组则只看该组。
- **降级链**：任务链顺序即故障转移顺序，停用的模型自动跳过。
- **Agent 覆盖**：可按 `agentId`（支持 `*` 通配）、`preset`、标题包含匹配；`primary: "__passthrough__"` 表示不接管。

### 3.3 子智能体策略库

```json
{
  "subagentPolicies": [
    {
      "id": "policy-fast-first",
      "name": "快速优先",
      "enabled": true,
      "order": ["fast-model", "balanced-model", "strong-model"]
    }
  ],
  "agentOverrides": [
    {
      "id": "override-child-1",
      "match": { "agentId": "真实子智能体 UUID" },
      "policyId": "policy-fast-first"
    }
  ]
}
```

- `order` 是严格顺序：第一项为主接口，失败按顺序降级，**未列入的接口不会被该策略调用**。
- 策略停用、为空或不存在时，覆盖回退到自身 `primary + chain`。
- 续步绑定应使用 `agentId` 精确匹配；标题匹配适合首步。
- 临时 CLI 覆盖、重试换将、停滞升级、预算降级、串行接力仍按原有优先级生效。

### 3.4 子智能体多模型编排

#### 任务类

内置 `short / reasoning / frontend / retrieval`，支持自定义类名（`^[a-z][a-z0-9_-]{0,31}$`）。每个类包含：

- `weights`：`quality / latency / cost` 三项非负权重，归一化到合计 1；
- `prefer`：接口 id 偏好顺序；
- `force_stream`：是否强制流式。

自动分类基于中英文关键词；无命中时 `<=160` 字符为 `short`，更长为 `reasoning`。显式 `task_class` 必须存在于当前配置中。

#### 评分

```text
quality      = clamp(capability.quality ?? model.quality / 100, 0, 1)
latency      = clamp(1 - max(0, latency_ms - 500) / 14500, 0.05, 1)
cost         = capability.cost !== undefined
                 ? clamp(1 - capability.cost, 0, 1)
                 : 1 / (1 + (costIn * 0.3 + costOut * 0.7) / 4)
score        = wq * quality + wl * latency + wc * cost
```

- 若反馈中已有该接口的 `ema`，三项有效分直接使用 EMA；
- 若 `demoted` 为真，再扣 `demote_penalty`（默认 `0.15`）；
- 排序：得分降序 → `prefer` 顺序 → 清单顺序；
- 候选只从 `prefer ∩ 可用清单` 中取；`strict_policy=false` 且无候选时，才回退到非 `catalogOnly` 的自动可用模型；
- `catalogOnly`（API 目录自动发现）模型只有显式写入 `prefer` 才会被该任务类选中，自动回退永不选它。

#### 与 DSH 原生的边界

- **原生显式选模优先**：子请求的 provider/model 与父 Agent 当前路由不同、且没有匹配到覆盖/策略时，视为父级通过原生 `subagent` 显式指派，插件不覆盖，决策日志记 `cascade: "native"`。
- **尊重原生 `allowedModels`**：从 `subagentModelSelection` 服务读取允许名单；服务不存在或未启用时跳过检查。顶层 Agent 不受子智能体名单约束。
- **fork 沿用继承**：`header.isSeeded === true` 的 fork 子智能体跳过自动派单；绑定覆盖的 fork 仍按覆盖执行。
- **只编排未绑定子智能体**：自动任务类派单只作用于没有 Agent 覆盖、且原生基线为 `score` 的子智能体；顶层 Agent 仍走 `RouterEngine`。
- **不创建/停止子智能体**：扩缩仅是建议；roster、消息和共享任务板继续使用 DSH 原生 Agent Teams。

#### 反馈、降权与恢复

- `feedback.json` 记录每个接口的 `samples / successes / failures / consecutive_failures / demoted / ema`。
- 默认 `alpha=0.3`。质量、延迟、成本三项做 EMA。
- 连续失败达到 `demote_after_consecutive_failures`（默认 2）时，在对应任务类 `prefer` 中与后一位交换一次，并保持 `demoted=true`；成功一次清除标记并清零连续失败。
- 损坏的反馈文件不会被覆盖，会生成 `.broken-*` 备份后回退到空状态。

#### 扩缩与额度

- 判定顺序：额度不足 → 缩容；失败率过高或连续失败 ≥2 → 缩容；达到 `max_cap` → 保持；通过率达标且并行墙钟收益超过阈值 → 扩容（不超过 `max_cap`）；其余保持。
- 额度账为手动维护，`remaining/initial` 的最短板参与建议；它**不代表真实账户余额**。
- 扩缩接口只返回建议，实际并发由主智能体通过 DSH 原生工具执行。

#### A–E 审核

| 组 | 内容 |
| --- | --- |
| A | 路由：A1 清单内、A2 策略链内、A3 多模型分流、A4 覆盖带理由 |
| B | 预算：B1 上下文不超预算、B2 并发不超额度、B3 验收前不扩、B4 不降验收标准 |
| C | 容错：C1 超时不原地重派、C2 429 退避/换接口、C3 连续失败降权、C4 无无限重试 |
| D | 验收：D1 可验证证据、D2 证据仲裁、D3 置信等级、D4 验收不下放 |
| E | 记录：E1 时延/成功率/成本、E2 EMA 回写、E3 额度账 |

- 判定：A–D 任一 `FAIL` → **打回**；仅 E 类 `FAIL` → **有条件通过**；存在 `UNVERIFIABLE` → **待人工复核**；全部 `PASS` → **通过**。
- 日志没有的字段（例如 `context_tokens`、验收证据）显示"不可核对"，不会伪造成 `PASS`。

### 3.5 API 模型探测与多 API 标注

1. 只探测当前模型注册表实际引用到的接口：内置 DSH provider 走 `ctx.llm.listModels(provider)`；OpenAI 兼容端点走 `GET {baseUrl}/models`。
2. 对候选聊天模型发最小请求（`ping`、`max_tokens=8`、非流式）验证可调用性；超时/429/5xx 不判死，400/401/403/404 等确定性失败才标不可用；TTS/ASR/embedding/rerank/image/video/realtime 等非聊天模型先被过滤。
3. 结果落盘 `api-catalog.json`，并把可调用路由同步到 `config.models`，标记 `catalogOnly: true`。
4. 显示名按"规范化模型名 + upstream id"归并：同一模型被多个 API 提供时显示为 `模型名（API）`，唯一模型保持原名。手工注册的 id 不变。
5. 自动发现模型只用于显式选择（子智能体策略、Agent 覆盖、规则、任务链），不进入自动评分，也不会自动加入默认任务链。

### 3.6 协同、容错与预算

- **停滞检测**：按时间窗口、无进展步数、工具错误数、单回合 token 触发；动作可为 `consult`、`escalate`、`both`。
- **换将**：先调用辅助模型生成交接摘要与建议，追加到上下文；需要时切换强模型继续同一任务，完整历史不裁剪。
- **故障转移**：顶层 `fallback` 配置失败码、最大尝试次数、退避；命中后换将重试当前 step。
- **预算**：`perSessionTokens / perTurnTokens` 支持 `warn` 或 `downgrade`；降级模型由 `cheapModelId` 指定。
- **并行/接力**：串行接力按阶段选择模型；并行 best-of-n 生成多份草稿，由裁判模型挑选后注入。两者都会产生额外 token 费用。

## 4. 运行逻辑

### 4.1 一次请求的生命周期

1. **`agent/pre-step`**（prepend 最外层）
   - 读取配置与当前 Agent/会话状态；
   - 做停滞检测、协同注入、预算检查；
   - 分类任务，按优先级计算路由决策；
   - 子智能体场景：若未绑定覆盖且基线是 `score`，调用 `orchestrator` 生成任务类派单；
   - 追加必要的 user 消息（如切换通知、辅助建议），原始历史永不删除。
2. **`agent/request`**
   - 返回选定的 `{ provider, model, ... }`；
   - 钩子以 `prepend` 方式注册，使插件返回的路由结果在 DSH 自带监听器之后参与；该行为已在 DSH `0.2.0-rc.2` 上验证，升级 DSH 后需要回归测试。
3. **模型调用**
   - 内置模型由 DSH 路由；不在 DSH 内置目录中的模型由插件自建的 OpenAI 兼容适配器提供 `dsh-multi-router/<model>` 路由。
   - 适配器支持流式文本、`reasoning_content`、工具调用增量、usage、`stream_options` 回退、SSE 内嵌错误识别、abort 收尾。
4. **`agent/request-error`**（prepend）
   - 对可重试失败码设置下一次路由并返回 `{ kind: 'retry' }`；
   - 重试在同一 step 内完成，消息历史不变。
5. **`session/event`**
   - 监听 `assistant/message`，记录成功、token、延迟与成本；
   - 写入 `stats.json`，并在路由/覆盖/换将时写 `decisions.jsonl`。
6. **界面与 API**
   - `webServer` 挂载 `/dsh-multi-router/api`，面板通过 HTTP API 读写配置、状态与日志。

### 4.2 路由与失败时序

```text
pre-step
  -> stall? consult/escalate -> budget? warn/downgrade
  -> agentOverride? -> rule? -> score
  -> provider/model 选定
request
  -> 流式/非流式调用
  -> 成功: session/event 记账
  -> 失败: request-error 判断是否 retry/switch
       -> 同 step 重试（新 provider/model）
       -> 达上限: 交给 DSH 失败处理
```

### 4.3 数据与持久化

数据目录默认 `~/.dsh/multi-router/`（可通过 `DSH_HOME` 或插件配置的 `dataDir` 重定向）：

| 文件 | 内容 |
| --- | --- |
| `config.json` | 主配置：模型、权重、任务链、规则、覆盖、策略、编排器、模板 |
| `override.json` | CLI 临时强制覆盖（带过期时间） |
| `stats.json` | 用量、成本、按模型/Agent/任务统计 |
| `decisions.jsonl` | 路由/覆盖/换将决策日志（逐行 JSON） |
| `feedback.json` | 编排器 EMA 反馈与降权状态 |
| `api-catalog.json` | API 可用模型探测结果 |
| `health.json` | 模型健康测试结果 |
| `*.bak-*` / `*.broken-*` | 配置/反馈损坏或更新时的备份 |

配置与反馈均采用原子写（临时文件 + rename）。损坏的 JSON 不会被直接覆盖：内存回退默认值，并为原文件保留备份。

## 5. 安装

### 5.1 前提

- 已安装并能运行 DeepSeek Harness（验证版本：`0.2.0-rc.2`）；
- Node.js `>=22.19.0`；
- 一个可写的 DSH profile（下文以 `desktop` 为例）。

### 5.2 作为本地 bundle 安装

本仓库**未发布到 npm**，当前只能以本地 `link:` 包的方式安装。`<DSH_HOME>` 默认是 `~/.dsh`，`<PROFILE_DIR>` 通常是 `<DSH_HOME>/profiles/desktop`。

> 安装后插件默认启用：总开关 `enabled=true`、子智能体自动编排 `apply_to_subagents=true`。如果不希望未绑定覆盖的子智能体按任务类自动派单，安装后先在「子智能体编排 → 派单与验收边界」取消「启用编排器」或「自动编排子智能体」并保存。API 模型探测会同步 `catalogOnly` 模型到 `config.models`，但不会把它们加入自动评分或默认任务链。

1. 克隆仓库到任意目录，得到 `<PLUGIN_DIR>`（本仓库根目录）。
2. 备份 `<PROFILE_DIR>/package.json`。
3. 在 `<PROFILE_DIR>/package.json` 中**追加**依赖与 bundle（保留已有的其他项）：

```json
{
  "dependencies": {
    "dsh-multi-router": "link:<PLUGIN_DIR 的绝对路径，使用正斜杠>"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-multi-router"]
    }
  }
}
```

4. 在 `<PROFILE_DIR>/node_modules/` 下创建指向 `<PLUGIN_DIR>` 的目录链接：
   - Windows：`mklink /J "<PROFILE_DIR>\node_modules\dsh-multi-router" "<PLUGIN_DIR>"`（普通目录联接通常无需管理员权限）；
   - macOS / Linux：`ln -s "<PLUGIN_DIR>" "<PROFILE_DIR>/node_modules/dsh-multi-router"`。
5. 重启 DeepSeek Harness Desktop。
6. 打开 **侧栏「插件」→「已安装」**，找到 **多模型路由与协同**；或打开 **设置 → 多模型路由**。

> 不要同时保留多个同名/别名版本的插件，DSH 会同时加载并产生重复钩子。升级时只需更新链接并重启；若要热替换正在运行的模块，需要换一个新的包别名（DSH 按模块 URL 缓存 ESM）。

### 5.3 验证安装

- 界面：能看到 9 个页签，第一页「模型管理」列出已注册模型。
- API：`GET http://127.0.0.1:<DSH_PORT>/dsh-multi-router/api/state`，返回中 `version` 应为 `0.5.0`。`<DSH_PORT>` 以 DSH Desktop 的设置/日志中显示的端口为准，不要假定固定端口。
- 插件页：卡片标题为「多模型路由与协同」，带图标与描述。

### 5.4 卸载与回滚

1. 在 `<PROFILE_DIR>/package.json` 中移除 `dsh-multi-router` 依赖与 bundles 项（保留其他插件）。
2. 删除 `<PROFILE_DIR>/node_modules/dsh-multi-router` 目录链接（只删链接，不要删源码目录）。
3. 如需回滚配置文件，用安装前的 `package.json` 备份覆盖。
4. 重启 DSH Desktop。数据目录 `~/.dsh/multi-router/` 不会被自动删除；确认不再需要后再手动备份/清理。

### 5.5 常见安装问题

| 现象 | 排查 |
| --- | --- |
| 插件页找不到「多模型路由与协同」 | 检查 `package.json` 的 `dependencies`、`dsh.profile.bundles` 与 `node_modules` 链接；查看 DSH 日志中的加载错误 |
| 设置里没有「多模型路由」 | 浏览器刷新一次以加载客户端模块；确认只安装了一个版本 |
| 链接创建失败 | Windows 可用 `cmd /c mklink /J ...` 重试；无权限时改在具备权限的终端执行，或改用复制目录到 `node_modules`（但升级需手动覆盖） |
| API 请求失败 | 确认 DSH 端口与 `/dsh-multi-router/api` 前缀；确认插件已加载并处于运行状态 |
| 更新代码后界面没变 | DSH 按模块 URL 缓存 ESM；重启或换新别名部署 |

## 6. 配置

默认配置文件为 `<数据目录>/config.json`，缺失字段由 `normalizeConfig` 自动补默认值。可通过 `POST /dsh-multi-router/api/config` 或面板修改。

### 6.1 核心字段

| 字段 | 说明 |
| --- | --- |
| `enabled` | 总开关；`false` 时完全不接管 |
| `weights` | `quality / speed / cost / context / specialty`，可为 0–1 小数或 0–100 百分制（整份检测量纲） |
| `models` | 模型注册表，见下节 |
| `taskChains` | 9 种任务类型各自的有序模型 id 链 |
| `rules` | `{ id, name, enabled, when: { taskTypes, keywords, regex }, targetModelId }` |
| `agentOverrides` | `{ id, name, enabled, match: { agentId, preset, titleIncludes }, primary, chain, policyId }` |
| `subagentPolicies` | `{ id, name, enabled, order[] }` |
| `collaboration` | `relay`、`parallel`、`consult`、`handoff` 配置 |
| `stall` | 停滞检测阈值、动作、强模型与辅助模型 |
| `fallback` | 失败码集合、最大尝试次数、基础/最大退避 |
| `budget` | 会话/回合 token 预算与警告/降级动作 |
| `stats` | 是否启用统计 |
| `orchestrator` | 编排器配置，见 6.3 |

### 6.2 模型字段

```json
{
  "id": "qwen-4.0-max",
  "name": "Qwen 4.0 Max",
  "kind": "openai",
  "provider": "dsh-multi-router",
  "model": "qwen-4.0-max",
  "upstreamModel": "qwen4-max",
  "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "apiKeyRef": "DASHSCOPE_API_KEY",
  "enabled": true,
  "quality": 92,
  "latencyMs": 2200,
  "contextWindow": 262144,
  "maxOutput": 32768,
  "costIn": 1.6,
  "costOut": 6.4,
  "capabilities": ["ppt", "writing", "doc", "reasoning", "long-context", "vision", "data", "summary"],
  "stream": true,
  "timeoutMs": 60000,
  "firstTokenTimeoutMs": 30000
}
```

- `kind: "builtin"`：用 `provider` / `model` 指向 DSH 已有模型。
- `kind: "openai"`：用 `upstreamModel` / `baseUrl` / `apiKeyRef` 调用 OpenAI Chat Completions 兼容端点。
- `apiKeyValue`：仅在写入时使用，写入 DSH credentials 后不回显；**不要把真实密钥写入仓库或配置示例**。
- 自动发现条目额外带 `catalogOnly: true`、`catalogCallable`、`apiId`、`apiLabel`；只用于显式选择。
- `capabilities` 参与子任务能力过滤；`quality/latencyMs/costIn/costOut` 参与评分与成本估算。

#### 默认模型

| id | 类型 | 实际路由 | 说明 |
| --- | --- | --- | --- |
| `deepseek-v4.1-flash-1214` | builtin | `deepseek-official/deepseek-flash` | 编程/调工具主力，速度优先 |
| `deepseek-v4-pro` | builtin | `deepseek-official/deepseek-v4-pro` | 重度推理 / 长文 / 卡壳换将首选 |
| `qwen-4.0-max` | openai | `dsh-multi-router/qwen-4.0-max` → `qwen4-max` @ DashScope | PPT/文档/写作主力；密钥引用 `DASHSCOPE_API_KEY` |

默认值只是起点：模型标识、端点、质量/延迟/单价都是编写时的示例估算，可能随厂商调整而过时。首次使用应在「模型管理」中确认端点、模型名与密钥引用可用，并按实际账单核对单价；也可以删除或添加任意 OpenAI 兼容模型。

### 6.3 `orchestrator` 字段

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 编排器开关；关闭后 `plan`/`feedback` 拒绝执行 |
| `strict_policy` | `false` | `true` 时 `prefer` 无可用接口返回 `no_allowed_interface` |
| `native_selection_priority` | `true` | 原生显式选模优先 |
| `respect_native_allowlist` | `true` | 尊重 DSH 原生允许名单 |
| `apply_to_subagents` | `true` | 对未绑定覆盖的子智能体自动编排 |
| `respect_fork_inheritance` | `true` | fork 子智能体沿用继承路由 |
| `demote_penalty` | `0.15` | 连续失败后的评分扣减 |
| `task_classes` | 4 个内置类 | 每类 `weights / prefer / force_stream`；可增自定义类 |
| `manifest_order` | `[]` | 接口清单顺序 |
| `fallback` | 见下 | 超时、退避、重连与降权阈值 |
| `feedback` | `{ enabled: true, ema_alpha: 0.3 }` | EMA 反馈 |
| `context_budget` | `{ max_subtask_input_tokens: 6000 }` | 子任务上下文预算 |
| `scaling` | 见下 | 扩缩建议参数 |
| `ledger` | `[]` | 手动额度账 |
| `capability_matrix` | `{}` | 按模型 id 覆盖质量/延迟/成本基线 |
| `arbitration` | `{ require_evidence: true, evidence_first: true }` | 证据仲裁 |
| `dispatch_template` / `receipt_template` | 内置模板 | 派单/回执契约，最多 8000 字符；支持 `{{占位符}}` |
| `cost_guard` | `true` | 规划约束透传 |

`fallback` 默认值：

```json
{
  "enabled": true,
  "reasoning_stream": true,
  "reasoning_first_token_timeout_ms": 120000,
  "default_first_token_timeout_ms": 30000,
  "timeout_ms": 60000,
  "backoff_429_ms": 2000,
  "stream_reconnect_attempts": 1,
  "demote_after_consecutive_failures": 2
}
```

`scaling` 默认值：

```json
{
  "start": 2,
  "growth": 2,
  "max_cap": 16,
  "hard_cap_ratio": 0.3,
  "pass_rate": 0.8,
  "fail_rate": 0.3,
  "low_quota_ratio": 0.2,
  "wall_clock_gain_threshold": 1.0
}
```

`ledger[]` 行：

```json
{
  "id": "dashscope-credit",
  "label": "DashScope 额度",
  "apiLabel": "aliyun",
  "kind": "cny",
  "remaining": 42,
  "initial": 100,
  "expires": "2027-01-31",
  "note": "手动维护，不是真实余额"
}
```

`capability_matrix` 示例：

```json
{
  "deepseek-v4-pro": {
    "quality": 0.96,
    "latency_ms": 2600,
    "cost": 0.4,
    "success_rate": 0.98,
    "samples": 12,
    "note": "同题实测"
  }
}
```

### 6.4 密钥与凭据

- 模型只保存 `apiKeyRef`（凭据引用名），不保存明文值在 `config.json`。
- 密钥通过 DSH credentials 或环境变量提供；面板「模型管理」写入的密钥值不回显。
- 凭据严格按 `apiKeyRef` 解析：不会从一个引用名自动回退到另一个引用名，也不会读取数据目录旁的明文密钥文件。
- 本仓库不包含任何真实密钥；`.env`、`tools/`、本地配置与日志均被忽略。

## 7. 控制面板

三个入口共用同一面板：**侧栏「插件」→「已安装」→「多模型路由与协同」包页面**、该行的「配置」页、**设置 → 多模型路由**。共 9 个页签：

1. **模型管理**：注册/编辑/删除/启停模型；填写端点与密钥引用；自定义测试提示词并发送真实最小请求；「API 可调用模型」卡片刷新与查看可调用名单。
2. **权重与评分**：五维权重滑块、策略预设（省钱/均衡/质量）、按任务类型查看评分明细。
3. **任务链排序**：按任务类型查看链，支持拖拽排序与上下移动；顺序决定顺位加分与故障转移。
4. **子智能体策略**：保存多个命名调用策略；拖拽/上下移动接口顺序；启用、复制、删除；每个策略可独立决定包含或排除哪些可选接口。
5. **Agent 覆盖**：按 `agentId`（支持 `*`）、`preset`、标题包含匹配；选择策略或手填 primary/chain；`不接管` = 沿 DSH 当前模型。
6. **路由规则**：任务类型多选、关键词、正则、目标模型、启停。
7. **协同与容错**：停滞阈值/动作/换将与辅助模型；故障码、重试次数、退避；预算上限与动作；接力与并行 best-of-n。
8. **监控与日志**：总览统计、按模型/任务统计、最近决策日志、数据路径、重置统计。
9. **子智能体编排**：任务类路由（4 个内置 + 自定义）、派单与验收边界、渐进扩缩与额度、额度账、能力矩阵、派单/回执模板、编排审核。

所有修改通过 `POST /dsh-multi-router/api/*` 保存到 `config.json` 并立即生效，无需重启。

## 8. HTTP API 与 CLI

### 8.1 HTTP API

前缀：`/dsh-multi-router/api`。请求与响应均为 JSON；错误为 `{ "ok": false, "error": "..." }`。

> **安全边界**：这些接口挂在 DSH 自身的 `webServer` 上，插件不额外提供鉴权，也不改变 DSH 的监听范围。请只在可信的本机环境使用，不要通过反向代理、端口转发或局域网把 `/dsh-multi-router/api` 暴露出去。`POST /secret` 可写入凭据，`POST /models/test` 会产生真实计费调用，`POST /config` 可改变路由；`GET /state` 的 `secrets` 字段只返回引用名与 `configured/source` 状态，不返回值本身。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/state` | 完整状态：config / secrets / agents / providers / scores / stats / decisions / presets / health / apiCatalog / orchestrator / meta |
| POST | `/config` | `{ patch: {...} }` 局部更新；非法类型返回 400 |
| POST | `/preset` | `{ name }` 应用预设权重与任务链 |
| POST | `/models` | `{ model: {... [, apiKeyValue] } }` 新增/更新模型并刷新适配器目录 |
| POST | `/models/delete` | `{ id }` 删除模型并清理悬空引用 |
| POST | `/models/test` | `{ id, prompt? }` 发真实最小请求，写 `health.json` |
| GET | `/models/catalog` 或 `/models/catalog/status` | 返回 API 模型目录摘要与探测任务状态 |
| POST | `/models/catalog/refresh` | `{ verify? }` 启动或附着探测任务；立即返回 `job` 与当前 `catalog`（202） |
| POST | `/secret` | `{ ref, value }` 写入 DSH credentials |
| POST | `/stats/reset` | 清空统计与决策日志 |
| GET | `/orchestrator/state` | 返回 `manifest / task_classes / feedback / audit / ledger / ledger_summary / capability_matrix / scaling / templates` |
| POST | `/orchestrator/plan` | `{ text, context?, subtask?, acceptance_criteria?, task_class?, task_type?, requires_capabilities? }` |
| POST | `/orchestrator/feedback` | `{ interface_id, task_class, first_token_ms, total_ms, success, cost, quality? }` |
| POST | `/orchestrator/audit` | `{ decisions? }`，默认审核最近 500 条决策 |
| POST | `/orchestrator/scaling/preview` | `{ current_agents?, pass_rate?, fail_streak?, remaining_ratio?, wall_clock_gain? }` |
| POST | `/orchestrator/arbitrate` | `{ results, acceptance_criteria? }` |

示例：

```bash
# 把 <DSH_PORT> 替换为当前 DSH 实例实际端口
curl -s http://127.0.0.1:<DSH_PORT>/dsh-multi-router/api/state

curl -s -X POST http://127.0.0.1:<DSH_PORT>/dsh-multi-router/api/orchestrator/plan \
  -H 'Content-Type: application/json' \
  -d '{"text":"请分析这个架构的根因并给出评审意见","subtask":"架构评审"}'
```

### 8.2 CLI

```bash
node cli.js status
node cli.js models
node cli.js weights quality=0.4,speed=0.1,cost=0.2,context=0.15,specialty=0.15
node cli.js preset thrifty            # thrifty | balanced | quality
node cli.js use qwen-4.0-max --minutes 30 --agent '*' --reason ppt
node cli.js clear
node cli.js enable
node cli.js disable
node cli.js logs 20
node cli.js path
```

`use` 写入带过期时间的 `override.json`；`weights/preset/enable` 修改 `config.json`，由热加载生效。在仓库根目录使用 `node cli.js <命令>`；如果已通过 `npm link` 或全局安装暴露 bin，也可以直接执行 `dsh-multi-router <命令>`。

## 9. 跨平台 Skill 包

为了让同一套编排规则在 DSH 之外的、支持 Agent Skills 的宿主（例如 Claude Code、Codex 等）复用，仓库提供标准 skill 包：

- 源目录：`skills/dsh-multi-router/`
- 分发压缩包：`dist/dsh-multi-router-skill-0.5.0.zip`（已随仓库提交；可用 `python3 scripts/build-skill-package.py` 重新生成）
- 入口：`skills/dsh-multi-router/SKILL.md`

### 9.1 特点

- **零第三方依赖**：仅 Python 3.9+ 标准库；不联网、不读取密钥、不调用模型。
- **按跨平台设计**：只使用 `pathlib`、JSON、UTF-8 与标准库，不调用 shell、不依赖符号链接或注册表。当前在 Windows + Python 3.13.2 上实测；macOS / Linux 由 CI 矩阵覆盖，推送后生效。
- **规则同源**：任务类、评分公式、`catalogOnly` 限制、`strict_policy`、EMA 降权、扩缩、额度账、A–E 审核、证据仲裁均与插件编排器保持一致。
- **宿主执行**：skill 只负责规划与审计；真正调用哪个模型由宿主平台的子智能体/模型选择能力决定。宿主不支持选模时，不假装切换了模型。

### 9.2 快速使用

在**项目目录**执行，避免把配置和反馈写进 skill 安装目录。`<SKILL_DIR>` 替换为 skill 的实际路径：

```bash
python3 "<SKILL_DIR>/scripts/router.py" init --out ./router.config.json
python3 "<SKILL_DIR>/scripts/router.py" plan --config ./router.config.json \
  --text "请分析这个架构的根因并给出评审意见" \
  --subtask "架构评审" --accept "列出证据与可复现结论" --json
python3 "<SKILL_DIR>/scripts/router.py" scaling --config ./router.config.json --current 2 --pass-rate 0.9 --wall-clock-gain 1.5
python3 "<SKILL_DIR>/scripts/router.py" audit --config ./router.config.json --decisions ./decisions.jsonl
```

`router.config.json` 与 `feedback.json` 的相对路径均相对配置文件所在目录，由使用者选择放在项目目录或全局配置目录；skill 自身只读。

提供的子命令：`init / validate / plan / feedback / scaling / ledger / audit / arbitrate / demo`。详细字段、平台适配和审核清单见 skill 内的 `references/`。

安装：把整个 `skills/dsh-multi-router/` 目录复制到目标平台的 skills 目录。常见位置：DSH 的 `~/.dsh/skills/`、Codex 的 `~/.codex/skills/`、Claude Code 的 `~/.claude/skills/`；其他平台以各自文档为准。**本仓库只在本地 Windows 环境实测了脚本与测试，尚未在上述第三方平台上逐一验证安装路径与加载行为**。DSH 运行中的会话需新开会话才会发现新 skill。

## 10. 测试与验证

### 10.1 插件测试

```bash
# Node.js >= 22.19.0
node --test test/*.test.mjs
```

截至 v0.5.0，共 **104** 项测试，在本地全部通过（以实际运行输出与 CI 为准）。覆盖范围包括：

- 任务分类、规则匹配、权重归一化、评分排序、任务链修改即时生效；
- Agent 覆盖、passthrough、策略库严格顺序与策略外不越界；
- 配置归一化、深合并、热加载、损坏保护、临时覆盖过期；
- 会话折叠、交接摘要、V4 消息 source、消息投影、工具配对、图片 data URL、`reasoning_content` 回传；
- OpenAI 兼容适配器：流式时序、工具调用、usage、abort、HTTP 错误、SSE 内嵌错误、空/截断响应、`stream_options` 回退、缺失凭据；
- 运行时集成：双 Agent 隔离、规则命中、停滞咨询与换将、429 换将重试、不可重试码委托、预算降级/提醒、并行 best-of-n、串行接力、install/hooks/HTTP API 端到端；
- 编排器：配置、清单、评分、上下文预算、规划、故障决策、EMA、反馈存储、证据仲裁、HTTP 端到端；
- v0.5：严格策略、`catalogOnly` 显式选择、能力矩阵覆盖、降权分、扩缩建议、额度账、A–E 审核的 FAIL/不可核对语义、子智能体任务类派单、原生显式选模优先、fork 继承、原生 `allowedModels` 过滤、自定义任务类；
- API 模型目录：标签映射、可调用合并、去重、失败分类、瞬时故障保留、探测与落盘；
- 客户端：模块加载、9 个页签渲染、多 API 重复模型标注、子智能体编排页卡片。

### 10.2 Skill 测试

```bash
cd skills/dsh-multi-router
python3 -m unittest discover -s scripts -p "test_*.py" -v
```

截至 v0.5.0，共 **19** 项标准库测试，已在 Windows / Python 3.13.2 上运行通过（以实际运行输出与 CI 为准）。覆盖分类、权重、严格策略、`catalogOnly`、能力过滤、允许名单、上下文截断、EMA/降权/恢复、扩缩、额度账、审核、仲裁以及 CLI 端到端。

### 10.3 CI

`.github/workflows/ci.yml` 在 `push` / `pull_request` 时用矩阵运行：

- OS：`windows-latest`、`macos-latest`、`ubuntu-latest`；
- Node.js 22 + Python 3.12；
- 分别执行插件测试与 skill 测试。

CI 工作流在推送到 GitHub 后生效；本仓库首次推送前只在本地 Windows 环境验证过，不对尚未运行的 CI 结果作保证。

## 11. 安全与隐私

- 仓库不包含 API Key、Cookie、账号密码或个人路径；`.env`、`.dsh/`、`node_modules/`、`tools/` 等已在 `.gitignore` 中排除。
- 模型配置只保存 `apiKeyRef`；真实密钥由 DSH credentials 或环境变量提供。
- `apiKeyValue` 只在写入时传递，写入后不回显。
- 模型探测只访问当前注册表引用到的 API；不会扫描未配置的 provider，也不使用未配置的密钥。
- 凭据严格按 `apiKeyRef` 解析，不做引用名之间的回退，也不读取数据目录旁的明文密钥文件。
- 本仓库不包含真实密钥、账号或额度。示例配置与 skill 资产中的模型 id、额度为占位数据；默认预设中的模型名、端点与单价是示例估算值，需要按实际环境核对；测试仅使用假值。
- HTTP API 没有插件级鉴权，依赖 DSH `webServer` 的监听与访问控制；不要将 `/dsh-multi-router/api` 暴露到局域网或公网。
- 公开 issue / PR 时请先删除日志中的公司信息、用户内容、真实额度与账单信息。

## 12. 已知限制

- **换将发生在 step 边界**：流式输出中途失败会重试整个 step；历史消息不丢，但已生成的部分内容不保留。
- **prefix cache 损失**：换模型会丢失部分上游缓存，切换时会追加一条用户可见的切换通知。
- **额外 token 费用**：并行 best-of-n、串行接力、停滞咨询会产生额外调用；并行/接力默认关闭，停滞咨询随停滞检测触发。
- **仅支持 OpenAI Chat Completions 兼容端点**（含自建网关）；Anthropic Messages 原生协议请使用 DSH 内置 provider。
- **API 探测有极小成本**：每个候选聊天模型发一次 `ping` + `max_tokens=8`；首次探测通常需要数分钟，取决于 API 列出的模型数量。
- **自动发现模型不进入 DSH 自带模型选择器**：要使用它们，请在插件的策略、Agent 覆盖、规则或任务链中显式选择。
- **原生边界是启发式**：原生显式选模识别基于"子请求路由与父 Agent 当前路由不同"；父 Agent 不在线时无法判定，会退回插件路由。`allowedModels` 服务不可用时跳过名单检查。
- **fork 默认跳过自动派单**：显式覆盖仍生效；Team 成员若未绑定覆盖会按任务类自动派单。
- **扩缩只是建议**：不自动创建或停止子智能体。
- **额度账、能力矩阵是本地手动数据**：不代表真实账户余额或自动实测结果。
- **审核的 B/D 类多项不可核对**：当前日志缺少 `context_tokens`、并发水位、验收证据等字段；插件如实标为"不可核对"。
- **与 DSH 版本耦合**：路由钩子以 `prepend` 方式注册，以确保插件返回值在 DSH 自带监听器之后参与；该行为已在 DSH `0.2.0-rc.2` 上验证，升级 DSH 后应先跑测试并做一次真实请求回归。
- **逐请求原生首包超时不由插件强制**：由 DSH/provider 控制；插件保留配置与建议值。
- **已验证环境**：DSH `0.2.0-rc.2` / Windows / Node 22；其他平台与版本需要在安装后自行验证。

## 13. 许可证

MIT License。详见 [LICENSE](./LICENSE)。

欢迎提交 issue 与 PR；改动前请先运行上述两套测试。涉及路由优先级、原生边界或安全行为的改动，请同步更新 `README.md`、`skills/dsh-multi-router/SKILL.md` 与对应测试。
