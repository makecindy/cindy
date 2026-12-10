# Device Link 传输量与弱网基准

一条命令跑完固定的远程会话（含 2026-12-07 航班弱网暴露的 6 条高流量通道与弱网链路整形），
在控制端套接字上逐帧计量两个方向的 `wireBytes`、`decodedBytes`、`frames`、`retransmitFrames`
与模拟弱网耗时 `simulatedDurationMs`：

```bash
# 完整基线（v1–v5 全部阶段，两种控制端）
TRANSFER_BASELINE_OUT=/tmp/cindy-transfer-baseline pnpm transfer:baseline

# 仅跑 v5 弱网高流量通道阶段（推荐用于弱网 PR 改前/改后快速对照）
TRANSFER_BASELINE_SCOPE=weaknet TRANSFER_BASELINE_OUT=/tmp/cindy-transfer-baseline pnpm transfer:baseline

# 只跑一种控制端 / 自定义压缩倍率（1 = 1:1 实时模拟）
TRANSFER_BASELINE_SCOPE=weaknet TRANSFER_BASELINE_PROFILE=phone \
  TRANSFER_BASELINE_NETWORK_TIME_SCALE=0.02 \
  TRANSFER_BASELINE_OUT=/tmp/cindy-transfer-baseline pnpm transfer:baseline

# 逐项开关能力（见「能力与线束开关」）
TRANSFER_BASELINE_EXTRA_CAPS_PHONE=<能力名> TRANSFER_BASELINE_DROP_TRANSFER=delta \
  TRANSFER_BASELINE_OUT=/tmp/cindy-transfer-baseline pnpm transfer:baseline
```

结果写到 `TRANSFER_BASELINE_OUT`（默认系统临时目录 `<tmpdir>/cindy-transfer-baseline/`）：
`transfer-baseline.json`（机器可读，Schema v6）和 `transfer-baseline.md`（汇总表 + 分通道明细）。
**不要把输出目录指到仓库内，也不要提交任何基准报告产物。**

当前场景版本为 **v5**（`scenario.version = 5`），报告格式版本为 **v6**（`schemaVersion = 6`）。

## 弱网 Profile 与 LinkShaper

`profiles.ts` 除控制端 profile（`phone` / `desktop`）外，还定义网络 profile（`NETWORK_PROFILES`）：

| Network Profile | 模拟 RTT | 单向时延 / 抖动 | 单向带宽上限 | 默认时间压缩倍率 (`timeScale`) | 用途 |
| --- | ---: | ---: | ---: | ---: | --- |
| `loopback` | 0 ms | 0 ms / 0 ms | 不限 | `1` | v1–v4 默认，与历史基线严格可比 |
| `inflight-weak` | 1000 ms | 500 ms / ±50 ms | 28 KiB/s | `0.02`（50× 加速） | 模拟 2026-12-07 机上 Wi-Fi 弱网，v5 默认启用 |

`linkShaper.ts`（`LinkShaper`）包在控制端 WebSocket 上且位于 `WireMeter.tap` **之后**：
- **计量真实性**：入站帧先被 `WireMeter` 记录再进入整形/丢帧管道，因此弱网重传触发的重复帧会真实计入对应通道的 `retransmitFrames` 与 `wireBytes`。
- **加速执行与耗时口径**：链路等待按 `timeScale` 压缩（默认 `0.02`，即 20 ms 墙钟对应 1000 ms 模拟 RTT）；重传间隔同步收紧，但保留 400 ms 下限以避开 200 ms 延迟 ACK。报告中的 `network.simulatedDurationMs` 是阶段开始至最后一帧排定交付时间按倍率换算的估算值，不含末尾静默等待，但会放大处理与重传等真实间隔，不能跨倍率比较。未换算的排定交付时间见 `network.wallDurationMs`。
- **实时运行**：基准请求预算随倍率放宽；图标和资源读各自串行、两组并行，避免大响应把未发出的后台请求堵过客户端的排队上限。实时基准可能耗时数分钟。

