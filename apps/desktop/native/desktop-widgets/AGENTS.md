# macOS 桌面小组件不可约简约束

- `WidgetCenter.reloadAllTimelines()` 只能由宿主主进程发起（非 helper）；受系统每日预算限制，变化刷新间隔 ≥10 分钟、无变化 45 分钟保活。
- 不设 `widgetURL`（本机可能共存多套注册 `cindy://` 的 Cindy）；发布重签须保留 `--preserve-metadata=entitlements`。
