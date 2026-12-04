# 客户端日志上报与脱敏（红线）

> **读取时机**：修改 `apps/desktop/src/main/log-upload/**`、`main/logger.ts` 或崩溃补传逻辑之前
> **适用路径**：`apps/desktop/src/main/log-upload/**`、`apps/desktop/src/main/{logger,lifecycle}.ts`、`apps/desktop/src/shared/{mainLogRecordFormat,logUpload,logRetention}.ts`

- **记录边界**：续行必须前置空格转义，且读侧仅信任第 0 字节为格式哨兵的文件（防止日志正文伪造放行头）。
- **白名单只收不放（deny-by-default）**：未知来源一律丢弃，`console` 永不放行；含用户内容的子 scope 拆出精准白名单，绝不整根放行。
- **脱敏只增不减且顺序敏感**：`proxy` 日志须逐标量字段白名单重建，不原样搬 `msg`/`body`。
- **授权与单区烘焙**：状态不可读按 `unknown` 保留待补传标记不清空；手动上传不读崩溃开关；日志目标仅构建期单区注入并运行期交叉校验 region。
