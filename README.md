# dsh-multi-router

**DeepSeek Harness 的多模型路由、子智能体编排与容错插件。**

> 让每个子智能体用对模型，而不是全部继承主模型。

`dsh-multi-router` 是一套运行在 DeepSeek Harness（DSH）上的多模型编排方案，由「运行时插件」与「离线策略 skill」两部分组成：主智能体按任务类型在多家模型之间派单，子智能体按约定规则执行并带回证据；在国产模型与免费额度的约束下，把多智能体开发的 token 成本压到更低。

| 组成 | 形态 | 负责 |
| --- | --- | --- |
| **dsh-multi-router**（插件 v0.5.11） | DSH 插件，Node.js ≥ 22.19，104 项测试 | 运行时路由、失败换将、用量成本统计、4 页签桌面面板与 CLI |
| **dsh-multi-router**（skill） | 离线 Agent Skill 包，Python 3.9+ 标准库、7 个文件、19 项测试 | 五条原则、派单/回执约定、离线规划器、额度账、扩缩建议与 A–E 审核 |

两部分**可独立使用、互不依赖**：插件负责「运行时接管」，skill 负责「策略、约定与离线编排」；两者配合即构成一套完整的低成本多智能体开发流程。

---

## 为什么

如果一口气开几十上百个子智能体，token 消耗会急剧增加——因为大部分子智能体继承的是主智能体模型，而多数工作根本不需要主模型级别的能力。

国产模型各有长短：在编程、前端、长上下文、速度与价格上互有优势，学生手里还有各家认证送的免费额度。与其让 agent 自己挑模型，不如由**主智能体按规则派单**：按任务类型打分、按顺序链逐级降级、按失败情况降低权重、按额度扩缩，验收只留在主智能体层。

**成本更低，效果逼近**：本项目不宣称绝对超越单一顶级模型，但用国产模型与免费额度支撑多智能体开发，性价比足够高。具体哪家擅长什么，以同题实测的能力矩阵为准，不以评测印象为准。

## 五条原则

1. **不继承**：子智能体不继承主模型，由主智能体按任务类型派单
2. **不自选**：子智能体不得自选模型、不得改派、不得自评验收
3. **验收不下放**：是否正确只由主智能体层判断，子智能体只交证据与置信度
4. **免费是钟不是金库**：够格才用、临期先用、不为清额度降低验收标准
5. **不押单**：`prefer + fallback` 是风控，按量付费只是保底方案

## 总体架构

```
┌─ 策略层：skill dsh-multi-router（离线，不绑定宿主）─────────────────────────┐
│  五条原则 · 派单/回执约定 · 能力清单与权重模板 · 离线路由引擎 · 额度账 · A–E 审核 │
└──────────────────────────────────────────────────────────────────────────────┘
                               ▲ 只读字段对照（references/ 文档）
┌─ 运行时层：插件 dsh-multi-router（在 DSH 内运行）───────────────────────────┐
│  拦截 agent/pre-step · agent/request · agent/request-error · session/event    │
│  classify（9 类）→ RouterEngine 四级决策 → OpenAI 兼容适配器转发                │
│  Orchestrator：任务类派单 · EMA 反馈 · 额度账 · 扩缩建议 · A–E 审核            │
│  失败降级 → stall 换将 → budget 降级 → stats 统计 → decisions.jsonl            │
│  Web 设置面板（4 页签）· CLI · provider 路由 dsh-multi-router/<模型 id>        │
└──────────────────────────────────────────────────────────────────────────────┘
                               ▲ 读 config.json ／ 写日志与统计
┌─ 宿主层：DSH「子智能体」设置（固定上限）─────────────────────────────────────┐
│  并行数量上限 · 最大递归深度 · 授权模型清单                                    │
└──────────────────────────────────────────────────────────────────────────────┘
```

三层分工：**宿主环境负责硬性上限，插件负责运行时路由与统计，skill 负责策略、约定与离线编排。**

## 插件能力一览

