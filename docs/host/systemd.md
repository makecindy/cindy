# cindy-host：systemd user unit 安装与运行

`cindy-host` 是长期运行的 Agent runtime。它不依赖任何客户端连接：关闭浏览器与
`cindy-desktop` 后，host 仍持有会话、存储与 Agent 生命周期。

单元文件：[`apps/host/cindy-host.service`](../../apps/host/cindy-host.service)。

## 前置条件

1. 要运行任务，先用 [`cindy-host login`](README.md#快速开始) 登录。登录命令与单元应使用同一个资料目录。
2. 本机存在可用的 Node 与 pnpm，仓库依赖已安装（`pnpm install`）。
3. `cindy-host` 自己会取得 `<dataDir>/cindy-host-runtime-<owner>.lock.db` 的独占锁；
   同一 profile 的第二个 host 会以 `runtime.state=blocked` 启动失败，不会成为第二个 runtime。

## 安装

```bash
mkdir -p ~/.config/systemd/user
cp apps/host/cindy-host.service ~/.config/systemd/user/
# 无头/无自动登录会话的机器必须启用 linger,否则重启后无人登录时 cindy-host 不自启(#13531)。
loginctl enable-linger "$USER"
systemctl --user daemon-reload
systemctl --user enable cindy-host
systemctl --user start cindy-host
systemctl --user status cindy-host
```

`enable` 只是把单元挂到 user manager 的 default.target,而 user manager 默认**在该用户首次
登录时才启动**。无头云主机或没有图形自动登录会话的机器重启后无人登录,user manager 不启动,
cindy-host 也就不会被拉起——实例「运行中」但设备持续离线(#13531)。`loginctl enable-linger`
让 logind 在开机时即为该用户启动 user manager,单元无需登录即可自启。`Restart=always` 只覆盖
启动后的崩溃,补不了「开机未拉起」。启用 linger 提示权限不足时由管理员执行
`loginctl enable-linger <用户名>`;移除自启后如需还原可 `loginctl disable-linger <用户名>`。
有图形自动登录会话的机器会因登录会话拉起 user manager,表现可能正常,但仍建议启用 linger
以免登录会话缺失时退化为重启后离线。

调试日志：

```bash
journalctl --user -u cindy-host -f
curl -s http://127.0.0.1:3456/health
```

停止与移除：

```bash
systemctl --user stop cindy-host
systemctl --user disable cindy-host
rm ~/.config/systemd/user/cindy-host.service
systemctl --user daemon-reload
```

## 必须按安装位置修改的字段

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `WorkingDirectory` | `%h/development/cindy` | 你的 checkout 绝对路径 |
| `ExecStart` | `/usr/bin/env pnpm start-host` | 建议改成绝对路径，避免 systemd 的 PATH 与登录 shell 不同 |
| `Environment=CINDY_HOST_REGION` | 注释掉 | 从 checkout 运行（本单元的 `ExecStart`）时选择版本：`cn` 或 `global`，不写按 global。安装的 Host 发布包按区域各一个，版本在构建时定死，不需要这一行；写了而且和包的版本不同，Host 拒绝启动（`HOST_REGION_MISMATCH`）。装国内版包的，删掉这一行或写 `cn` |
| `CINDY_HOST_DATA_DIR` | 注释掉 | 指定后直接使用该目录，等价于 Desktop 的 `XDT_USER_DATA_DIR` |
| `CINDY_HOST_OWNER` | 注释掉 | 资料目录里有多个账号数据库时，用它明确选择账号。它不能替代登录。 |
| `CINDY_HOST_DEVICE_NAME` | 不设置 | Host 上报的默认设备名；未设置或只有空白时为「主机名 · Cindy Host」。用户在设备设置里手动改名始终优先。 |

云主机镜像的用户单元另有可选的
`EnvironmentFile=-/etc/cindy-cloud-host/device-name.env`：交付引导在启用 Host 前将用户开通时起的
名字安全写入该文件，作为 `CINDY_HOST_DEVICE_NAME` 传给 Host。文件缺失时，仍可按原方式在
单元里设置 `CINDY_HOST_DEVICE_NAME`；两者都没有时保持主机名回退。该配置只改变 Host 上报的
默认名，不覆盖用户已经手动设置的设备名。见[云端 Cindy 的设备名缺口](cloud-cindy-status.md#剩余缺口)。

`Restart=always` + `RestartSec=3` 保证崩溃后自动恢复；`KillSignal=SIGTERM` 让 host
先释放 runtime 锁并关闭数据库。`StartLimitIntervalSec=0` 关闭启动频率限制，避免
反复崩溃时限流把服务永久停在 failed。

## 当前边界（未完成项）

- 尚未登录的空资料目录也可启动，`/health` 可用，但账号运行时和存储尚未就绪。无图形 Linux 的
  实机验收进度见[云端 Cindy 验收结果](cloud-cindy-status.md)。
- 本单元用于 Linux 用户服务。macOS 用 [LaunchAgent](launchd.md)，Windows 的服务或启动项仍在设计。
  后台作为独立进程运行，`cindy-desktop` 不托管这个进程，也不自动拉起第二个实例。
