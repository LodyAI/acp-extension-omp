# 021 — 用 Tern Surface Protocol 全量替换 OMP 的 ACP 适配链路

| | |
| --- | --- |
| **状态** | 计划中 |
| **锚点日期** | 2026-12-26 |
| **规格核对** | 未核对。先审方向与验证条件，审查通过后才进入实现。 |
| **相关** | [当前边界](../../AGENTS.md) · [跨仓归属](../../MIGRATION.md) · [现有体验底线](../012-remaining-v1-gates/017-release1-scope-and-target.md) · [真实合同](../../TESTING.md) · [Lody #930](https://github.com/LodyAI/Lody/issues/930) |

**建议让 Lody 直接承载交互式 OMP 的原生界面。** 新路径移除 OMP 专用的 ACP 握手与 `omp --mode rpc` 翻译。一个本地宿主管理一个交互式 OMP 实例，接收 Tern Surface Protocol（TSP）界面树，并从同一会话核实提交、终态和用量。迁移期间保留旧版供存量会话和显式回退使用。

**这次请评审三项决策**

1. 是否同意为 OMP 增加独立的非 ACP 入口，并与 Lody 维护者协调变更 [#930](https://github.com/LodyAI/Lody/issues/930) 的技术方向？
2. 是否接受在同一 OMP 内验证最小扩展及专用通道，缺少可靠回执时向上游申请补充接口？
3. 是否同意先在 macOS arm64 验证会话事实和权限隔离，再开发完整渲染器，最后按下文的能力对照表决定是否切换？

## 背景

用户让 OMP 跑测试，测试转入后台，接着另一项操作请求审批。用户在手机处理审批、点停止，桌面恰好重连。两端应看到同一张工具卡、同一份审批记录和一次真实的停止结果。重绘不能重复执行命令，能唤醒本轮的后台工作仍在运行时也不能提前结算。

- 当前[入口](../../src/index.ts)和[服务端](../../src/server.ts#L234-L305)用 ACP 连接管理固定工作目录的 OMP 进程。[传输层](../../src/rpc-transport.ts)按 JSONL 请求 id 配对，[会话层](../../src/connection.ts#L669-L904)选择性翻译文本、用量与终态。工具进度、交互窗口和完整界面不在这条映射里。每增加一种原生交互都需要两侧再约定一次语义。
- [Tern 官方协议](https://docs.stencil.so/tern/protocol/) 和 [OMP 的 Tern 说明](https://omp.sh/docs/tern) 给出了另一种分工。OMP 维护会话与交互，终端绘制组件、回传输入。方案依据公开协议和 OMP 发送端源码，运行时不依赖 Tern 应用或其守护进程。
- 本次核对的版本为本仓库 `6892c0c`、[OMP 源码 72e2ad2](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/package.json#L1-L4)（包版本 19.8.14）和 [Lody 源码 58fc716](https://github.com/LodyAI/Lody/tree/58fc716ee303d6373f224d031d0895bc22ea973f)。[旧矩阵](../../COMPATIBILITY.md) 的 18.20.2／18.20.1 证据限于 RPC。新方案尚无实机兼容结论。

## 目标

1. 用户继续从 Lody 建会话、连续对话、传图、选模型、改标题、恢复、分叉、停止和查看用量。工具、计划、审批和子任务直接使用 OMP 发来的语义组件，用户能看到状态变化并在允许的组件上操作。
2. 桌面和移动端共享同一会话。断线能恢复当前画面，重复输入、过时按钮和旧进程事件不会产生二次执行、串会话或重复入账。
3. 把送出输入、写入会话、原生执行结束、最后一条记录送达分开验证。只有全部必要证据齐全才把新路径设为默认。

### 非目标

首轮不改其他 provider，不兼容任意终端程序，不实现 Tern 浏览器、语音或云服务。MCP 转发、任意历史切点、独立子任务取消与后台终端控制不随卡片展示自动开放。当前 PR 不动源码、测试、依赖、运行时清单或旧计划状态。

## 方案

### 一、用一个进程承载一份原生会话

```mermaid
flowchart TB
    UI["Lody 桌面 / 移动端"] <-->|"界面快照、差量、用户操作"| L["Lody 执行端"]
    L <-->|"有版本的本地管道"| H["本仓库拟提供的会话宿主"]
    subgraph P["同一个交互式 omp"]
      T["OMP 界面"]
      E["拟议的会话扩展"]
    end
    H <-->|"PTY 上的 TSP"| T
    H <-->|"私有通道，待验证"| E
```

- **本仓库** 拟提供单独的宿主入口和随包审核的最小扩展。宿主管理伪终端（PTY）、TSP 解码、组件树、身份、操作回执、事件顺序和进程回收。优先验证独立 PTY 启动器能否把专用双向文件描述符只交给目标 OMP，禁止对外监听。宿主标准输入输出仅承载与 Lody 的本地协议，stderr 只输出脱敏错误码和阶段，禁止记录原始帧、路径、正文或环境变量。新旧二进制用不同入口，不改变现有 npm bin 的含义。
- **Lody 仓库** 负责选择 provider、安装校验、会话授权、输入去重、持久记录和视图。由执行端在 [ACP 协商](https://github.com/LodyAI/Lody/blob/58fc716ee303d6373f224d031d0895bc22ea973f/apps/cli/src/agent/drivers/negotiate-connection.ts#L411-L448) 之前按运行时类型分流。TypeScript 复用[会话操作语义](https://github.com/LodyAI/Lody/blob/58fc716ee303d6373f224d031d0895bc22ea973f/packages/shared/src/agent-domain/ports.ts#L180-L233)，Rust 从 [AgentRuntimePort 和 AgentSessionHandle](https://github.com/LodyAI/Lody/blob/58fc716ee303d6373f224d031d0895bc22ea973f/apps/cli-rs/crates/lody-agent/src/runtime_port.rs) 分出原生入口。现有类型仍含 ACP 字段，需单独设计原生能力和事件，不能把 TSP 标成 ACP v2 或交给 Custom ACP 启动。
- **OMP** 仍由用户安装。交互式启动和 [rpc／rpc-ui 分支](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/main.ts#L2695-L2708) 分离。新路径不运行 `omp acp`，不并开 RPC 进程，不下载或打包 OMP。若同一实例缺少可验证的业务事件，向上游提出最小接口需求，未解决前不切换。

### 二、从启动到第一次提交

1. Lody 在获准的工作目录锁定运行时版本和会话所有者。宿主直接传 argv 启动 `omp`，不经过 shell。先验证 [`--trusted-extension <绝对路径>`](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/docs/extension-loading.md#L134-L145) 加载固定摘要的模块。它会关闭环境扩展发现，可能影响用户原有插件和审批策略。启用前显示差异，缺必要策略就拒绝启用。该选项无法隔离其他加载源，必须验证工具及孙进程拿不到专用通道。
2. OMP 发出 `q` 查询 `hello`。宿主按[握手规则](https://docs.stencil.so/tern/protocol/handshake.html)在 DA1 应答前用 `r` 确认版本，仅协商双方支持的版本（首轮 v1）、节点、功能和流控额度，如实报告宿主名。尊重禁用原生界面的设置，不冒充 `TERM_PROGRAM=tern`。无握手、版本不合或只得到 ANSI 时，在提交前报告不支持并回收，禁止靠读屏补协议。
3. `o` 打开一份界面（surface），`f` 更新 `main`（对话）、`dock`（输入和状态）、`layer`（弹层）。身份核实前，宿主只在有界内存里隔离暂存。先到的节点、图片、历史和用量均不向客户端发送，不写日志或持久层。扩展回报的主会话 id、精确文件、cwd 和模型全部通过后才展示。若不符或超时，清空暂存、回收进程。两路到达次序必须可互换。
4. 仅在两路就绪、目标为主会话、无阻塞弹层、程序声明 `send` 且当前输入节点可编辑并标明 `sendable === true` 时，发一次 `e` 事件 `send`。等待就绪期间只持有一份待发输入，绑定当前会话代次，过期或取消即撤销。禁止拼按键、粘贴后补 Enter，禁止把回答发往提问框或正在查看的子 agent。见 [OMP 输入实现说明](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/docs/tui-core-renderer.md#L418-L456)。
5. [原生 send 只有 sf、id、text](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/wire/src/tsp.ts#L1842-L1851)，不携带宿主操作 id。隔离原型只用合成输入和本地模型。正式发送必须有同一实例提供的操作与原生消息关联。建议上游把关联 id 传到实际接纳点，或提供一次调用即可提交并返回该关联的接口。无法关联时只允许隔离验证，禁止按文本相等或时间邻近猜测。

### 三、界面如何同步

| 环节 | 拟定行为与拒绝条件 |
| --- | --- |
| 字节流 | 依据 [TSP 传输](https://docs.stencil.so/tern/protocol/transport.html) 逐字节区分 APC、OSC、DA1 与普通输出。跨读取保留半包，按 verb 与 `c` 连续拼接，`m=1` 表示未完，拼完再解 UTF-8。仅处理白名单控制序列，绝不把 PTY 原文写入聊天或作为命令执行。 |
| 界面树 | 按 [文档操作](https://docs.stencil.so/tern/protocol/documents.html) 使用进程代次、surface 实例、节点 id 定位。按帧提交 `add/set/text/splice/move/del`，`set` 的 null 删除属性，`splice` 按 UTF-16 且不得切开代理对。表单按节点声明回传 `change/action`，折叠与选择用 `toggle/select`，尺寸变化同步更新 PTY 和 `resize`。`settle` 后节点仍可改，`x` 只关闭界面。 |
| 渲染 | 对话区渲染 Markdown、代码、图片、工具、清单和子任务。输入区只保留一个可写编辑器，弹层接管焦点。工具按节点更新，后台任务可在回复之后刷新。未支持的展示内容用不可交互的纯文字占位，不支持的审批或表单禁止操作并提示原因。节点和链接只作为不可信数据，禁用脚本、外部资源、程序样式、剪贴板和自动打开文件。 |
| 顺序和背压 | 按[流控约定](https://docs.stencil.so/tern/protocol/operations.html)，指定一个在线客户端报告已绘制的最高连续帧，宿主据此向 OMP 发 `ack(sf,s)`。隐藏窗口在应用完帧后确认。无人连接时暂停确认。OMP [可重置超时额度](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/tui/src/native/backend.ts#L540-L564)，宿主仍须读 PTY、合并展示差量、限制内存。业务事件独立排队，显示延迟不得阻塞停止和回收。 |
| 重连和损坏 | 客户端断线只补已验证快照和后续差量。同名界面重开也要换代。对同一界面忽略重复帧，缺帧、非法引用或分片中断即冻结输入。[OMP 的处理](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/tui/src/native/backend.ts#L606-L637) 区分无 `sf` 的传输错误（重新同步）、`gone` 含界面 id（重开）与只含节点 id（遗忘节点）。普通局部错误无重建保证。无法在期限内核实完整树则中断视图，不补发请求。 |
| 容量和隐私 | 提议首轮上限为单片 64 KiB、合并帧 8 MiB、单图解码后 4 MiB、单会话 2 万节点、内存队列 32 MiB。实测长对话再调。图片校验类型、摘要、尺寸和归属，只保留会话内缓存。丢弃未知可选字段，越界时明确失败，禁止静默截断授权选项。 |

### 四、把界面事件与会话事实分开

以下是拟议的本地合同。Lody 与宿主用长度前缀和 UTF-8 JSON 传递消息，先协商版本，不兼容即拒绝创建会话。每条消息带会话句柄和进程代次。界面流单独标识 surface 实例、帧序号和前后版本，业务流单独排序，二者不互相推导完成状态。同一会话同时只接纳一轮输入。执行端核验工作区权限，每个操作带 `operationId`、授权主体和目标版本，只有持写权的一端能发起，换端先撤销旧写权。停止绑定活动操作，不依赖画面版本。

专用通道只允许经过校验的主会话上报事件和执行下表的有限操作。[扩展会重新绑定到子会话](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L814-L836)，按 `ctx.agent.kind === "main"` 和精确身份共同校验。禁止从 PTY、OSC 标题、会话文件解析或界面价格标签推断事实。扩展与 OMP 共享进程，若无法在受信任的加载环境下隔离文件描述符、验证来源和拒绝重复连接，则停在原型阶段。

**一份原生会话只绑定一份已验证的文件。** 允许的切换只能由宿主发起。[原生切换前](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/shared-events.ts#L40-L56) 必须先撤销输入权、隔离两路旧事件。首版换会话开新实例，拒绝原地切换。若原生操作能绕过这道检查，必须让上游提供代次边界，验证前不得开放。

| 场景 | 有依据的候选入口 | 上线前必须证明 |
| --- | --- | --- |
| 新建、恢复 | [会话管理器](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/session/session-manager.ts#L1065-L1090) 的 `getSessionFile/getSessionId/ensureOnDisk`，恢复传 `--resume <原文件>` | 新会话先确认持久化，分配路径不等于文件存在。恢复前验证归属、非空文件和 cwd，恢复后原样比对文件与已知 id。[OMP 可能跟随续写文件或分叉](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/main.ts#L1390-L1407)，任何偏移均拒绝，不创建空替代。 |
| 完整分叉 | 空闲源会话独占校验后由 [`--fork <源文件>`](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/main.ts#L1364-L1381) 启动新的独立会话 | 新旧文件、原生 id 均不同，核对新文件非空、[parentSession 指向源 id](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/session/session-manager.ts#L5726-L5734)，原会话可继续，继承的历史不重复入账。 |
| 消息提交与重连 | 复用 Lody [三种提交回执](https://github.com/LodyAI/Lody/blob/58fc716ee303d6373f224d031d0895bc22ea973f/packages/shared/src/agent-domain/events.ts#L164-L188) 的语义 | Lody 在写出前持久登记会话、操作 id 和输入摘要。相同 id、相同输入只查询既有结果，内容冲突拒绝。只有原生确认插入才报 `inserted`，确定未插入才报 `rejected_before_insert`。可能已写出但未获回执就失联，标记 `transport_ambiguous`，重连展示待核对，不自动补发。 |
| 图片、链接和命令 | [`sendUserMessage`](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/docs/extensions.md#L432-L441) 接受图文，跳过斜杠命令展开。TSP `send` 只接收文字 | 每次操作只选一个提交入口。图文和纯图片验证顺序、回执及原生拒绝，不能丢图重试。链接按 `名称: 原 URI` 作为文字，不代读文件。斜杠命令区分本地动作与模型调用。首轮拒绝可能改变身份的原生命令，无法证明安全的命令不透传。 |
| 模型和标题 | [`ctx.models.list/current`](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L681-L693) 和 [`setModel/setSessionName/getSessionName`](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L2550-L2579) | 保留原始 provider／id，沿用显式启动配置优先级，在首条输入前核对实际模型。未知值、读回漂移或无证明时拒绝。 |
| 本地动作 | 字面量 [`/rename <标题>`](../020-rename-confirmation/000-plan.md) 优先走名称 setter 和同文件读回，既不发 `send` 也不调用模型 | 按操作 id 单独记录已生效、确定拒绝或结果未知。已生效但没插入消息不能伪报消息写入或退回重排队。回执丢失只查询，不再执行，核实后只显示一次确认，零模型请求、零计费。 |
| 停止与真实终态 | [`abort()`、队列与任务快照](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L1014-L1053) 可供验证。[agent_end](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/shared-events.ts#L252-L268) 仍可能继续 | 停止只发一次，等同一操作的原生结果，明确中止才报取消，失败优先。[原生静止条件](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/session/session-settle.ts)未直接检查独立后台任务。另须证明会话切换已完成、能唤醒本轮的工作集合为空。无关常驻任务不阻塞。迟到停止保留已确认结果。 |
| 历史和用量 | [message_end](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L1545-L1554) 只通知，类型没有独立 messageId | 要求原生稳定消息 id、所属操作、最终助手消息及可用的 usage。只从最终助手用量入账，按会话、计量范围、原生消息 id 去重，按 provider／model 归属，缺 cost 保持未知。重启无连续性证据即新开范围，排除重放与子会话。Lody 按消息 id 只记一次历史，同一回复切换到实时视图时隐藏历史副本。 |
| 审批、子任务和后台 | 显示 `tool`、清单、任务卡和弹层。审批只接收[对应的 approvalId 与可答选项](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L1721-L1755) | `tool_approval_requested` 异步转交后立即返回，在 Lody 可信界面核对动作和目标。禁止用通用输入或按钮代答。过期、重复或不可答时拒绝。[`resolveToolApproval` 返回 true 仍可能被停止覆盖](https://github.com/can1357/oh-my-pi/blob/72e2ad2d61ca198791e7159b9815c37d46a2edac/packages/coding-agent/src/extensibility/extensions/types.ts#L1075-L1090)，只认匹配的 `tool_approval_resolved`。子任务只读。 |

**绘制确认与执行结果分开处理。** 第 12 帧绘制后，宿主给 OMP 回 `ack`，此时消息可能尚未插入。原生确认插入后，用户点停止，后台结果仍在返回。OMP 须报告原生终态、相关后台工作已结束，以及本轮最后一个业务序号。Lody 按序保存完截至该序号的消息、用量和控制结果后才结束本轮。缺号、超时或进程意外退出都明确标记未完成项，不把已插入改成未提交，也不把断连报成取消。

**需要上游确认的缺口**　现有公开类型没有证明可取到上述操作关联、最终消息标识和业务序号上界，也没有证明扩展可以观察所有已接纳、排队和待调度的工作。拟向上游要求在同一主会话提供带操作 id 的接纳或本地完成回执、带稳定 id 的最终消息、停止结果、后台工作归属及带最终事件序号的静止通知。不能靠空闲计时器、一次 `isIdle()` 或重复查询卡片替代。

### 五、分步交付与回退

| 次序 | 后续工作 | 允许进入下一步的证据 |
| --- | --- | --- |
| 0 · 本次审查 | 双方确认新方向、扩展影响、职责和发布条件 | 仅合入设计不改变运行时。维护者明确允许实现并记录规格核对后，先修订 [AGENTS.md](../../AGENTS.md) 的 RPC 限定和 [MIGRATION.md](../../MIGRATION.md) 的职责，按[记录规则](../README.md) 双向关联实际被替代的计划，再动源码。 |
| 1 · 可行性 | 本仓库做隔离原型，验证独立 PTY 握手、真实提交、停止、原生身份和用量归属 | 输出逐能力的版本、脱敏事件顺序和反例。业务回执或隔离缺失就列出上游缺口并停在此步，避免做完渲染器才发现无法接入。 |
| 2 · 端到端 | 本仓库交付宿主、扩展、协议夹具和干净制品。Lody 另提接入 PR，先贯通桌面新会话，再验证存量与移动端 | 两端共用同一组输入和预期状态，补同一会话跨端切换、恢复、计费、取消、交互以及客户端版本不匹配测试。 |
| 3 · 切换 | 仅对主动选择的测试会话开启，再对通过验证的版本组合开放新会话，最后退役旧入口 | 存量保留原路由。仅在空闲、文件兼容且旧进程释放后显式迁移。确认没有依赖旧入口的在用会话和制品后，另审删除旧实现和依赖、包名与分发变更。 |

**回退步骤**　关闭新会话路由，停止接纳新操作，保留执行记录，待正在执行的轮次有明确结果再释放进程组和通道。异常时先请求退出，宽限期过后强制终止进程组并标记中断，强制回收失败必须可见。只有经双向兼容验证的精确文件可重新交给旧版。无法回读的会话留在原版本恢复或只读，不改写原文件，不在另一路重放请求。发生串会话、重复执行、错误授权、错误计费或误报成功时，立即停止新接入并按上述步骤回退。

**难以撤回的动作** 包括把新记录写入历史、由新版 OMP 更新旧文件格式、删除旧制品及更改包入口。先用隔离副本验证双向读写，实际迁移前由执行机上的原生存储保留可恢复的文件及附件快照，宿主不另存会话。已发生的工具操作和费用无法通过回退代码撤销。当前 PR 不执行这些变更。

## 备选与决策

| 方案 | 取舍 |
| --- | --- |
| 继续扩大 RPC 到 ACP 的映射，或改用 `rpc-ui` | 现有接入成本低，但仍要逐项翻译原生组件与交互，无法实现整条链路替换。 |
| 直接运行 `omp acp` 或把 TSP 包入 ACP 扩展 | 保留 ACP 依赖，后者仍需改造 Lody 渲染和事件回传。 |
| 只靠 TSP、OSC 或第二个 RPC 进程补状态 | TSP 能渲染交互，但不能独自证明提交和计费。第二个进程无法证明第一份会话的活动，还会竞争原生文件。 |
| **一个交互式 OMP，TSP 加同实例的结构化事件** | 推荐。代价是需要跨仓接入、维护 PTY 制品和处理扩展兼容性，可能需要 OMP 上游配合。先验证最难取得的事实，再承诺可替换。 |

## 验收

- **当前文档 PR**　核对引用、索引和 diff 范围，运行 `git diff --check`。原有 `npm run check` 和 CI 只验证旧实现。以下均为审查通过后的计划。
- **协议夹具**　覆盖半包、跨 UTF-8 分片、粘包、乱序、重复、缺帧、嵌套弹层、代理对、节点删除重用、超限和伪造控制序列。对同一字节流在每个切分点重放，树和回执须一致。断帧、节点遗忘、界面丢失、无确认、慢屏与重连测试断言队列有界、无重复输入、旧版本操作被拒。
- **真实 OMP**　在 macOS arm64 选定并记录当时的稳定版和上一稳定版，另对旧矩阵文件做迁移验证。仅使用已提供且校验过的二进制、临时 HOME／profile、临时工作区和回环模型，无用户凭据或付费服务。按 [Required cases](../../TESTING.md#required-cases) 逐项对照新路径的等价断言，增加多轮、纯图、图文、无模型、模型切换、改名零模型调用、fork、同名错文件和并发恢复。旧 smoke／contract 继续只测旧版。
- **故障和权限**　在写入前、写入后未回执、已插入、等审批、后台、停止与最后记录在途时断开客户端、终止进程或切断专用通道。用回环调用次数、原生结果、历史条数、计量增量和进程组存活交叉核对。另测两端抢答后立即停止、子会话冒用、文件描述符泄漏和日志脱敏。
- **高风险反例**　要求恢复 A 却打开 B，互换两路首帧顺序，两端、日志和持久层均不得出现 B 的标记。改名已生效后丢回执，重连不再执行，也不退回消息队列。`isSessionSettled` 为真但本轮有待唤醒任务时保持等待，仅余无关常驻作业时允许收尾。
- **Lody 联调与发布**　两端使用同一测试会话跑开头的例子，断言只执行一次、审批只生效一次、取消结果准确、费用无重计，演练切回旧版和不兼容文件拒绝。逐行留存双方提交、宿主与 OMP 摘要、系统架构、用例结果和未验证项。发布仍依赖[独立审核和制品验证](../../RELEASE.md)，本次不发布。

## 修订记录
