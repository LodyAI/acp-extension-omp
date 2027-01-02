# OMP ACP adapter

Standalone Apache-2.0 `acp-extension-omp` adapter for a user-installed Oh My
Pi (OMP) runtime. It translates OMP's `omp --mode rpc` process into ACP. It
does not bundle OMP, inspect credentials, or persist user session data.

## Collaboration status

这是一个可运行的协作分支，不是已发布的 Lody provider，也不是 OMP 兼容性发布。
哪些 OMP 版本有真实合同证据、当前目标版本是什么，以 `COMPATIBILITY.md` 为准，
运行记录见 `TESTING.md`。
`npm run check` 中的合成回归测试不使用 OMP，
也不与任何证据行绑定；其中一项 stdout-EOF 用例和八项适配器进程用例
以及依赖本地文件身份与匿名管道的用例仅在 POSIX 上运行，在 Windows 上跳过。不修改任何生产环境的
运行时清单。

发布前，必须通过稳定版本矩阵（Release 1 的平台范围只有 macOS arm64，其他系统未验证、不声称支持）、
独立维护者审核、可复现的运行时归档、公开校验和回读以及 Lody
端到端验收。这些门禁记录在 `TESTING.md` 和 `RELEASE.md` 中。
[Core 0.4.0 接口表](COMPATIBILITY.md) 列出每项能力的启用条件和对应 PR。
当前入口使用 ACP v1，宣告 resume、fork 和图片，标准 load 能力宣告仍保持禁用。

改这个仓库的 agent 先读 `AGENTS.md`。能力与发布边界仍以 `README.md`、
`COMPATIBILITY.md`、`TESTING.md`、`RELEASE.md`、`MIGRATION.md` 为准；
`docs-ai/` 不是能力合同。

协作者可使用以下命令：

```sh
git clone --branch main https://github.com/LodyAI/acp-extension-omp.git
cd acp-extension-omp
npm ci --ignore-scripts
npm run check
npm run build
# 需要用户自行安装 OMP；不使用凭据或付费模型端点。
npm run contract
```

合并前请审核此分支；不要用它发布运行时或更新
Lody 的托管运行时清单。本分支不声称已获独立审核者批准。


```text
Lody → acp-extension-omp → 用户安装的 omp --mode rpc
```

## V1 contract

新建、加载、恢复与分叉要求绝对工作目录。指定原生会话时也须传绝对文件路径。
相对路径在启动或切换前返回 `-32602`，不改变活动身份。OMP 返回的相对文件名不能成为会话 ID。
Windows 路径需含完整的盘符根或 UNC 根。合法原值原样保留。这项检查不证明工作区授权。

The implementation currently contains the translation paths for ACP
`newSession`, `prompt`, `cancel`, `loadSession`, `resumeSession`,
`setSessionConfigOption`, and `unstable_forkSession` (`session/fork`), plus exact
native session identity and Core usage accumulation.

OMP 在 `ready` 中明确支持 RPC 协议 2、1 MiB 物理行与 64 MiB 逻辑帧上限时，
适配器协商分块输出。收到准确回执后重组大消息和历史。旧端点保留普通 JSONL，
大帧可能被原生端缩减。握手失败或数据损坏时中断连接，未完成的工作不会自动重试。
外层使用 ACP v1，原生进程使用 `omp --mode rpc`。

明确 `agentInvoked:false` 的本地完成或原生 prompt command 拒绝，在原完成边界
以单次 `get_session_stats` 核实精确原 `sessionFile`；不同或无法核实则失败并失效
旧身份，不采用返回的新文件，其他 stats 字段不参与计量，同文件时保留原结果／错误。

