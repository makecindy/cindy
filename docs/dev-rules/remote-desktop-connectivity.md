# 远程桌面连通性

- DeviceLink WSS 负责授权信令与控制。WebRTC 承载媒体和输入，视频不可用时保留 JPEG 兜底；文件传输走独立的数据连接，失败时仍可回退对象存储。
- ICE 线路由服务端策略和观看端按设备保存的偏好决定。地区组、自动／直连／中转、租约内切换和新旧端兼容见 [TURN 地区组协议](protocol-compatibility/remote-desktop-turn-regions.md)。文件传输仍使用平坦配置，不参与选组。
- API 凭证留在 Desktop Main 或 Mobile 原生侧；只有通过 URL 和有效期校验的短期 TURN 凭证可跨媒体桥。它不能授权远程输入或业务 API，不嵌入静态 HTML、不落盘、不写日志。
- 自建中转（`@cindy/device-link-relay` 0.6.0 起）在 Cindy 自管 TLS 的 Linux 服务器上可选安装固定版本、校验 SHA-256 的 eturnal 1.12.3，经原 443 提供 `turns:…:443?transport=tcp`，同一 `ice-servers` 响应保留两条公共 STUN；已有 Nginx、手动或应用内中转不装 TURN。临时密码按 eturnal 的 TURN REST 公式 `Base64(HMAC-SHA1(派生密钥, 临时用户名))`，更换算法前须确认中继验证端支持并用真实媒体验证。TURN 与代理各用独立动态用户，读不到信令数据和 TLS 私钥，后端只在隔离的回环命名空间里转发同一服务的分配；安装或运行失败只退回 STUN/JPEG，不影响信令。回归入口为该包的 `test`、`interop:turn` 与 Desktop `selfHostedRelayDeploy.test.ts`。
