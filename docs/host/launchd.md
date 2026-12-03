# cindy-host：macOS 登录自启与运维

使用 [LaunchAgent 模板](../../apps/host/app.cindy.host.plist) 让 `cindy-host` 在 macOS
用户登录后启动。关闭客户端或终端，后台仍继续运行。macOS 用户退出登录后，服务随登录会话结束。

## 准备

- 在运行后台的 macOS 用户已登录图形桌面时安装。使用该用户的 `gui/<uid>` 域，以便后台的
  Electron 凭据辅助进程访问登录钥匙串。无需 `sudo`。钥匙串仍须可用，已有的访问授权照常生效。
- 模板从源码运行，使用与 `pnpm start-host` 相同的入口。先完成
  [依赖和源码验收准备](cloud-cindy-status.md#从源码验收时的准备)。使用重启后仍保留的源码、资料和
  日志目录，例如用户主目录下的专用目录；避开 `/private/tmp`。
- 新实例使用单独的资料和配置目录。同一份资料只运行一个后台实例。使用
  [同一份配置运行登录和运维命令](#用同一配置运行命令)，让 CLI 和服务读取同一个实例。

## 安装

在源码根目录复制模板，准备专用目录。下面的变量也用于后续命令。

```bash
state="$HOME/Library/Application Support/CindyHostService"
domain="gui/$(id -u)"
service="$domain/app.cindy.host"
plist="$HOME/Library/LaunchAgents/app.cindy.host.plist"

mkdir -p "$HOME/Library/LaunchAgents"
install -d -m 700 "$state" "$state/profile" "$state/app-data" "$state/logs"
cp -n apps/host/app.cindy.host.plist "$plist"
```

编辑上面的 `plist`，替换模板中的绝对路径占位符。LaunchAgent 不会读取日常 shell 的启动文件，
plist 中的 `~` 和 `$HOME` 也不会展开。

| 字段 | 填法 |
| --- | --- |
| `ProgramArguments` 的第一项 | 已安装的 Node 可执行文件的绝对路径。剩余参数使用源码入口。 |
| `WorkingDirectory` | Cindy 源码根目录的绝对路径。 |
| `EnvironmentVariables` | `PATH` 填运行所需的工具目录。`CINDY_HOST_DATA_DIR` 和 `CINDY_HOST_APP_DATA_DIR` 分别指向准备好的 `profile` 和 `app-data`。`CINDY_HOST_REGION` 选 `cn` 或 `global`。`CINDY_HOST_PORT=0` 由系统分配回环端口，也可以填空闲的固定端口。 |
| `StandardOutPath`、`StandardErrorPath` | 各自指向已建好的 `logs` 目录下的文件。 |

保存后先运行 `plutil -lint "$plist"`。

## 用同一配置运行命令

在同一个终端定义下面的 `host_cli`。它从 plist 读取 Node、源码路径、资料目录、应用配置目录和区域。
首次登录前先填好这些字段。直接运行通用登录命令会按当前终端的环境选择资料目录。

```bash
launchagent_value() {
  /usr/bin/plutil -extract "$1" raw -expect string -o - "$plist" || {
    printf '无法读取 plist 字段 %s。\n' "$1" >&2
    return 1
  }
}

host_cli() (
  source_dir=$(launchagent_value WorkingDirectory) || exit 1
  node_bin=$(launchagent_value ProgramArguments.0) || exit 1
  profile_dir=$(launchagent_value EnvironmentVariables.CINDY_HOST_DATA_DIR) || exit 1
  app_data_dir=$(launchagent_value EnvironmentVariables.CINDY_HOST_APP_DATA_DIR) || exit 1
  region=$(launchagent_value EnvironmentVariables.CINDY_HOST_REGION) || exit 1

  if [ ! -d "$source_dir" ] || [ ! -x "$node_bin" ]; then
    printf '%s\n' '请检查 plist 指定的源码目录和 Node 路径。' >&2
    exit 1
  fi
  if [ ! -d "$profile_dir" ] || [ ! -d "$app_data_dir" ]; then
    printf '%s\n' '请先创建 plist 指定的资料目录和应用配置目录。' >&2
    exit 1
  fi
  case "$region" in
    cn|global) ;;
    *) printf '%s\n' '请在 plist 中选择 cn 或 global。' >&2; exit 1 ;;
  esac

  cd "$source_dir" || exit 1
  CINDY_HOST_DATA_DIR="$profile_dir" \
  CINDY_HOST_APP_DATA_DIR="$app_data_dir" \
  CINDY_HOST_REGION="$region" \
    "$node_bin" --import tsx --import ./apps/host/src/loaders/register-raw.mjs \
    apps/host/src/main.ts "$@"
)
```

新实例需要登录时，在首次加载服务前运行 `host_cli login`，再在浏览器确认。
指定登录方式或企业账号时，把[登录流程](README.md#快速开始)里的参数交给 `host_cli login`。

## 加载

登录后加载服务。以后用户每次登录 macOS，`RunAtLoad` 都会让后台启动。进程异常退出时
`KeepAlive.SuccessfulExit=false` 会自动拉起。`ThrottleInterval=30` 让两次自动启动至少间隔
30 秒，所以刚启动就崩溃也要等约 30 秒才恢复。空资料实例在启动后立即被终止，实测
29.9 秒恢复 `/health`。

```bash
launchctl bootstrap "$domain" "$plist"
launchctl print "$service"
```

## 启停和查看日志

- **状态**用 `launchctl print "$service"` 查看进程 PID 和上次退出状态。要看后台运行状态和
  回环地址，运行 `host_cli status --json`。
- **停止**用 `launchctl bootout "$service"`。它卸载当前会话中的任务，防止停止过程中异常退出
  又被拉起。用 `launchctl print "$service"` 确认任务已消失，再执行重新加载。plist 仍在时，
  下一次登录会再次启动。
- **启动**已卸载的任务用 `launchctl bootstrap "$domain" "$plist"`。任务仍已加载、进程因正常退出
  停在原地时，用 `launchctl kickstart "$service"`。
- **改配置**先 `bootout`，修改并用 `plutil -lint` 校验，再 `bootstrap`。
- **日志**见 plist 指定的 `host.stdout.log` 和 `host.stderr.log`，应用日志另在资料目录的
  `logs/`。连续启动失败时，先用 `launchctl print` 看退出状态，再查日志中的路径、区域和凭据错误。

执行 `host_cli stop` 并正常退出后，macOS 服务会保持停止。[Linux 的 systemd
单元](systemd.md)用 `Restart=always`，进程正常退出也会拉起。要停止 Linux 服务，使用
`systemctl --user stop cindy-host`。

macOS 13 及以后，加载时系统可能显示「已添加后台项目」通知。在「系统设置 → 通用 → 登录项」
（较新版本为「登录项与扩展」）中检查「允许在后台」，此项目可能显示为 `node`。关闭后该后台项
将无法运行。见 [Apple 的后台项目说明](https://support.apple.com/guide/deployment/depdca572563/web)。

## 卸载

执行 `launchctl bootout "$service"` 停止并卸载当前任务（已卸载时跳过），再执行
`rm -- "$plist"` 取消后续登录自启。资料、应用配置和日志可在决定不再使用该实例后单独清理。
