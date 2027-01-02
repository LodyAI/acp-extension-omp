# Compatibility policy

Status: repository candidate; no production OMP version is declared supported yet.

历史运行与静态审查记录的时态、引用位置及证据限制更正，见 [012.015](docs-ai/012-remaining-v1-gates/015-factual-corrections.md)；该修订不新增兼容性或发布声明。

## Core 0.4.0 接口覆盖

对照 [Core 0.4.0](https://github.com/LodyAI/acp-extension-core/tree/9fc8d81d3bcda55a731d8ceea297b195f09b3109)
的导出类型。[#50](https://github.com/LodyAI/acp-extension-omp/pull/50) 升级依赖和锁文件。适配器按 12 个请求和 6 个通知核对入口。
表中列出 16 个可声明的能力键，实际初始化仍取决于平台、客户端和原生端条件。
协议方法、会话配置和使用方式见 [README](README.md)，实测范围见 [TESTING](TESTING.md)。

| 能力 | 行为和前提 | PR |
| --- | --- | --- |
| `usage` | 终端助手消息，按 Core 记账范围累计和修正。缺失的费用保持未知 | [#47](https://github.com/LodyAI/acp-extension-omp/pull/47)、[#50](https://github.com/LodyAI/acp-extension-omp/pull/50) |
| `compaction` | 原生压缩和自动重试，保留迟到的明确结果 | [#52](https://github.com/LodyAI/acp-extension-omp/pull/52)、[#75](https://github.com/LodyAI/acp-extension-omp/pull/75) |
| `goal` | 设置和继续经提示启动工作。暂停和清除也可在运行中控制 | [#53](https://github.com/LodyAI/acp-extension-omp/pull/53) |
| `subagents` | 原生名单和运行身份经核对后，支持列出、取消和读取输出 | [#56](https://github.com/LodyAI/acp-extension-omp/pull/56) |
| `subagentEvents` | 双端协商后订阅子运行的快照、进度和输出 | [#57](https://github.com/LodyAI/acp-extension-omp/pull/57) |
| `sessionHistory` | 当前分支回放，新连接可只读同项目的本地 v3 文件 | [#58](https://github.com/LodyAI/acp-extension-omp/pull/58) |
| `forkAtTurn` | 只接受可复核的轮次切点。其他进程持有源时限于已落盘的末轮 | [#51](https://github.com/LodyAI/acp-extension-omp/pull/51)、[#59](https://github.com/LodyAI/acp-extension-omp/pull/59)、[#77](https://github.com/LodyAI/acp-extension-omp/pull/77) |
| `tasks` | 后台命令和定时提示登记。未确认触发、调度或唤醒 | [#60](https://github.com/LodyAI/acp-extension-omp/pull/60)、[#73](https://github.com/LodyAI/acp-extension-omp/pull/73) |
| `sessionActivity` | 运行、等待交互、空闲以及可唤醒的后台任务数 | [#61](https://github.com/LodyAI/acp-extension-omp/pull/61) |
| `steering` | 对当前轮使用请求通道，插入纯文本并在原生应用后确认 | [#62](https://github.com/LodyAI/acp-extension-omp/pull/62) |
| `rateLimits` | 查询及推送原生已观察到的限额。无证据时返回空列表 | [#63](https://github.com/LodyAI/acp-extension-omp/pull/63) |
| `promptSuggestions` | 协商后只转发原生编辑器建议 | [#64](https://github.com/LodyAI/acp-extension-omp/pull/64) |
| `sessionTitle` | 首轮可核实时生成标题，保留用户命名 | [#65](https://github.com/LodyAI/acp-extension-omp/pull/65) |
| `worktreeProject` | POSIX 上核对同一 Git 项目和实际文件归属 | [#66](https://github.com/LodyAI/acp-extension-omp/pull/66) |
| `mcpApps` | 双端协商及宿主 ACP 工具。支持加载、读资源、按原调用访问工具 | [#70](https://github.com/LodyAI/acp-extension-omp/pull/70) |
| `sessionArchive` | 显式配对后使用原生标题标记归档和撤销，默认关闭 | [#74](https://github.com/LodyAI/acp-extension-omp/pull/74)、[#78](https://github.com/LodyAI/acp-extension-omp/pull/78) |

标准 ACP 及其他 Core 元数据另有单次审批和表单（[#54](https://github.com/LodyAI/acp-extension-omp/pull/54)、[#55](https://github.com/LodyAI/acp-extension-omp/pull/55)）、
启动配置及布尔计划模式（[#67](https://github.com/LodyAI/acp-extension-omp/pull/67)）、回复阶段和运行提示（[#68](https://github.com/LodyAI/acp-extension-omp/pull/68)、[#69](https://github.com/LodyAI/acp-extension-omp/pull/69)）、
原生大帧和生成图片（[#71](https://github.com/LodyAI/acp-extension-omp/pull/71)、[#72](https://github.com/LodyAI/acp-extension-omp/pull/72)）。OMP 表单没有可独立回传的选项附注，
不把自定义答案当附注。未观察到原生 Cron 或 ScheduleWakeup 工具时不发这些工具标识。

现有原版工作保留了模型发现夹具（[#45](https://github.com/LodyAI/acp-extension-omp/pull/45)）、输入校验（[#46](https://github.com/LodyAI/acp-extension-omp/pull/46)）、
用量修正（[#47](https://github.com/LodyAI/acp-extension-omp/pull/47)）和原版 RPC 观察与串行对照（[#48](https://github.com/LodyAI/acp-extension-omp/pull/48)、[#49](https://github.com/LodyAI/acp-extension-omp/pull/49)）。
当前实现使用 ACP v1。原生 RPC 的分块协议与 ACP 的版本各自独立。

## Version matrix

| OMP version | Role | Required evidence | Current state |
| --- | --- | --- | --- |
| 18.2.8 | Minimum real-contract baseline for Lody #930 | initialize, new, prompt, cancel, exact load/resume, terminal ordering, restart-safe per-model usage, child failure | Real adapter with a loopback-only model; official release asset `omp-darwin-arm64` (193,484,176 bytes, SHA-256 `cf8d34a7fe6f60de1acbe74f29c82026e4c07888e9d89f7ebceeb922159e5787`). Real contract passed on macOS arm64 / Node 22.22.3; other OS targets not verified |
| 18.3.1 | Installed local evidence, not a release declaration | Real adapter with a loopback-only model; source and installed package | initialize/new/prompt/cancel/exact load/resume, missing/invalid load, native error, usage attribution, restart scope and notification-before-terminal ordering passed on macOS arm64 / Node 22.22.3 |
| 18.8.4 | Installed local evidence, not a release declaration | Real adapter with a loopback-only model; independently installed npm archive | Required cases 1–8, including the exact `initialize` capability set, passed on macOS arm64 with Node 26.10.0 and 22.15.0 at adapter commit `39d745a`; see `TESTING.md` |
| 18.12.2 | Historical evidence, former Latest stable target (2026-10-19) | Same V1 suite | GitHub release `v18.12.2` (published 2026-10-18, not draft or prerelease). Official asset `omp-darwin-arm64` (196,057,120 bytes, SHA-256 `abd9a5b0fef77f4204078e348e233faa0dd3d5d81719cf2b6a9b9478c10eee48`): smoke and contract passed on macOS arm64 / Node 22.22.3 at adapter commit `3258961`; see `TESTING.md`. Not the current target; other OS targets not verified |
| 18.12.1 | Historical evidence, former Previous stable target (2026-10-19) | Same V1 suite | GitHub release `v18.12.1` (published 2026-10-17, not draft or prerelease). Official asset `omp-darwin-arm64` (195,462,176 bytes, SHA-256 `fa41b27d434380e99b713e4f9ced0f73eb1fc0c409fdf23a57c119971d24bac5`): smoke and contract passed on macOS arm64 / Node 22.22.3 at adapter commit `3258961`; see `TESTING.md`. Not the current regression target; other OS targets not verified |
| 18.12.6 | Historical evidence, former Latest stable target (2026-10-25) | Same V1 suite plus schema/behavior diff review | GitHub release `v18.12.6`, published 2026-10-21, not draft or prerelease. Homebrew binary matched official asset `omp-darwin-arm64` (197,245,984 bytes, SHA-256 `cfbb5e38cd8f8a3be55e710700be587d287deaacdc58c9b0a661c5086bccfe58`). Smoke and contract passed on macOS arm64 / Node 26.10.0 and 22.15.0 at `51e1a04` through an independently installed npm archive; cases 5/7/9 are partly synthetic-only. See the 18.12.6 record in `TESTING.md` and `docs-ai/012-remaining-v1-gates/013-omp-18.12.6-target-review.md` for the static 18.12.2→18.12.6 review. Not the current target; other OS targets remain unverified |
| 18.12.5 | Historical, former Previous stable target (2026-10-25) | Same V1 suite | Official `omp-darwin-arm64` asset 197,113,888 bytes, SHA-256 `5e50df9879de9165d5c6df5e48bb5d038737270013cd849e189da7774fb7368b`. Not installed or tested; the historical regression row remains incomplete |
| 18.18.1 | 历史证据，原 Latest stable 目标（2026-11-09） | 同一 V1 套件及 schema/behavior 差异核对 | [官方发布](https://github.com/can1357/oh-my-pi/releases/tag/v18.18.1)，2026-11-08T00:25:06Z 发布，非 draft/prerelease。Homebrew 字节与官方 `omp-darwin-arm64` 一致：220,595,344 字节，SHA-256 `ce80099f10c5ea4367523767230cb5b920f30cc139b9cf8758c1cc4b2f1f9409`。当时的候选工作树在 macOS arm64 / Node 26.13.0 上通过 smoke/contract 和真实启动模型选择；源码身份、静态核对及证据边界见 `TESTING.md` 与 `docs-ai/018-startup-session-config/001-action.md`。不是干净 tag 或完整平台矩阵。已不是当前目标 |
| 18.18.0 | 历史，原 Previous stable 目标（2026-11-09） | 同一 V1 套件 | [官方发布](https://github.com/can1357/oh-my-pi/releases/tag/v18.18.0)，2026-11-07T01:49:16Z 发布，非 draft/prerelease。官方 `omp-darwin-arm64` 资产：220,479,632 字节，SHA-256 `0adae2a341a1e6840b00c96ce0b1c9d2e0257b1ea6782e4302e17b717a6ffb0a`。未安装、未测试；该历史回归行保持不完整 |
| 18.20.2 | 历史证据，原 Latest stable 目标（2026-11-15） | 同一 V1 套件及 schema/behavior 差异核对 | 截至 2026-11-15 为 18.20.2（[官方发布](https://github.com/can1357/oh-my-pi/releases/tag/v18.20.2)，2026-11-14T20:08:51Z 发布，非 draft/prerelease）。Homebrew 字节与官方 `omp-darwin-arm64` 一致：224,277,648 字节，SHA-256 `e2de0974ce581bfcf2044ea795c712fa240fdf8304f7bdb4b3d81b154d2b57fc`。提交 `d6362de` 的干净导出经独立安装的 npm 归档在 macOS arm64 / Node 26.13.0 上通过 smoke、contract 和 `scripts/capability-probe.mjs`；18.18.1→18.20.2 只做了 RPC 合同文件子集的静态比对，尚无独立 reviewer 核对。源码身份和证据边界见 `TESTING.md` 的 18.20.2 记录。不是干净 tag 或完整平台矩阵 |
| 18.20.1 | 历史证据，原 Previous stable 目标（2026-11-15） | 同一 V1 套件 | 截至 2026-11-15 为 18.20.1（[官方发布](https://github.com/can1357/oh-my-pi/releases/tag/v18.20.1)，2026-11-14T17:29:17Z 发布，非 draft/prerelease）。官方 `omp-darwin-arm64` 资产：224,046,224 字节，SHA-256 `2a080bfd790309001ea001140382a5850be284e984c2f8678a81a41a37e77490`。官方资产下载到隔离目录并核对摘要后，同一提交 `d6362de` 的归档在 macOS arm64 / Node 26.13.0 上通过 smoke、contract 和能力探针；见 `TESTING.md`。其他平台未验证 |
| [19.9.2](https://github.com/can1357/oh-my-pi/releases/tag/v19.9.2) | Latest stable 开发验证（2027-01-02） | 同一 V1 套件及独立能力探针 | macOS arm64 上 smoke、contract 和跨进程分叉探针通过。[可选归档](TESTING.md#可选归档复核2027-01-02)通过，尚未完成发布验收。见[分叉记录](TESTING.md#跨进程分叉交付前复核2027-01-02) |
| [19.9.1](https://github.com/can1357/oh-my-pi/releases/tag/v19.9.1) | Previous stable 开发验证（2027-01-02） | 同一 V1 套件及独立能力探针 | macOS arm64 上 smoke、contract 和跨进程分叉探针通过。见[复核记录](TESTING.md#跨进程分叉交付前复核2027-01-02) |
| [19.9.0](https://github.com/can1357/oh-my-pi/releases/tag/v19.9.0) | 历史版本复核（2027-01-02） | 同一 V1 套件及独立能力探针 | 同上 |
| Unknown/future | Probe only | Base RPC schema and each optional primitive | Do not infer compatibility from a higher version number |

## Runtime and release policy

Version strings record evidence; they do not prove protocol compatibility.
除上表中的 Core 扩展，候选分支还宣告 `sessionCapabilities.resume`、
`sessionCapabilities.fork` 和 `promptCapabilities.image`。标准 `session/load` 入口
不回放历史，暂不宣告 `loadSession`。真实合同仍直接验证该路径。

`scripts/contract.mjs` does not cover fork, images or `resource_link`. Every new
OMP target row must also run `scripts/capability-probe.mjs` against that
executable; without it, the resume, fork and image advertisements have no real
evidence for that version. The current evidence for these advertisements is a single
toolchain on macOS arm64 (see `TESTING.md`); whether that is enough to release
is a maintainer decision at the release gate.

OMP 19.9.0、19.9.1、19.9.2 可从新连接分叉仍被持有的源。需要原生 RPC v2 分帧、
精确租约和下述独立历史读取条件。Windows 和启用了归档通道的连接不走此路径。
原生 `--fork` 复制整份历史，故只接受完整、单链、末轮已结束的快照。目标模式记录、
未结清或损坏的定时登记、分支歧义及更早的切点均拒绝。新进程核验上限为 30 秒。
适配器不能锁住源进程。快照检查发现源变化就拒绝交付，原生端可能已经创建分支文件。
后续写入互相独立。未持久化的工作不会随快照迁移。

`worktreeProject` 要求可核验文件所有者且能拒绝跟随链接的本地文件后端，Windows 不宣告。
OMP 19.9.0、19.9.1 默认按仓库显示不同工作树相同相对路径的会话。
`session.worktreeScope: directory` 仍可只显示当前目录。会话仍存于执行目录的受管分组。
绝对路径须已规范化，别名按真实路径匹配。异目录须有同一 Git 公共目录和双向注册关系。
需由初始原生状态或首次原生新建证明 profile 目录。先无元数据加载或恢复的连接
无法单凭选中的文件建立信任，需要在独立连接重新指定项目。
只接受当前原生目录内、单链接、前 64 KiB 可读到完整 v3 头部的会话，按文件头复核真实 cwd。
不能跨执行目录恢复或分叉，不为项目组、自定义会话目录、已移除的工作树推测归属。
文件和 Git 注册的读回无法锁住其他进程之后的操作。

自动标题依赖与按轮分叉相同的真实历史证据。已有、已取消、来源不明或无法提取主题的
首轮不补发。标题含用户输入摘录，可能显示在共享列表，不能识别所有敏感自然语言。
OMP 19.9.0、19.9.1 的 `set_session_name` 会把标题写成用户来源，所以仅显式改名调用该命令。
宿主仍需在接收更新时保护用户已设定的标题。

按轮分叉还要求持久条目和活动分支可完整读回。实时关联限于 ready 后可核实的原生
用户及助手消息。不提供足够证据、记录过大、超时或存在歧义时，普通对话可以完成，
该轮不附切点。启动前的旧会话历史可在只读导入时单独取得可核实的切点。

独立历史读取要求进程可核对文件所有者，并支持拒绝跟随符号链接。当前只验证 macOS arm64，
Windows 不提供该文件路径。只接受当前 profile 和项目下、标准命名的单链接 v3 文件。
上限为 32 MiB、十万条记录。遇到未完整落盘、读取中变动、目录别名或分支损坏时拒绝。
热连接依赖空闲状态、精确原生 ID 和完整 `get_entries`，受原生 RPC 帧大小限制。

输入建议只来自 OMP `set_editor_text`，使用 UI 请求 ID，不推测来源回合。
原生没有提供逐条预填的会话身份时，只在连接首次直接建立的会话中接收。
冷分叉、首次建立失败后重开或换过会话的连接需要显式身份。
成功结算时以文件和原生 ID 复核。超过 16,384 个 UTF-16 码元的正文、
超过 256 个码元的 ID、无法验证的来源和空闲时的写入均忽略，无重放。

原生限额只反映当前进程 `get_state.usageLimit` 可见的 Anthropic 订阅窗口。
达到主限额后仍可能享有收尾或低优先级额度。低优先级剩余百分比单独换算，
没有该额度的重置时间。无信号、未选择会话或无匹配的过滤器均可能返回空集合。
会话激活、选模、相关原生通知和回合结束时刷新，空闲期间无轮询。
独立查询进程不能读取已有进程的窗口。当前 Lody 宿主不会把空列表写入机器额度缓存，
因此适配器发出清空快照后界面仍可能暂时显示上次数据。

运行时插入要求 OMP 的实时队列、liveSteered 和带身份的用户消息事件。
根运行开始前以及插入消息记录完成前，分别需要同票的非本地 ACK。
只对未领取的单项、队列已空且有匹配的 aborted 票据和撤回响应时确认未送达。
已经领取的项目可能已传给模型，停止会尝试取回尚未入账的消息并报告结果未知。
19.9.0、19.9.1 的 RPC 没有“仅在同一回合仍活跃时加入”的原子入口。
状态核对与提交之间仍可能发生变化。发送后失去归属时会关闭连接，不能保证外部模型尚未收到输入。
`abort_and_restore_queue` 作用于整个队列。只在最近一次快照恰有唯一匹配项时使用，
上游不支持按票据条件撤回。查看后若外部扩展并发排队，可能一并被取回。
同一连接内重复 ID 不重发，重启后无法恢复投递证明。

原生 notice 需要明确的提示回执和已开启的根运行。不能确认原生文件与 ID、
进入取消或已结算时不发。没有身份的通知限首次无歧义的会话。
循环上限提示可能在 agent_end 与 session_settled 之间出现，适配器保留该区间。
不重放过往通知或发布未知来源，扩展 notify 不在此范围。客户端可以选择不显示 info。

助手阶段取自 OMP 的 `openai-responses` 与 `openai-codex-responses` 文本块 v1 签名。
仅使用当前块。若增量缺少索引、签名证据冲突、原生阶段仅在输出完成时补上、
值为 `partial_answer` 或供应商使用其他编码，已发文本不补标。

计划选项要求 ACP 的 `session.configOptions.boolean`、OMP ready、唯一的内建 plan、
原生文件与 ID 和布尔 planModeEnabled。19.9.0、19.9.1 的命令经过原生输入钩子，
没有独立 setter。收到非本地响应、工作事件、控制超时或回读不符时关闭连接。
这不能阻止本机扩展在确认前改写命令或启动工作。切换后以原生状态为准。
原生提案对话框不带可关联的工具调用 ID，当前不能通过适配器批准。

会话活动观察原生运行、等待交互、压缩、重试和可跟踪的后台工具。
有子任务标记的压缩事件不能创建或结束父会话的压缩提示，即使标记值为空。明确指向其他请求的压缩事件也会忽略。
没有请求 ID 的压缩结束事件优先匹配同名的原生活动或选中会话时已在进行的压缩。
19.9.x 的 `get_state` 仅给出是否还有异步工作，不能据此恢复连接前的任务数。
对单次批量派发，依据工具返回后共享的进度快照计算仍在等待或运行的行。
后台唤醒被抑制时，结算会清除对应计数。活动是提示性信息，不用于判断任务是否成功。

后台任务要求根工具开始、返回时的 `details.async` 和可关联的原生进度。首次见到的
调用 ID 只授予一次归属。重用或冲突时不把输出归给新调用。会话切换和进程退出后
不恢复任务，不猜测终态。父 Stop 不保证终止命令。旧面板可能折叠含有任务描述的实际输出。
未验证 Release 1 的桌面任务面板或完整终端体验。

定时提示依据 19.9.0、19.9.1 的 `scheduled_prompts` 全量快照。
热读和主动报告依赖原生分帧协商、可核实的空闲会话与完整 `get_entries`。
冷读遵守 v3 历史文件约束。每份快照最多 1024 项，每文件至多 4096 份、
累计 65,536 项。失效、回退或改写的记录不再用来推断变化。
没有轮询或新增调度。登记的消失不证明模型启动或完成。

子代理管理依赖原生 ready、订阅、实时名单以及子文件归属。旧运行时不具备这些协议时，
即使初始化列出了适配器接口，控制请求仍会失败。旧任务面板对同名后续执行的终态合并
仍有限制。不能据此认定旧面板已通过发布验收。
双端协商 Core 运行事件还需原生 `events` 订阅。19.9.0、19.9.1 的子消息只带原生名字，
在同一连接中重复使用名字时只接受带完整归属的进度，子消息不再串流。
生命周期丢帧后无法核实遗漏的运行，本连接不再开放子输出流和记录读取。

命令应答和回合结算可能乱序。终帧先到时仍保留回合，直到收到命令应答。
本地命令在应答和已知的结算要求都满足后才复核一次会话身份。应答和结算可以在同一批输入中。
如果查询开始后成功命令又收到要求等待结算的结果，旧查询无法证明最终文件。
结算后本次请求失败，继续使用原会话前需要重新加载或恢复。
已验证的错误优先于取消，取消优先于正常完成。确认当前协议后，后续旧版结束帧不再改变结果。
结算后开始的新运行不向上一回合发送输出或记入用量。
命令被拒绝、迟到的本地命令结果无效或应答前断流时，调用方会收到失败。

Current terminal `prompt_result` frames must supply a recognized status and
boolean `sessionSettled`. A yielded result with `sessionSettled: false` does not
release request admission: the adapter waits for native `session_settled`, then
drains ACP notifications. When either field is present, a missing or invalid
status or settlement fails instead of fabricating a successful outcome.
Legacy OMP 18.2.8 frames carry neither field: a terminal `agent_end` without
`yielded` completes the prompt (`isTerminal: false` does not), and
`prompt_result.agentInvoked: false` completes a local-only prompt. An
`agent_end` with boolean `yielded` is treated as current and still waits for
the terminal `prompt_result`.
Session changes exclude prompts; a failed native switch invalidates the previous
ACP identity. Missing/empty native files fail before any switch request.

消息归属只按可观察证据隔离：在连接生命周期内保留 `message_start`、
`message_update`、`message_end` 的首次 messageId / message.responseId
所属 generation；同帧共现的两种 ID 保留相同归属和计费身份。已属旧 generation、
无当前 prompt 时已观察的 ID，以及明确
不匹配已知 native sessionId/sessionFile 的帧，不转发为当前 text/usage。
任意次 new/load/resume 后，当前 prompt 首次出现的 ID 仍正常入账，不要求先有
message_start，也不会因此关闭 RPC。若旧帧首次出现于新 prompt 中且没有可靠
session identity，其来源与正常新消息无法区别，仍按当前 prompt 处理；别名关系
尚未证实时已接收的歧义通知不回溯撤销。无关联的 legacy agent_end/session_settled
仍依赖上游顺序。本防护不证明真实 OMP
background/settlement 后绝无旧帧。归属记录随连接内不同消息 ID 数量增长，不做
会丢失旧归属证据的淘汰。

Release requires the full matrix. For Release 1 the approved matrix is the
Latest stable and Previous stable rows on macOS arm64 (user ruling, 2026-11-16:
macOS is the only hardware available for testing; see
`docs-ai/012-remaining-v1-gates/018-macos-only-platform-scope.md`). Linux,
Windows and other architectures have no real-OMP evidence and are not claimed
as supported; rows for them, including 18.2.8 outside macOS, are not Release 1
gates. A future optional-capability policy must be
based on proven RPC primitives, not a greater version number. No runtime
multi-version capability discovery is claimed by this candidate.

The adapter must not claim that a newer version is compatible solely because its
version compares greater than 18.2.8. Compatibility evidence must include the
actual OMP executable, launch arguments, profile isolation, test result, and
captured non-secret diagnostic metadata.

## MCP Apps 的兼容条件

仅协商 Core MCP Apps v1 的宿主收到 ACP 传输声明。需要当前无状态
`mcp/message` 草案的宿主实现，以及能以精确身份确认 `set_host_tools` 与
`host_tool_call` 生命周期的 OMP。旧的 `connectionId` 传输、原生 OMP 自带的
MCP 目录和其他传输不在范围内。

在 19.9.0、19.9.1、19.9.2 的默认审批配置下，`host_tool_call` 可以早于
`tool_execution_start`。先到的请求最多等两秒，工具、身份和参数匹配后才向宿主
申请本次授权。若先收到开始事件和原生审批请求，仍转交该请求并复用单次批准。
两秒期限不限制用户审批。[三版复核](TESTING.md#mcp-apps-默认审批复核2027-01-02)
使用合成 ACP 宿主，未验证 Lody 客户端的视图和服务策略。

## 可选的会话归档

普通 RPC 的 `set_session_name` 作用于当前会话，不能单独满足 Core 归档约定。
仅限[实测配对](TESTING.md#可选归档复核2027-01-02)的 19.9.0、19.9.1、19.9.2。
须显式启用，要求 POSIX 匿名双向管道、同一 profile 和项目、
冷读可验证的本地 v3 文件、256 字节原生标题槽以及可取得的原生写租约。
只接受规范的单链接普通文件，限制 32 MiB。已有标题及元数据和标记必须完整放得下。

原生写入只调用 `FileSessionStorage.updateSessionTitle`。写后核对正文和标题，
已知的部分写入在租约内最多恢复一次，未知结果不重试。原生接口原位写，
进程被中断、持续介质故障或不遵守租约的写者可能使标题无法恢复。
不保证外部搜索索引刷新、提供方隐藏会话或标记在人工改名后仍然存在。
未验证其他版本、远程存储或 macOS arm64 以外的平台。

## 进程回收限制

这些是当前关闭路径的已知边界，不是尚未实现的回收能力。不把进程树回收或 Job Object 算作支持。

- POSIX：`groupAlive()` 对进程组发信号 0（`process.kill(-pgid, 0)`），除 `ESRCH` 外都视为仍有成员。尚未 reap 的僵尸仍属于该组，`kill(pid, 0)` 对僵尸成功，因此会被误判为存活。孤儿无人及时回收时（例如容器的 PID 1 不是 init），已经死亡的组仍可能让 `close` 失败。该容器场景没有在本仓库复现。
- POSIX：组清空后，若在一次轮询间隔（25 ms）内同一 PGID 被新进程组占用，`groupAlive` 会把无关组当成仍有成员，截止时的 `SIGKILL` 可能打到该组。这是未验证的风险，不是已复现的缺陷。
- Windows：只终止已拥有的直接子进程（结束 stdin，宽限期后 `ChildProcess.kill("SIGKILL")`；第二个关闭信号同样只杀该子进程）。不终止进程树，也不回收子孙。