| 能力 | 说明 |
| --- | --- |
| 任务分类 | 本地关键词与工具活动证据，9 类：`coding / ppt / data / summary / writing / reasoning / multimodal / simple / default` |
| 四级路由 | 强制路由（stall / budget / relay / fallback）→ Agent 覆盖 → 规则 → 任务链内权重评分 |
| 五维评分 | `quality / speed / cost / context / specialty`，默认权重 0.3 / 0.2 / 0.2 / 0.15 / 0.15；另有链内顺序加分（首位 +0.12，依次递减） |
| 路由规则 | `when.taskTypes` 与 `when.keywords/regex` 同时填写为 AND；按顺序取第一条命中的 enabled 规则 |
| 子智能体策略库 | `subagentPolicies` 保存多个命名的接口优先顺序；`agentOverrides.policyId` 引用后严格按链走，到链尾就停，不会越出该链再兜底 |
| 子智能体多模型编排 | 未绑定覆盖的子智能体按任务类（`short / reasoning / frontend / retrieval` 或自定义类）在 `prefer` 链内评分派单；内置 A–E 审核、手动额度账、能力矩阵、扩缩建议与派单/回执模板 |
| 失败时切换模型 | 监听 `agent/request-error`，命中 `RATE_LIMIT / TIMEOUT / TRANSPORT / SERVER / EMPTY_RESPONSE / QUOTA` 时在同一 step 内沿链切换模型并重试，历史消息不丢 |
| 停滞检测 | 连续工具错误、长时间无进展、步数过多、回合 token 超限 → 辅助模型给建议、注入交接摘要并切换更强模型（完整历史不裁剪） |
| 多模型协同（默认关闭） | 串行接力（规划 → 执行 → 评审）、并行 best-of-n 草稿与裁判挑选、咨询、交接摘要 |
| API 可调用模型探测 | 枚举已配置接口 → 列模型 → 发最小请求验证可调用性 → 去重并标注 `模型名（API）`；`catalogOnly` 模型只用于显式选择，不参与自动评分 |
| 成本与预算 | 成本按 `(input·costIn + cacheRead·costIn·0.1 + output·costOut) / 1e6` 估算；会话/回合 token 预算可 `warn` 或 `downgrade` 到省钱模型 |
| 可观测 | 决策日志 `decisions.jsonl`、统计 `stats.json`、反馈 `feedback.json`、健康 `health.json`、探测目录 `api-catalog.json` |
| 桌面面板 | 4 个一级页签：模型与密钥 / 路由策略 / 子智能体 / 运行监控；任务链排序、权重与评分、Agent 覆盖、子智能体编排、协同与容错默认折叠为「高级」；「模型与密钥」顶部集中管理 API 密钥，按 `apiKeyRef` 改一次即对主/子智能体生效；改完立即生效 |
| CLI | `dsh-multi-router status \| models \| weights \| preset \| use \| clear \| enable \| disable \| logs \| path` |

### 一次请求的路由优先级

1. **force**：临时强制路由（stall 时的模型切换、budget 降级、relay 阶段、fallback 重试）
2. **agentOverrides**：按 `agentId / preset / titleIncludes` 匹配；`primary: "__passthrough__"` 表示不接管；`policyId` 引用启用的 `subagentPolicies` 时按其 `order` 精确走链
3. **rules**：第一条 enabled 且 `matchRule` 命中的规则 → `targetModelId`
4. **score**：`taskChains[taskType]`（缺省回退 `default`）∩ 启用模型，按五维打分取 argmax；链顺序同时是 failover 顺序

```
quality   = quality / 100
speed     = f(latencyMs)                 # 约 500ms → 1，15s → 0.05
cost      = 1 / (1 + blendedCost / 4)    # blendedCost = costIn*0.3 + costOut*0.7
context   = clamp(log10(contextWindow / 32000) / 1.5)
specialty = 命中该任务类 capability ? 1 : 0.15
total     = Σ w_i·dim_i + priorityBonus（链内顺位，首位 +0.12，依次衰减）
```

## 编排 skill：dsh-multi-router

一个不绑定宿主环境的离线 Agent Skill 包：把 `skills/dsh-multi-router/` 复制进宿主平台的 skills 目录即可使用。核心算法在 `scripts/router.py`，只依赖 Python 标准库，不联网、不读取密钥、不调用任何模型。

| 模块 | 内容 |
| --- | --- |
| 分类与打分 | 4 个内置任务类（`short / reasoning / frontend / retrieval`），另支持自定义类；`score = w_q·quality + w_l·latency + w_c·cost`，在 `prefer ∩ manifest` 内取 argmax，同分按 prefer 顺序 |
| 子智能体约定 | 任务派发模板、回执模板与行为守则（`references/workflow.md`）：不继承、不自选、不自评验收；回执须带 `evidence[]` 与 `confidence` |
| 失败降级 | `timeout / 429 / 流断` → 重试或换下一个接口；连续 2 次失败降权（默认 -0.15），成功一次恢复 |
| 额度账 | `ledger` 按接口记录 remaining / initial，取最短板比例；临期先用、够格才用 |
| 渐进扩缩 | 建议式扩缩：通过率达标且并行确有墙钟收益才扩；余额过低或失败率过高就缩 |
| A–E 审核 | 字段级自动核对（A 路由 / B 预算 / C 容错 / D 验收 / E 记录）与人工清单 |
| 证据仲裁 | `arbitrate` 仅依据可验证的测试或证据挑选结果，不凭置信度自评 |
| 模板与提示词 | `assets/router.config.json` 为可复制的配置示例 |

