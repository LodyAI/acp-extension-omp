# 041 — 投影 OMP 已登记的定时提示：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2027-01-01 |
| **规格核对** | 2027-01-01，独立 reviewer `contract_review` 两轮核对，允许实现 041。 |
| **相关** | [Core](https://github.com/LodyAI/acp-extension-core#capabilities)、[OMP 原生调度器](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/session/scheduled-prompts.ts)、[RPC 顺序](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/modes/rpc/rpc-compat.ts)、[Grok 适配器](https://github.com/LodyAI/acp-extension-grok/blob/main/src/session-events.js)、[028](../028-history-cuts/000-plan.md)、[029](../029-background-activity/000-plan.md) |

## 背景

Core 的 tasks.scheduled 通过标准 ACP 工具消息报告登记项的生命周期，没有请求方法。
OMP 的 /schedule 由交互模式启动计时，RPC 恢复不会自动执行它。原生调度器的
scheduled_prompts 自定义项按写入顺序保存全部待发提示。最新快照属于整个文件，
不同于只取活动分支的对话。原生取消和已交付都会移除登记，不能据此推断模型执行。

## 目标

- 声明并交付 Core 的 scheduled 任务生命周期，保留已有的 background 和 subagent 行为。
- 在已核实的会话入口、当前会话和历史读取中报告原生登记或移除。
- 只读已存在的证据。保持文件身份、消息分支、通知顺序和空闲语义。

### 非目标

不替用户创建任何任务。不启动定时器、交互界面或模型，不恢复过期任务。
不提供创建、取消或列举的命令，不冒用 CronCreate、CronDelete、CronList 或
ScheduleWakeup 工具标识。不把 /loop、目标、bash 或一般工具当作定时任务。
不推断移除原因、开始时间或执行结果，不传出提示文本、原生日志或路径。

## 方案

1. [历史](../../src/history.ts) 在验证完整日志结构后，向定时任务投影提供文件级
   自定义记录。普通对话、切点和分叉仍只使用活动链。校验 nextId、非空提示、
   唯一编号、时间、连续快照中未变的登记身份、单调分配和明确移除。
   拒绝无效、过大、重复、重用或回退的证据，不根据缺失记录发出终态。
2. 参考 Grok 对 removed 的表达，每项首次登记发 pending 的 tool_call，
   后续有效全量快照明确移除时发同 ID 的 completed 工具更新，摘要明确仅为已移除。
   用文件、编号和登记时间派生不透明 ID，标题只给出预定 UTC 时间。
   不发 in_progress，不计入 backgroundTaskCount，不改变模型用量。
3. [连接](../../src/connection.ts) 在 v2 协商成功且会话空闲时使用有界快照。
   激活只报告当前待发项。成功的本地命令后和已核对完整回答时复用或补读快照，
   在同一会话内仅发布已验证的新增变化。以原生 ID 和完整文件复核归属。
   旧端点、忙碌状态和不完整读取不发布猜测。附加查询不得重试提示或改变原生结算。
   正常通知仍须排空，宿主拒写时按既有连接失败路径处理。
4. 独立的历史读取按原生登记顺序回放完整变化，不改变实时活动，也不重复计费。
   冷读只使用现有 v3 文件边界。分叉得到自己的 ID，不向其他会话移植计时器。
5. 更新 [握手预期](../../scripts/expected-lody-capabilities.json)、文档和验收证据，
   不放宽既有能力门禁。

## 备选与决策

- 在适配器补一个调度器会改变原生发送语义，可能让冷恢复触发用户未要求的模型调用。
- 仅看当前分支会复活已在其他分支移除的登记。只看最后一份也不能证明移除。
- 不以文本查找后续用户消息。模板、改写或同文输入都可能导致错误归因。

## 验收

- 合成套件覆盖激活、去重、移除、非活动分支、损坏、上限、重放、过期、
  切换、空闲与归属复核、通知失败、旧端点以及没有额外的模型请求。
- 官方 macOS arm64 OMP 19.9.0 和 19.9.1 在隔离 HOME 用合成扩展写原生格式
  快照，核对 RPC、落盘、实时、热读、冷读和恢复。没有实际定时发送。
- 类型、全量测试、构建、打包安装、已有 PR 组合和本机真实回环合同。

## 修订记录

暂无。
