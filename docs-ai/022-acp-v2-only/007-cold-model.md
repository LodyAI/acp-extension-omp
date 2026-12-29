# 022.007 — 用明确选择的模型恢复原会话

## 背景

历史记录的模型可能已从本机目录移除。此前适配器先让 OMP 按旧配置打开会话，然后才选择新模型。即使用户已经选好可用的替代模型，打开原生文件也会先失败。

## 变更

[冷恢复](../../candidate/v2/src/connection.ts)先核实工作目录、原生文件和会话 ID，再读取该文件的[模型目录](../../candidate/v2/src/configuration.ts)。
只有明确选择且仍可用的模型，才把目录里的原始 `provider`、`modelId` 随 `switch_session` 一次下发。
绑定后[核实当前模型](../../candidate/v2/src/session.ts)，不再调用 `set_model`。模型消失、身份或实际选择变化时停止回放。

未提供目标或目标不可用时不代选模型。原模型仍可用时返回实际配置，原模型也已下架时保留失败。
新建和活动会话恢复沿用已有的配置逻辑。

## 引用

[计划](000-plan.md) · [配置回归](../../test/v2/configuration.test.ts) · [原生 RPC](https://github.com/can1357/oh-my-pi/blob/b5d5c0788df0edc83b960a1765eae2158de9b53e/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L1220)

## 当前状态

隔离联测先用 `probe/probe-vision` 新建会话，再将它移出本地模型目录。
无目标及目标无效时均拒绝。明确指定 `probe/probe-model` 时经目录别名恢复成功，文件与原生 ID 均保持不变。
新增一次模型选择，收到一个根回放完成标记，模型请求为零。未切换发行入口。
