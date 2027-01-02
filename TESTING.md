# Real-contract test plan

This suite is separate from synthetic frame tests. It must run with an explicitly
selected OMP executable and an isolated temporary home/profile. It must never
inherit the user's primary OMP profile or credentials and must not call a paid
provider unless the maintainer-approved test profile explicitly proves that the
endpoint is disposable and free.

## Required cases

1. `initialize`: protocol version and base agent information.
2. `new_session`: persistent native `sessionFile` is returned.
3. `prompt`: text delta conversion, completion, native error, and no fabricated
   success.
4. `cancel`: OMP acknowledges `abort`; ACP resolves only with `cancelled` after
   the native terminal result.
5. Exact `load` and `resume`: the requested native session is selected; a
   different or missing session fails.
6. Terminal ordering: every queued ACP `sessionUpdate` and usage notification is
   observed before the terminal `prompt_result` response.
7. Per-model usage: terminal assistant usage is deduplicated by message id,
   attributed to the correct provider/model, and missing cost stays unknown.
8. Restart scope: after adapter restart, accounting identity and counters are
   restored only when the native source proves they are restored; otherwise a
   new accounting scope is used.
9. Child failure: RPC EOF, malformed output, spawn failure, and unexpected child
   exit close the ACP connection unsuccessfully.

## Required test record

For each matrix row, record the OMP version, executable digest if policy permits,
Node version, operating system, adapter commit, Core version, test profile name
(non-secret), and pass/fail result. Do not record environment dumps, tokens,
headers, cookies, model prompts, or raw provider responses.

## 022 第一步的原版 RPC 反例

在没有凭据的一次性环境中选择已经校验、绝对路径指向的官方可执行文件。以下命令只用于 POSIX。
从仓库根目录运行。它不下载 OMP，不改用户配置，不需要安装插件或应用补丁。

```sh
npm ci --ignore-scripts
npm run probe:stock -- /absolute/path/to/omp
```

`scripts/stock-preflight.mjs` 构造临时工作区、HOME 和本机回环模型，复用适配器的 RPC 传输。
每次只运行一个 OMP。中断试验会强制结束探针自己创建的进程组，再重开同一文件并核验原生 ID。
排队、串行和重启对照会故意提交同文的合成输入。中断试验恢复后只查询，生产适配器不自动重发。
工具调用完全由本地夹具产生。一次在审批中停止，另一次只允许与指定调用 ID、标题和单次批准选项
完全匹配的 `sleep 0.6`。其他审批不放行。

- `nativeQueue` 对比 ACK、原生队列、持久条目数和撤回结果。`serial` 在探针侧暂存同文提交，
  取消前的两条须撤回，之后的两条须各完成一次。此实验不改变 V1 的忙时拒绝规则。
- `interruptedInQueue` 和 `interruptedAfterInsert` 比较中断前后的用户条目以及是否自动请求模型。
  `sameKey` 仅测试把额外的 `idempotencyKey` 透传给普通 RPC prompt。它不属于这里对照的官方 RPC 入参，
  结果不能当作一次 ACP v2 端到端同键重试。无键场景另测。
- `approvalAndWake` 核对前台结束后模型是否再次被调用、整场最终是否静默。
  `commandAndMeter` 对比本地改名、缺用量和真实零。
- 退出码 1 表示试验中断或观察前提不成立，2 表示采集完成且发现反例，3 表示当前样本没有发现反例但仍缺客户端等证据。
  `unverified` 列出的项目没有得到证明。这个命令独立于 `npm run contract`，任何一种结果都不授权切换或发布。

### 2026-12-29 的隔离验证

