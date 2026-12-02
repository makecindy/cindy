# 远程桌面 TURN 地区组

> 通用规则见[跨端协议兼容](../protocol-compatibility.md)。ICE、视频和文件传输的入口见[远程桌面连通性](../remote-desktop-connectivity.md)。

## 凭证与信令

- Desktop 和 Mobile 的视频观看端、Desktop 被控端各自通过已有认证请求 `GET /api/device-link/ice-servers?peerDeviceId=…`。观看端使用已连接目标的设备 ID；被控端只使用通过授权和租约校验的对端身份。两端编码查询参数。CIS 登录浏览器的会话标识不是设备 ID，保留原查询。文件传输不传该参数，继续使用原平坦解析器。
- 服务端可在 `{ iceServers, expiresAt }` 上追加 `iceServerGroups: [{ region, indexes }]`。索引从 0 开始；一至两组共同覆盖返回清单中的全部节点，上限四节点。组名长 1–32 字符，以小写字母或数字开头，后续可含连字符。畸形或重叠的分组不能解释成平坦清单。两端各自校验 URL 和有效期，只给一个媒体 peer 一组凭证；同组内保留 STUN、TURN UDP、TURN TCP 及 `turns:` TCP，不强制中转。
- 新被控端以 `iceRegion: true` 和现有 `trickleIce: true` 声明支持地区协商。观看端可在已有的 `offer` 上带 `iceRegion: string`，绑定 `lease` 和 `attemptId`。被控端按名称从本地 API 回应选组，不信任对端声明的索引、任意节点或设备 ID。若地区不在本地有效响应中，走直接连接和原公共 STUN；不试其他地区，也不把未标记的 TURN 清单当成该地区。信令新增的路由信息只有地区名；SDP 和候选仍走原路径。URL、短期密码、IP 与 SDP 不进入新诊断。

## 恢复与兼容性

- 观看端在一份租约中保留地区选择，但每次媒体 attempt 独立取得凭证。Mobile 连接或换显示器时的预取只交给同一设备、同一租约上的一个 attempt；使用时重新检查有效期。设置和换显示器保留组次，关闭或换租约清除计划。
- 只有当前首选收到 answer 后尚未播放，并遇到媒体传输失败或建连超时，才能请求备用。先关闭观看端旧 peer；在已有 `ice` 上发送 `retire: true, after: 0, candidates: []`，经同一授权与旧 `attemptId` 只关闭被控端旧 peer。收齐同一 attempt 返回的 `complete: true, next: 0, candidates: []` 才允许探测备用。未收到关闭确认不探测备用；没有额外重试器。仍由原浏览器或 iOS 接收器执行 1/3/8 秒退避，保留截图、控制权、既有捕获授权及其它业务通道。Wayland Portal 同一租约保留已授权的捕获流。短暂断开、统计数据或设置变动不直接触发切组。
- 混合客户端版本不发送旧端不认识的选组字段和退休请求。新端遇到分组而对端未协商时仅给本地 peer 首选组；旧端仍按自己的平坦合同使用服务端。服务端无分组时沿用平坦合同；自建中转的认证 404、空配置、非法响应或超时沿用原 STUN 兜底。已选定地区后，缺少匹配组不改用其它地区的 TURN。独立升级兼容；建议先更新被控端，完整分组选择要求两端更新和服务端启用地区组。
- 自建中转按 `pathname` 接收同一 ICE 路由，继续认证后返回 404。已有业务 payload 原样转发，无需更新中转内核、包版本或 relay 帧。iOS 原生桥继续接收 `iceServers` 数组，JS 只给实际解码端发选好的组，无原生模块变更。

## 验证入口

`packages/device-link/src/__tests__/remoteDesktopIceConfig.test.ts` 与 `remoteDesktopViewerMedia.test.ts` 覆盖分组顺序、无公共区域、过期或错误索引、旧端、撤销和晚到结果。Desktop `captureBoundary.test.ts` 验证授权身份、筛组和捕获边界；Mobile `screen.test.tsx` 验证查询和原生桥交付。自建中转按[协议兼容](../protocol-compatibility.md#自建中转同步维护)运行两包测试与 `@cindy/device-link-relay run interop`。端到端探测和真实设备体验分别验收，SDK 单元测试不代替它们。
