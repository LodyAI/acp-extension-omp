# Release checklist

This repository is the canonical source for the standalone adapter. Release
only after independent review and the approved real-contract matrix; do not
publish artifacts or update Lody's manifest from an unreviewed branch.

## Before the first release

022 的 `candidate/v2` 标为 `private`。它只用于联测，并且与根包分开打包。
五个官方版本的预期拒绝、配套源码实验和本地可复现检查，均不能勾选下列发布条件。
独立审核和官方兼容性证据完成前，保持已固定的产品组合。

- [x] Confirm canonical repository ownership and maintainer permissions.
- [x] Keep the adapter independent from Lody's workspace and use a released,
      pinned `acp-extension-core` dependency.
- [ ] Pass synthetic tests and the approved OMP version matrix.
- [ ] Review every advertised ACP capability against real-contract evidence.
- [x] Run the build in a clean environment with a locked dependency graph.
- [x] Inspect the npm archive file list for generated caches, sessions and
      `node_modules`; independently install and smoke it.
- [ ] Have an independent reviewer inspect source, tests, and release bytes.


## Artifact acceptance

1. Build the adapter reproducibly from a tagged source revision, and record the
   Node and npm versions used: the archive's gzip bytes differ between
   toolchains even when its contents are identical.
2. Record the generated archive's exact byte size and SHA-256.
3. Publish only through the maintainer-approved immutable artifact channel.
4. Fetch the public artifact again and read back its actual bytes, size, and
   SHA-256.
5. Compare the public read-back with the generated values.
6. Only then update Lody's pinned runtime manifest.

OMP itself remains user-installed and is never included in the adapter artifact.
No credential, cookie, token, or provider configuration belongs in release
outputs or logs.
