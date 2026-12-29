# acp-extension-omp · ACP v2 私有候选

供 [#26 的分层 PR](https://github.com/LodyAI/acp-extension-omp/pull/26) 联测。唯一入口为 `acp-extension-omp`，只接受 ACP v2，内层进程固定为 `omp --mode rpc`。要求 Node 22.14+（22.x）或 23.6+。本包不携带 OMP、凭据、模型或桌面客户端。

**需要提供原生插入回执、工作区目录和事件绑定的 OMP。** 未修改的官方 19.8.13 和 19.8.14 无法完成握手。请按[与此候选匹配的补丁说明](https://github.com/LodyAI/acp-extension-omp/tree/894b44b8a52b74363f42458be9d7be1eb17ed062/docs-ai/022-acp-v2-only/review)校验两份补丁的 SHA-256。若从源码构建，只取同一检出内的 `docs-ai/022-acp-v2-only/review/`，不要叠加旧版补丁。

仅在隔离的测试环境中使用。同一进程单次只激活一个根会话，工作目录为启动目录。先关闭当前会话再切换。

- 以真实 `sessionFile` 恢复和回放。提交响应确认插入，前台完成看 `state_update`。请求结果不明时不自动重发。
- 单次提交含链接的拼接文本最多 500,000 个 UTF-16 单元，图片最多 8 张，合计 4 MiB。分页恢复时单条原生记录须小于 63 MiB。
- 模型、图片、改名、提问、可见摘要、工具、计划、子任务和后台列表按实际能力提供。Goal 需要 Core 协商。无法证明的控制保持关闭，包括 fork、强制终止子任务、Steering、Advisor、Loop 和 MCP 桥。
- 失败时停止新提交，保留原生文件及未确认的请求。核对历史和键后，再由维护者显式切回验证过的客户端和制品。没有在线协议回退。

从仓库根目录运行 `npm ci`、`npm run check`、`npm run verify:v2`。要单独打包，在本目录运行 `npm ci` 和 `npm pack`。真实进程与隔离测试命令见[测试记录](https://github.com/LodyAI/acp-extension-omp/blob/894b44b8a52b74363f42458be9d7be1eb17ed062/TESTING.md)。
