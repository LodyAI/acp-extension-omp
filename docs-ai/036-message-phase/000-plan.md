# 036 — 助手文本阶段：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2027-01-01 |
| **规格核对** | 2027-01-01，独立 reviewer `omp_review` 两轮核对，允许实现 036。 |
| **相关** | [Core](https://github.com/LodyAI/acp-extension-core/blob/v0.4.0/README.md)、[上游签名编码](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/ai/src/providers/openai-shared.ts)、[子代理事件](../027-subagent-runs/000-plan.md)、[历史回放](../028-history-cuts/000-plan.md) |

## 背景

Core 的 LodySessionMeta.messagePhase 区分 commentary 和 final_answer。
用合成 Responses 端点在 OMP 19.9.0、19.9.1 观察到同一助手消息可以含两种阶段。
message_update 用 contentIndex 指向当前文本块。message.content、事件 partial 和
get_entries 都带有版本 1 的 textSignature。上游也可能收到 partial_answer。
适配器目前传递增量文本，丢掉了这些可用的阶段信息。

## 目标

- 原生助手文本块有肯定证据时，在标准 ACP 消息更新中携带 Core 阶段。
- 根消息、已归属的子代理流和历史读取使用相同的解释。维持文字、顺序与既有身份。
- 输入不明时继续传输原有文本，不添加阶段。禁止透出签名、内部推理或上游标识。

### 非目标

不增加方法或声明新能力，不从工具、消息位置、结束原因或正文推断阶段。
不改变先前已发送的块，不复原推理过程，不引入流式缓存或模型请求。

## 方案

1. 提议新建 src/message-phase.ts，使用 Core 的 LodySessionMeta 类型，限定 OMP 的
   openai-responses 和共用编码的 openai-codex-responses 两种助手消息。
   只解析有界的 JSON 文本签名，检查版本、非空 ID 和两个可表示的阶段。
2. 在[根增量](../../src/connection.ts)和[子增量](../../src/subagents.ts)通过
   既有归属检查后，用本帧 contentIndex 选取文本块。若有 partial，确保两处签名一致。
   冲突、缺失或越界时只保留原始增量。与文本无关的块不继承阶段。
3. [历史](../../src/history.ts)投影时直接读取当前助手块。
   保留工具、用户、分叉切点及用量语义，分叉复核纳入已经对外投影的阶段。
4. 不二次解释任意供应商的签名或用户构造的 JSON 文本。输出只增加合法枚举的
   `_meta.lody.messagePhase`。

## 备选与决策

按消息级别缓存会将同消息中的多个阶段混在一起。等待 message_end 才发内容则破坏流式体验。
选择逐块按现有上游证据转发。partial_answer 不能确定对应 Core 的哪种阶段，因此省略。

## 验收

- 合成测试覆盖同消息两种阶段、签名失配和缺失、未知阶段或版本、错误索引、
  错误角色及来源、子流和回放。确保非文本证据不会进入 ACP。
- 在两版官方 OMP 上使用隔离 profile 和合成 Responses 流，核对实时阶段、
  热读取及冷读取。普通 completions 流仍只传文字。
- 运行独立检查、构建、打包安装及与已有 PR 的组合验证。记录未测的供应商和客户端。

## 修订记录

暂无。
