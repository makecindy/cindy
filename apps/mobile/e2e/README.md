# 移动端 Maestro 回归契约

V3-MOBILE-01 更新测试流程、选择器、模拟主机与截图清单，不涉及 UI 改动。旧断言以迁移前的 `088f6b16bd` 为参照，不把消失的入口当作通过项。

## 列表与队列

| 旧流程或选择器 | 当前验证 |
| --- | --- |
| `deviceInformation.tasks`、`deviceDetail.sessionList` / `sessionRow` / `toolbarActions` | 设备管理仍核对设备信息页及返回；全部任务改从首页长按项目，进入 `home.projectOptions.allTasks`，再核对 `deviceDetail.projectSessionList` 和指定任务 ID。 |
| `deviceDetail.searchToggleButton` / `searchInput` / `filtersToggleButton`、`statusFilter.active/archived/all` | 项目搜索、状态菜单、实际命中与排除其他行、清除查询与恢复归档任务；Android 使用自绘菜单项 ID，iOS 使用本地化标签。 |
| `deviceDetail.statusFilter.automation`、`automationGroupRow/Children/Child` | 在项目列表展开自动化组与子任务；旧全设备自动化过滤入口不再等价，不计作已覆盖。 |
| `selectionBar` / `selectionHeaderActions` / `selectionCount` / `sessionSelectionMark` / `clearSelectionButton` / `bulkPrimaryActions` / `bulkDangerActions` / `bulkNotice` | **阻塞：** 设备详情批量选择入口已移除。旧长按多选、清除选择及批量界面断言不能由单行侧滑替代。 |
| `bulkPinButton` / `bulkUnpinButton` / `bulkArchiveButton` / `bulkRestoreButton` / `bulkDeleteButton` / `bulkConfirmCard` / `bulkConfirmActions` / `bulkConfirmButton` / `bulkConfirmCancelButton` | **阻塞：** 旧批量按钮、确认和取消语义尚无等价入口。新的单行回归单独检查置顶与取消置顶、归档与恢复、删除入口与关闭菜单，不执行删除。 |
| `visual-device-detail-selection` | 独立的新截图名 `visual-device-detail-swipe`，不能沿用旧批量确认图像的基线。 |
| `visual_session_states.yaml` 的旧设备搜索和通用行 ID | 通过项目搜索定位 idle、running、queue、pending 的各自任务 ID，保留状态检查和截图。 |
| `queue.inline.section`、`pendingSend.actions/edit/steer/remove.<id>` | 队列项气泡及其 `queueMenu` / `queueStatus`，菜单必须提供编辑、插话、取消发送。 |
| 两次编辑、取消编辑、插话后收到第二次编辑内容 | 保存前检查编辑器旧值，保存后检查队列新值；取消第三次临时修改后原文保留，插话后气泡消失且模拟主机收到第二次编辑的内容。Android 校验获焦的原生 `editor`，iOS 校验 `session.composerRichInput`。 |

## 文件预览与原生选择

- 三种附件（Markdown、PDF、Drawio）的打开、文件名、文档页和关闭返回改走 `preview.documentPage` / `preview.title` / `message.imageLightboxCloseButton`。真实远程文件取件和格式渲染仍需隔离中继验证，文档页出现不代表内容已读取成功。
- 普通详情和 diff 使用 `preview.header` / `preview.title` / `preview.close` / `preview.more` 代替旧 payload header、subtitle、close、copy、open 按钮。diff 仍检查正文、路径复制、文本加载及 ready 状态，并核对关闭后原消息入口仍存在。
- 无远程媒体 resolver 的旧 `message.filePayloadBody`、`message.filePreviewLoadButton`、`message.fileFallbackStatus.pdf/drawio`、路径动作与复制反馈，在 `messageSourceLabelsRender.test.tsx` 中实际渲染并验证 Markdown 加载内容、PDF/Drawio fallback、剪贴板写入、关闭回调；这些断言不是混合附件画廊的端到端文件取件证据。详情菜单的复制和链接打开分别验证非空内容、可直开 URL、不可直开路径及空内容。
- `message_selection.yaml` 保留英语系统的原生 Copy 顺序；简体中文 iOS 使用 `message_selection_ios_zh.yaml`，等待并点击系统“拷贝”，不匹配消息工具栏“复制”。两个流程都要求连续执行长按、等待、点击，且仍停留在会话内。

## 静态检查边界

`maestro-flow-smoke.mjs` 的 required 清单覆盖上述入口及共享子流程。YAML 解析验证引用闭合，Copy 顺序检查拒绝删除、调换、条件化或可选化步骤；生产锚点扫描排除测试文件，动态行、动作、菜单项按源码插值片段核对。字面锚点存在不证明两端界面可达。

同时清理了仅测试引用或已失效的旧辅助锚点：新任务权限入口现为 `newSession.permissionIndicator` / `permissionSheet`，上下文媒体选择为 `contextSheet.mediaSelect.<id>`；会话同步、用量、概要与搜索分别核对 `session.unsyncedSyncButton`、`usageDetails`、`menuChip.<id>`、`detailsSearch` 和 `searchClearButton`。旧 `session.menuReadOnlyNotice` / `session.collaborationReadOnlyComposer` 已无原选择器，保留 `interaction.readOnlyCard` 和现有只读布局行为单测，不宣称旧界面已恢复。原失效的 `deviceDetail.listContext` / `listContextCount` 不等价于新项目列表。原有效的文件 fallback、权限、消息、同步等生产锚点仍受检查。

## 运行方式与证据

静态检查：

```bash
pnpm --filter mobile test:e2e:maestro:check
```

无服务器的 UI 回归：在独占模拟器中运行原生指纹匹配的调试包，用本 worktree 的独立 Metro 端口和 `--mock` 启动，确认进入内置模拟数据首页，不使用真实账号或正式中继。下面的流程不清除登录、不调用真实主机、不保存或投递队列草稿；结束时停在 visual queue 会话，重跑前返回首页。系统选择菜单使用英语或简体中文 iOS。

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
maestro --device "$SIMULATOR_ID" test -e APP_ID=com.xd.cindy apps/mobile/e2e/maestro/visual_mock_project_queue.yaml
```

需要隔离主机的流程由 `local-device-link-smoke.mjs` 运行；列表与 visual states 单独执行时默认使用 visual 主机场景，controls suite 的 queue 使用 controls 场景，file suite 使用 basic 场景。服务端已不在此客户端仓；现有 runner 仍要求本地健康检查和 dev-login，缺少该环境时不能用正式服务替代。静态检查与内置 mock 均不证明真实跨端同步、断线重连、权限或远程持久化成功。
