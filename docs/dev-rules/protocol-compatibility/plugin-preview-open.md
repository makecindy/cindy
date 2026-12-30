# 在用户正在用的电脑上打开插件预览（`plugin-preview-open-v1`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。页面内容经[本地网页转发](web-page-tunnel.md)传输。

- 电脑控制端声明能力 `plugin-preview-open-v1`；手机不声明。插件 API 为 `cindy.preview`，执行插件的电脑是被控端。
- **插件主动打开**（没有 `mobilePageId`）：被控端取该任务当前这一轮的发起设备。它是电脑控制端、在线且声明了能力时，只向它推送 `ghosts:remote-preview-open`，载荷为 `{sessionId, pluginId, name, preview}`，`preview` 为 `{url, slot?, reuseExisting?, reload?, pauseWhenHidden?}`。其他情况沿用本机窗口的 `ghosts:preview-open`。推送不排队、不补发，也不发给其他控制端。
- **用户在远程卡片上点击**（带 `mobilePageId`）：插件可在 `url` 之外再给 `computer`，字段同本机打开。控制端声明了能力时，`poll` 的 `preview` 意图多带 `computer: {url, sessionId?, slot?, reuseExisting?, reload?, pauseWhenHidden?}`。有 `sessionId` 时按该会话申请隧道授权，缺省时沿用卡片所属会话。预览仍在卡片所属会话的侧栏打开；打不开且 `url` 是另一个地址时退回 `url`。没声明时去掉 `computer`，只给 `url`。只给 `computer` 而对方不支持时，插件收到 `HOST_NOT_READY`。
- `cindy.preview` 的结果在意图带 `computer` 时多一个 `openedOn: 'computer'`，插件据此写卡片文案。
- 兼容：旧被控端忽略 `computer` 与 `linkedOrigins`，继续用 `url`；省略 `url` 时回 `INVALID_REQUEST`。旧控制端不认识新推送，也不会收到。旧插件不传新字段，行为不变，只是在远程发起的任务里改为在发起的电脑上打开。
- 控制端把推送当作不可信输入：逐字段校验，只接受 http(s) 且不含凭证的地址；本机地址只经网页转发打开，不会直接访问控制端自己的端口。推送须来自同账号设备和当前登录代次，共享任务来源忽略。
- 无界面主机（`apps/host`）登记插件预览地址并允许网页转发，不做定向推送，也不处理带 `mobilePageId` 的打开。