**快速试跑**

```bash
cd skills/dsh-multi-router
python3 scripts/router.py demo          # 路由 → 超时降级 → EMA → 额度账 → 扩缩 → 审核 全流程
python3 scripts/router.py plan --config ./router.config.json --text "分析这个架构的根因"
python3 scripts/router.py audit --config ./router.config.json
python3 -m unittest discover -s scripts -p "test_*.py" -v   # 19 tests
```

> 该 skill 目前只在 Windows + Python 3.13.2 上实测；macOS/Linux 由仓库 CI 覆盖（推送后生效），第三方 Agent 平台的安装与加载方式尚未逐一验证。

## 快速开始

### 插件

环境：DSH `0.2.0-rc.2`（Session V4）；Node.js ≥ 22.19.0。

1. 将本仓库放到 DSH 的 `local-plugins/`（或任意稳定路径），作为本地包加入 `desktop` profile
2. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 与 `dsh.profile.bundles` 写入该包，`node_modules/<包名>` 指向插件目录（Junction 或软链接）
3. 重启 DSH：侧栏「插件 → 已安装」会出现「多模型路由与协同」卡片，点开即 4 页签面板；也可从「设置 → 多模型路由」进入
4. 配置与数据在 `~/.dsh/multi-router/`（`config.json` 缺失字段自动补默认值；热加载，面板/CLI 改完即生效）
5. 跑测试：`node --test test/*.test.mjs`（104 项）

> 插件已发布 npm（`dsh-multi-router`）：也可以把它写进 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 并加入 `dsh.profile.bundles`，或在 profile 目录执行 `npm install dsh-multi-router` 后重启 DSH。

插件**不修改 DSH 核心代码**，只使用官方扩展点：`ctx.llm.registerAdapter`、`agent/pre-step`、`agent/request`、`agent/request-error`、`session/event`、`webServer`、`settings.section`、`plugins.bundle.config`。

### skill

```bash
cp -r skills/dsh-multi-router <你的 skills 目录>/
```

或直接按 `SKILL.md` 的说明以目录方式使用；Python 侧仅依赖标准库，无需安装第三方包。

## 配置与数据

| 文件 | 位置 | 作用 |
| --- | --- | --- |
| `config.json` | `~/.dsh/multi-router/` | 全部运行时配置（`weights / models / taskChains / rules / agentOverrides / subagentPolicies / collaboration / stall / fallback / budget / orchestrator`），热加载 |
| `decisions.jsonl` | 同上 | 每次路由决策一行（`taskType / modelId / cascade / ruleId / reason / score / inputSummary(≤100字)`），>4MB 轮转 `.1` |
| `stats.json` · `feedback.json` · `health.json` · `api-catalog.json` | 同上 | 用量与成本统计、EMA 反馈、模型健康状态、API 探测目录 |
| `router.config.json` | skill `assets/` | 离线配置示例（模型、任务类权重与 `prefer` 链） |

核心配置示例（节选）：

```json
{
  "weights": { "quality": 0.3, "speed": 0.2, "cost": 0.2, "context": 0.15, "specialty": 0.15 },
  "taskChains": {
    "coding": ["你的编程模型", "你的兜底模型A", "你的兜底模型B"],
    "ppt": ["你的长文/PPT模型", "你的兜底模型A", "你的兜底模型B"]
  },
  "rules": [
    {
      "id": "rule-ppt-longform",
      "name": "PPT 任务走长文模型",
      "enabled": true,
      "when": { "taskTypes": ["ppt"], "keywords": ["ppt", "幻灯片", "演示文稿", "slides", "keynote"] },
      "targetModelId": "你的长文/PPT模型"
    }
  ],
  "subagentPolicies": [
    { "id": "policy-default", "name": "默认子智能体策略", "enabled": true, "order": ["你的主模型", "你的兜底模型A", "你的兜底模型B"] }
  ]
}
```

> `taskChains` 的顺序就是候选范围和故障转移顺序；`rules` 按顺序取第一条命中，具体规则请放在前面。

## 子智能体协作流程（两部分合用）

