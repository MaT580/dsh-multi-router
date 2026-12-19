---
name: dsh-multi-router
description: 跨平台的多模型路由与子智能体编排技能。按任务类、质量/延迟/成本权重和 prefer 链选择主模型与备选模型，生成带证据要求的派单契约，按超时/429/流中断策略降级，维护 EMA 反馈、手动额度账、渐进扩缩建议与 A–E 审核。当需要把任务拆给多个子智能体、在多个模型之间按成本/质量分流、处理限流与失败回退、或审计多智能体协作是否合规时使用。不依赖 DeepSeek Harness，按 Agent Skills 标准组织；第三方宿主的安装与加载方式需按各自文档确认。
---

# dsh-multi-router：跨平台多模型路由与子智能体编排

本技能是与 `dsh-multi-router` 插件同源的可移植版本，用来在**不安装 DSH 插件**的宿主平台上复用同一套路由与编排规则。核心算法放在 `scripts/router.py`，只依赖 Python 标准库，不联网、不读取密钥、不调用任何模型。真正执行模型调用的是你所处的宿主平台。脚本目前只在 Windows + Python 3.13.2 上实测；macOS/Linux 由仓库 CI 覆盖（推送后生效），第三方 Agent 平台的安装与加载尚未逐一验证。

> 本技能只做规划、契约、反馈、额度与审核。它不能创建子智能体，也不会假装已经调用某个模型。

## 何时使用

- 一个任务可以拆成两个或更多可并行的子任务，且宿主平台允许为子智能体指定不同模型。
- 需要在多个模型之间按任务类型、质量、延迟、成本做选择，并准备备选链。
- 遇到超时、429、流中断、额度不足，需要确定"先重试还是换模型"。
- 需要给子智能体下发统一契约，并要求回执带证据，而不是"我完成了"。
- 需要维护额度账、给出扩缩并发建议，或对一次多智能体协作做 A–E 审核。

不适用：单次简单问答、平台没有模型选择能力却要求"看起来换了模型"、需要真实余额查询（额度账是手动的，不代表账户余额）。

## 五条原则

1. **不继承**：子智能体不默认继承主模型；由主智能体按任务类派单。
2. **不自选**：子智能体不得自选模型、改派其他模型或自评验收。
3. **验收不下放**：子智能体只提交结论、证据、置信度；验收结论由主智能体给出。
4. **免费是钟不是金库**：额度用在够格的任务上，临期先用，但不为清额度降低验收标准。
5. **不押单**：`prefer` 是候选池，`fallback` 是风控；一个模型失败时按策略降级，不能无限重试或跳出策略链。

## 快速开始

在**项目目录**执行，把 `<SKILL_DIR>` 替换为本 skill 的安装路径（Windows 把 `python3` 换成 `python` 或 `py -3`）。配置与反馈放在项目目录，避免污染 skill 安装目录：

```bash
python3 "<SKILL_DIR>/scripts/router.py" init --out ./router.config.json
python3 "<SKILL_DIR>/scripts/router.py" validate --config ./router.config.json

python3 "<SKILL_DIR>/scripts/router.py" plan \
  --config ./router.config.json \
  --text "请分析这个架构的根因，给出评审意见和优化方案" \
  --subtask "架构评审" \
  --accept "列出证据、影响范围与可复现结论" \
  --json

python3 "<SKILL_DIR>/scripts/router.py" demo

cd "<SKILL_DIR>"
python3 -m unittest discover -s scripts -p "test_*.py" -v
```

`plan --json` 会返回完整的 `primary`、`fallback`、`scores`、`context`、`constraints`，并在 `dispatch.rendered` 中给出一份已经填好占位符的派单契约。示例配置里的模型名、能力值、额度账全部是占位数据，使用前必须替换成宿主平台实际可用的模型。

安装方式：把整个 `dsh-multi-router/` 目录复制到目标平台的 skills 目录即可；常见位置与未验证项见 `references/workflow.md`。

## 标准工作流