客户端在首次初始化的 `_meta.lody` 中提供 `mcpApps: { version: 1 }` 时，适配器才同时返回
Core 同名能力和 `mcpCapabilities.acp: true`。四个会话入口只使用 `type: "acp"`
的宿主路由，通过 [ACP 草案](https://agentclientprotocol.com/rfds/mcp-over-acp)
的无状态 `mcp/message` 请求 2026-07-28 版 MCP。忽略 stdio（包括 `lody`）、
HTTP 和 SSE 配置。宿主管理服务器、凭据和执行策略。适配器不启动 MCP 进程。

仅将模型可见并声明 `ui://` 视图的工具注册到 OMP。默认配置和 `always-ask` 均须
核实原生工具开始事件、宿主调用和一次性批准。根提示中的单次授权调用通过
`tool_call._meta.lody.mcpApp` 关联视图。只有当前会话的原始调用可用
`_lody/mcp_apps/load` 取得输入和完整结果，完成前结果为 `null`。
`_lody/mcp_apps/resource/read` 和 `_lody/mcp_apps/tool/call` 沿用原服务器，
每次应用调用都重新检查目标工具是否对应用可见。模型只收到公开文本或固定提示。
取消撤销未完成的调用。会话切换清空工具和缓存，旧 ID、子代理和历史重放不能打开应用。
保留至多 128 个调用和 16 MiB 的输入及结果，空间不足时优先移除最早的已结束调用。

新建、加载、恢复和分叉接受 `_meta.lody.worktreeProject: { version: 1, originProjectPath }`。
原项目和执行目录可为同一路径或同一仓库各 Git 工作树中的对应目录。
适配器核实 OMP 的原生仓库归组和实际会话目录，保留 ACP `cwd`。
项目路径不授予访问权限，不传入 OMP 作为新工作区。无法核实则失败。省略时沿用原行为。

只读历史走 `_lody/session/history/read`，请求只提供精确的 `sessionId`，响应前按当前分支
发送 `session/update`。现有连接只读当前空闲会话。新连接使用启动时的项目目录和同一
OMP profile，只读公开的 v3 日志，不切换会话。支持用户文字、可验证的内联图片、助手文字、
工具名、状态和成功的文本结果。跳过思维、插件数据、外部资源和原始错误。不会再次计费。
普通 `session/load` 的既有行为不变。

归档默认关闭。需要标题标记时，须自行审核仓库中的
[`examples/omp-title-marker.js`](https://github.com/LodyAI/acp-extension-omp/blob/f501eb88ad762235b8a0af2e8f24d3e668164b50/examples/omp-title-marker.js)，
将它单独放入所选 OMP profile 的 `agent/extensions/`，并仅为归档适配器进程设置
`ACP_OMP_ARCHIVE=1`。升级到 OMP 19.9.2 时，适配器和参考扩展都须更新到支持此版本的修订。
参考扩展不随 npm 包分发，适配器不会安装或启用它。
该设置会在初始化时按进程的工作目录提前启动 OMP。只有同一目录、原生身份和版本
都核对成功后，才返回 `sessionArchive: { version: 1, mode: "title-marker" }`。

先释放原会话，再在目标项目中用未激活会话的新连接调用 `_lody/session/archive`
或 `_lody/session/unarchive`。参数只有精确的 `{ sessionId }`，成功返回 `{}`。
标记只改变原生标题，OMP 选择器仍可能显示会话。撤销会还原原标题，重复同一操作不重写。
文件被占用、标题放不下标记、标记被改过或无法核实时均拒绝，不切换会话、不调用模型。

完整分叉优先在持有源会话的空闲 ACP 连接上执行。适配器核实当前文件与原生 ID 后直接调用
`fork`，避免重复激活源会话。分叉后该连接只接收新身份，原会话可以由另一连接精确恢复。
其他连接对标准文件名先查询 `get_session_lease`。源已释放或旧版明确不认识该命令时，
仍须逐字核实切换后的文件。租约不明、额外工作目录或续接文件均拒绝。

要让原连接继续使用源会话，可在同一项目另开一条尚未激活过会话的连接发起分叉。
确认源由其他进程持有、已完整落盘且只有一条活动链后，适配器先回收空闲进程，
再通过原生 `--fork <file> --session-id <uuid>` 启动独立分支。返回前核实父子身份、
完整记录、活动分支和源文件未变。适用范围见 [兼容条件](COMPATIBILITY.md)。
失败时不自动重试，也不删除 OMP 已经创建的文件。

可核实的已完成轮通过 `session_info_update._meta.lody.turnId` 给出不透明标识，
只读历史也返回同一标识。在 `session/fork` 传 `_meta.lody.forkAtTurn: { version: 1, turnId }`
可保留到该轮为止的活动分支。指定标识失效时不做全量分叉。普通 `_meta.lody.turnId`
不选择切点。源由其他进程持有时，新连接只接受完整分叉或最后一个已落盘的切点。
分叉到更早轮次须使用空闲的原连接，或等它释放源文件。

模型目录与选择走标准 `session/set_config_option`、`category:'model'`。
new／load／resume／fork 等待真实目录及最终同文件 state 后才交付配置；value 按当次
目录映射到原始 provider／id，不拆斜杠，拼接冲突拒绝。切换须核对 native Model 返回
及最终实际模型，完整配置通知排空后才响应；不确定失败失效旧身份，须显式重新准备，
不重试／rollback，也不重置计费 scope。无 model 的真实状态不发明默认 selector。

四种会话入口还消费 Core `_meta.lody.sessionConfig` version 1：`modelId` 优先于
`configOptionValues.model`，在 ACP 建立响应及首个 prompt 前设置并读回模型。省略或空配置保留
原生默认；显式模型为空、未知或配置格式错误时失败，不退回默认。未知 metadata 扩展字段忽略，
明确提供但未支持的配置选项拒绝。模型来源始终为目录中的原始 provider／id，支持没有原生默认模型
时显式选择；失败不交付可用身份，不重试或回滚。此保证不等于在 OMP 进程启动或原生 new／switch
之前原子选模，也不开放 load 能力宣告。

宿主协商标准 ACP 布尔选项，原生状态和内建命令目录均可核实时，配置列表包含
Core `plan_mode`。四个入口接受 `configOptionValues.plan_mode`，运行时使用
`session/set_config_option`（type 为 `boolean`）。先确认模型再切换计划模式，
固定命令在同会话本地完成并读回后才确认。直接输入 `/plan` 或计划中的回合结束时也会
按真实状态刷新列表。此选项不修改沙箱或审批设置，不批准计划提案。

显式标题 T1 入口仅为单个 text block 起首精确 `/rename` 后接空白与非空标题，内部调用现有
`set_session_name`，不再发 native prompt、不调用原生 card 生成或 input hook。
只有单次 stats 核实原文件、最终 `get_state` 真实读回同一精确 file／清洗后 sessionName，
才推标准 `session_info_update` 的 `titleSource:'explicit'`，随后发一条固定的确认
`agent_message_chunk`：`Session renamed to "<读回的 sessionName>".`，两条都稳定排空后完成控制 prompt；
同名也推 explicit 并确认。确认文字由适配器写出，不是模型输出，不计用量，也不写进 OMP 会话文件；
核实失败或提交前取消时不发。标题通知已送达而确认文字发送失败时，prompt 失败，不回滚已改的名称。
最终身份失败失效旧 A，明确同 A 仅名称错误则保留身份。
局部取消不发 native abort；成功通知提交后的 late cancel 只等这两条通知排空。
无参、混合内容或非 literal 形式仍走原普通路径，未知 native 标题帧不偷标 explicit。
没有双向 UI setter。

`sessionTitle` v1 为全新、未命名会话的首轮纯文本请求提取简短主题。
仅当实时消息、完整历史和空闲状态均可核实时，才在切点后单独发送一次
`session_info_update`，标明 `_meta.lody.titleSource: "generated"`。
只取单行请求的主题句，忽略已知宿主尾注，跳过来源不明的多行文本、命令、附件、
疑似凭据、分支和改名记录。用户明确设置
`PI_NO_TITLE` 时关闭。自动标题只发给宿主，不触发模型请求，也不写入 OMP。

有原生阶段标记时，助手文本按块携带 Core `_meta.lody.messagePhase`。
实时回复、已协商的子运行文本与历史回放只使用 `commentary` 和 `final_answer`。
其余文本照常发送，不附加阶段或原始签名。

助手生成图片时，适配器核对 Responses 或 Codex Responses 的生成记录和完成图片，
每张通过验证的图片用一条已完成的 `tool_call` 交付，带 Core `ImageGeneration` 标识。
只支持不超过 4 MiB 的 PNG、JPEG、GIF 或 WebP，每条消息最多 64 张。
第一张图之后暂存同一消息的后续文字以保持顺序。超过 4096 个待发块或 1,048,576
个 UTF-16 单元时只发文字。热历史沿用同一调用 ID。日志只有附件摘要时只核对分叉，
不打开附件、不回放缺失的图片。普通工具截图不作为生成结果。

`prompt` 已翻译内联图片：保留文字的双换行拼接，按原顺序转发图片
`data`／`mimeType`，支持 image-only；不读取 `uri`、不添加模型／MIME／编码
预判。`resource_link` 按块顺序翻译成一段文字 `<name>: <uri>`，和其他文字一样拼接；
适配器不读取链接内容、不校验 scheme，`file://` URI 保持宿主给的百分号编码。
会话身份与空闲检查通过后，含 `audio` 或 `resource` 等未支持内容块的整条请求返回 `-32602`。
原生拒绝后不重试纯文字。

运行中的文本插入使用 `_lody/session/steer`，沿用本次提示的配置和生命周期。
客户端为每次插入提供唯一 `steerId`。只支持同一流式根回合中的一条并发请求。
原生实际接收相符的用户消息后，适配器先发送 `_lody/session/steer_applied`，
再回答 `injected`。仅入队没有应用通知。图片、命令、忙碌或无活跃回合在写入前拒绝。
取消时优先取回属于本请求且尚未采纳的单条消息。明确未提交或已取回才回答 `failed`。
连接故障或无法证实已投递时，结果未知，禁止据此自动重新发送。

当前根回合的 OMP 工具审批会触发标准 ACP `session/request_permission`，只提供允许一次与拒绝一次。
工具 ID、原生对话框 ID 和当前会话都必须匹配。取消、超时或宿主拒答不会授权。
不转交记住选择、嵌套调用或计划文件审批。

协商标准 ACP 表单后，普通单选、确认、输入与编辑通过 `elicitation/create` 返回。
客户端同时声明 `_meta.lody.elicitation.version: 1`，且 OMP 确认 `set_ask_dialog` 后，
可在一个表单中处理多个问题。自定义答案替换本题选项。秘密输入要求 Core 支持。
HTML 表单、混合审批和无法完整表达的对话框会取消。此路径不为 RPC 模式安装内置问答工具。

有归属的运行通知通过 `session_info_update._meta.lody.notice` 发送。
保留级别及已知来源，对持久化、循环、媒体和工具等诊断仅使用固定描述。
不会把错误原文、扩展 UI 通知或命令输出当成助手回复。

目标状态通过 `session_info_update._meta.lody.goal` 发送，包括现有目标的恢复和清除。
设置和恢复通过 `session/prompt._meta.lody.goalControl` 进入，使用原生 `goal` RPC。
客户端提供一条非命令的备用提示。若 OMP 已安排目标续跑，适配器会等到原生回合结束并结算；
确认没有启动工作时才发送备用提示。运行中可通过 `_lody/session/goal` 暂停和清除，
原生状态读回一致才返回。冷恢复时也可通过 `goalControl` 执行暂停和清除，忽略该次提示的内容，
不转发给模型。开启 `goal.continuationModes: [rpc]` 时，OMP 在恢复活动目标的会话时
会自行发起续跑，早于客户端下一条控制。暂停不会撤销已经发出的请求。
旧 OMP 缺少目标或结算字段时，拒绝该操作。

未协商运行事件时，子代理启动及终态通过 `_meta.lody.task` 报告。客户端提供
`_meta.lody.subagentEvents: { version: 1 }` 时改用 `_lody/subagents/event`。
该模式下每次运行有单独的 `runId`，与列表中的 `taskId` 相同。快照说明支持的取消、进度、
公开文本流、工具状态和尾部读取。复用原生名字时无法归属的流标为 `outputIncomplete`，
复用同一记录文件时无法隔离的跨运行读取会被拒绝。

用 `_lody/subagents/list` 查本次激活中
已观察到的子代理，`activeOnly` 只保留当前原生名单确认的运行项。持返回的 `taskId`
调用 `_lody/subagents/cancel` 或 `_lody/subagents/output`。取消单个子代理不会主动停止父会话。
输出只包含公开的助手文字。可选 `tail` 为尾部的 Unicode 码点数量，取值 1 到 65536，
默认 65536。会话切换后旧 ID 失效，原生丢弃记录引用后读取会失败。

会话活动通过 `_lody/session/activity_update` 发送。每次用完整的 `state` 和
`backgroundTaskCount` 替换上一条。同一会话无需用户提示也可以从 `idle` 转为 `running`。
等待用户授权或回答时为 `requires_action`。父回合挂起时可以空闲，同时等待后台任务。
计数仅包含本次激活中可确认会触发后续处理的后台工作。活动通知不参与提示结算。

根 `bash`、`eval` 工具确认转入后台后，以 `_meta.lody.task.kind: "background"`
发送任务，后续进度与终态复用同一 `taskId`。公开文本按最新快照替换 `summary`。
父会话停止或结算后任务仍可能执行，本次会话激活期间继续报告原生结果。
命令自身取消映射为 `failed` 并注明 `Cancelled`。不提供单独终端或命令控制。

`tasks.scheduled` 只报告 OMP 持久化的定时提示。激活时报告待发项，
确认本地命令或完整回答后报告可核实的变化。读取历史时根据整个会话文件回放登记与移除。
`pending` 表示仍在登记表中，标题含预定的 UTC 时间。原生快照明确移除登记后，
以同一 ID 发送 `completed` 和移除摘要，无法区分取消和交付。提示内容不随任务发送。
RPC 模式不会启动 OMP 交互界面的定时器，也不提供创建、取消或唤醒命令。

原生自动压缩、手动压缩和自动重试通过一对标准 `tool_call` / `tool_call_update`
通知呈现，附 `_meta.lody.activity`。同一重试过程只有一个工具 ID。原生 `/compact`
可能在本地确认后才异步执行，适配器继续接收该次手动事件，不阻塞下一轮。
如果已接纳的提示成功结算时自动重试还没有结果，最多再等两秒收取对应的结束事件。
超时或另一次运行抢先开始时标记为中断，保留提示结果。原生尝试号可复用，
丢失配对后本连接不再投影重试，以免把旧结果交给下一轮。
活动不会触发新请求或重复计量，也不转发压缩摘要、重试诊断或原始错误。
活动或目标通知发送失败会关闭连接。

双方都声明 `promptSuggestions: { version: 1 }` 后，OMP 扩展写入编辑器的预填文字
可以成为 `_lody/session/prompt_suggestion`。每个成功提示只保留最后一份可信草稿，
包括空串和换行。建议由客户端选择使用，适配器不自动提交，也不将建议计入回答或历史。
需填写并返回的 editor 表单仍走 `elicitation/create`。

限额与用量分开。`_lody/rate_limits/get` 查询当前连接可见的额度窗口，
`_lody/rate_limits/update` 推送完整变化。尚无原生信号时列表为空。
会话过滤器按精确文件匹配，模型过滤器按当前 `provider/id` 匹配。
OMP 不提供可供核对的账号 ID，指定账号时无匹配。查询不会打开会话或发起模型请求。

ACP initialize advertises `_meta.lody.usage: { version: 1 }`, `_meta.lody.compaction: { version: 1 }`, `_meta.lody.goal`,
`_meta.lody.subagents`, `_meta.lody.subagentEvents`, `_meta.lody.sessionHistory`, `_meta.lody.forkAtTurn`, `sessionCapabilities.resume`, `sessionCapabilities.fork` and
`promptCapabilities.image: true`. `loadSession` stays unadvertised: the method
only switches to the exact native session and does not replay history, which
ACP `session/load` requires. The advertised set has real-OMP evidence only on
the macOS arm64 rows recorded in `TESTING.md`; it is not a production support
promise until the release gates in `RELEASE.md` pass. Future OMP versions are not assumed compatible from their
version alone.

The adapter runs OMP in RPC mode. OMP diagnostics go to stderr; ACP
and OMP RPC traffic remain separate. Transport failure and child-process exit
fail the ACP connection rather than synthesizing a successful prompt result.

计量仅取终端 assistant 消息。`usage.tokensMissing: true` 时跳过整条计量，保留以后用实测值补报的机会。
总数能证明推理包含在输出内时，先从普通输出中扣除推理分项，再交给 Core。
首次没有总数的旧帧沿用原有分项。后续补报省略总数时沿用该消息已核实的口径。
对已上报的同一消息，若修正要求下调任一分项，保留上一组计数，仍可补报费用。
这可能少计暂时无法表达的增量。缺少原生标记时无法可靠区分未知用量与零。

ACP 文本、用量、配置、标题或改名确认通知发送失败时，适配器立即关闭 RPC／ACP 连接并回收 OMP，
不等待 prompt ACK 或 native terminal；缓慢但成功的通知仍按顺序排空。

父输入正常 EOF、显式关闭与信号关闭保持原正常／按信号退出规则。未观察到正常关闭
来源的 SDK 断连、真实父输入读取错误或 ACP 输出故障先登记失败，非零退出并回收 OMP；
不靠错误文案猜 EOF。正常关闭先发生后的派生取消不误报失败，真正强制回收失败仍升级。

当前协议终态已确认 `sessionSettled: true`、但 host 通知仍在排空时，ACP
取消只等待排空，不再发送 `abort`；prompt 保留已验证的原生完成、取消或错误结果。
未结算或已发出 `abort` 的取消仍遵循原有结算与 ACK 规则。

已验证同 ID 初始 current result 的 `sessionSettled: false` 后，adapter 继续持有
ACP prompt，并吸收后续顶层真实 root `agent_end.yielded: true` 的最后 assistant
终态，优先级为 `error > aborted > completed`：error 拒绝，真实 aborted 在无 error
时返回 `cancelled`，后续 completed 不洗掉已知错误／中止。交付仍等待真实 settlement、
通知排空与适用的原 abort ACK；非 yielded 重试错误、child 包装或独立任务失败不参与。
后续错误优先级有合成回归证据。父会话已 yield 时执行 Stop，原生未报告 aborted
即可能仍以 `end_turn` 结算。此时后台任务保持独立。

Closing the ACP connection sends SIGTERM to the OMP process group on POSIX, or
ends OMP stdin on Windows. After a one-second grace period the adapter
force-terminates the owned child; on POSIX the whole OMP process group must be
gone, so descendants still in that group are killed with it at the same
deadline. If any of them survives, close fails: the adapter writes the reason to
stderr, releases what it could not reap, and exits with code 1 instead of
waiting on it (or by the received signal, below). Once OMP is confirmed gone, its stdio
gets one more grace period to drain and is then released even if a descendant
still holds the pipes. Descendants
that left OMP's process group (for example via `setsid`), and all descendants on
Windows, are not reaped. Unreaped zombies still count as group members, so where
orphans are not reaped (for example a container whose PID 1 is not an init),
close can report this failure for a group that has already died.
On POSIX, SIGTERM, SIGINT, or SIGHUP sent to the adapter first runs the same
close, then the adapter exits by that signal. A second such signal during that
close immediately sends SIGKILL to the OMP process group (the owned child on
Windows) and the adapter exits by the second signal. SIGKILL cannot be intercepted.

## Validation

Run the locked dependency graph in a clean checkout:

```sh
npm ci
npm run check
npm run build
npm run smoke
npm run contract
npm pack --dry-run
```

Synthetic regressions cover native session identity, missing files, active
session admission, native settlement, usage deduplication, cancellation, and
notification ordering. Lifecycle tests await the actual SDK connection closure
after spawn failure, unexpected exit, EOF, and malformed RPC output. They also
force-terminate a synthetic child that ignores EOF and SIGTERM, and reap OMP
before re-raising a shutdown signal. On POSIX, a freshly compiled adapter process
is also signalled directly and must exit by that signal with OMP reaped, also
when a second signal arrives during the grace period while a grandchild ignores
SIGTERM; it must
exit with code 0 after stdin EOF, also when a grandchild ignores SIGTERM and
holds OMP's pipes, and with code 1 when OMP or that grandchild survives force
termination.

`npm run smoke` covers initialize/new/load without sending a prompt.
`npm run contract` drives real OMP through a loopback-only synthetic model, in a
temporary HOME/profile without inheriting credentials. It verifies text, prompt
completion, cancellation, exact load/resume, missing/invalid sessions, native
error, usage attribution, terminal ordering, and a new usage scope after restart.

Both runners accept a built or installed adapter entry path. The contract runner
also accepts an explicit OMP executable:

```sh
npm run contract -- /path/to/installed/dist/index.js /path/to/verified/omp
```

各版本的本地证据见 `COMPATIBILITY.md`。这些证据不证明自动 compaction、任意扩展或真实提供商的质量。
剩余关卡见 `TESTING.md`。

Locally handled OMP prompts (`agentInvoked: false`) complete without waiting for
a terminal frame that will never arrive; `/help` completion is exercised by the
real contract runner. Native slash-command output and interactive extension UI
are not mapped to ACP by this adapter.

## Compatibility status

OMP 18.2.8 is the minimum real-contract baseline requested by Lody #930; it is
not the only intended supported version. See `COMPATIBILITY.md` and
`TESTING.md`. No OMP version is declared production-compatible until the
approved real-contract job records the required behavior.

## Release boundary

The adapter artifact must use a released fixed `acp-extension-core` version,
reproducible builds, immutable artifact bytes, and a public SHA-256/size
read-back before Lody pins it. OMP remains user-installed and is never bundled.
