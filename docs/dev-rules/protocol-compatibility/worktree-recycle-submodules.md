# worktree 回收遇到子模块时的原因与处理动作

本机 Host 通道按合同指纹精确匹配，`worktree-recycle:list` 与 `worktree-recycle:control` 的 v1 结构不变。

- `worktree-recycle:list:v2` 的 `reason` 追加 `submodule-dirty`（子模块有未提交改动）与 `submodule-unpushed`（子模块有未推送提交）。原有的 `submodule` 表示无法确认子模块内容是否已保存到别处。
- `worktree-recycle:control:v2` 的 `action` 追加 `discard`，只接受因 `submodule-dirty` 或 `submodule-unpushed` 暂停的记录；无法确认的 `submodule` 不提供删除，仅能 `retry` 或 `keep`。Host 记下用户确认时的子模块内容指纹，删除前重新核对；内容有变化就再次暂停，不沿用旧确认。`retry` 与 `keep` 会清除尚未使用的确认。
- Desktop 仅在 Host 声明的 v2 指纹一致时改用 v2，否则回到 v1。Host 只支持 v1 时，Desktop 不发送 `discard`，按不支持处理；`retry` 与 `keep` 照常可用。
- Host 在 v1 返回前把两个新原因改回 `submodule`，旧 Desktop 沿用原有提示。
- 回收记录新增可选的 `discardSubmodules` 与 `submoduleReleaseRetry`，旧版本读取时忽略。旧版本因 `submodule-unsupported` 暂停的记录，新版本启动后自动重新检查一次。
