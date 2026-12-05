# 远程桌面连通性

- DeviceLink WSS 负责授权信令与控制。WebRTC 承载媒体和输入，视频不可用时保留 JPEG 兜底；文件传输走独立的数据连接，失败时仍可回退对象存储。
- ICE 线路由服务端策略和观看端按设备保存的偏好决定。地区组、自动／直连／中转、租约内切换和新旧端兼容见 [TURN 地区组协议](protocol-compatibility/remote-desktop-turn-regions.md)。文件传输仍使用平坦配置，不参与选组。
- API 凭证留在 Desktop Main 或 Mobile 原生侧；只有通过 URL 和有效期校验的短期 TURN 凭证可跨媒体桥。它不能授权远程输入或业务 API，不嵌入静态 HTML、不落盘、不写日志。