## 场景阶段（v1–v5）

新阶段只向后追加，**v1–v4 默认保持与历史完全一致**。

### v1–v4（历史与任务列表核心路径）

| 阶段 | 版本 | 内容 |
| --- | --- | --- |
| `open_long_task` | v1 | 冷打开 10 轮长任务（每轮 5 个命令 + 1 个约 879 KiB 结果） |
| `live_turn` | v1 | 任务页打开状态下跑一轮：文本流 + 5 个工具 + 1 个 1.05 MiB 结果 |
| `reconnect` | v1 | 断网期间被控端跑完一轮短对话，重连补齐 |
| `sidebar_refresh` | v1 | 冷启动控制端读任务列表并预读 5 个任务历史 |
| `live_turn_tool_results` | v2 | 一轮普通大小可见工具结果（含 8 KB 手机预览截断与 `resolvedContent`） |
| `expand_work_groups` | v2 | 展开/收起折叠工作组，再展开含 1.05 MiB 结果的工作组 |
| `live_turn_with_expanded` | v2 | 上述工作组保持展开时再跑一轮 |
| `foreground_list_unchanged` / `_changed`（含 `.rows200`） | v3 | 手机退后台过宽限期后回前台重读列表（30 / 200 行） |
| `reconcile_list_unchanged` / `_changed`（含 `.rows200`） | v3 | 电脑端定时对账重读列表（30 / 200 行） |
| `reconnect_after_prefetch` / `_noskip` | v4 | 首页预读后再重连：保留预读记录 vs 忽略记录重读 5 页 |
| `reconnect_after_long_turn` | v4 | 离线期间完成一整轮带普通工具结果的长轮次后重连补齐 |
| `live_turn_expanded_running` | v4 | 展开运行中工作组后再发布 1.05 MiB 结果 |

### v5（弱网高流量通道覆盖，默认在 `inflight-weak` 下运行）

针对 2026-12-07 航班弱网日志暴露的 6 条高流量盲区通道，在独立被控端上启用纯代码生成、确定性的非空 fixture（零外网依赖、零二进制文件入库，PNG 图标用确定性种子纹理经 `zlib.deflateSync` 构造真实可解析 PNG，避免 gzip 把全零假数据压缩失真）：

| 通道 | 生产处理路径 | 非空确定性 Fixture 形态 |
| --- | --- | --- |
| `maker:schedule:list-sidebar-index-runs` | `dispatch.desktop` `capScheduleSidebarIndexForTunnel` | 518 条 runs（220 未读 + 26 失败/中断 + 2 运行中 + 270 最新会话绑定）与 `inflightRunIds`/`inflightPolicies`，解码约 230 KiB |
| `sidebar-settings:get-project-auto-icon` | `AutomaticProjectIcon` 契约（`parseAutomaticProjectIcon` 校验） | 4 个项目各 1 张 192×192 真实 PNG data URL，单张约 190–200 KiB（共 ~760 KiB） |
| `ghosts:composer-list` | 真实 `createGhostComposerListHandlerCore`（支持 `iconRefs: 1` / `knownIcons`） | 8 个启用 + 1 个停用插件，含工具 schema 与 140×140 PNG 图标，解码约 820 KiB |
| `maker:remote-resources:list` | 真实 `RemoteResourceRegistry` + `registerRemoteResourceHandlers` | `plugins`（8 项含 136×136 PNG 头像，约 774 KiB）+ `teammates`（18 项）+ `bot-groups`（12 项） |
| `device-link:remote-desktop:v1` | 真实 `requestRemoteDesktop` + `RemoteDesktopController` | `{ op: 'capabilities' }` + `{ op: 'screens' }` 轮询（含运行中模拟器屏幕绑定） |
| `maker:model-catalog:read` | 真实 `createControlledModelCatalogReader` | `{ op: 'locations' }`（3 个源）+ 并发后台读 `maker:provider:list`、`maker:list-plugin-engines`、`maker:get-capabilities` |

