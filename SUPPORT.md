<p align="right">
  <strong>简体中文</strong> · <a href="SUPPORT.en.md">English</a>
</p>

# 使用支持

Cindy 是开源客户端，社区可以帮助确认可复现的问题和改进方向，但不承诺为每个
自定义环境提供一对一排障或商业服务支持。

## 先查什么

- 安装、依赖和开发环境：先看 [README.zh-CN.md](README.zh-CN.md) 和
  [贡献指南](CONTRIBUTING.md)；
- 尚未公开的高风险安全漏洞、真实凭证或可直接利用细节：按照 [SECURITY.md](SECURITY.md) 私下报告（普通缺陷、本机竞态与常规加固直接提公开 issue 或 PR）；
- 普通 Bug：提交 GitHub issue，并提供版本、平台、复现步骤和脱敏日志；
- 功能建议：提交 feature request，说明使用场景和期望结果；
- 使用问题：用「Usage question / 使用问题」issue 模板提问。

请不要在公开 issue、讨论或日志中提交真实用户数据、访问令牌、私钥或内部地址。

## 自动化报错 `xdt-node requires a Node executable on PATH`

这表示 Cindy 桌面进程找不到独立的 Node。该轮前置检查尚未启动。先记下原命令、
工作目录和超时，在隔离的自动化副本中测试，给副本使用无业务副作用的主任务。

- **保留原脚本的 Node 行为**。在安装了 Node 的执行机终端运行
  `node -p "process.execPath"`。用查到的绝对路径替换命令开头的 `xdt-node`，
  按当前系统的 shell 规则引用路径，保留其余参数和引号。例如在 macOS 上，
  `'/实际路径/node' 'scripts/my check.mjs'` 可沿用原工作目录。终端也找不到
  Node 时，这条路径需要先安装独立 Node。版本管理器升级后应重新核对绝对路径。
- **机器上没有独立 Node**。如果原命令只有一个 CommonJS `.cjs` 脚本，脚本
  显式退出且无需完整宿主环境，可在副本中试用
  `cindy-node-script "/脚本的绝对路径/check.cjs"`。需要上下文时使用
  `process.stdin` 流。读取文件描述符 0、使用 `.mjs`、Node 参数或 shell
  表达式的脚本应采用上面的独立 Node 路径。

**回验**：在副本中让探针读取 stdin 的 `runId` 并写入临时标记；分别让它以
0 和 2 退出，各触发一轮。核对标记属于本轮，退出 0 时主任务执行，退出 2
时显示跳过且主任务未执行。再用原脚本测试其放行和跳过条件，通过后才迁移原任务。
