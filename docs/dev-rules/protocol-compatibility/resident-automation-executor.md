# 自动化执行体状态

> 通用规则见[跨端协议兼容](../protocol-compatibility.md)。

- `maker:schedule:list` 与 `maker:schedule:get` 的返回项追加可选 `lifecycle`（`oneshot` / `resident`）与
  `residentExecutor?: { state, startedAt?, restartCount? }`。`summaryOnly` 列表同样带上这两个字段。
  `state` 取 `starting`、`running`、`restarting`、`unresponsive`、`circuit_open`、`ended`、`stopping`、
  `stopped`、`unknown`，与桌面端的投影一致。
- 旧宿主省略 `residentExecutor`。新控制端对持续运行自动化显示「这台电脑暂不支持查看执行体状态」，
  不根据自动化状态推断执行体正在运行；一次性自动化不显示执行体。
- 旧控制端忽略未知字段，仍按原方式展示自动化。新控制端连接旧宿主时不发送执行体控制请求。
- 控制执行体仍沿用停用、启用与立即运行；手机不新增通道、请求或往返，也不改动数据库迁移。
  桌面窗口的执行体查询走本机 `maker:schedule:resident-*` 通道，不经过跨端协议。
