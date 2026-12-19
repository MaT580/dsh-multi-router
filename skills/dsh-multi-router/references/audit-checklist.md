# A–E 审核清单

`router.py audit` 按以下检查项输出 `PASS` / `FAIL` / `UNVERIFIABLE`。日志没有的字段标为 `UNVERIFIABLE`，不猜成 `PASS`。完整判定以 `audit_routing()` 为准。

## A. 路由

| 项 | 检查 | 数据来源 | 说明 |
| --- | --- | --- | --- |
| A1 | 路由落在模型清单内 | `decisions.jsonl` 的 `route`/`fallback` 记录 + `config.models` | 模型必须已注册且未停用；`catalogOnly` 模型不得由 `score`/`orchestrator` 自动选中（显式 `catalogExplicit=true` 除外） |
| A2 | 路由落在策略链内 | `route` 记录的 `cascade`、`taskClass`/`taskType`，配置的 `task_classes`/`taskChains`/`agentOverrides`/`subagentPolicies`/`rules` | 强制、停滞、预算、并行、接力、原生、回退类路由跳过链路检查；`override`/`rule` 需要配置中有对应记录 |
| A3 | 按任务类分流而非单一模型包揽 | 至少 3 条 `route` 记录 | 全部由同一模型承担 → FAIL；少于 3 条 → 不可核对 |
| A4 | 覆盖路由带理由 | 非 `score`/`orchestrator` 的 `route` 记录 | 覆盖/强制/停滞/规则等路由必须有非空 `reason` |

## B. 预算与扩缩

| 项 | 检查 | 数据来源 | 说明 |
| --- | --- | --- | --- |
| B1 | 子任务上下文不超预算 | 决策中的 `context_tokens` + `context_budget.max_subtask_input_tokens` | 无该字段 → 不可核对；有则比较最大值 |
| B2 | 并发不超可用额度上限 | 日志中的并发水位与额度 | 当前日志通常没有 → 不可核对 |
| B3 | 验收通过前不扩并发 | 扩缩决策时点 | 当前日志通常没有 → 不可核对 |
| B4 | 不为清额度降低验收标准 | 验收标准变更记录 | 需要人工核对 → 不可核对 |

## C. 容错

| 项 | 检查 | 数据来源 | 说明 |
| --- | --- | --- | --- |
| C1 | 超时后不原地重派 | `kind=fallback` 且 `failureCode` 为 TIMEOUT/504 | 从 `reason` 中解析"（A 失败 → B）"；A=B 记 FAIL；无记录 → 不可核对 |
| C2 | 429 退避或换接口 | `kind=fallback` 且 `failureCode` 为 RATE_LIMIT/429 | 同上 |
| C3 | 连续失败接口被降权 | `feedback.interfaces[*].demoted` | 有降权标记 → PASS；有失败但未降权 → 不可核对；无失败样本 → 不可核对 |
| C4 | 无无限重试或策略外跳转 | `fallback` 记录的 `sessionId/turn/step` 分组 | 最大组超过 `config.fallback.maxAttempts`（默认 3）→ FAIL；无 fallback → PASS |

## D. 验收

| 项 | 检查 | 数据来源 | 说明 |
| --- | --- | --- | --- |
| D1 | 每份子输出带可验证证据 | 回执证据与验收结论 | 日志没有 → 不可核对 |
| D2 | 仲裁基于可复现证据 | `/arbitrate` 或 `arbitrate` 输出 | 需要单独执行并提供结果 |
| D3 | 最终交付标注置信等级 | 回执的 `confidence` | 日志没有 → 不可核对 |
| D4 | 验收未下放给子智能体 | 最终验收记录 | 契约要求主智能体验收；日志没有 → 不可核对 |

## E. 反馈与额度

| 项 | 检查 | 数据来源 | 说明 |
| --- | --- | --- | --- |
| E1 | 记录时延/成功率/成本 | `stats.json` 的 `total`（可选） | 无统计 → 不可核对 |
| E2 | 指标 EMA 回写权重 | `feedback.interfaces` 的样本、`feedback.updatedAt` | `feedback.enabled=false` → FAIL；有样本 → PASS；无样本 → 不可核对 |
| E3 | 额度账更新并标注临期 | `orchestrator.ledger` | 已录入 → PASS；为空 → 不可核对 |

## 结论判定

| 条件 | 结论 | `verdict_code` |
| --- | --- | --- |
| A–D 任一 FAIL | 打回 | `reject` |
| 无 A–D FAIL，但 E 类有 FAIL | 有条件通过 | `conditional` |
| 无 FAIL，但存在 UNVERIFIABLE | 待人工复核 | `manual_review` |
| 全部 PASS | 通过 | `pass` |

## 常见打回原因与修复

| 发现 | 修复 |
| --- | --- |
| A1：模型未注册/已停用 | 把模型加回 `models` 并设为 `enabled=true`，或修正日志中的 `modelId` |
| A1：`catalogOnly` 被自动路由 | 把该模型从自动 `prefer` 与自动回退中移出；只在显式任务类中列出 |
| A2：不在 prefer 链内 | 修正任务类 `prefer`，或把该选择记录为 `cascade=force/override` 并写理由 |
| A3：单一模型包揽 | 检查任务类权重与模型能力；让不同任务类使用各自 `prefer`，或增加模型 |
| A4：覆盖缺理由 | 在覆盖/强制/规则路由上填写 `reason` |
| C1/C2：原地重派 | 超时先流式重试一次后换接口；429 先退避再换；不要重复派同一接口 |
| C4：重试超上限 | 限制同一步骤的重试组数量，全部失败就交给主智能体 |