1. **分类**：`classifyTask` → taskType（插件 9 类 / skill 4 类）
2. **定模型**：插件按四级优先级定 `assigned_model` + `fallback_chain`
3. **派单**：`task_id, task_class, assigned_model, fallback_chain, context_budget, timeout, objective, context_summary, acceptance_criteria, deliverable_format`
4. **执行**：子智能体只用 `assigned_model`；不自选、不换模型；超出预算时先做摘要并标记 `truncated`；失败回报 `status: failed + error_kind`
5. **回执**：`task_id, model_used, status, summary(≤3行), evidence[], confidence, tokens_in/out, truncated, risks[], open_questions[], error_kind`
6. **验收（不下放）**：主智能体逐条对照 `acceptance_criteria` 判定 PASS/FAIL；出现冲突时以可复现的证据为准
7. **失败处理**：按 `fallback_chain` 换下一个；连续 2 次失败降权；链尽停下交 harness
8. **扩缩与审核**：`scaling` 给出 expand / hold / shrink 建议；按 A–E 清单逐项 PASS/FAIL

## 仓库结构

```
dsh-multi-router/
├── README.md
├── LICENSE
├── index.js                 # 宿主入口
├── client.js                # 4 页签浏览器面板（高级项折叠）
├── cli.js / lib/cli.js      # 命令行
├── cordis.patch.yml         # bundle 挂载声明
├── locale/                  # 插件列表展示元数据
├── lib/                     # 路由、适配器、编排、配置、统计
├── test/                    # 104 项 node:test 单元与集成测试
├── skills/dsh-multi-router/ # 可脱离 DSH 的 Agent Skill（Python 标准库）
├── dist/                    # 由 build-skill-package.py 生成的 skill 压缩包
├── scripts/                 # 维护脚本（生成 skill 包）
├── .github/workflows/ci.yml # 三平台测试矩阵
└── package.json
```

## 边界与非目标

- **不是新的模型网关**：真实调用仍走各厂商 API；插件只做 OpenAI 兼容适配与路由
- **不负责固定上限**：并行数量、递归深度交给 DSH 子智能体设置；扩缩建议须落在宿主并行上限之内
- **不自动刷额度**：额度按账单写入额度账，够格才用；不鼓励绕过服务条款刷额度
- **skill 的 Python 引擎是离线推演和参考实现**，不接入运行时；运行时接管只由插件完成
- **不修改 DSH 核心代码**，只用官方扩展点
- **不创建或停止子智能体**：扩缩仅为建议，实际并发由主智能体通过 DSH 原生 Agent Teams 执行
- **HTTP API 无独立鉴权**：`/dsh-multi-router/api` 仅供本机桌面面板使用，请勿对外暴露
- 测试基线：DSH `0.2.0-rc.2`（Session V4）；旧版 Session V3 仍兼容 legacy source

## 现状

- 插件 v0.5.11，104/104 测试通过
- skill 包 7 个文件，19/19 unittest 通过，`router.py demo` 全流程通过
- 插件已内置编排器的 `audit` 与 `scaling` 能力（含 HTTP 端点）
- 插件已发布 npm（`dsh-multi-router`），支持 npm 安装与本地 link 两种方式
- 跨平台：skill 仅在 Windows + Python 3.13.2 实测；macOS/Linux 由 CI 覆盖（推送后生效）；第三方 Agent 平台加载未逐一验证

## Roadmap

- [x] v0.5.11：界面收敛为 4 页签（高级项默认折叠）、顶部集中式 API 密钥管理（一次写入 DSH credentials，主/子智能体即时生效）；修复内置模型 provider 不能填 `dsh-multi-router`、GLM 官方接口应选「OpenAI 兼容官方接口」并填 baseUrl 与密钥引用
- [x] v0.5.10：内置子智能体多模型编排（任务类派单、EMA 反馈、额度账、扩缩建议、A–E 审核）与 9 页签面板，附带可移植 Agent Skill 包
- [ ] 从各 provider 自动读取剩余额度并写入额度账
- [ ] 同题实测矩阵一键跑分，自动回填能力清单
- [ ] 更多宿主适配器与中文社区实测数据（欢迎 PR）

## 贡献

- 新模型发布后：按同题实测更新能力清单与 `prefer` 链
- 第三方评测只用来排除明显不合适的模型，不直接当分数
- 提交前请跑：插件 `node --test test/*.test.mjs`；skill `python3 -m unittest discover -s scripts -p "test_*.py" -v`

## License

MIT

> 免费额度是**钟**（到点会停），不是**金库**。子智能体不应被要求自评验收，最终判断责任永远在人和主智能体身上。