下表对应适配器 [`638dd74`](https://github.com/LodyAI/acp-extension-omp/commit/638dd7447f0fe65d78ff131384806f84ae5fbe3f)
的生产依赖安装包，macOS 27.2.1 arm64、Node 26.13.1、Core 0.1.8。使用 `contract`、每次独立的
`lody-smoke-<pid>`、`probe` 配置，均无真实凭据。未改动历史矩阵的结论。

| 官方 OMP | 可执行文件 SHA-256 | smoke | contract | 独立能力探针 |
| --- | --- | --- | --- | --- |
| 19.8.14 | `47c2af460568b8cab892eae098e7580044b381178ff5e7bf6176e1ae2679dc8d` | 通过 | 通过 | 活动源会话的第二连接 fork 返回 -32603 |
| 19.8.13 | `8dfd0cd24d568823218873d1f7ddc5b27f1b26c3484face2d0dbd36efca4d516` | 通过 | 通过 | 同上 |

新建、续聊、收到首段后取消、随后再发及重启恢复另以原版 Lody `d529a100` 的 TS AgentClient
和 Rust StdioAcpSession 测试。四组共 16 次完成、4 次取消。每个客户端都从同一文件恢复，
本机模型收到先前对话。输入 10、总输出 5（含推理 2）时客户端收到普通输出 3、推理 2。
这里只验证自定义 ACP 客户端和本机模拟模型。没有运行完整界面、真实云账或原生 V2 联测。
旧能力探针在 fork 失败后没有执行其余步骤，不能据此认定 19.8.x 支持整个能力集合。

## CI 与手动 contract 门禁

- `.github/workflows/ci.yml` 在 Ubuntu、Windows、macOS × Node 22.14.0／23.6.0
  上执行 `npm ci`、`npm run check`、`npm run build`、`npm pack --dry-run`，
  以及 `node scripts/verify-package.mjs`，打包检查没有 Windows skip。
- helper 在同一 Node/npm 工具链下执行两次真实 `npm pack`；每次 `prepack` 都删除
  `dist/` 后重新编译。它比较按相对路径排序的每个 dist 文件的 SHA-256，以及完整
  `.tgz` 字节的 SHA-256，任一不同都非零退出；日志记录工具链、摘要和归档大小。
  这是同一矩阵行内的可复现性检查，不要求不同 OS／工具链的 gzip 字节一致。
- helper 将归档安装到含空格路径的独立临时项目，只安装生产依赖并禁用安装脚本；
  执行安装后 npm bin 的 `--help`，通过 ACP `initialize` 响应断言包版本，再关闭 stdin。
  当前入口不解析 CLI help/version；这里验证实际 ACP 启动和版本，不宣称实现帮助输出，
  也不需要 OMP。临时项目和两个归档在退出时清理。
- Windows 仍跳过 `test/signal.test.ts` 的 POSIX 进程／信号套件，以及
  `test/server.test.ts` 的 live-child stdout EOF 用例。其余合成测试执行；部分 Windows
  child 测试通过注入 Node runner 启动夹具，不证明真实 Windows OMP 启动或进程树回收。

真实 contract 保持 **manual/gated**，不是普通 PR job，也不以合成 CI 代替。
`scripts/contract.mjs` 的本地模型端点无需 secrets，但仓库尚无维护者批准、预装且
校验 OMP 的受控 runner；不得为填补此前置条件在 CI 下载 OMP，或让不可信 PR 使用
自托管 runner。维护者应在无用户凭据的一次性账户／环境中，先构建并安装候选 tarball，
再执行 `node scripts/contract.mjs /absolute/installed/dist/index.js /absolute/path/to/omp`。
PR #12（`test/contract-hardening`）落地后，`scripts/smoke.mjs` 与
`scripts/contract.mjs` 在 runner 内部 profile 隔离之后才执行 `omp --version`，
并使用与适配器相同的隔离 env、cwd 和 PATH。在那之前，探测发生在隔离之前并继承
调用方 env／cwd，因此外层环境也必须隔离。
每行证据按 Required test record 记录；未完成的 Required cases 和平台限制仍阻断
对应发布验收，不能因现有 runner 退出成功就视为全部通过。发布必须引用同一候选
revision 的全部六行 CI 结果及经维护者核对的真实矩阵记录；CI 不会自动发布，也不会
自动设置分支保护／required checks。正式发布工具链与公开字节回读仍按 `RELEASE.md`。

## Local evidence

- Node 22.22.3, macOS arm64, Core 0.1.8, installed OMP 18.3.1.
- `npm run smoke`: isolated initialize/new/load; no prompt.
- `npm run contract`: real OMP with a loopback-only OpenAI-compatible synthetic
  model, temporary HOME/profile and credential-free environment. Prompt text,
  completion, cancel, exact load/resume, missing/invalid session rejection,
  native HTTP error, model-specific usage, notification ordering, and distinct
  usage scopes after adapter restart passed.
- A temporary verification packed the npm archive, checked its 15 file entries,
  installed only production dependencies into an independent temporary directory,
  and ran both smoke and contract against the installed entry successfully.
- Actual executable failure smoke: missing OMP, exit, RPC EOF, and malformed
  output each produced adapter exit code 1; fixture child processes did not survive.
- Unit tests cover delayed native settlement and competing session/prompt
  requests; those boundaries are not claimed as real background-work evidence.

### Matrix record: OMP 18.8.4 (2026-10-09)

Local evidence, not a release declaration.

| Field | Value |
| --- | --- |
| OMP | 18.8.4, Homebrew `can1357/tap`, darwin-arm64 executable |
| OMP digest | SHA-256 `9d6f8b5be9d6b46562ee560a2fd90bc5b1f364da66adfc0f89ada82ee1367675`, 212453664 bytes |
| Node | 26.10.0 and 22.15.0 |
| OS | macOS (Darwin 27.0.0) arm64 |
| Adapter commit | `39d745a40de08edc7baf5d15b3048b7ecd3e2971` |
| Core | `acp-extension-core` 0.1.8 |
| Test profile | `contract` (smoke: per-run `lody-smoke-<pid>`), temporary HOME, loopback-only model |
| Entry under test | npm archive packed from a clean `git archive` export, installed with production dependencies only into an independent temporary directory |
| Result | Pass on both Node versions: `npm run smoke` and `npm run contract` |

- Required cases 1–8 ran against the real executable. Case 1 now compares the
  full `initialize` result with the reviewed capability set; a build that also
  advertised `loadSession` failed the runner.
- Case 9 (child failure) is covered by synthetic tests on Linux, macOS and
  Windows CI, not by this real-executable row.
- Two clean builds with Node 26.10.0 / npm 11.19.1 produced the same archive:
  18120 bytes, SHA-256
  `c7729e02a0394091b92b25c10d750783a01dac0f1dca014e743a759319c5f8a1`, 15 entries.
  Node 22.15.0 / npm 10.9.2 produced identical file contents and an identical
  uncompressed tar, but different gzip bytes (18111 bytes), so the release
  toolchain must be recorded with the digest.

### 矩阵记录：OMP 18.2.8 (2026-10-17)

本地证据，不是发布声明。最低真实合同基线。

| 字段 | 值 |
| --- | --- |
| OMP | 18.2.8，官方发布制品 `omp-darwin-arm64`（缓存副本；`--version` 报告 `omp/18.2.8`） |
| OMP 摘要 | SHA-256 `cf8d34a7fe6f60de1acbe74f29c82026e4c07888e9d89f7ebceeb922159e5787`，193484176 字节 |
| Node | 22.22.3 (npm 10.9.8) |
| OS | macOS (Darwin 27.2.0) arm64 |
| 适配器提交 | `4622df91ab1a97e9b0b01815f803d016d0c9edd6`（干净工作树，运行前后 `git status` 均为空） |
| Core | `acp-extension-core` 0.1.8 |
| 测试配置 | `contract`（smoke：每次运行使用 `lody-smoke-<pid>`），临时 HOME，仅限回环地址的模型 |
| 被测入口 | 在干净工作树中执行 `npm ci` 和 `npm run check`（69 项测试通过）后构建的 `dist/index.js` |
| 结果 | 通过：`npm run smoke` 和 `npm run contract` |

- 必测用例 1–8 使用真实可执行文件运行并通过。
- 用例 9（子进程失败）由 Linux、macOS 和 Windows CI 上的合成测试覆盖，
  不属于本条真实可执行文件记录的覆盖范围。
- `scripts/smoke.mjs` 从 `PATH` 调用 `omp`，不接受可执行文件参数，
  因此运行 smoke 时使用了临时 `PATH` shim，指向缓存的 18.2.8 二进制文件。
  首次未使用 shim 的运行使用了系统 OMP 18.11.3，不计入本记录。
  `npm run contract` 显式接收了 18.2.8 的路径。
- 18.2.8 的其他 OS 目标仍未验证。

### 矩阵记录：OMP 18.12.2 (2026-10-19)

本地证据，不是发布声明。历史记录：2026-10-19 至 2026-10-25 的适配目标（Latest stable），现由 18.12.6 取代，见 Remaining gates。

| 字段 | 值 |
| --- | --- |
| OMP | 18.12.2，GitHub `can1357/oh-my-pi` 发布 `v18.12.2` 的官方制品 `omp-darwin-arm64`（非 draft、非 prerelease；`--version` 报告 `omp/18.12.2`） |
| OMP 摘要 | SHA-256 `abd9a5b0fef77f4204078e348e233faa0dd3d5d81719cf2b6a9b9478c10eee48`，196057120 字节（与 GitHub 发布资产记录的 digest 和大小一致） |
| Node | 22.22.3 (npm 10.9.8) |
| OS | macOS 27.2 (Darwin 27.2.0) arm64 |
| 适配器提交 | `3258961f97abf3eb7d8138abaf86b29171a00b68`（`git worktree` 新建的干净工作树，运行前后 `git status` 均为空） |
| Core | `acp-extension-core` 0.1.8 |
| 测试配置 | `contract`（smoke：每次运行使用 `lody-smoke-<pid>`），临时 HOME，仅限回环地址的模型 |
| 被测入口 | 在干净工作树中执行 `npm ci`、`npm run check`（158 项测试通过）和 `npm run build` 后构建的 `dist/index.js` |
| 结果 | 通过：`npm run smoke` 和 `npm run contract` |

- 制品来源：经 TommyWu 明确授权，由 agent 从官方 Release 下载；摘要与 GitHub 资产记录一致。
- 真实 OMP 可执行文件跑通了 Required case 的主路径（含用例 1 的完整 `initialize` 与已审核能力集比对，以及基本 usage、load/resume、cancel、invalid/missing identity）。
- 用例 5 中「valid 但错误 identity」的那一段，以及用例 7 中 duplicate-message / missing-cost 的断言，只由 `scripts/contract.mjs` 的 `syntheticCases()` 经 `fixture.cjs` 覆盖，不是真实 OMP provider 响应；本条矩阵行不得把这两段写成真实 OMP 证据。
- 用例 9（子进程失败：missing/exit/malformed/eof）同样只由夹具子进程合成覆盖，不属于本条真实可执行文件记录。
- `npm run smoke` 与 `npm run contract` 都以 `argv[3]` 显式接收 18.12.2 的绝对路径；
  两个 runner 在内部隔离 profile 之后才执行 `omp --version`，未使用 `PATH` shim，
  也未使用 `PATH` 上的系统 `omp`。
- 18.12.2 的其他 OS 目标、原生后台任务、自动 compaction 与真实退出路径仍未验证。

### 矩阵记录：OMP 18.12.1 (2026-10-19)

本地证据，不是发布声明。历史记录：2026-10-19 至 2026-10-25 的上一稳定版（Previous stable）回归目标，现由 18.12.5 取代，见 Remaining gates。

| 字段 | 值 |
| --- | --- |
| OMP | 18.12.1，GitHub `can1357/oh-my-pi` 发布 `v18.12.1` 的官方制品 `omp-darwin-arm64`（非 draft、非 prerelease；`--version` 报告 `omp/18.12.1`） |
| OMP 摘要 | SHA-256 `fa41b27d434380e99b713e4f9ced0f73eb1fc0c409fdf23a57c119971d24bac5`，195462176 字节（与 GitHub 发布资产记录的 digest 和大小一致） |
| Node | 22.22.3 (npm 10.9.8) |
| OS | macOS 27.2 (Darwin 27.2.0) arm64 |
| 适配器提交 | `3258961f97abf3eb7d8138abaf86b29171a00b68`（同一干净工作树，运行前后 `git status` 均为空） |
| Core | `acp-extension-core` 0.1.8 |
| 测试配置 | `contract`（smoke：每次运行使用 `lody-smoke-<pid>`），临时 HOME，仅限回环地址的模型 |
| 被测入口 | 同上，`npm ci`、`npm run check`（158 项测试通过）和 `npm run build` 后的 `dist/index.js` |
| 结果 | 通过：`npm run smoke` 和 `npm run contract` |

- 制品来源：经 TommyWu 明确授权，由 agent 从官方 Release 下载；摘要与 GitHub 资产记录一致。
- 真实 OMP 可执行文件跑通了 Required case 的主路径（范围同 18.12.2 条）。
- 用例 5 的 wrong-identity 段、用例 7 的 duplicate-message / missing-cost，以及用例 9，仍只由 `syntheticCases()` / 夹具覆盖，不是真实 OMP 证据。
- smoke 与 contract 均以 `argv[3]` 显式接收 18.12.1 的绝对路径，未使用 `PATH` shim。
- 18.12.1 的其他 OS 目标、原生后台任务、自动 compaction 与真实退出路径仍未验证。

### 矩阵记录：OMP 18.12.6 (2026-10-25)

本地证据，不是发布声明。历史适配目标（2026-10-25 的 Latest stable），现由 18.18.1 取代。运行细节见 `docs-ai/012-remaining-v1-gates/011-r1-macos-18.12.6-clean-matrix.md`，schema/behavior diff review 见 `docs-ai/012-remaining-v1-gates/013-omp-18.12.6-target-review.md`。

上述历史记录的后续更正见 [012.015](docs-ai/012-remaining-v1-gates/015-factual-corrections.md)：运行细节、静态审查与历史审核摘要分别保留，不能由提交 diff 补证缺失的审核过程。

| 字段 | 值 |
| --- | --- |
| OMP | 18.12.6，`/opt/homebrew/Cellar/omp/18.12.6/bin/omp`（Homebrew `can1357/tap/omp`，Mach-O arm64；`--version` 报告 `omp/18.12.6`） |
| OMP 摘要 | SHA-256 `cfbb5e38cd8f8a3be55e710700be587d287deaacdc58c9b0a661c5086bccfe58`，197245984 字节（与 GitHub `can1357/oh-my-pi` 发布 `v18.12.6` 的资产 `omp-darwin-arm64` 记录的 digest 和大小一致） |
| 发布核对 | `gh release view v18.12.6`：非 draft、非 prerelease，发布于 2026-10-21T21:02:53Z；`gh api .../releases/latest` 返回 `v18.12.6`（截至 2026-10-25） |
| Node | 26.10.0 (npm 11.19.1) 与 22.15.0 (npm 10.9.2) |
| OS | macOS 27.0.1 (26A434)，Darwin 27.0.0 arm64 |
| 适配器提交 | `51e1a04124617491c2b6c7b1b919a56037a36bb4`，由 `git archive 51e1a04` 导出到两个空临时目录（每个工具链一份，`diff -r` 一致；无 `.git`、`node_modules`、`dist` 和未跟踪文件） |
| Core | `acp-extension-core` 0.1.8 |
| 测试配置 | `contract`（smoke：每次运行使用 `lody-smoke-<pid>`），runner 自建临时 HOME/USERPROFILE/XDG_*/TMPDIR，仅限回环地址的模型，`auth: none` |
| 被测入口 | 每份导出各自执行 `npm pack` 生成归档，再用 `npm install --omit=dev --ignore-scripts` 装进路径含空格的独立目录；入口为 `<install dir>/node_modules/acp-extension-omp/dist/index.js` |
| 结果 | 两个工具链均通过：`npm run smoke` 和 `npm run contract` |

- 每个工具链执行的命令和结果：
  - `npm ci`：退出 0。
  - `npm run check`：退出 0，4 个测试文件 373 项通过。
  - `npm run build`：退出 0。
  - 两次 `npm pack`：Node 26 两次均为 32161 字节，SHA-256 `ffc06fe551b28b322e19cf60b29f41d9fca7749a60bd090d4ba0ceaf919fc4e5`，15 项；Node 22 两次均为 32543 字节，SHA-256 `a962b1a968796fe2d51d1d6dbee81ac24305e2a49197681f8e4baa9a8ba4b13f`，15 项。两个工具链解包后的 tar 的 SHA-256 一致（`6beb13a8…22e7`），差异只在 gzip 字节。
  - 安装归档：退出 0。
  - `node scripts/verify-package.mjs`：退出 0。
  - `npm run smoke -- "$E" "$OMP"`：退出 0。
  - `npm run contract -- "$E" "$OMP"`：退出 0。
- smoke 和 contract 每个工具链只跑一次，都是首次通过，没有重试 prompt。两个 runner 都以 `argv[3]` 显式接收 OMP 的绝对路径，没有使用 `PATH` shim。`npm run contract` 前后 `pgrep -fl "omp --mode rpc"` 都没有结果。
- 真实 OMP 可执行文件跑通了 Required case 1–8 的主路径（范围同 18.12.2 条）。用例 5 的 wrong-identity 段、用例 7 的 duplicate-message / missing-cost、用例 9，以及合成夹具的固定模型目录回复，仍只由 `syntheticCases()` / 夹具覆盖。真实会话准备也会调用 `get_available_models` 并校验响应，但这不等于验证完整目录内容或模型切换合同。
- 未验证：其他 OS 与 x64 目标、Windows 下的真实 OMP；原生后台任务；自动 compaction；真实退出路径（进行中的 SIGKILL、工具孙进程）；真实模型目录完整性及模型 A→B→A 切换；`51e1a04` 上的 CI 六行结果；独立审核与公开字节回读。上一稳定版 18.12.5 未安装、未测试。

### 矩阵记录：OMP 18.18.1 (2026-11-08—09)

仅限本地候选工作树证据，不是干净提交、发布声明或完整平台矩阵。历史适配目标（2026-11-09 的 Latest stable），现由 18.20.2 取代。

| 字段 | 值 |
| --- | --- |
| OMP | 18.18.1，Homebrew `can1357/tap/omp`；显式入口 `/opt/homebrew/Cellar/omp/18.18.1/bin/omp` |
| OMP 摘要 | 220595344 字节，SHA-256 `ce80099f10c5ea4367523767230cb5b920f30cc139b9cf8758c1cc4b2f1f9409`；与官方 `v18.18.1` 的 `omp-darwin-arm64` 资产一致 |
| Node / npm | 26.13.0 / 11.20.0 |
| OS | macOS 27.0.1，Darwin arm64 |
| 源码身份 | 基于 `f3dd62a8424711a3ed1065482ddc09c27f172c73` 的未提交候选，包含原有消息分段改动及 018；`src/connection.ts` SHA-256 `9cde3fc815bc4166010f4a610f1ae41240418543785abcfd9194d56be704b807` |
| Core | 固定 npm `acp-extension-core` 0.1.8；未切换到相邻 Core checkout |
| 被测入口 | 当前候选 `npm run build` 生成的 `dist/index.js`；不是已发布制品 |
| 测试配置 | runner 自建临时 HOME/profile；contract 和 startup 探针只用无凭据的本地回环模型 |
| 结果 | `npm run check` 414 项通过；build、smoke、contract 均退出 0 |

- 实际命令为 `node scripts/smoke.mjs dist/index.js /opt/homebrew/Cellar/omp/18.18.1/bin/omp`
  和同参数的 `node scripts/contract.mjs`。smoke 不发 prompt；contract 的真实主路径覆盖
  prompt、取消 ACK/终态/流关闭、精确 load/resume、usage、新重启 scope、逐事件顺序及原生错误。
- 用例 5 的 valid-but-wrong identity、用例 7 的 dedup/correction/missing-cost 和用例 9 的
  missing/exit/malformed/eof 仍是 `syntheticCases()` 的合成 RPC 证据，不能算真实 OMP 行为。
- 独立临时 startup 探针通过真实 Lody 启动 resolver 调用同一入口，在 new/load/resume/fork
  交付前传入两个本地模型的显式选择；四次首个实际 HTTP 模型请求依次为 B/A/B/A，建立响应配置一致，
  load/resume 保留原文件、fork 产生不同文件。真实 usage 经 Lody parser 得到独立 scope；
  未知模型拒绝且不发推理请求。相同 startup 探针也在保留的 OMP 18.12.6 上通过。
- 初始化仍只宣告 usage，load/resume/fork/images 不因这些直接调用成功而开放。
  两轮独立源码审查的范围与静态新版合同证据见
  [018 行动记录](docs-ai/018-startup-session-config/001-action.md)。
- 未验证：OMP 18.18.0 回归、当前候选的其他平台/架构及 Node 工具链、原生后台任务、
  自动 compaction、真实进行中进程失败、付费 provider 账单完整性及 Lody GUI 操作。
  本记录不替代干净候选 CI、能力宣告审核或公开制品回读。

### 矩阵记录：OMP 18.20.2 (2026-11-15)

仅限本地候选工作树证据，不是干净提交、发布声明或完整平台矩阵。

| 字段 | 值 |
| --- | --- |
| OMP | 18.20.2，Homebrew `can1357/tap/omp`；显式入口 `/opt/homebrew/Cellar/omp/18.20.2/bin/omp` |
| OMP 摘要 | 224277648 字节，SHA-256 `e2de0974ce581bfcf2044ea795c712fa240fdf8304f7bdb4b3d81b154d2b57fc`；与官方 `v18.20.2` 的 `omp-darwin-arm64` 资产一致 |
| Node / npm | 26.13.0 / 11.20.0 |
| OS | macOS 27.0.1，Darwin arm64 |
| 源码身份 | 与 18.18.1 记录相同的未提交候选（基于 `f3dd62a8424711a3ed1065482ddc09c27f172c73`）；`src/connection.ts` SHA-256 `9cde3fc815bc4166010f4a610f1ae41240418543785abcfd9194d56be704b807` |
| Core | 固定 npm `acp-extension-core` 0.1.8 |
| 被测入口 | 当前候选 `npm run build` 生成的 `dist/index.js`；不是已发布制品 |
| 测试配置 | runner 自建临时 HOME/profile；contract 只用无凭据的本地回环模型 |
| 结果 | `npm run check` 414 项通过；build、smoke、contract 均退出 0 |

- 实际命令为 `node scripts/smoke.mjs dist/index.js /opt/homebrew/Cellar/omp/18.20.2/bin/omp`
  和同参数的 `node scripts/contract.mjs`，各跑一次，首次通过。contract 结束后
  `pgrep -fl "omp --mode rpc"` 没有结果。真实主路径和合成部分的划分与 18.18.1 记录相同：
  用例 5 的 wrong identity、用例 7 的 dedup/correction/missing-cost 和用例 9 仍是合成 RPC 证据。
- 18.18.1→18.20.2 的静态比对只看了五个 RPC 文件。`rpc-session-settle.ts` 与
  `rpc-session-events.ts` 的 blob 未变。`wire/frames.ts`、`wire/rpc-wire.schema.json` 和
  `rpc-mode.ts` 有变化：扩展 UI select 的可选字段、steer 的 `parentIrc`、todo 任务状态去掉
  `blocked`，以及模型目录刷新调用。这些都不在适配器当前使用面内。这是主 agent 的子集比对，
  不是全面审计，也没有经过独立 reviewer。
- 未验证：018 的 startup 双模型探针没有在 18.20.2 上重跑；OMP 18.20.1 回归、其他平台/架构及
  Node 工具链、原生后台任务、自动 compaction、真实进行中进程失败、付费 provider 账单完整性及
  Lody GUI 操作。本记录不替代干净候选 CI、能力宣告审核或公开制品回读。

#### 干净提交复跑：`e347124` (2026-11-15)

在 `git archive e347124acd289898efba0c8c52e583c98761fcdb` 的干净导出上，用 Node 26.13.0 / npm 11.20.0
（macOS 27.0.1 arm64）复跑，OMP 仍是上面同一份 18.20.2 字节：

- `npm ci` 后 `npm run check` 414 项通过，`npm run build` 通过。
- `node scripts/verify-package.mjs`：两次干净构建的 dist manifest 与 tarball 字节相同；
  dist SHA-256 `82c78d2424a07c4848754c49be145cc98e2faf3837b5f862fa13bf1621334c19`，
  `acp-extension-omp-0.1.0.tgz` 37565 字节，SHA-256
  `7489c84cc901cb69ed9672f2eeaf051cc47a8e9a33ef02d675cb74ecbfb3319b`。
- 该归档独立安装到空目录后，以安装后的 `node_modules/acp-extension-omp/dist/index.js` 为入口，
  `node scripts/smoke.mjs` 与 `node scripts/contract.mjs` 各跑一次，均退出 0，结束后无残留
  `omp --mode rpc` 进程。
- 这是单一工具链、单一平台的本地证据。归档是临时验证产物，未打 tag、未发布、未 pin；
  真实与合成的划分、未验证项与上面的 18.20.2 记录相同。

### 矩阵记录：`d6362de` 上的 OMP 18.20.2 与 18.20.1，含能力探针 (2026-11-16)

仅限 macOS arm64 单一工具链的本地证据，不是 tag、发布声明或完整平台矩阵。

| 字段 | 值 |
| --- | --- |
| 适配器提交 | `d6362de`，`git archive` 干净导出 |
| OMP 18.20.2 | Homebrew `/opt/homebrew/Cellar/omp/18.20.2/bin/omp`，224277648 字节，SHA-256 `e2de0974ce581bfcf2044ea795c712fa240fdf8304f7bdb4b3d81b154d2b57fc`，与官方 `v18.20.2` 的 `omp-darwin-arm64` 一致 |
| OMP 18.20.1 | 官方 `v18.20.1` 的 `omp-darwin-arm64`，经用户授权下载到隔离临时目录；224046224 字节，SHA-256 `2a080bfd790309001ea001140382a5850be284e984c2f8678a81a41a37e77490`，与发布页摘要一致；未安装到 `PATH`，不在仓库或制品里 |
| Node / npm | 26.13.0 / 11.20.0 |
| OS | macOS 27.0.1，Darwin arm64 |
| Core | 固定 npm `acp-extension-core` 0.1.8 |
| 被测入口 | 干净导出打出的 `acp-extension-omp-0.1.0.tgz`（38508 字节，SHA-256 `fc58ee3058e92faf054806735bc9effbe15433899401acca3039a3a3317fa3ca`）独立安装后的 `node_modules/acp-extension-omp/dist/index.js`；不是已发布制品 |
| 探针 | `scripts/capability-probe.mjs`，SHA-256 `acd3ccf21fb5abc55018b1c22d8dbb7b4e8bce338c71dca49b680cb9b980bc9d` |
| 测试配置 | 各 runner 自建临时 HOME/profile，只用无凭据的本地回环模型 |
| 结果 | `npm ci` 后 `npm run check` 416 项通过；build、`node scripts/verify-package.mjs` 通过；两个 OMP 版本上 smoke、contract、探针均退出 0 |

- 每个版本的实际命令是 `node scripts/smoke.mjs <入口> <omp>`、`node scripts/contract.mjs <入口> <omp>`
  和 `node scripts/capability-probe.mjs <入口> <omp>`，各跑一次，首次通过，结束后没有残留
  `omp --mode rpc` 进程或探针临时目录。18.20.1 的首次下载在 136 MB 处中断，那份不完整的文件
  没有用于任何测试；续传完成并核对摘要后才运行。
- contract 的 `expectedInitialize` 现在是 usage、`sessionCapabilities.resume`、
  `sessionCapabilities.fork` 和 `promptCapabilities.image: true`；`loadSession` 不在其中。
  真实主路径和合成部分的划分与上面的 18.20.2 记录相同。
- 探针在两个版本上的观察值相同：
  - fork：源连接保持存活时另一连接 fork 同一文件，得到不同的 `sessionFile`；源文件 SHA-256 在
    fork 前后和 fork 会话完成一轮之后都不变；源会话之后还能完成一轮且不改动 fork 出的文件。
  - 图片与 `resource_link`：发 `[text, image, resource_link]`，回环端点只收到 1 个模型请求，其中
    最后一条用户消息带恰好 1 个图片部件和 `<name>: <uri>` 文字，同一请求带源会话第一轮的用户文字和
    助手回复。OMP 把提交的 PNG 转码为 `image/webp`，原始字节不保留；探针按文件签名判定图片部件，
    不比对原始字节。
  - resume：新连接 `session/resume` 后的模型请求带源会话历史，这一轮写进了同一个文件。
- 证据边界：探针用合成 1×1 图片和声明支持图片的回环模型，不证明真实 provider 的视觉能力。
  未验证：模型声明不支持图片时 OMP 的行为；大图经 RPC 单行 JSON 的上限；含空格或非 ASCII 路径的
  `file://` URI；探针和 contract 运行期间 OMP 是否有外网访问（没有抓包）；其他平台/架构和 Node
  工具链；原生后台任务、自动 compaction、真实进行中进程失败；真实 Lody 界面上的恢复、fork、
  发图片和发附件。本记录不替代能力宣告的发布审核或公开制品回读。

### 分叉所有权开发验证（2026-12-31）

以 #50 的 `21d687d` 加本片代码在 macOS arm64、Node 24.22.1、Core 0.4.0、
临时 HOME 与 `fixture` profile 上测试，模型只连接本机。官方 darwin-arm64 二进制的 SHA-256 如下。

| OMP | SHA-256 | 原连接直接分叉 | 释放后新连接分叉 |
| --- | --- | --- | --- |
| 19.9.0 | `6e0f56d78081aedd269e9fe80fa2e21b8729c9a175b21eba3071db4ff8c451eb` | 通过 | 通过 |
| 19.9.1 | `a4653c878286426d75613f17f7892c5012c99b59ff10eed4fb3712443b6a0a7f` | 通过 | 通过 |

在源连接完成一轮，另一连接尝试分叉，验证拒绝且同目录会话文件集合、源文件 SHA-256 不变。
在原连接分叉，验证文件不同、分叉后首个请求带历史、源文件 SHA-256 仍不变。另开连接恢复源文件
并对话，验证分叉文件 SHA-256 不变。释放源文件后再次从新连接分叉，首个请求仍带历史。
原独立探针对已占用源会话的跨进程分叉要求仍未通过，这组结果不能替代该门禁。

### 压缩与重试开发验证（2026-12-31）

在 #50 的 `21d687d` 上叠加本片代码，macOS arm64、Node 24.22.1、Core 0.4.0、
隔离 profile `fixture`，只连接本机模拟模型。官方 `omp-darwin-arm64` 的 SHA-256 如下。

| OMP | SHA-256 | 验证结果 |
| --- | --- | --- |
| 19.9.0 | `6e0f56d78081aedd269e9fe80fa2e21b8729c9a175b21eba3071db4ff8c451eb` | 通过 |
| 19.9.1 | `a4653c878286426d75613f17f7892c5012c99b59ff10eed4fb3712443b6a0a7f` | 通过 |

先完成一轮，再发原生 `/compact`，等待良性跳过的完成事件。
下一轮回环 HTTP 端点连续六次返回 503，随后恢复 SSE。检查两对活动 ID 与状态、
手动标记、重试类型、最终 `end_turn` 和独立的用量通知。没有触发真实自动压缩。
这是局部验证，不构成发布矩阵行。#45–#49 与 #50 的联合探针另见 023 行动记录。

### 目标开发验证（2026-12-31）

在 #52 的 `0396ce0` 上叠加目标代码。沿用本页压缩与重试验证的两份官方二进制、
macOS arm64、Node 24.22.1、Core 0.4.0、隔离 `fixture` profile 和本机模型。
19.9.0、19.9.1 各跑默认设置和 `goal.continuationModes: [rpc]` 两种情况。
对 ACP 入口发起设置、暂停、恢复、运行中暂停、清除，四组都通过。每组仅收到两个模型请求，
每个启动动作对应一个请求；控制返回与最后的空目标通知一致。验证还包括拒绝错误的操作入口。
另在两版默认配置中断开并重新恢复已启动目标的会话，经 prompt 暂停、清除均成功，
回环端点只收到最初设置时的一次请求。开启 RPC 续跑后，在两版上分别直接用原生
`switch_session` 和 ACP 恢复，均在下一条目标控制前收到第二次请求。阻塞该请求再暂停和清除，
到控制返回为止没有发出第三次请求，也没有提交备用文本。没有验证生产模型、长时目标或全平台发布矩阵。

### 工具审批开发验证（2026-12-31）

在 #53 的 `95a5466` 上加入工具审批。沿用压缩与重试验证的两份官方二进制和回环环境，
设置 `tools.approvalMode: always-ask`，仅请求合成的 task。OMP 19.9.0、19.9.1
均按以下顺序通过。先拒绝一次，未启动子任务。再允许一次，子任务完成且父回合结算。
第三次取消后收到匹配请求 ID 的 `$/cancel_request`，迟到的批准无效，只有原始模型请求。
随后新 prompt 成功。未测试真实系统命令、第三方扩展和生产权限策略。

### 表单开发验证（2026-12-31）

在 #54 的 `c9a2f9c` 上加入表单。沿用本页两版 19.9.x 官方二进制和隔离环境，
只在临时 profile 放置本地合成命令，用扩展 UI 发出问题，再核对命令实际收到的答案。
两版的标准 ACP 表单均通过单选、输入、明确否、编辑、拒答和撤回。
在 Core 协商下另验证两题的选项预览、顺序和自定义答案。没有模型请求。
在本次测试中，扩展命令收到取消后正常返回，OMP 给出本地完成，ACP 保留 `end_turn`。
默认 RPC 模型的工具列表未包含内置 ask；本次证据限于扩展 UI。

### 子代理控制开发验证（2026-12-31）

在 #55 的 `70a8bb4` 上加入子代理控制。沿用本页 19.9.0、19.9.1 两版 macOS arm64
二进制、临时 profile 和回环模型。每版启动两个独立合成 task，各自仅批准一次。
首个正常完成，第二个在子模型请求未结束时用其 taskId 单独取消。两版都通过了
活动列表与终态过滤、拒绝原生名字、输出不含用户输入、指定尾部长度、killed 终态、
父会话正常完成与下一次提示。两版均未启动 Lody UI 或测试真实外部任务。

### 子代理运行事件开发验证（2026-12-31）

在 #56 的 `652aeb7` 上接入运行事件。用上一节的两个版本和同样的本机 task 流程，
每版分别开启与关闭客户端 `subagentEvents`。协商时两次运行都收到进度、子模型流式文本
和与列表相同的 runId，完成或取消后都有对应终态，未收到旧任务卡片。未协商时只收到
旧任务卡片。父会话均可继续。子工具流、重启授权、丢帧和通知失败仅由合成协议验证。

### 只读历史开发验证（2026-12-31）

在 #57 的 `123cbe1` 上加入 Core 历史读取。用本页已核对的 macOS arm64 OMP 19.9.0 和
19.9.1、隔离 profile 与回环模型各生成两轮会话。原 ACP 连接读取、原进程仍占用时
另一连接读取、释放后再读，均按相同顺序得到四条消息，ID 与内容一致。读取前后逐字节
比较目标日志，模型请求数保持为两次。越界或异常路径失败且没有通知。原文件仍可恢复，
下一轮保留第二轮上下文。分支、工具、内联图、并发和文件损坏另由合成测试覆盖。

### 按轮分叉开发验证（2026-12-31）

基于 #58 的 `34f6d42`。在同样的两版隔离 OMP 和本地模型下，生成两个回合，
实时与两种历史读取得到相同的两个切点。原连接在第一轮分叉，源文件内容不变。
释放源后，独立连接也可从第一轮分叉。两次分叉后的下一请求均包含第一轮、排除第二轮，
源仍有两轮。跨源、空值、临时 msg ID、伪造切点与被其他进程占用的请求被拒绝。
另用合成 PNG 验证两版本的大图落盘。OMP 将其转换为 WebP 并存为 blob 引用。
冷热历史的切点相同，冷读未展开附件。选择图文轮及其后一轮分叉，后续模型上下文中
均有原图，且第二轮仅在选择第二个切点时保留。过大响应、超时、激活时分支变化、
启动选模时 ID 变化、重播和上游错误返回后续条目等使用合成测试覆盖。
本项不改变原能力探针要求跨进程分叉占用中文件的结果。

### 后台工具开发验证（2026-12-31）

基于 #59 的 `afae84a`。用本页的 macOS arm64 OMP 19.9.0、19.9.1，分别在隔离目录
通过回环模型和单次审批启动 bash。命令先输出标记，等本地命名管道放行后再输出结束标记。
两版都在原生前台窗口结束后得到运行中的任务，放行后收到同一 ID 的完整输出和完成终态。
输出没有重复拼接，根回合正常结算。19.9.1 另在放行前停止父会话。原生报告
`session_settled`，没有 aborted 结果，ACP 返回 `end_turn`。随后放行仍然得到任务完成，
没有新增模型请求。eval、批量冲突、失败和早到终态由合成测试覆盖。未运行桌面面板。

### 会话活动开发验证（2026-12-31）

基于 #60 的 `dbaf8fb`，使用相同的隔离环境和官方 OMP 19.9.0、19.9.1。
两版单轮执行和取消均从运行回到空闲。一次审批后分别派发一个和两个子代理。
两项并发时，等待授权、恢复运行、挂起后空闲且计数为 2，随后降为 1 和 0，
根会话再被唤醒并回到空闲。没有子代理与工具重复计数。两版管道命令均在返回后台后
计数为 1，完成后归零。19.9.1 的停止场景在放行前计数先归零，放行后卡片仍正常完成。
使用临时扩展触发确认、选择、输入和撤回，均在实际等待期间进入 requires_action，
退出后回到空闲，没有模型请求。无 ACP 提示的原生自发回合和故障交错由合成测试覆盖。

### 运行中插入开发验证（2027-01-01）

基于 #61 的 `4b6fb7e`。使用同一对官方 macOS arm64 OMP 和隔离回环模型。
保持第一条回复的 SSE 连接，通过本地只读转发器观察原生入队与 ACK，不修改数据。
两版在此时均没有应用通知。放行后第二次模型请求同时包含原输入与插入文本，
一次应用通知先于后续回复。再次提交同一 ID 不增加模型请求或通知，历史中只有一条插入消息。
入队后、放行前取消，父回合取消，插入返回 failed。模型调用共一次，历史没有插入消息。
已采纳后停止则保留一条应用通知和一条历史消息。错配、写入失败与乱序由合成测试覆盖。
未执行 Lody 客户端插入及恢复矩阵。

### 原生限额开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0 和 19.9.1，临时 profile 与本机回环模型。
初始化后、会话建立后和一次普通提示后分别查询。无订阅信号时窗口为空，未发布虚构数据。
错误过滤器返回 -32602。所有查询合计没有增加一次模型调用。
非空订阅、余量与恢复、非法数据、会话和模型切换交错、推送失败由合成 RPC 覆盖。
没有使用官方 OAuth 账户或付费端点，未验证跨进程刷新及桌面额度缓存。

### 编辑器输入建议开发验证（2027-01-01）

官方 OMP 19.9.0、19.9.1，macOS arm64、Node 24.22.1，在临时 profile 注册合成扩展，
调用 `ctx.ui.setEditorText`。声明 v1 的客户端收到一次带原始文字及 UI 请求 ID 的建议，
未声明或声明 v2 均没有建议。全部控制提示正常结束，无模型请求、助手文本或额外用量。
同批交错、换会话、失败处理和身份检查使用合成 RPC。未实测桌面采纳或展示。

### 自动标题开发验证（2027-01-01）

官方 OMP 19.9.0、19.9.1，macOS arm64、Node 24.22.1、隔离 profile 和合成回环模型。
首轮收到一次预期的 generated 标题，模型只收到一次请求，日志没有新增改名记录。
再次输入不重复命名。显式改名回读为 user，重启恢复及预先改名后首轮均不自动覆盖。
取消、旁支、改名交错、通知失败和疑似敏感文本由合成 RPC 覆盖。未实测桌面存储。

### 原项目和工作树开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0、19.9.1。临时 HOME 和临时 Git 仓库，
创建一个真实关联工作树，分别使用原项目和它的路径别名。新建、同连接分叉、重启恢复、
加载、冷分叉及省略项目字段均读回执行目录对应的分组、精确文件、原生 ID 和真实 cwd。
拒绝无关目录和相对路径。只有普通提示产生一次回环模型请求。
错误注册、受管目录碰撞和切换时的变化另用合成夹具。未验证图形选择器。

### 计划模式开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0、19.9.1，临时 HOME 和回环模型。
核对新建、恢复、加载、分叉、标准布尔 setter 及普通 `/plan` 提示的响应和配置通知。
打开和关闭按原生日志的 mode_change 核实，重复设置不追加，模型不变。
不声明布尔支持、只声明 plan 或布尔能力为 null 时不返回、不接受该选项。
全程只有独立的普通用户提示请求了一次模型。拦截、撤回命令、断流和并发使用合成夹具。
未实测桌面选项和原生提案审阅。

### 助手文本阶段开发验证（2027-01-01）

官方 OMP 19.9.0、19.9.1，macOS arm64、Node 24.22.1、临时 HOME。
本机合成 Responses 流在同一消息给出四个文本块，每块两次增量。
实时、当前文件读取和关闭后冷读取均只在前两块传递 commentary、final_answer。
partial_answer 和无阶段块保留原文。ACP 没有携带原始签名。每版一次回环生成。
Codex 编码、子代理、冲突及分叉阶段错配使用合成 RPC，未实测外部供应商或 UI。

### 运行通知开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0、19.9.1、隔离 HOME。
合成扩展的 notify 没有变成 Core 通知。普通提示 `/loop 1 first-message` 在回环模型
完成两次请求，收到一条循环上限 info 后以 end_turn 结束。19.9.1 的原生事件顺序中，
sessionSettled 为 false 的首个结果后仍有下一轮，最终的 notice 在 session_settled 前。
其他来源、身份混淆、取消和宿主拒写使用合成 RPC。未实测桌面展示及真实存储失败。

### MCP Apps 开发验证（2027-01-01）

在 macOS arm64、Node 24.22.1 上使用已核对的官方 OMP 19.9.0 和 19.9.1、
隔离 HOME、本机回环模型及只在内存内工作的合成 ACP 宿主。分别核对
`set_host_tools` 注册与清除、单次审批和拒绝、`host_tool_cancel` 及终态。
两版均通过协商后的模型调用、执行中和结束后的 load、读取视图、应用调用、拒绝
仅模型可见的目标、取消与迟到回复、换会话后移除工具。回环模型输入不含路由 ID、
视图内容、私有元数据或合成 stdio 配置。未运行外部 MCP 服务，未执行 HTML。
合成套件另覆盖所有会话入口、同名工具、分页、重复和归属不明、超时、超限、
半完成的注册和移除，以及通知输出失败。此记录不替代版本矩阵或 Lody 端到端验收。

### RPC 分帧开发验证（2027-01-01）

macOS arm64、Node 24.22.1、同一批官方 OMP 19.9.0 和 19.9.1。临时 HOME 和
本机 Responses 模型返回 1,152,018 字节 UTF-8 文本。两版在默认协议下都只交付
174,598 字节。协商后，实时文本和活动会话的历史回放都逐字节一致，随后提示正常。
扩大合成上下文时，两轮只用了两次模型请求。原上下文触发自动压缩及重试，最终成功。
另测官方原生分块输出的图片消息、握手后的 MCP Apps 全流程、授权取消及清除。
此验证不覆盖接近 64 MiB 时的整机资源状况。握手拒绝、缺片、交错及超时使用合成测试。

### 图片生成开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0 和 19.9.1。隔离 HOME，分别走本机
OpenAI Responses 和 Codex Responses 的合成 SSE 端点。每次首轮返回两张字节相同、
调用 ID 不同的 787,127 字节 PNG，中间有两个文字分片。实时与热回放都按图文图顺序
交付，调用 ID 和各轮切点一致。冷读核对磁盘摘要，未读出图像，也没有转发提示词。
按图像轮分叉后没有第二轮文字。两次用户提示共两次模型请求。未调用付费模型。
合成 RPC 另测错误身份和顺序、缺失或重复、取消、超限、分叉变化与写入失败。

### 定时提示开发验证（2027-01-01）

macOS arm64、Node 24.22.1、官方 OMP 19.9.0 和 19.9.1，临时 HOME，
合成扩展用原生 `appendEntry` 保存两份 `scheduled_prompts` 夹具快照。
两版均核实登记两项、移除一项，热读与冷读回放相同的两次登记和一次移除，
恢复只报告仍在表中的一项。登记和读取未产生模型请求，另一次普通提示只有一次
本机模型调用，没有重复登记。未启动 TUI 定时器，未验证实际定时投递或桌面显示。
合成测试另覆盖跨分支记录、超限、退回旧快照、取消归因歧义、身份变化和写入失败。

### 标题标记归档开发验证（2027-01-01）

在 macOS arm64、Node 24.22.1 和隔离 HOME，分别用两版官方 19.9.0、19.9.1
及临时 profile 中的参考扩展实测。仅设置环境开关或仅安装扩展均未宣告。
配对后核对启动文件、ID 和真实目录。持有原生会话时拒绝，释放后跨连接重复操作，
命名与未命名文件均逐字节还原。另行用真实 OMP 打开已标记文件，原生 ID 和标题符合预期。
过长标题、软硬链接、错误参数、未知目标和已激活连接被拒绝。仅三次构造夹具的
本机模型请求。合成故障覆盖错配回执、超时、原位写中断、恢复失败和文件身份变化。
未制造真实磁盘故障或验证崩溃恢复。普通安装的合同与发布门禁保持原样。

### 重试结束事件次序开发验证（2027-01-01）

在 #74 的 `ef901a1` 与 #45 至 #49 的组合上，以 macOS arm64、Node 24.22.1、
Core 0.4.0、临时 `fixture` profile 和本机合成模型复现。两版官方 OMP 19.9.0、
19.9.1 都能先发成功的 `prompt_result` 和 `session_settled`，再发成功的
`auto_retry_end`。原适配器在此顺序下误报 interrupted。每次包含手动压缩、
六个合成 503 以及原生重试，共八个本机模型请求。只对照事件类别、次序、状态和尝试号。
固定时序的连接测试覆盖结果早到、同批与异步迟到、两秒上限、身份和跨轮隔离、
并发、取消、断连及通知失败。测试不要求在真实运行中强制事件重排。

### Core 0.4.0 整合验证（2027-01-01）

使用适配器 [`763ca7a`](https://github.com/LodyAI/acp-extension-omp/commit/763ca7aff406ba734905daeb6cd11b173cd39896)
的干净导出，含 #45 至 #49、#50 至 #75。macOS 27.2.1 arm64、Node 24.22.1、npm 11.19.1。
各运行使用独立临时 HOME 及 `lody-smoke-<pid>`、`contract`、`probe`、`stock-probe`
或 `fixture` profile。只连接本机合成模型。两次构建的 dist 清单和包字节均一致。
测试包 125,986 字节，SHA-256 `4902f03cf29b963d102dc06e615f0d4d1836ec528f7532f1f9db12807d933195`。
该摘要对应上述提交的验证包，文档更新也会改变归档字节。白名单 59 个文件，归档示例不在包内。

| 官方 macOS arm64 OMP | 可执行文件 SHA-256 | 已安装包 smoke / contract | 原能力探针 | 原版 RPC 对照 |
| --- | --- | --- | --- | --- |
| 19.9.1 | `a4653c878286426d75613f17f7892c5012c99b59ff10eed4fb3712443b6a0a7f` | 通过 / 通过 | `session/fork` 返回 `-32603` | `blocked`，退出码 2 |
| 19.9.0 | `6e0f56d78081aedd269e9fe80fa2e21b8729c9a175b21eba3071db4ff8c451eb` | 通过 / 通过 | 同上 | 同上 |

独立能力探针要求第二进程对仍持有的源文件分叉。在有租约时拒绝，原用例保留为失败。
另以一次性回环夹具对每版各跑 27 组补充场景，全部通过。持有连接空闲时直接分叉，
模型在同一请求中收到源历史、可解码图片和资源链接文字。分支提示未改动源文件，
恢复源文件继续提示也未改动分支。另核对源文件释放后分叉、按轮切点、历史、目标、
审批和表单、子代理、后台与定时登记、插入与撤回、真实重试、大帧、生成图片和可选归档。
MCP Apps 使用模拟 ACP 宿主。真实限额窗口为空，非空内容由合成回归覆盖。

另用 [Lody `39eaeb047b`](https://github.com/LodyAI/lody/tree/39eaeb047b3d4fc4abd1cbd4a00bab361ee27981)
的 TypeScript v1 协议驱动和 Rust `StdioAcpSession` 连接相同安装包。
两个客户端各在两版 OMP 上核对新建、续聊、收到正文后取消、取消后继续、精确恢复和按轮分叉。
共 20 次正常完成、4 次取消。核对活动状态、按模型累计、重启后新计量范围和分叉历史。
TypeScript 驱动解析了当前组合的 14 项默认能力，并验证回放不会重新计费。
这组测试没有协商 MCP Apps 或启用归档，没有运行完整应用。
原版 RPC 对照仍存在确认早于持久写入、无法可靠按键恢复和缺用量无法区分等反例，
继续使用 ACP v1。未验证正式发布、生产模型和跨平台真实二进制。

### 跨进程分叉复测（2027-01-01）

对 [适配器 `6e2dbe2`](https://github.com/LodyAI/acp-extension-omp/commit/6e2dbe23c8ac448e87263b93755e0a60f40d3113)
的干净导出做生产依赖安装，Core 0.4.0、macOS 27.2.1 arm64、Node 24.22.1、npm 11.19.1。
使用上表同一对官方二进制及 SHA-256。两次干净构建的 dist 清单和包字节一致。
该提交的测试包为 130,416 字节，SHA-256 为
`9022f9475a5dbbed13a5d3d88938ce69b715ce3f9fcd2ddc70cb6aa0982ca317`。
本节入包后文件摘要会变化。

每次使用隔离 HOME、本机回环模型和独立的 `lody-smoke-<pid>`、`contract` 或 `probe` profile。
将 `TMPDIR` 设为临时目录的物理路径，例如在 macOS 上先运行
`export TMPDIR="$(cd "$TMPDIR" && pwd -P)"`。使用 `/var` 到 `/private/var` 的路径别名时，
原生会话文件也带别名，独立冷读会按预期拒绝。相同物理路径下，旧版本 `5caac86`
配合 19.9.1 仍在原能力探针的分叉步骤失败。

| 官方 OMP | smoke | contract | 未修改的独立能力探针 | 补充的含图切点复测 |
| --- | --- | --- | --- | --- |
| 19.9.1 | 通过 | 通过 | 通过 | 通过 |
| 19.9.0 | 通过 | 通过 | 通过 | 通过 |

原能力探针确认第二连接分叉期间源字节未变，原连接可继续使用。分支的同一次模型请求
包含历史、可解码图片和资源链接文字。两端后续各自写入，重启后可精确恢复原会话。
一次性补充夹具在含空格及中文的项目中建立三轮历史，图片落盘为摘要。较早切点先被拒绝，
文件列表和源摘要未变。同一连接随后只读历史，带 `worktreeProject` 和最新切点分叉。
核对原生父 ID、全部复制记录和独立续聊。无真实跨平台、生产模型或发布验收结论。

### 跨进程分叉交付前复核（2027-01-02）

对 [适配器 `9a99d83`](https://github.com/LodyAI/acp-extension-omp/commit/9a99d83a3d07b72f67307f57c5c62384163d9137)
的干净导出运行 `npm run check`，1,410 项通过。macOS 27.2.1 arm64、Node 24.22.1、
npm 11.19.1、Core 0.4.0。两次干净构建的 dist 清单和包字节一致。该提交的测试包
131,476 字节，SHA-256 为 `85e034cc3221726abebce3aac45cb0d07d07b67495057ecf94b40c40d4657d50`。
官方 19.9.2 的 `omp-darwin-arm64` 为 368,237,632 字节，SHA-256 为
`59b9fa34f8226dadb83f6989748abc6f0e63dd96e2fced63c958f6a0270ccc65`。19.9.1、19.9.0 的摘要见上表。

仅安装生产依赖，沿用上节的临时 HOME、profile 和本机模型设置。三版均通过 smoke、
contract、未修改的独立能力探针及含图切点复测。补充夹具在分叉时同时切换模型并打开
计划模式，读回两项配置，启动期间没有模型请求，分支首轮实际使用所选模型。
另以 `stock-probe` 在 19.9.2、19.9.1 重跑原版 RPC 对照，仍有确认早于写入等
六项反例，均为 `blocked`（退出码 2）。继续使用 ACP v1。未在 19.9.2 重跑整合验证的
全部补充场景或 Lody 客户端测试。

### 可选归档复核（2027-01-02）

从 [`f501eb8`](https://github.com/LodyAI/acp-extension-omp/commit/f501eb88ad762235b8a0af2e8f24d3e668164b50)
干净导出，在 macOS 27.2.1 arm64、Node 24.22.1、npm 11.19.1、Core 0.4.0 上通过
`npm run check`（1,415 项）。两次干净构建的 dist 清单和包字节一致。该提交的测试包
132,016 字节，SHA-256 为 `8fcebb5a15c850c954ba3548ecd70b256575a023f71b6f71c77d136bdd2b7a38`。
只安装生产依赖，包内不含参考扩展或探针。三版官方 macOS arm64 可执行文件的摘要见上文。

每个用例使用临时 HOME，模型请求只发到本机合成端点。19.9.0、19.9.1、19.9.2 均通过
原 smoke（`lody-smoke-<pid>`）、contract（`contract`）、独立能力探针和归档探针（各自的
`probe`）。从源码运行 `node scripts/archive-probe.mjs /absolute/dist/index.js /absolute/omp`，
仅为临时 profile 复制示例。单开环境变量或单放示例都不宣告归档。双端配对并协商
MCP Apps v1 后核对全部 16 个能力。持有写租约及标题空间不足时均拒写。无标题和中文标题
跨连接重复归档、撤销不重写，撤销后文件逐字节还原。每版只有创建三个测试会话的三次
模型请求。未测试实际磁盘故障、其他平台或生产模型。

### MCP Apps 默认审批复核（2027-01-02）

从 [`59d2ecf`](https://github.com/LodyAI/acp-extension-omp/commit/59d2ecf0bf37854a8a10794180225d2975c16c4e)
干净导出。macOS 27.2.1 arm64、Node 24.22.1、npm 11.19.1、Core 0.4.0。
`npm run check` 通过 1,426 项。两次干净构建的 dist 清单和包字节一致。
该提交的测试包为 132,828 字节，SHA-256 为
`bd070e4cb567b8da84b48a565582db6c18da7ee5624522793cf924db9a6c636e`。
仅安装生产依赖。沿用上文的官方二进制、临时 HOME 和本机回环模型。
19.9.0、19.9.1、19.9.2 均通过 smoke、contract、独立能力及可选归档探针。

额外使用一次性的 `probe` profile 与内存 ACP 宿主。三版在默认配置下都复现了
#78 先收到 `host_tool_call` 就返回失败的行为。新包在每版分别验证默认配置和
`tools.approvalMode: always-ask`。每种配置都通过单次批准、执行中和结束后的 load、
资源读取、视图工具调用、拒绝仅模型可见的目标、切换后移除工具和旧视图失效。
另在两种配置下各跑一次拒绝和在途取消，迟到回复未恢复视图，后续提示可用。
模型输入不含路由 ID、视图 URI 或合成私有标记。未启动外部 MCP 服务或执行 HTML。

同一安装包在 19.9.2 上补测标题、配置、按回合分叉、热读与冷读、目标、插入与撤回、
子代理列表、输出和取消、手动压缩。用临时合成扩展验证输入建议、表单明确选择否、
定时登记和移除的历史回放。插入测试只观察原生回执，不改写数据。连同归档与 MCP Apps，
覆盖 Core 0.4.0 的 12 个请求，观察到用量、活动、插入确认、输入建议与子代理事件。
限额查询返回空列表，非空推送仅由合成 RPC 覆盖。未验证真实订阅、定时投递和客户端界面。

## Remaining gates

The OMP 18.2.8 baseline real contract passed on macOS arm64 / Node 22.22.3
with the official `omp-darwin-arm64` asset (size and SHA-256 in
`COMPATIBILITY.md`); other OS targets for 18.2.8 remain unverified.
截至 2026-11-16，当前适配目标为 OMP 18.20.2，上一稳定版回归目标为 18.20.1。
两者都在干净提交 `d6362de` 的导出上通过了 smoke、contract 和能力探针，范围是 macOS arm64 /
Node 26.13.0 单一工具链；仍不是 tag 上的完整平台矩阵行。
18.18.x 与 18.12.x 记录保留原提交、工具链和限制，只作历史证据。
这些历史记录及直接 load/resume 成功均不关闭当前 baseline、平台或能力宣告门禁。
用例 5/7/9 的合成部分继续与真实 OMP 证据分开。
2026-11-16 用户裁决：目前只有 Mac 可以做测试，Release 1 的批准矩阵只含 macOS arm64 上的
Latest stable 和 Previous stable 两行。本节提到的其他 OS 目标对 Release 1 不构成门禁，
仍照实列为未验证，不声称支持。Linux 和 Windows 上只有 CI 的合成测试，没有真实 OMP 证据。
Agents still must not download OMP without such authorization. The 2026-10-09
names 18.8.6 and 18.8.5 are not the current target. 18.8.4 above is neither
row, including when it is the `omp` found on `PATH`. Required next
evidence includes supported OS targets for that matrix, and native
background/compaction behavior.
Independent maintainer review, reproducible release packaging, and public
artifact SHA-256/size read-back are separate gates; npm package smoke is not
evidence that Lody's managed-runtime download/install pipeline has passed.
