# 022 — OMP 只接入 ACP v2：计划

| | |
| --- | --- |
| **状态** | 已核对（含第二、三步的独立 V2 候选与能力验证，未切换正式发行入口） |
| **锚点日期** | 2026-12-26 |
| **规格核对** | 2026-12-26，用户选择 #25 方向。独立核对者 review_022 复核 `9bba2b1` 的目标、非目标、备选、升级与回退、验收证据，允许实现第一步。2026-12-27，用户要求继续完成第二、三步并提交 #26。review_022 复核上述范围和第一步证据，明确允许实现独立私有单栈候选、真实 stdio 入口及逐项验证。官方版本和发布门禁继续有效。 2026-12-29，独立审核者 pr26_review 复核工作区目录等价和用量分项的范围、替代方案与验收，允许在独立 V2 候选分片实施。2026-12-29，pr26_review 核对了冷恢复时显式替换已下架模型的范围与验收，允许按原生文件、授权目录和单次应用约束实施。 |
| **相关** | [现有合同](../../README.md) · [仓库边界](../../MIGRATION.md) · [LodyAI/Lody#930](https://github.com/LodyAI/Lody/issues/930) · [备选提案 #24](https://github.com/LodyAI/acp-extension-omp/pull/24) |

## 背景

现有适配器等整轮结束才回答 `session/prompt`，恢复原生文件也不等于向客户端回放历史。ACP v2 把**消息已插入、前台已结束、整场会话已静默**分开。只改版本号会让客户端误判提交、停止和计费。

本文对照官方 [ACP v2 Preview，schema-v2.0.0-beta.9](https://github.com/agentclientprotocol/agent-client-protocol/releases/tag/schema-v2.0.0-beta.9)（`5ae7a2a5`，非 Draft 或浮动最新版）、Lody `d529a100` 和 OMP `v19.8.14`（`b5d5c078`）。这是源码对照，不是兼容性结论。**当前证据不足，不宣告 v2。**

## 目标

沿用 #930 的独立适配器和本机 RPC 边界，但把新制品的唯一协议定为 ACP v2。先证明强制合同，再按真实能力逐项开放；本提案不改变现有制品或能力声明。

### 非目标

不保留 ACP v1 入口、并行驱动或协商降级；不用 `omp acp`、TSP、PTY 或第二个 OMP 进程补证。不承诺复刻终端 UI、任意扩展或全部快捷操作。

## 方案

```text
Lody（TS / Rust 客户端、展示、每日统计）
  │ ACP v2：标准方法与事件 → 已有 Lody Core 扩展 → 经协商的专属扩展
  ▼
acp-extension-omp（握手、请求关联、状态投影、计量、进程回收）
  │ OMP RPC：命令 ↓  回执、事件与终态 ↑
  ▼
用户安装的 omp --mode rpc（会话、执行、凭据的唯一原生来源）
```

两段协议独立。OMP 通过 `negotiate_protocol` 选择的 [RPC v2 输出分片](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-frame.ts#L148-L203)只解决内层帧传输，不是 ACP v2。stdout 只走协议，诊断走 stderr。适配器不保存会话副本、不读写私有日志、不携带 OMP 或凭据。

### 第一步：先证明强制合同，任一缺口都阻断切换

[初始化](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/initialization.mdx#L86-L139)只支持 `[2]`。先读版本：缺失、非整数或超出 0–65535 报 `-32602`；0 或 1 报 `-32022`（如 `data: {requested: 1, supported: [2]}`），不启动会话。更高版本选 2，忽略无法按 v2 解析的参数。

首次成功前（含失败后）只接受 `initialize`，其他请求报 `-32600`，忽略通知，不主动发请求或通知。首个其他请求前可串行重复初始化，失败保留上次成功结果；之后再初始化报 `-32600`。`capabilities.session: {}` 已承诺下列[整组方法](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/initialization.mdx#L222-L234)，不能靠省略 resume 标志绕过。

**提交与停止**（[插入、忙时提交与幂等](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/prompt-lifecycle.mdx#L353-L501) · [取消](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/prompt-lifecycle.mdx#L1278-L1294)）

基线输入必须支持 `text` 与 `resource_link`。未宣告或不理解的内容块在插入前整请求报 `-32602`，不读取链接、不删块重试。

| 要证明的行为 | 证据缺口与责任 |
| --- | --- |
| 插入后立即返回 `messageId`，并以同 ID 发 `user_message` 或 `user_message_chunk`，二者可交换先后。同文两次插入须用不同 ID。插入前拒绝无回显；插入后失败走状态，不能改判请求失败。 | OMP [`prompt` ACK](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2542-L2567)只证明接纳，可能仍在队列；[`messageId`](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/events.ts#L1-L49)只保证进程内唯一。需上游把请求 ID、真实插入位置、稳定消息 ID 与历史条目关联；不得按文本、时间或到达顺序猜。 |
| `idempotencyKey` 缺省或 `null` 不去重；否则须为 1–255 字符的区分大小写字符串，非法报 `-32602`。同会话同键在途合并；接受插入前撤回则全回 `-32800`，失败不占键。插入后返回原 ID，不再执行。 | 需 OMP 在插入时可靠记录并可查回键与 ID。保留消息期间跨连接、重启认键；仅实时消息至少认到本连接会话不再活动。断线丢响应属于结果不明，回放缺失不证明未插入；不自动重发、不去键重试。 |
| `running` 或 `requires_action` 也接收 prompt；不能仅因忙拒绝。按接收顺序暂存，未插入不回成功。`session/cancel` 停前台并撤销此前未插入项（`-32800`），不撤回已插入消息、不波及之后的提交或已列后台。 | 适配器按会话串行控制插入边界，逐个取消相关审批和交互请求；客户端单请求 `$/cancel_request` 是尽力撤回。上游需证明插入与停止的先后、原生 `abort` ACK 和真实终态；[普通 abort 不负责撤回整个队列](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2590-L2613)，不能按文本撤回。 |
| 前台开始发 `state_update(running)`，等用户操作时标 `requires_action`，继续发 `running`。先排空本轮更新与用量，再发 `idle`；真实中止映射 `cancelled`，失败映射 `error`。取消完成的 idle 先于新前台执行。 | [`prompt_result.id` 和 `sessionSettled`](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/frames.ts#L40-L57)分别关联请求结果和整场静默。不能等 `session_settled` 才报前台 idle，也不能因 idle 释放仍会唤醒的会话。需原生前台边界、后台归属与再唤醒证据。 |

[命令](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/slash-commands.mdx#L150-L163)也是提交。未列入 `availableCommands` 的 `/rename` 等必须是普通文本；[OMP 在 ACK 前就可能执行内置命令](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2378-L2405)，无原生隔离证据就阻断切换。已开放命令在 new/resume 返回完整列表。`agentInvoked:false` 不等于插入；仅对已核实执行和原文件、原生未留存的本地命令插入实时消息并同 ID 回显。从空闲执行也须 `running → idle`，回放不重执行。

**会话与恢复**（[列表](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/session-list.mdx) · [生命周期、回放与关闭](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/session-setup.mdx#L46-L471)）

- `session/new` 返回经核实的非空持久 `sessionFile` 原值作为 `sessionId`；`session/resume` 只打开同一文件，缺失、替换或无法核实就失败，不新建。两者都拒绝相对 `cwd`（`-32602`）。精确路径不是授权：切换前核实工作根与访问权，直接指定另一工作区未授权的有效文件也不得切换、回放或影响原活动会话。
- `session/list` 只列授权根会话，验证绝对 `cwd`、过滤、空结果及无效游标。上游需提供可信目录；[当前树和增量条目](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/commands.ts#L135-L151)不是会话列表，不能扫描私有目录或恒返空表。
- `replayFrom` 缺省或 `null`：不回放、不发标记。`{type:"start"}`：暂存实时更新，按当前分支回放全部保留历史；从头重放分块前按原 ID 清空对应字段。根和每个已公告子会话各自恰发一次 `replay_complete`，空历史也发；未完成的不发，未知游标报 `-32602`。
- 标记后才能释放该会话的实时更新。两种模式均在成功响应前补齐后台对象并同步当前 `state_update`。首次恢复在响应前仍未激活，标记后抢发 prompt 也报 `-32002` 并带 `data.sessionId`。在活动会话重复回放，验证工作不中断、历史与实时流按原 ID 在同一切点续接，不重不漏。
- `session/close` 不等于删除或只发 abort：取消待插入项、权限与交互请求，停止前后台并释放资源；若中止前台，最终更新和取消 idle 先于关闭响应，此后不再推送。[RPC 命令表](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/commands.ts)没有专用 list/close；需上游证明单进程内关闭、会话隔离与重开。RPC EOF、坏帧、子进程退出或通知写失败使在途工作失败并回收进程，不伪造终态、不翻转已确认的插入。

若仅失去前台可观测性而 ACP 仍可写，报 [`unknown`](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/prompt-lifecycle.mdx#L1120-L1128)，不据此结算；单纯静默不触发。传输故障仍按上述失败路径关闭。

**Lody 接入门禁**（不是 Preview 新增的必选方法）：

- [TS 协商](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/negotiate-connection.ts#L451-L523)和 [Rust 握手](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/handshake.rs#L323-L385)有 v1 缓存与回退。Lody 须为此制品隔离缓存、禁用降级及恢复失败转新会话。[TS 提交](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/v2/v2-driver.ts#L534-L557)和 [Rust 插话](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/mod.rs#L1286-L1338)均有特定拒绝后去键重发分支；[Rust 普通提交](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/mod.rs#L1844-L1855)未显式带键。双端须对齐键、回执、回显、停止和回放，不能只验握手。
- [Rust 在 Opening 过滤内容并有条件处理 idle](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/reader.rs#L698-L726)，[状态映射](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/router.rs#L219-L231)未列 `unknown`。双端验证标记后、恢复响应前的实时文字与工具只展示和保存一次；`unknown` 撤销已确认活动显示但不结算。让 idle 早于提交响应，分别带/不带 `stopReason` 并重复 idle，仍须关联 `messageId`、只结束一次、可继续提交。
- [TS](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/v2/v2-driver.ts#L379-L383) 和 [Rust](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/extensions.rs#L382-L386) 把 v2 视作支持插话，Rust 还把成功响应当作 `Applied`。须先关掉这一假设：插入成功、下一轮才执行时，不能显示本轮已采纳或重复发送。
- Rust [缺省允许 stdio](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/handshake.rs#L199-L205)，且[内置 `lody` HTTP 有例外](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/handshake.rs#L464-L508)。同时配置内外 stdio 和内置 HTTP，用合成令牌验证双端 new/resume 线上没有服务器、请求头或令牌；直接注入不支持的传输须拒绝，不降级、不新建。

**每日用量**（Lody 产品硬门禁）：

- [标准 `usage_update`](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/prompt-lifecycle.mdx#L873-L902)是可选上下文与累计费用，不是日账。仅取[终端 assistant 的 `message.usage`](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/content.ts#L84-L146)，按消息去重、按原 provider/model 经 `SessionUsageAccumulator` 送[已协商的 Core usage](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/extensions/lody-extensions.ts#L98-L146)。缺 cost 保持未知；`tokensMissing:true` 即使数字全零，token 和费用仍均未知，必须与真实零区分。无可信恢复则换 scope，历史不重计，标准和扩展不相加。
- [TS](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/lib/usage/usage-tracking-service.ts#L92-L114) 和 [Rust](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/runtime/src/session_usage.rs#L636-L656) 会合并待发送快照。拟按终端消息完成时刻、Lody 约定的账本时区分日，不按上传时间。固定 UTC+8 夹具：同 scope 的模型 A 在 23:59 用 3、B 在次日 00:01 用 5 个 token；延迟到 00:02 落库，再断线、换 scope 和回放，独立预期仍是首日 A=3、次日 B=5。缺可信时刻或增量就阻断。

### 第二步：替换入口，迁移基础体验

规格另经核对且第一步有证据后，锁定与快照互通的 SDK 和已发布 Core。在 [server.ts](../../src/server.ts) 切换唯一 ACP 入口，[connection.ts](../../src/connection.ts) 分离提交、前台活动、全会话结算，[rpc-transport.ts](../../src/rpc-transport.ts) 保持内层传输隔离。先写反例，再逐项迁移，未证实的可选控制关闭。

| 能力 | 现有依据 → 开放条件 |
| --- | --- |
| 工具、Diff、思考 | [工具事件](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/events.ts#L44-L83)按调用 ID 投影 `tool_call_update`；仅有真实结构化变更才发 Diff。可公开思考与答复分流，不展示隐藏内容、签名或原始载荷。 |
| 审批与提问 | [原生 select 的 approval、toolCallId 与取消](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/frames.ts#L177-L245)是候选。权限走 `session/request_permission`，提问另验 `elicitation/create`；选项、对象、超时和撤回须一一对应，迟答无效，不能默认批准。 |
| 模型 | 返回选项就支持 `session/set_config_option`，不能只因忙拒绝；核对目录、实际模型与生效轮次。[初始配置](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/session-config-options.mdx#L514-L635)须另证 `session/options` 不建会、不改会话；格式错误拒绝，合法但不可用的值忽略并返回实际值，恢复时在回放前应用。 |
| 图片、标题 | 重验纯图片、图文混排及基线 `resource_link`。`set_session_name` 同文件读回后才报标题；旧 `/rename` 不证明支持非活动会话的 `session/set_title`。 |

[TS](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/v2/v2-driver.ts#L383-L409) 与 [Rust](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/handshake.rs#L630-L671) 可双写配置。以标准字段为准，只应用一次，未协商的旧 `_meta` 不生效。双端遇到字段冲突、无选项能力或模型下架，若首轮前无法确认显式目标模型，停止交付，不向意外模型发请求。

### 第三步：逐项验证协作和专属能力

| 能力 | 取舍和未验证项 |
| --- | --- |
| Plan | [`todo_updated` 与工具结果](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/events.ts#L185-L188)可作候选；验证稳定 `planId`、整体替换和移除后再发 `plan_update` / `plan_removed`。显示计划不等于能切模式、审批或执行。 |
| 子任务 | 原生订阅和快照须证明父子身份、复用与回放边界，再发 `subagent_update`。[`cancel_subagent` 是硬终止](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/commands.ts#L189-L200)，不宣告只停子前台的 cancel。仍须验证[父级取消传播](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/subagents.mdx#L391-L428)：停止等待中的后代，保留各级已列后台；关闭根则停全部后代并撤销其待答请求。 |
| Steering、后台 | 忙时提交不保证本轮采纳。`steer` 入队不算已应用；需原生应用回执和 Core 协商。后台可唤醒不等于有任务清单；证明归属后先报对象，再在每次状态中给完整 `background` 快照，未知不是空表。终端输出、定向停止另验。 |
| Goal 与会话树 | `goal` 先对齐 Core 的设置、暂停、恢复和清除语义；`get_tree` 读树，`navigate_tree` 移动同文件叶节点，原生 fork 创建新文件。[本版标准方法](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/schema/v2/meta.json)不含 `session/fork`，新制品默认关闭旧 full fork，另行协商验证，历史切点不随之开放。 |
| Advisor 与 Loop | [Advisor 状态](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/wire/state.ts#L193-L210)与 `loop_updated` 不证明可控。仅在标准和 Core 都无法表达时，另审带版本的专属扩展；未证明原生控制与双端协商，不用斜杠命令模拟。 |

MCP 策略在 Lody。即使 RPC 有 `set_host_tools`，也不证明端到端授权、路由和取消。没有协议证据及已审查的 Core 能力，不做 host-tool 桥、不转发配置、不宣告 MCP。Lody 不下发服务器，v2 对未支持的传输按[规范](https://github.com/agentclientprotocol/agent-client-protocol/blob/5ae7a2a51d74f0856c2d4264db21bd23ef3c93fd/docs/protocol/v2/session-setup.mdx#L624-L630)报 `-32602`，不能沿用旧入口的静默丢弃。

## 备选与决策

- **选单栈**：保留 #930 的 RPC 归属，不沿用其 V1 作为新协议入口。双栈能照顾旧客户端，却要长期维护两套提交、取消和回放语义，降级还会掩盖证据缺口。
- **不选 #24 的原生 TSP**：交互组件更接近终端，但界面确认不能证明插入、结算或账单，还要引入 PTY 和受信扩展。这里接受部分 UI 缺失，换取单一可验证的消息链路。
- **破坏性升级**：v1-only 客户端不能使用新制品。切换前不满足门禁就不切；切换后若出现错会话、丢回执或重账，先停接单、隔离歧义提交、排空或明确终止在途工作。仅在旧客户端与旧制品已验证、摘要可核且原生文件兼容时，由维护者显式重新固定旧组合并重连；否则停用。不得在线换协议或重试 prompt。

## 验收

1. **先证伪**：用隔离 HOME/profile、用户已安装的指定 OMP 和无凭据回环模型，比对脱敏 RPC 与 v2 事件序列。覆盖同文并发、入队后撤销、插入前后断线、同键跨重启、无键歧义、本地命令、审批中停止、停止后新提交、前台 idle 后后台再唤醒。逐项标记上游缺口，不能用合成成功代替。
2. **再验基础链路**：迁移合成用例及真实 runner 后运行 `npm run check`、`npm run contract`。逐条对照 [Required cases 1–9](../../TESTING.md#required-cases)：旧 load/resume 改验精确恢复与回放，旧整轮响应顺序改验前台更新与用量先于终态，插入回执不等终态。注入错文件、空/截断回放、回放中增量、关闭竞态、跨日多模型、重复用量、缺 cost、启动失败、坏帧、EOF 和异常退出。旧 CI、smoke 或旧矩阵均不证明 v2。
3. **能力与矩阵**：迁移[独立能力探针](../../scripts/capability-probe.mjs)，逐行覆盖[批准矩阵](../../COMPATIBILITY.md#runtime-and-release-policy)，验证 fork 关闭、恢复、图片、链接及各项开关和失败路径。按[记录要求](../../TESTING.md#required-test-record)分开记录真实与合成证据。
4. **联测和切换**：Lody 负责 TS/Rust 同轨迹联测、客户端、provider 注册、运行时解析、manifest 和 MCP 策略，验证 v1 拒绝、无回退、无重复执行、每日账一致及离线回退演练。经独立审核、可复现制品及[公开字节回读](../../RELEASE.md)后，才由 Lody 按集成顺序更新 manifest。

## 修订记录

暂无。

- 更新于 2026-12-26，第一步加入独立合同验证，发行切换仍被阻断。见 [002-contract-evidence.md](002-contract-evidence.md)
- 更新于 2026-12-27：[单独打包 V2 候选](003-v2-candidate.md)，迁移基础体验并独立验证协作能力。 — 见 [004-collaboration.md](004-collaboration.md)

- 更新于 2026-12-29：核对 V2 的工作区目录别名及精确文件身份 — 见 [005-workspace-paths.md](005-workspace-paths.md)

- 更新于 2026-12-29：按 Core 定义拆分总输出与推理用量，避免重复计数 — 见 [006-output-usage.md](006-output-usage.md)

- 更新于 2026-12-29：冷恢复时在切换原生会话的同一条命令中应用经核实的显式型号 — 见 [007-cold-model.md](007-cold-model.md)