### 1. 准备配置

`router.config.json` 至少包含：

- `models[]`：宿主平台实际可用的模型。`id` 是路由标识；`model` 是宿主使用的模型名；`quality`（0–100）、`latencyMs`、`costIn`/`costOut`、`capabilities`、`catalogOnly` 等字段参与评分。
- `orchestrator.task_classes`：任务类（内置 `short / reasoning / frontend / retrieval`，可加自定义类）。每个类包含 `weights`、`prefer`、`force_stream`。
- `orchestrator.fallback`、`feedback`、`context_budget`、`scaling`、`ledger`、`capability_matrix`、`dispatch_template`、`receipt_template`。

字段含义与默认值见 `references/config-reference.md`。

### 2. 规划与派单

```bash
python3 scripts/router.py plan --config router.config.json \
  --text "$TASK_TEXT" --context "$CONTEXT" \
  --subtask "$SUBTASK" --accept "$ACCEPTANCE" \
  --capabilities "coding,tools" --allowed "fast-chat,balanced-pro" \
  --json
```

如果宿主提供模型允许名单（allowlist），通过 `--allowed` 传入；规划器不会选择名单外的模型。宿主不允许指定模型时，不要把 `plan` 当成已执行的证明——把它当作拆分、预算、验收与审核的参考。

拿到 `plan.primary` 后：

1. 用宿主平台自己的子智能体/并行工具创建任务；只使用宿主真实支持的模型名，不虚构调用。
2. 在派单消息中填入 `dispatch.rendered` 的内容，或使用 `dispatch.template_vars` 自行渲染。
3. 子任务只拿到 `context.summary` 与 `acceptance_criteria`，不要整份长文灌入。
4. `fallback` 只由主智能体用于换将；子智能体不得自己换模型。

### 3. 失败处理

按配置中的预算与重试上限执行，参考策略如下：

| 失败 | 动作 |
| --- | --- |
| 超时 / 504 | 同一接口先做一次流式宽超时重试；仍失败则按 `fallback` 换下一个 |
| 429 / 限流 | 先退避（默认 2 秒）再重试；仍失败则换下一个 |
| 流中断 / 连接重置 | 同一接口重连一次；仍失败则换下一个 |
| 其他错误 | 直接换下一个；没有备选就报告失败，不无限重试 |

`scripts/router.py` 是纯离线的，不执行这些动作；主智能体需要按上表在宿主平台实施。

### 4. 证据验收

子智能体回执必须包含：结论、可验证证据（命令输出、测试结果、文件路径、引用）、置信度（high/medium/low）、token 用量、遗留问题。主智能体只依据可复现证据验收，不使用 `self_claimed_pass`。

可用 `arbitrate` 从多份候选结果中选一份：

```bash
python3 scripts/router.py arbitrate --results results.json --json
```

它只认可验证测试与 `evidence[].verified === true` 的证据；自述通过会被忽略并写入 `conflicts`。

### 5. 回写反馈

```bash
python3 scripts/router.py feedback --config router.config.json \
  --interface deep-reasoner --task-class reasoning \
  --success --first-token-ms 800 --total-ms 3200 --cost 0.02
```

连续失败达到阈值（默认 2 次）时，该接口在任务类 `prefer` 中后移一位，并带 `demoted` 降权标记；成功一次后清除。EMA（默认 α=0.3）覆盖评分中的 quality/latency/cost 三项。`router.py` 会原子写回配置与 `feedback.json`。

### 6. 扩缩与额度

```bash
python3 scripts/router.py scaling --config router.config.json \
  --current 2 --pass-rate 0.9 --wall-clock-gain 1.5

python3 scripts/router.py ledger --config router.config.json \
  --id fast-chat-credit --remaining 5000000 --initial 10000000 --kind tokens --expires 2027-01-31
```

扩缩只是建议：通过率达标且并行确有墙钟收益才建议扩容；剩余额度低于警戒线、失败率过高或连续失败时建议缩容。**本工具不会创建或停止子智能体。**

