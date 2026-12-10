# 客户端日志上报与脱敏（红线）

> **读取时机**：修改客户端日志采集、脱敏、上报、崩溃补传或手机诊断卡之前
> **适用路径**：`apps/desktop/src/main/log-upload/**`、`apps/desktop/src/main/{logger,lifecycle}.ts`、`apps/desktop/src/shared/{mainLogRecordFormat,logUpload,logRetention}.ts`、`apps/mobile/src/debug/{mobileDebugLog,mobileDebugRecord,mobileDebugFiles,diagnosticEvents}*`、`apps/mobile/src/session/PhoneDiagnosticCard.tsx`

- **记录边界**：续行必须前置空格转义，且读侧仅信任第 0 字节为格式哨兵的文件（防止日志正文伪造放行头）。
- **白名单只收不放（deny-by-default）**：未知来源一律丢弃，`console` 永不放行；含用户内容的子 scope 拆出精准白名单，绝不整根放行。
- **脱敏只增不减且顺序敏感**：`proxy` 日志须逐标量字段白名单重建，不原样搬 `msg`/`body`。
- **授权与单区烘焙**：状态不可读按 `unknown` 保留待补传标记不清空；手动上传不读崩溃开关；日志目标仅构建期单区注入并运行期交叉校验 region。

## 手机诊断日志

- 日志后台只接收白名单投影，上传不得读取详细 Debug 文件。发送给电脑任务属于用户主动导出，不是日志后台的另一条通道。
- `request_phone_diagnostic_logs` 只在本机当前任务请求：目标限声明 `phone-diagnostics-v1`、发来当前消息且正在查看该任务的同账号手机；共享任务访客、受限控制端、远程任务与插件不支持。工具立即返回，不等待上传；只有用户每次在手机卡片上点「上传」才发送，拒绝、掉线或旧版本不发送。
- 只打包用户所选时间段内 `cindy-debug/` 中已落盘且经 `mobileDebugRecord.ts` 脱敏的完整记录，不读其他文件。压缩包作为普通附件发回该任务，优先直连，否则用普通附件云中转，不进日志后台；到达后供该任务的 Agent 和模型读取。缓存压缩包发送结束即删，冷启动清理残留。改变触发条件、接收方、读取范围或传输路线须经维护者确认。
