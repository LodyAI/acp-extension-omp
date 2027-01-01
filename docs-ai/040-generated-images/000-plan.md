# 040 — 映射官方 Responses 图片生成结果：计划

| | |
| --- | --- |
| **状态** | 已实现 |
| **锚点日期** | 2027-01-01 |
| **规格核对** | 2027-01-01，独立 reviewer `contract_review` 两轮核对，允许实现 040。 |
| **相关** | [Core 工具标识](https://github.com/LodyAI/acp-extension-core#canonical-tool-ids)、[OMP Responses](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/ai/src/providers/openai-shared.ts)、[Codex Responses](https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/ai/src/providers/openai-codex-responses.ts)、[历史和分叉](../028-history-cuts/000-plan.md)、[大帧](../039-rpc-frames/000-plan.md) |

## 背景

Core 的 ImageGeneration 是工具标识，和接收用户图片的 ACP prompt 能力独立。
官方 OMP 两版都在 Responses 的 image_generation_call 完成时写助手图片，
并在最终消息的 openaiResponsesHistory 中保留同次生成的 ID 和数据。
一个回答中可能有多张图，也可能有相同字节的不同生成。执行提示中没有独立的
生成开始事件。在完整终帧到达前不发布猜测的生命周期。

## 目标

- 仅把有原生生成记录和对应助手图像的终态结果映射为标准工具及 Core 标识。
- 在实时输出和可验证的历史回放中使用同一稳定 ID。让含生成图片的完整回答
  也能得到可验证的 forkAtTurn 切点，保持公开内容顺序和身份。
- 只交付图像数据和 MIME，排除原始提供商载荷、提示词、路径和私有字段。

### 非目标

不新增图片请求、调用图片提供商或读取私有附件。不从 eval、工具标题、路径、
文件扩展名、普通工具结果、截图或模型文本推断生成。用户输入能力保持不变。
不把无证据的图片当成完整回答，不为没有完整生成证明的消息提供切点。

## 方案

1. 复用 [历史](../../src/history.ts) 现有的 MIME、规范 base64、签名和大小检查。
   只取 Responses 与 Codex Responses 助手消息中配对的终态记录。
   验证提供商、响应 ID、完成状态和图像序列。排除合成、失败、歧义、超限和
   缺失信息。独立的生成条目即使字节相同也保留各自的原生身份。
2. [连接](../../src/connection.ts) 在已准入、仍归属当前根提示的真实消息开始后，
   仅在匹配的 message_end 发布。防止跨会话、子运行、重放、取消或丢失所有权。
   无法确认结果时不发布图片。收到 image_end 后暂存同一消息后续的公开文本块，
   按原生索引把已核实的图片与文本顺序送入现有通知队列。只保留有界的文本，
   无效、超限或没有匹配终帧就按收到的顺序放行文字，丢弃图片候选。
   图片之前和普通回答的文本仍按到达顺序流式传递。
3. 一个完成的生成用一条 status 为 completed 的 tool_call 表达，按 Core
   `LODY_TOOL_NAMES.imageGeneration` 标记 `_meta.lody.toolName`。
   内容只有一个 ACP 图片块。根据提供商、响应和原生生成 ID 派生不透明调用 ID。
   不伪造开始时间，不影响任务、活动、用量和用户消息。Lody 消费端可接收这种终态。
4. [历史](../../src/history.ts) 对可核实的内联结果作同样投影。原生磁盘日志常以
   blob:sha256 引用代替图像数据。保留引用的身份比较，不读取附件或向宿主传路径。
   回放不把缺失的字节拼成图像。
5. 扩展[切点](../../src/cuts.ts) 对可验证的助手生成图片的内容归一化。保持旧的
   纯文本和用户图像签名。分叉前后核对图片顺序、稳定身份、内容和 MIME，
   允许相同图片在一侧已外置。复用现有的消息树、叶子与来源验证。
6. 沿用 [#27](https://github.com/LodyAI/acp-extension-omp/pull/27) 分帧能力。
   更新根合同与测试记录，无新包、命令、协议版本或能力开关。

## 备选与决策

- 转发 image_end 的部分快照无法证明它就是已完成的生成调用，事件也没有生成 ID。
- 工具调用的图像可能只是截图或输入预览。必须同时具备原生生成记录及匹配内容。
- 冷读附件需要新的存储边界。只使用内联字节，并将引用限制在摘要核对。

## 验收

- 合成测试覆盖图文混排、候选失效或超限时的文字回退、多图、相同内容、两个 API、角色和归属错误、重复、取消、
  非生成来源、歧义、大小和编码、私有字段、回放与分叉内容变化、通知失败。
- 两版官方 macOS arm64 OMP 使用隔离 HOME、回环 Responses 和合成 PNG，
  验证真实大帧、稳定 ID、顺序、热读、冷读、按轮分叉和后续提示。没有付费端点。
- 类型、完整测试、打包安装、已有 PR 的组合与真实合同验证。

## 修订记录

暂无。