### 7. 审核

```bash
python3 scripts/router.py audit --config router.config.json \
  --decisions decisions.jsonl --feedback feedback.json --json
```

审核按 A 路由 / B 预算 / C 降级 / D 验收 / E 反馈逐项给出 `PASS`、`FAIL` 或 `UNVERIFIABLE`（不可核对）。日志没有的字段一律标为不可核对，不伪造成 PASS。A–D 任一 FAIL 为**打回**；仅 E 类 FAIL 为**有条件通过**；存在不可核对项为**待人工复核**。完整检查项见 `references/audit-checklist.md`。

## 路由规则摘要

- **任务类分类**：按中英文关键词打分；无命中时 ≤160 字符为 `short`，更长为 `reasoning`；显式 `--task-class` 可指定已配置任务类；`--task-type reasoning` 直接按 reasoning。
- **评分**：在 `prefer ∩ 可用模型` 中取加权分最高者：
  `score = w_quality * quality + w_latency * latency_score + w_cost * cost_score`。
  `quality = quality/100`；`latency_score = clamp(1 - max(0, latency_ms - 500) / 14500, 0.05, 1)`；
  无成本覆盖时 `cost_score = 1 / (1 + (costIn*0.3 + costOut*0.7) / 4)`。
  若反馈中有 `ema`，直接用 EMA 三项替换；若 `demoted` 为真，再扣 `demote_penalty`（默认 0.15）。同分按 `prefer` 顺序，再按清单顺序。
- **严格策略**：`strict_policy=false` 时，`prefer` 无可用候选就回退到非 `catalogOnly` 的自动可用模型；为 `true` 时返回 `no_allowed_interface`。`catalogOnly` 模型只有被显式列入 `prefer`（或显式任务类）时才能被选中，自动回退永远不会选中它。
- **上下文预算**：按 1 字符 ≈ 1 token 保守估算；超过 `max_subtask_input_tokens` 时保留开头与结尾，中间插入 `…[已截断摘要]…`，结果字符数不超过预算。

## 平台适配要点

- 本目录按 Agent Skills 标准（`SKILL.md` + 脚本/参考文件）组织；是否加载、如何发现 skills 由宿主平台决定，安装前请按该平台文档确认。本仓库尚未在 DSH 之外的平台逐一验证加载行为。
- 本技能不强制特定模型厂商。把 `models[].id` 与 `models[].model` 换成宿主平台真实标识；`provider` 只是可读标签。
- 宿主有模型允许名单时，用 `--allowed` 传入，不要绕过平台策略。
- 宿主不支持按子智能体选模型时，可以继续用本技能做任务拆分、预算控制、验收与审核，但不得对外声称用了 `plan.primary` 的模型。
- DSH 用户如果已安装 `dsh-multi-router` 插件，自动路由由插件完成，不需要用本技能重复派单；本技能适合其他平台、离线预演或人工审核。

## 红线

- 不臆造模型/接口：配置里没有的模型不调用；宿主没有的模型选择能力不假装有。
- 不把长上下文整份塞给子智能体；超预算先摘要。
- 不让子智能体自选模型、改派模型或自评验收。
- 不无限重试，不越过 `fallback` 策略链，不为清额度降低验收标准。
- 不把自述通过当作验收证据；日志缺失就写"不可核对"。
- 不在配置、提示词、模板里写入 API Key、Cookie 或其他凭据。

## 文件结构

```
dsh-multi-router/
├── SKILL.md
├── assets/
│   └── router.config.json          # 示例配置（全部为占位数据）
├── references/
│   ├── config-reference.md         # 配置字段、公式、CLI 参数
│   ├── workflow.md                 # 平台适配、派单/回执、失败与验收细节
│   └── audit-checklist.md          # A–E 审核清单与判定
└── scripts/
    ├── router.py                   # 零依赖离线规划/反馈/审核 CLI
    └── test_router.py              # 19 项标准库单元测试
```