v5 包含 4 个按冷/温/变更/重传对照设计的阶段（准备阶段 `v5_connect` 单独列出）：

| 阶段 | 内容与对比目标 |
| --- | --- |
| `weak_net_cold_boot` | 冷启动（空缓存、无已知插件图标），完整拉取全部 6 条高流量通道，量化冷启动字节风暴与模拟耗时 |
| `weak_net_warm_unchanged` | 同进程温拉取（被控端状态未变）：对照 `ifNoneMatch` 304 命中与 `screens` 轮询 / model-catalog 读开销 |
| `weak_net_warm_changed` | 被控端最小 1 项变更后温拉取（1 条 schedule run、1 条插件描述但图标未变、1 条 remote-resource）：暴露 `main` 上全量重传成本，同时对照 Desktop `iconRefs` 复用（~6 KiB）与 Mobile 无 `iconRefs` 全量重传（~830 KiB） |
| `weak_net_reconnect_retransmit` | 弱网断链重连后在确定性下行丢帧（`createDropOnceReliableResultRule`）下执行刷新突发，观测真实可靠层重传（`retransmitFrames`）与弱网恢复耗时 |

## 能力与线束开关

| 变量 | 作用 |
| --- | --- |
| `TRANSFER_BASELINE_SCOPE` | `all`（默认）/ `v1` / `lists` / `weaknet` |
| `TRANSFER_BASELINE_PROFILE` | `phone` / `desktop`（默认两者都跑） |
| `TRANSFER_BASELINE_OUT` | 输出目录（必须位于仓库外，默认系统临时目录） |
| `TRANSFER_BASELINE_NETWORK` | 为 v1–v4 指定网络 profile（`loopback` 或 `inflight-weak`，默认 `loopback`；v5 固定使用 `inflight-weak`） |
| `TRANSFER_BASELINE_NETWORK_TIME_SCALE` | 覆盖 `LinkShaper` 时间压缩倍率，范围 `(0, 1]`（例如 `1` 为实时模拟） |
| `TRANSFER_BASELINE_RICH_FIXTURES=1` | 可选让 v1–v4 的宿主也启用非空弱网 fixture（默认 `0` 保持 v1–v4 历史可比） |
| `TRANSFER_BASELINE_REALISTIC_ROWS=1` | 任务列表行填充所有 `sessions` 列并带标签 |
| `TRANSFER_BASELINE_PHONE_STOP_RETAIN=0` | 手机退后台不保留结果缓存 |
| `TRANSFER_BASELINE_PMD_HOST=0` / `_CONTROLLER=0` | 关闭对应侧 `permessage-deflate` |
| `TRANSFER_BASELINE_EXTRA_CAPS` / `DROP_CAPS` / `EXTRA_HELLO_CAPS` / `DROP_HELLO_CAPS` / `DROP_TRANSFER` | 追加/移除声明能力或逐请求 `transfer.*` 字段（加 `_PHONE` / `_DESKTOP` 后缀仅作用于单侧） |
| `TRANSFER_BASELINE_TRACE` | 逗号分隔阶段名（或 `*`），在 JSON 中保留逐条消息时间线 |

## 自检与单元测试

- **基准内置自检**：`transferBaseline.bench.ts` 每次运行先写出 JSON/Markdown，再校验 `selfChecks`（含 v5 全部 6 条通道的非空字节下限、温拉取 304 命中、变更后 `iconRefs` 差异、以及重连阶段的真实 `retransmitFrames >= 1`）。
- **快速单测（无真实睡眠，走 `vi.useFakeTimers()`）**：
  ```bash
  pnpm --dir apps/desktop exec vitest run src/main/device-link/__tests__/transferBaselineWeakNet.test.ts
  ```
- **仅校验计量器重传归因（内存套接字）**：
  ```bash
  pnpm --dir apps/desktop exec vitest run --config vitest.transfer-baseline.config.ts -t 'wire meter attributes'
  ```
