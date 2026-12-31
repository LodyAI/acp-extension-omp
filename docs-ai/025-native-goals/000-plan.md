# 025 — Core 持久目标与原生续跑：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2026-12-31 |
| **规格核对** | 2026-12-31，独立 reviewer `omp_review` 两轮核对，允许实现 025。 |
| **相关** | [Core 目标合同](https://github.com/LodyAI/acp-extension-core/blob/v0.4.0/src/session.ts)、[原生控制器](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/modes/rpc/rpc-goal.ts)、[旧候选映射](https://github.com/LodyAI/acp-extension-omp/blob/stack/omp-v2-18-review-links/candidate/v2/src/goals.ts) |

## 背景

Core 0.4.0 要求启动模型工作的目标操作归属客户端 prompt；暂停、清除可以在运行中独立请求。
19.9.1 的原生 `goal` 命令管理目标，`goal_updated` 广播持久状态。启用
`goal.continuationModes: [rpc]` 时 create、resume 能直接安排续跑；默认 profile 下
激活目标不会产生原生模型回合。状态的 `isSettled` 包含已安排但尚未开始的续跑。

## 目标

- 客户端 prompt 的 `_meta.lody.goalControl` 支持 set、resume，并在没有在线连接的冷恢复场景接受 pause、clear。独立请求
  `_lody/session/goal` 支持 pause、clear。声明两条传输各自支持的 action。
- 通过 `session_info_update` 发布经过验证的快照，支持恢复和原生工具更新。
  复用旧候选的状态与时间换算，以及变更后读回的策略，适配当前 ACP v1。
- 目标操作不能导致同一意图发起两次模型请求，不能因 RPC 已确认就报告运行完成。

### 非目标

不解析用户输入里的目标命令，不把目标元数据拼成斜杠命令，不代替 OMP 实施自动续跑或预算。
不修改用户配置、权限、MCP 或宿主的任务调度。

## 方案

1. 提议新增 `src/goals.ts`，校验两种 Core 入口、原生目标 ID、状态、计数及时间。
   丢弃非公开字段，dropped 映射为 null，budget-limited 为 limited，毫秒转秒。
   在 `src/server.ts` 为已知 Core 方法注册 `extMethod`，其他方法仍返回 method not found。
2. `src/connection.ts` 在当前会话令牌与通知队列下处理目标。new、load、resume 或 fork
   从最终精确的 `get_state.goal` 恢复快照；没有该字段不推断目标。
   核实顶层 `goal_updated` 来源，剔除畸形和重复帧，通知失败沿用已有连接清理。
3. set、resume 先占用根 prompt 槽，校验已绑定会话空闲、状态可证明、metadata 合法；
   再调原生 create、resume。读回核对相同会话、目标 ID、目标文本与状态。
   如果 OMP 开始了原生回合，或 `isSettled:false` 表明续跑待发，保持根 prompt，
   消费真实 agent_start、yielded agent_end 及 session_settled；处理读回前已完成的情况。
   只有原生没有发起工作且已核实空闲时才发送一次客户端提供的 fallback 内容。
   无法证明执行结果、已中止或发生身份冲突时不能重发，必须失败或按已证实的取消结束。
4. pause、clear 分别发送 pause、drop，核实原生返回和随后的 get 及精确会话身份。
   跟随 Lody 的冷恢复路径，二者也可携带在独立 prompt 内，复用控制方法，不运行备用提示。
   该类 prompt 在写入前取消则不发送变更；写入已提交则等待确认，不能声称已撤销。
   用短暂互斥避免目标变更和会话切换、配置、并发控制冲突；目标的运行不持有该锁。
   取消沿用 abort ACK 与原生终态。目标激活过程中收到取消时不发送新的 fallback。
5. 同步已有声明断言及根文档。开发验证使用原生 RPC、隔离 profile 和回环模型；
   对没有目标 RPC 或缺少必要结算字段的旧 OMP 不模拟目标。

## 备选与决策

只发送普通文本没有持久语义。无条件追加 fallback 会与原生续跑重复计费。
仅等待 session_settled 不证明模型运行过或成功。用原生回合与状态读回共同判断，
已持久化的目标和已经启动的工作不能自动重试或回滚。

## 验收

- 合成与真实路径覆盖元数据错误、错误会话、变更与回读不一致、暂停和清除、退出与通知失败、
  原生续跑或 fallback、并发、取消、冷恢复暂停或清除、去重和预算换算，确认无重复模型请求。
- 使用已获准的 OMP、隔离 HOME、本机模型验证默认配置与 RPC 续跑配置。
  执行 `npm run check`、构建、可复现打包与安装检查，独立审核完整变更。

## 修订记录

暂无。
