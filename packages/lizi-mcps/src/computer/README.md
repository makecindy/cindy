# Cindy Computer 动作批次与读回

- `zoom` 使用同一任务、同一驱动会话最近一次带截图的窗口观察，放大后的图片随结果返回。换窗口或连接后先用 `get_window_state` 重新取图。驱动不再提供 `zoom` 时（0.86 起），Cindy 另取一张原尺寸窗口图在本机裁剪，并把带 `from_zoom: true` 的点击和拖动坐标换算回窗口截图；同一窗口重新取图后要重新放大。
- 驱动移除的 `double_click`、`right_click`、`hotkey`、`move_cursor`、屏幕尺寸、指针位置和桌面概览由 Cindy 换成新版驱动的等价调用。安全检查始终针对 Cindy 的原始工具名和参数，换算只发生在派发前。对应关系见 [computer-driver-compat.ts](../../../../apps/desktop/src/main/mcp-integrations/computer-driver-compat.ts)。
- 只需画面时，给 `get_window_state` 传 `include_accessibility_tree: false`，或在窗口动作上使用 `observe: { include_accessibility_tree: false }`。支持的驱动会跳过元素树读取。旧驱动仍可按原方式读窗，Cindy 在返回结果前移除元素树和快照标识。可直接从 `observation.data.screenshot_file_path` 判断下一步，图片缺失、过期或不清晰时重新读窗。
- 纯截图会使该窗口的旧元素引用失效。要向指定元素输入文字，先重新读取包含该元素的窗口树。若安全检查期间同一窗口的观察被替换，Cindy 会返回 `STALE_SNAPSHOT`，不派发旧请求。截图不会绕过前台输入的三秒空闲保护，鼠标拖动仍由 cua-driver 执行。
- `run_steps` 在同一 PID 和窗口内顺序执行 1–16 个动作，沿用逐步保护，不支持桌面目标或嵌套批次。顶层可用 `pid` 和 `window_id`，或用 `app`（按 process_name/app_name 忽略大小写完整匹配，可加 `window` 标题片段）唯一定位窗口；步骤里的元素动作可用 `role`、`name`、`nth` 代替 `element_index`/`element_token`，执行前会重新读窗解析并沿用同一套校验。步骤支持 `{tool,args}`、参数平铺的 `{tool,...参数}` 和单键对象 `{click:{...}}` 三种写法。明确送达但效果未确认的步骤归入 `unverified_steps`，允许继续并在末尾统一读回；拒绝、驱动异常、部分输入和疑似未执行仍立即停止。较早动作可能改变窗口时，后续定向文本输入需要重新观察。
- 自动读回只在窗口未被另一次读取接管、行未新增、删除或重新编号时沿用快照。带 `reusable_snapshot: true` 的令牌可用于非文本动作；定向文本输入仍需新的窗口观察。其他读回只作证据。结果已经附带可用观察时，不再建议重复读取同一窗口。
- 拒绝提示只给当前窗口内受支持的替代动作，不放松安全字段、快照、前后台或窗口边界。驱动报告动作可能已经生效时先读回，不盲重试。

在 KDE Plasma Wayland 会话中，桌面端通过合成器的输入空闲通知检查前台操作。键鼠停止至少三秒后，显式前台操作可以继续；如果期间有过输入，桌面坐标操作还需要新的截图。锁屏、无法确认锁屏状态、座席不明确或合成器无响应时，前台操作会被拒绝。

实现见 [server.ts](server.ts)、[snapshot-tracker.ts](snapshot-tracker.ts) 和 [result.ts](result.ts)。

## 用 call_tool 在后台计算 7 + 8

先检查权限，用 `list_windows` 确认计算器的进程和窗口。假设它们是 42 和 7，计算器已清零。下面每行是一次 `call_tool` 的参数。

```json
{"name":"get_window_state","args":{"pid":42,"window_id":7,"include_screenshot":false}}
```

假设这次返回的 7、+、8、= 按钮令牌依次为 `calc1:0` 到 `calc1:3`。实际调用时替换为本次读取的精确标识和令牌。

```json
{"name":"run_steps","args":{"pid":42,"window_id":7,"steps":[{"tool":"click","args":{"element_token":"calc1:0","delivery_mode":"background"}},{"tool":"click","args":{"element_token":"calc1:1","delivery_mode":"background"}},{"tool":"click","args":{"element_token":"calc1:2","delivery_mode":"background"}},{"tool":"click","args":{"element_token":"calc1:3","delivery_mode":"background"}}],"observe":{"include_screenshot":true}}}
```

检查末次观察中的显示值是否为 15。含首次读窗共 2 轮，逐次点击并在最后一步读回共 5 轮。若令牌已失效，重新读窗并确认当前显示值再继续。

`get_desktop_state`、显式请求截图的 `get_window_state` 和动作的 `observe` 成功时，支持此功能的宿主可在首个文本块后附上原尺寸 PNG。图片与文本中的 `capture_id` 对应。超过 140000 字节或指定 `screenshot_out_file` 时只返回文本，保留截图路径。
