# 029 — 原生后台任务和会话活动：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2026-12-31 |
| **规格核对** | 2026-12-31，独立 reviewer `omp_review` 两轮核对，允许实现 029 两片。 |
| **相关** | [012.007](../012-remaining-v1-gates/007-r-ux-contract.md)、[012.009](../012-remaining-v1-gates/009-user-scope-decisions.md)、[027](../027-subagent-runs/000-plan.md)、[原生工具记录](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/session/transcript/tool-execution.ts)、[Core 会话合同](https://github.com/LodyAI/acp-extension-core/blob/v0.4.0/src/session.ts) |

## 背景

012.009 缩减了 Release 1 范围，排除后台终端。当前任务要求逐一补齐 Core 接口。
本计划针对协作分支的后台任务报告和活动级别，保留既有结算合同与首版验收范围。
不以开发分支的能力位改变发布目标。Lody 的 claude-subagent-task.ts 读取任务元数据，
sessionActivity 则由 drivers/extensions/lody-extensions.ts 作为 advisory 快照处理。

原生 19.9.1 的真实 bash 测试把一个只读本地命名管道的合成命令保持到后台。
工具返回时 details.async.state 为 running，父回合可以先给出 completed/false。
放行管道后收到更新和 completed，再由后台结果唤醒根会话。另一组在放行前执行 abort，
根会话已 settled，命令仍可完成并发更新。不能把停止父回合当成停止命令的证据。

## 目标

1. 第一片实现 `tasks.background`。报告原生 bash、eval 的实际后台运行、公开输出与终态。
2. 第二片单独实现 `sessionActivity` 通知。报告根会话是否工作、是否等待交互，
   以及能唤醒根会话的可见后台工作数量。观察没有开放 ACP prompt 的原生运行。

### 非目标

不创建终端、不重执行命令、不提供任务取消或自建调度器。不支持未经证实的 scheduled。
不修改 Lody 自身 UI、MCP、用户配置或归档，不承诺展示完整进程日志。
不将运行状态当作计量或结算证据。不合并后台工具与原生子代理的执行身份。

## 方案

1. 提议新增 `src/background.ts`，在 [连接](../../src/connection.ts) 的根会话和激活代下
   管理工具归属。只接收可证明的根工具开始和匹配的 tool_execution_end。
   必须明确有 result.details.async、正确的 type、非空 jobId、running 状态。
   普通前台工具及仅有进度的调用不生成后台任务。子代理仍走 027。
2. 跨越工具返回的进度来自 tool_execution_update.partialResult。更新必须同时匹配工具、
   调用与 jobId。考虑运行结束与工具返回同一批次或先后的情况。每次原生任务用单独的
   不透明 taskId，首次发标准 tool_call，后续同 ID 的 tool_call_update。
   只读公开 content 的文本快照，覆盖而不拼接。如果没有新内容，保留上一快照。
   避免暴露原始命令参数、私有字段和失败诊断。成功为 completed，失败或取消为 failed，
   原因使用固定短语。终态不能重开。允许已知任务在父提示结束后继续更新，直到原生终态
   或绑定被撤销。对同名重用、冲突、未知或跨会话的消息不猜测归属。
3. 核实另一片的数量语义。按原生 job 管理后台 bash、eval，以及由 task 派发且能唤醒
   会话的后台工作。使用原生 jobIds 与单 jobId，不把同一项按工具和子代理重复计数。
   终态不重开；同一 task 批量派发时考虑官方集合与进度。原生 settled 表示当时没有需等待的
   唤醒，不把 suppressed 的运行继续计入唤醒数，也不把 settled 写为任务终态。
4. 在 [服务](../../src/server.ts) 发布 Core `_lody/session/activity_update`，按
   `agent_start`、实际 yield、结算、原生压缩与重试及 [对话框](../../src/dialogs.ts)
   的未决交互更新。等待用户优先，多个未决项须全部解决才复位。没有会话绑定不得广播。
   已激活的会话可以接受自发回合的真实事件。只有状态或数量改变才通知，切换和进程
   退出清理旧关联，不把状态带入下一次激活。
5. 使用原有序列化通知通道；失败关闭 RPC。原生无 ID 的结算仍只适用于既有提示协议。
   不通过后台任务成功或级别变化推断提示成功、停止或失败。

## 备选与决策

按工具名或工具返回即完成会把长任务错误关闭。重放命令与自动杀进程有不可逆副作用。
采用原有事件只读观察。原生只交付部分任务细节，无法核实的工作不归属或冒充完成。
保留任务面板可能折叠包含描述的输出这一宿主限制。

## 验收

- 合成测试验证前后台分离、早到终态、同一任务的文本替换、交错与重用、迟到更新、会话
  变更、工具和子代理去重、对话框、无提示的回合、通知顺序、回传失败及父回合结算。
- 用两版官方 OMP 与回环模型执行一次性审批的临时管道命令，核实后台与真实终态。
  另测停止父回合后的事实，不承诺原生未提供的单任务停止。验证子代理和审批活动。
- 每片执行检查、构建、可复现安装和独立复审，联合原有 PR 验证合同。记录 UI、
  调度、平台和发布门禁的证据限制。

## 修订记录

- 更新于 2026-12-31：根工具的后台任务报告 — 见 [002-tools.md](002-tools.md)
- 更新于 2026-12-31：会话活动和唤醒计数 — 见 [003-activity.md](003-activity.md)
