# cindy-updater 高风险模块（红线）

> **读取时机**：修改自动更新服务或统一下载器传输/重试/超时逻辑之前
> **适用路径**：`apps/desktop/cindy-updater/**`、`apps/desktop/src/main/downloader/**`、`apps/desktop/src/main/update*.ts`

修改自动更新链路或下载器前必须先取得仓库维护者明确确认（#10938）。
