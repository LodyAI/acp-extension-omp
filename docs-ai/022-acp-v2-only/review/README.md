# #26 配套补丁审阅说明

**只改适配器可以保留基本对话和流式输出，无法在现有两端兑现 [#25](https://github.com/LodyAI/acp-extension-omp/pull/25) 的全部保证。** 这里附上两份联测时使用的原始补丁，供分别评估接口与改动范围。它们不会在安装、构建或启动适配器时执行，不进入 npm 包。两个目标仓库都没有收到提交。补丁是一种可验证的实现，具体接口仍可调整。

| 补丁 | 对应仓库及精确基线 | 建议优先审阅 |
| --- | --- | --- |
| [02-oh-my-pi.patch](02-oh-my-pi.patch) | [oh-my-pi 19.8.14 · b5d5c078](https://github.com/can1357/oh-my-pi/tree/b5d5c0788df0edc83b960a1765eae2158de9b53e) | `rpc-submissions.ts` 的插入与查重，`rpc-mode.ts` 的会话绑定和终态，`session-manager.ts` 的原生日志，`openai-completions.ts` 对缺失用量的处理 |
| [03-lody.patch](03-lody.patch) | [Lody · d529a100](https://github.com/LodyAI/Lody/tree/d529a1007de0fb8316498d461b497c9d8c296c66) | TS 和 Rust 的握手、恢复、回显与回执关联，首帧前断线时的重试策略，后台回收和按完成时间记账。未注册新 provider 或更新托管清单 |

## 第二、三步联测

本页两个补丁都是相对表中原始基线的完整改动。使用新文件前请先退出旧联测进程，
在独立干净检出上重新应用。不要叠加在 [第一步版本](https://github.com/LodyAI/acp-extension-omp/tree/a73837f167ff6ea3c836d161d1d414469ce688a8/docs-ai/022-acp-v2-only/review) 上。

- OMP 侧增加只读配置预览、持久化标题、图片槽位、单选问题、直接子任务的原生归属与 Goal 提交。
  审查时重点看 `rpc-workspace.ts` 的非活动会话操作、`rpc-children.ts` 的父实例检查、
  `rpc-submissions.ts` 的去重、目标变更时机与后台退出凭据，`rpc-history-pages.ts` 的分页快照，另核对 wire 生成物。
  Rust SDK 的初始 `ReadyEvent` 对未握手字段保留未知。生成代码回归时还发现两处上游测试夹具已落后于协议，
  Rust 文本回显检查漏了 `Audio` 分支，Python 的缓存预热事件缺少必填的 `method`。
  这里补齐用例并断言相应方法，保留原解析器的严格要求。
- Lody 侧补充 TS 和 Rust 同一规则的表单接收条件、Goal 能力协商及 Rust 根计划替换、
  迟到移除保护。两端关闭未协商的子任务取消。补丁没有新增 provider 或修改运行时 manifest。
- 在本机安装 [V2 私有候选](../../../candidate/v2/README.md)，分别将 TS `AgentClient` 和 Rust
  `StdioAcpSession` 的 stdio 流接到真实 bin。每端新建后重启恢复，两次连接都指定同一合成视觉模型。
  每端 10 个不同的提交键得到 10 个不同的插入 ID，1 次回放、1 次停止、2 次关闭。
  问题选择、计划创建和更新、清空、Goal 暂停与恢复均通过，两端各产生 16 次本机模型请求。
  计数包含工具执行后的续轮。客户端运行在临时目录，未使用真实 provider 或用户密钥。

详细边界见[基础体验](../003-v2-candidate.md)及[协作实验](../004-collaboration.md)。

## Tern 如何提交消息

1. [Tern 对 OMP 使用原生界面，另有独立的 ACP 聊天路径](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/docs/src/guide/agents.md#L12-L61)。在原生路径上，Tern [检查当前会话、焦点、编辑器和 `sendable`](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/app/tern/src/plugins/ops/agents.rs#L354-L429)，将 `sf`、节点 `id` 和 `text` 发给 OMP。这个 ID 指向输入框。
2. [Tern 的 `submit`](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/app/tern/src/plugins/ops/agents.rs#L473-L553) 对即时交付和暂时排队都返回成功。`try_ask` [能区分 accepted 与 queued](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/app/tern/src/plugins/ops/agents.rs#L572-L584)，两者都没有返回持久消息 ID。[TSP 的 ack](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/docs/src/protocol/operations.md#L6-L24) 由窗口发给程序，确认界面帧已被处理。
3. [OMP 的输入框](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/ui/composer/composer.tsx#L2886-L2903) 最终调用普通 `submit()`，[命令处理规则仍然适用](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/docs/tui-core-renderer.md#L441-L456)。[会话守护进程恢复的是界面文档](https://github.com/stencil-hq/tern/blob/11827ab3310b499c2ec0fdb7c52758a26eb72d2f/docs/src/protocol/operations.md#L65-L89)，不能据此核实断线前某个键对应哪条持久记录。

## 为什么还需要两端协作

**OMP 的插入事实。** [原有 RPC](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2542-L2556) 可以在接纳请求后给出 ACK，实际插入可能更晚。[实时 messageId](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-types.ts#L810-L818) 只保证进程内唯一。即使适配器串行排队并读取 [get_entries 和 get_tree](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2944-L2965)，也没有从幂等键到原生条目的持久关联。若写入后、记录映射前崩溃，重连时按同文或到达次序匹配会认错消息。

可考虑随适配器提供 OMP 扩展，绕过部分命令处理。但 [sendUserMessage 和 appendEntry](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/extensibility/extensions/types.ts#L2522-L2529) 是分开的操作，[message_end 回调](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/extensibility/extensions/types.ts#L1545-L1554) 也不参与原生持久化提交。把两个独立写入放进一个进程仍有崩溃窗口。另起 PTY 承载 TSP 会改变 #25 的 RPC 边界。

**Lody 的本地决定。** [协议缓存](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/agent/drivers/negotiate-connection.ts#L451-L463) 在首次发包前生效。[Rust 普通提交](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/lody-agent/src/session/mod.rs#L1844-L1856) 没有提供稳定的幂等键，[特定条件下的断线恢复](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli-rs/crates/kernel/src/session/phase.rs#L1073-L1110) 可以重新准备客户端。适配器无法判断重启后的同文无键请求是一次重试还是用户主动再发。按文本去重会吞掉第二条真实消息。[TS 上报队列](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/apps/cli/src/lib/usage/usage-tracking-service.ts#L92-L118) 会合并同键统计，交付时还需要保留操作的可信完成时刻。

## 证据和未验证项

- 使用未改动的 OMP TUI 后端和 APC 解析器，`bun test packages/tui/test/native/backend.test.tsx packages/tui/test/native/apc.test.ts` 共 118 条通过。使用仓库测试终端，未启动 Tern 桌面应用。
- 使用 Lody 基线的 `negotiateWireDriverOnStream`、真实 SDK 和 #26 的 `createCandidate` 进行内存握手。模拟原生能力就绪，固定同一启动身份和版本。冷缓存、缓存 V2 均成功。预置 V1 缓存时仅发 V1，候选返回 `-32022`。三组原生命令数均为 0。这是客户端策略的条件反例，首次连接并非必然失败。
- 两版官方 OMP 的阻断结果和本地组合实验见[第一步记录](../002-contract-evidence.md)与[复验命令](../../../TESTING.md#022-的隔离验证)。TS、Rust 联测各经历两次激活、四个不同回执、一次流式停止、一次回放及两次关闭。使用合成回环模型。
- 完整 Rust 工作区依赖受限。公开模块中注册表数量断言在原始基线与补丁树上均失败，实际 6、预期 7。未验证真实云端日账、发布矩阵或公开制品。现有发行入口继续使用 V1。

## 堆栈复查

以下记录对应本层及后续堆栈的完整补丁。应用时只取所选层最新文件，原 [#26 快照](https://github.com/LodyAI/acp-extension-omp/tree/6ab47d8e349b7685f87b62b78ab811aaf8e174b7/docs-ai/022-acp-v2-only/review) 仅供对照。

- Rust 历史读取按父子关系核对各自的完成标记，根会话只导入自己的历史。与 V2 SDK 的 stdio 联测覆盖带子任务和纯文本的会话，原生快照为合成输入。

- 严格 V2 模型 ID 按目录原样传输。Rust 以实际下发值为准，在 new、resume 时核对模型。空白覆盖项不会绕过确认，运行中切换也不会把方括号拆成其他配置。

- OpenAI 兼容请求交给传输层后，收到有效用量帧前维持计数未知。HTTP 请求失败或尚无输出时结束不再误报零，明确的零值仍可计入。

- OpenAI、Azure OpenAI 和 Codex 的 Responses 请求发出后，如果没有可信的输入、输出计数，就保留未知标记。重试、断流与 WebSocket 关闭也不能凭初始值记一笔零。

- 严格 V2 独立历史读取在 stdout 读线程收到对应恢复成功回复后停止收录。实时子任务不会污染已经完整的历史，回复后的迟到标记也不能填补不完整的历史。

- 当 Responses 失败终帧已经带回完整计数时，保留原来的错误状态与用量，使用 OMP 现有的价格与服务层级计算。没有可信计数时仍不入账，本地估算不代表云端实际账单。

## 下载、校验和撤回

在 GitHub 打开补丁并下载原始文件。以下命令在本目录执行，`OMP_REPO`、`LODY_REPO` 指向各自基线的独立干净检出。先核对摘要和目标仓库，再选择是否应用。

```sh
set -eu
D="$PWD"
echo '82920feb4069e9e060b9a993740dbbe47c531dfa6765eb07e672cd373a51acbb  02-oh-my-pi.patch' | shasum -a 256 -c -
echo '2d70b8b4555d4923f199780bb22acfcee3fb09bc4624af76a6241b65dfc1ff83  03-lody.patch' | shasum -a 256 -c -
test "$(git -C "$OMP_REPO" rev-parse HEAD)" = b5d5c0788df0edc83b960a1765eae2158de9b53e
test "$(git -C "$LODY_REPO" rev-parse HEAD)" = d529a1007de0fb8316498d461b497c9d8c296c66
git -C "$OMP_REPO" apply --check "$D/02-oh-my-pi.patch"
git -C "$LODY_REPO" apply --check "$D/03-lody.patch"
```

在对应检出中，用同一条 `git apply` 命令去掉 `--check` 应用补丁。撤回前保留后续修改，先执行 `git apply -R --check`，通过后再执行 `git apply -R`。请勿在适配器仓库直接应用这两个补丁。

本目录按字节保存补丁，包括 Git 上下文行开头必需的空格。OMP 相关修改随附 [MIT 许可](LICENSE-OMP.txt)。Lody 相关修改遵循 [Apache-2.0](../../../LICENSE)，参见[上游许可和声明](https://github.com/LodyAI/Lody/blob/d529a1007de0fb8316498d461b497c9d8c296c66/THIRD_PARTY_NOTICES.md)。
