# Repository boundary

This repository owns only the standalone `acp-extension-omp` adapter. Lody
consumes a reviewed, pinned runtime artifact; it does not import this package
through its workspace.

## Adapter repository owns

- 根包的 V1 翻译在 `src/`，独立 V2 候选的运行时代码只在 `candidate/v2/src/`。
- 合成测试在 `test/`，隔离的真实进程验证在 `contract/v2/` 和 `scripts/`。
- the standalone package, lockfile, CI, compatibility policy, and release docs.

## Lody repository owns

The builtin provider registration, runtime manifest, managed-runtime resolver,
CLI settings, executable override, MCP policy, artifact packaging, and
Lody-specific tests stay in the main Lody repository. They are not adapter
package source files.

022 只把两份配套补丁作为审阅材料放在 [review 目录](docs-ai/022-acp-v2-only/review/README.md)。
OMP 拥有持久条目、文件身份、原生能力和任务归属。Lody 必须在启动前选定协议，
按标准设置确认显式模型，区分插入和前台完成，并在历史与实时分界处恢复客户端状态。
任何一端缺少前置能力都不能用 V1 重试同一输入。

## Integration order

1. Review the adapter boundary and capability claims independently.
2. Run synthetic checks and the approved real-contract matrix.
3. Build and inspect a reproducible immutable runtime artifact.
4. Prove Lody's refresh/install path against a temporary mirror and throwaway
   manifest.
5. Publish through the maintainer-approved immutable artifact channel.
6. Read back public bytes, size, and SHA-256.
7. Only then update Lody's tracked runtime manifest.

OMP remains user-installed. No credential, cookie, token, provider configuration,
user session, or OMP executable belongs in this repository or its artifacts.
