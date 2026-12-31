# cindy-updater 高风险模块（红线）

> **读取时机**：修改自动更新服务或统一下载器传输/重试/超时逻辑之前
> **适用路径**：`apps/desktop/cindy-updater/**`、`apps/desktop/src/main/downloader/**`、`apps/desktop/src/main/update*.ts`

修改自动更新链路或下载器前必须先取得仓库维护者明确确认（#10938）。

## Mac 小更新包

更新清单的 `app.hotfix` 可以带 `parts`，指向一份小更新包清单（产物说明见 [environment-setup.md](environment-setup.md)）。没有 `parts`、不是 Mac、要换芯片版本，或上次安装这个版本没有完成时，照常下载整包。

- **整包始终在渠道上。** 小更新包用不了时，同一次检查里改下整包。断网、服务器出错或磁盘写满时不改下整包，留着已下载的部分等下次检查；断网和服务器出错连续三次后改下整包。
- **三道核对。** 用装着的文件之前先核对正文的校验值，拼好每个文件后核对整个文件，最后对整个应用跑签名检查和后台完整性检查。前两道对不上就下载那一块，仍不对或最后一道不过就下整包。安装脚本和启动时原有的检查不变。
- **不动装着的应用。** 正在运行的 Cindy 只读不改、不加锁；拼装在 `updates/` 里进行，全部核对完才显示可以安装。
- 代码：`updatePartsCore.ts`（比对和拼装）、`updateParts.ts`（下载、核对、退回整包）、`updateScriptMacOS.ts`（换上拼好的应用）。
