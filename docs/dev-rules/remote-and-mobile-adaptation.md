# 远程连接与手机端适配

> **读取时机**：修改 device-link 重试/超时/断链恢复或跨设备执行路径之前
> **适用路径**：`packages/{device-link,remote-file-service,maker-remote-ssh}/**`、`apps/desktop/src/main/device-link/**`、`apps/mobile/src/device-link/**`

- **故障半径原则**：被控端一条 relay 服务同账号全部控制端，单 peer 或单请求故障严禁强拆整条共享连接；恢复动作半径必须 ≤ 故障半径，扩大半径须有多控制端零感知用例证明。
- 控制端展示执行端事实（“已收到”≠“已完成”）；SSH/远程路径按实际执行机解析。
