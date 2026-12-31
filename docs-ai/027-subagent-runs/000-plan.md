# 027 — 原生子代理管理与 Core 事件：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2026-12-31 |
| **规格核对** | 2026-12-31，独立 reviewer `omp_review` 两轮核对，允许实现 027 两片。 |
| **相关** | [017](../017-subagent-status-by-id/000-plan.md)、[012.009](../012-remaining-v1-gates/009-user-scope-decisions.md)、[Core 事件](https://github.com/LodyAI/acp-extension-core/blob/v0.4.0/src/subagent-emitter.ts)、[原生注册表](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/modes/rpc/rpc-subagents.ts) |

## 背景

017 的原计划只考虑按原生子代理身份合并的任务面板，未获准实施。旧面板的终态不会
恢复到运行中。当前 Core 0.4.0 新增独立的运行事件，宿主 `agent-client.ts` 明确拒绝
复用已终结的 runId 来恢复授权，`history-apply.ts` 按事件 runId 路由子代理控制。
本次全量 Core 接入区分旧任务和新事件，不改变原生子代理身份，也不在旧面板捏造执行编号。

OMP 19.9.1 的 task 工具能在父工具结束后、根回合尚未结算时启动子任务。
真实回环中，`get_subagents` 仅列出正在运行的子代理，`cancel_subagent` 可单独停止
正在请求模型的子代理，`get_subagent_messages` 可在原生保留引用期间读取完成后的输出。

## 目标

1. 第一片实现 `subagents` 的 lifecycle、list、cancel、output，覆盖三个 Core 请求。
2. 第二片单独接入 `subagentEvents`，按能力协商发送快照、进度和子代理的公开输出。
3. 守住父会话、代际、工具调用、子代理与原生记录的一致性，取消一个子代理不终止父回合。

### 非目标

不执行子代理工具、加载子会话、解析私有日志、创建跨连接数据库或承诺重启后可继续控制。
不把子消息或账单算进父回合；不转交推理、任意工具参数、原始错误或文件路径。
通用后台任务、工作状态和历史回放单独交付。不把本提案当作 Release 1 面板验收。

## 方案

1. 提议新增 `src/subagents.ts`。在官方 RPC 的首帧 ready 后、会话准备时协商原生
   `set_subagent_subscription`，普通订阅 progress，支持 Core 运行事件时 events。
   对旧运行时缺失或拒绝能力显式报告不可用，不因缺少可选能力模拟成功。
   只有当前会话内已实际观察到的根 task 工具调用可引入子代理。校验顶层会话、
   parentToolCallId、原生 ID、索引和子记录文件，阻断嵌套和冲突帧。
2. 在 `src/connection.ts` 管理每次激活独立的上下文。根工具结束早于子代理启动是合法顺序。
   用原生 lifecycle 开始与终止作依据，progress 不恢复已终结的记录；使用观察时的秒时间。
   没有协商运行事件的客户端依照 012.009，以本代同一个 native id 对应同一个不透明 taskId，
   从标准工具通知的 `_meta.lody.task` 读取最新状态。旧面板 follow-up 限制仍保留。
3. `src/server.ts` 处理 list、cancel、output，限制在当前绑定的父会话。列表合并已确认
   的原生运行信息与本代已观察到的终态，支持 activeOnly。取消前重查当前原生 owner，
   不接受客户端传来的原生 ID 或文件路径。请求返回与生命周期终态独立，不制造 killed。
   对已被替换、错误代际、不可验证或已离线的关联拒绝读写。输出仅从原生已注册的
   子代理 RPC 读取，校验答复的 sessionFile，只返回有界的公开 assistant 文本尾部。
4. 第二片使用 Core `supportsLodySubagentEvents` 和 `LodySubagentEmitter`。同一子代理
   再次启动时由 Core 分配独立 runId，列表与控制认同一个运行 ID，不并发投递旧任务卡片。
   终结后不把旧 runId 的请求路由到新运行。子事件按可证明的关联发送，歧义时报告
   outputIncomplete。只标记实际支持的流类型，不从纯进度推断正文。同名再用时
   无法核实的单 ID 子事件不再转发，事件模式下同一子文件复用且无法区分运行边界时拒绝读取。
5. 输出沿用串行通知与失败清理。控制读回前后校验同代关系；切换、取消和原生退出
   不允许遗留控制触及下一会话。RPC 仅支持按 native id 取消，读回与发出取消无法原子化，
   不声称已解决上游并发切换的一切情况。

## 备选与决策

直接把原生名字交给客户端会跨代复用授权。仅看父工具结束会错过后台子任务。仅查实时表会
漏掉历史终态。选用原生 owner 核实、本代有限记录和 Core 规定的运行标识。
取消不可逆，在发出前核实身份。未观察到的子任务不自动认领，不把原始日志作为回退。

## 验收

- 本地合成协议覆盖官方帧顺序、终态单调、错误父调用、旧代、同名重启、取消竞态、
  读取边界、进度和输出隔离、通知失败、无协商和命令拒绝。
- 两版官方 OMP、隔离 profile、本机合成 task，验证完成、运行中列表、取消、
  输出尾部、原生父回合继续和真实订阅。上游没有提供的字段逐项保留限制。
- 两片分别执行检查、构建、可复现安装和独立复核；结合 #45–#49 临时验证。
  记录真实证据和未覆盖的旧面板、生产模型及发布矩阵。

## 修订记录

- 更新于 2026-12-31：实现子代理生命周期、列表、取消和输出 — 见 [002-subagent-controls.md](002-subagent-controls.md)
- 更新于 2026-12-31：实现协商后的 Core 运行事件 — 见 [003-subagent-events.md](003-subagent-events.md)
