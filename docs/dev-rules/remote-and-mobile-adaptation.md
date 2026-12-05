# 远程连接与手机端适配

> **读取时机**：修改 device-link 重试/超时/断链恢复或跨设备执行路径之前
> **适用路径**：`packages/{device-link,remote-file-service,maker-remote-ssh}/**`、`apps/desktop/src/main/device-link/**`、`apps/mobile/src/device-link/**`

- **故障半径原则**：被控端一条 relay 服务同账号全部控制端，单 peer 或单请求故障严禁强拆整条共享连接；恢复动作半径必须 ≤ 故障半径，扩大半径须有多控制端零感知用例证明。
- 控制端展示执行端事实（“已收到”≠“已完成”）；SSH/远程路径按实际执行机解析。
- **定时远程选模**：仅调度上下文中的 `setModel` 在本地 Device Link 明确返回 `BACKPRESSURE` 且 `inFlight === false` 时，才在可取消的 500 ms 等待后补试一次。暂停或删除只取消尚未写出的等待；已排进可靠队列且未写出时保留原序号为空占位，已写出的请求继续结算。不重试手动调用、整轮、正文或交付未知的请求。只复用已就绪的链路，不等上线、不重建或换传输；共享模型切换失败后的原模型授权恢复不继承取消的调度上下文。
