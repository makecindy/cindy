# 任务中的插件场景推荐

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)。

`ghost.json` v3 可选声明 `linkHosts`，含 1–32 个精确 hostname。解析做 IDNA、大小写和
单个尾根点规范化，并拒绝通配、IP、localhost、URL、路径与端口。历史 v3 清单中的原始字段仍
按旧规则保留，只有合法的发现声明进入匹配。v2 不获得新的声明语义，批准和权限指纹保持原判据。

客户端读取 `GET /api/plugins/catalog/scene-index`，仅传固定 `limit`、服务端游标以及既有客户端
版本及授权头。新端只在拿到完整的 schemaVersion 1 索引后推荐。旧服务明确缺少端点时关闭此
功能，其它市场功能照常。索引绑定市场可见性和实际可交付 release，不作为安装授权。

附件后缀与明确 HTTP(S) 链接只在任务执行电脑解析。完整 URL、hostname、文件名和路径均不参与
索引请求。安装按原市场入口复核当前可见性、release 和现有授权后，由用户确认。任务卡数据只
含市场身份、展示名和 release；不改变消息正文和 Agent 输入。

同账号远控桌面沿既有插件管理资源调用 `management:task-recommendations` 和
`management:mute-task-recommendation`。执行端返回已有卡片，控制端使用该电脑的安装操作回执
和原权限确认内容。共享任务访客及供应商共享连接沿用现有拒绝；旧执行端无对应 action 时不展示。
设备切换使旧读取与等待确认失效。失效推送复用 `maker:remote-resources:changed`，内容只含 collection
和任务标识，不新增通道或手机入口。

跨仓验收以 [scene-wire.v3.json](../../../packages/plugin-protocol/src/__tests__/fixtures/scene-wire.v3.json)
的字节一致快照为准。服务端版本的 SHA-256 为
`43c2a61422f1a845fd9b9007a0fb2291869df3391288c31e2fdc5d9dbcaa2c3e`。
