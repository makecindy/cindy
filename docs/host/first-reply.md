# 在无桌面的 Linux 上从脚本取得第一条 Cindy 回复

在 Linux x64 上以普通用户运行 Cindy Host。首次账号授权可以在另一台有浏览器的设备上完成。此后，同一系统用户的脚本可以经回环 HTTP 发起普通任务并获取结果。下面使用 Host 的 Codex 引擎、账号可用的 Cindy 模型和 Python 3 标准库。

## 获取并校验 Host

从 [Host package smoke 工作流](https://github.com/makecindy/cindy/actions/workflows/host-release.yml) 选择一个成功的运行。下载 Actions artifact 需要有下载权限的 GitHub 身份。可在已登录 GitHub 的工作机下载，然后把对应区域的 tar 包传到服务器。

以下命令使用[已验收的 global 构建](https://github.com/makecindy/cindy/actions/runs/47092590222)，提交为 `81391a86924e7ad3408f24a81cbe726e818bf3cf`。如果 artifact 已过期，选择另一个运行，按该运行摘要替换提交、包名和 **tar 包** SHA-256。CN 账号选择同区域的包。

```sh
gh run download 47092590222 -R makecindy/cindy \
  -n cindy-host-unversioned-linux-x64 -D host-download
```

在 Linux 服务器上，进入放置 tar 包的目录，校验成功后展开。保留包内目录结构。

```sh
archive=cindy-host-unversioned-linux-x64-global.tar.gz
printf '%s  %s\n' dccc748ee1e83097a19f7e1eab3cedea09651b88d81200d1b936ddaab115fb1e "$archive" \
  | sha256sum --check - && tar -xzf "$archive"
export HOST_CLI="$PWD/cindy-host-unversioned-linux-x64-global/cindy-host"
```

## 首次授权并启动

选择专用的普通系统用户和独立、持久的 profile。Linux Host 通过 `secret-tool` 从已解锁的 Secret Service 读取 Cindy 的加密密钥，然后把账号会话加密保存在 profile 中。首次使用前，在运行 Host 的同一用户会话内确认密钥可读。下面的检查不会打印密钥。

```sh
secret-tool lookup application Cindy xdg:schema chrome_libsecret_os_crypt_password_v2 >/dev/null
```

如果查找失败，先让该用户具备已配置、可解锁且含上述 Cindy 条目的 Secret Service。单独创建 profile 不会初始化系统密钥环。没有密钥环的极简容器尚未通过真实账号验收。

```sh
umask 077
export CINDY_HOST_DATA_DIR="$HOME/.local/share/cindy-server-profile"
mkdir -p "$CINDY_HOST_DATA_DIR"
"$HOST_CLI" login --region=global --no-open
```

`cindy-host login` 不支持邮箱验证码。通过浏览器登录时，可使用 CLI 列出的社交账号（`--method=<登录方式>`）或企业 SSO（`--org=<组织标识>`）。使用手机验证码的条件和步骤见下文。

按 CLI 提示选择该账号支持的登录方式，在浏览器打开它给出的授权链接并完成确认，等待终端报告登录完成。

登录结果只交回运行 `cindy-host login` 的这台机器。浏览器在另一台设备上时，最后一页会打不开，这是正常的。请复制浏览器地址栏里的完整地址（以 `http://127.0.0.1:` 开头），在 60 秒内粘贴回同一个终端，输入内容不会显示。这个地址能登录你的账号，只粘贴到自己的终端，不要发给任何人。

非交互终端可加 `--method=<登录方式>` 选择账号支持的方式，首次批准仍需完成。非交互终端不能粘贴地址，请在本机浏览器完成，或按提示先用 SSH 转发端口。请勿把授权链接或 profile 中的令牌写进 CI 日志。

### 用手机号在 SSH 终端登录

先用 `"$HOST_CLI" login --help` 确认当前构建列出 `--method=phone`。上面的旧版示例包没有这个选项。使用与个人账号同区域的 Host，保留前面的密钥环和 profile 设置。在有交互终端的 SSH 会话中（必要时用 `ssh -t` 分配终端），可用以下命令代替浏览器授权步骤。

```sh
"$HOST_CLI" login --method=phone
```

输入手机号并回车请求短信，再输入短信验证码并回车。输入不会回显。提交验证码前可按 Ctrl+C 取消，已发出的短信可能仍会送达。请勿将手机号或验证码放进命令行、环境变量或脚本。此方式不接受管道输入。登录成功后沿用已有的加密会话，若 Host 已在运行，按提示重启。

仅当认证服务开启手机号登录且无需网页人机验证时，已有账号才能在终端直接完成登录，无需浏览器或扫码。若提示人机验证，在有浏览器的设备上打开提示中的链接，验证后把完整地址粘贴回当前终端，不要分享该地址。遇到注册确认、账号选择、绑定或额外验证，请使用支持该步骤的图形登录入口。组织要求 SSO 时使用 `"$HOST_CLI" login --org=<组织域名> --no-open`，在有浏览器的设备上完成授权。

### 启动 Host

在第一终端保持 Host 运行。第二终端或后续脚本沿用同一用户、`HOST_CLI` 和 `CINDY_HOST_DATA_DIR`。

```sh
"$HOST_CLI" serve
```

## 从脚本运行普通任务

在第二终端运行 `"$HOST_CLI" status --json`。等待 `running` 为 `true`、`runtime.state` 为 `ready`。将仓库中的 [first_reply.py](../../apps/host/examples/first_reply.py) 存到同机。脚本从 profile 读取回环端口和本机 Bearer 令牌。先查看该账号已连接的 Cindy 供应商提供的 Codex 模型 ID，再选择一个运行。真实模型按账号本身的权限和额度执行。

```sh
python3 first_reply.py --list-models
# 设置为上一步列出的一个模型 ID
read -r MODEL_ID
python3 first_reply.py "$MODEL_ID"
```

如果目录为空，请先为此账号启用可用的 Cindy Codex 模型。脚本每次创建新的会话，发送「只回复 OK，不调用工具」。标准错误先给出本次 `sessionId` 和 `clientId`。成功时标准输出为带这两个 ID、`"answer":"OK"` 和 `"terminal":"done"` 的 JSON。

| 退出码 | 脚本观察到的结果 |
| --- | --- |
| 0 | 该输入收到了最终文本 `OK`、前台完成事件以及流结束帧。列模型模式则表示已取得目录。 |
| 1 | Host 拒绝输入，或该输入收到了终止错误、取消终态或中断回执。 |
| 2 | 未能确认预期结果，例如认证失败、超时、断流、仅有入队记录或回答不符合预期。断开客户端后，已经接收的任务可能继续执行。 |

任务完成后，可以保留 Host 供后续脚本使用，或用同一 profile 关闭。

```sh
"$HOST_CLI" stop
```

## 验收范围

2026-12-05 在 Ubuntu 24.04 x86_64 上使用上述 global 成品，从空 profile 经过打包 CLI 的登录、启动、状态查询和停止。首次浏览器批准、系统密钥环、账号服务和模型网关使用隔离的合成测试线路。一次普通 `POST /chat` 在该输入的事件中返回最终 `OK` 和前台 `done`，独立 `/events` 订阅及会话历史也读到了结果。另一条输入受到模型网关拒绝，两个事件流均返回前台 `error`。示例只需读取该次 `/chat` 的响应流。真实第三方登录、生产模型推理和 CN 包仍待独立验收。

手机向 Linux Host 派发普通任务的记录见 [#13803](https://github.com/makecindy/cindy/pull/13803)，基础定时任务见 [#13806](https://github.com/makecindy/cindy/pull/13806)。交互式终端提案见 [#8342](https://github.com/makecindy/cindy/pull/8342)。容器单次评测及其 profile 格式见 [cindy-headless](../../apps/cindy-headless/README.md)。
