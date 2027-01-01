# 035 — 独立的计划模式选项：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2027-01-01 |
| **规格核对** | 2027-01-01，独立 reviewer `omp_review` 两轮核对，允许实现 035。 |
| **相关** | [启动模型](../018-startup-session-config/000-plan.md)、[交互](../026-native-interactions/000-plan.md)、[Core 选项](https://github.com/LodyAI/acp-extension-core/blob/v0.4.0/README.md#standard-acp-configuration)、[原生计划控制器](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/modes/rpc/rpc-plan.ts) |

## 背景

Core 使用标准 ACP 布尔配置 `plan_mode` 表达“先计划再实现”，不要求独立的初始化能力。
OMP RPC 启动后发送命令目录，get_state 给出 planModeEnabled。官方 19.9.0 和
19.9.1 都提供内建 /plan on 和 /plan off，返回本地已处理，工具集随状态改变。
分叉和切换默认离开计划模式。原生 /plan 经过输入钩子，并没有独立 setter。

## 目标

1. 从可确认的原生计划状态构造 Core 标准选项。保留模型选择及返回的完整配置列表。
2. 通过 session/set_config_option 选择布尔值，和模型一样排他地执行、核实和发布。
   支持 new、load、resume、fork 的启动配置。请求缺省时保留 OMP 的实际选择。
3. 识别用户直接发出的 /plan 导致的变更。避免重复切换及重复通知。

### 非目标

不添加 /plan 以外的快捷命令，不实现自动审批。计划内的普通工具仍走原授权流程。
专用提案对话框没有工具调用 ID，维持拒绝；其映射需要单独核对。
不设置沙箱、审批策略、用户偏好或跨会话记忆，不自行发模型请求。

## 方案

1. 仅当 ACP 宿主通过 `clientCapabilities.session.configOptions.boolean` 提供
   非空值对象（包括 `{}`）时，才允许启动或运行时选择布尔值、返回或更新布尔选项。
   缺省、null 或只有 clientCapabilities.plan 不算支持。
   在 [连接](../../src/connection.ts) 对 ready、内建命令目录、非空原生身份和
   布尔 planModeEnabled 同时成立的会话，使用 Core 的 createPlanModeConfigOption
   和 LODY_PLAN_MODE_CONFIG_ID。无证据的旧版本只有原有模型入口。
   需要时提议新建 src/plan-mode.ts，集中处理原生控制和证据。
2. 启动配置先校验类型与支持的键。显式 modelId 优先，原生确认模型后才切计划状态，
   在交付 ACP 身份前读回。与工作树、身份、用量及活动绑定兼容。
   遇到未支持的显式选项报错，不静默忽略。更新时只接受标准布尔请求。
3. 对有变更的写入，重新核实当前文件与 ID、空闲和原生命令目录中唯一的内建 plan，
   只发送固定文本 /plan on 或 /plan off。要求同票、命令名一致、agentInvoked:false 的
   明确本地成功，最终状态同一身份、预期的布尔选择、模型不变且仍然空闲。
   命令触发了模型或结果无法判定时使连接失效，避免遗留无人持有的工作。
   不自动重试或重置，不把命令输出变成回复或用量。
4. 普通提示中直接切换 /plan 时，用真实状态检查后更新配置。
   对计划中可能退出的原生回合按需刷新。配置通知随已有队列排空，处理关闭和通知失败。
   在本地控制期间不把输入钩子的内容伪装成宿主提示；明确记录钩子可干预的限制。

## 备选与决策

- 仅在适配器缓存布尔值不能保证 OMP 使用计划工具集。
- OMP 没有专用命令，直接把任意配置文本传给 prompt 可能执行普通提示。
  限制为已发现的内建命令和固定参数，用明确的本地响应与终态验证结果。
- 没有必要为布尔控制另建扩展方法。计划提案的审阅和批准也不等同于切换模式。

## 验收

- 覆盖协商和未协商 ACP 两侧，确保旧客户端不会收到布尔选项。
  覆盖模型与布尔配置组合、四个启动入口、类型错误、禁用或冲突的命令目录、
  配置已相同、普通命令切换、并发、回读不符、拒绝、断流、通知失败与跨会话切换。
- 官方 19.9.0、19.9.1 用隔离 HOME 和合成回环模型核对实际 planModeEnabled
  或原生日志 mode_change，切换不请求模型，不改设置。检验标准布尔 ACP 传输。
- 执行类型、测试、构建、打包安装和已有 PR 组合验证，记录未验证的外部 UI。

## 修订记录

暂无。
