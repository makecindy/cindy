# 自动 Code Review 口径

不重复 `client-ci` 已拦截的机械门禁（`check:engineering-guards`、`check:test-hygiene`、`db:validate`、`check:i18n*`、`check:endpoints`、`check:design-colors`、`typecheck`、`DCO`）。先用 `docs/dev-rules/rule-index.md` 定位命中的领域判断规则。

## 严重度映射
- 仓库 **P0**（红线/崩溃/数据丢失/跨平台失效/安全/存量插件破坏）→ 评论标 `P1`（阻断合并）
- 仓库 **P1**（明显 bug/规范违反/影响面遗漏）→ 评论标 `P2`（本次必须修）
- 仓库 **P2**（可选优化/风格偏好）→ **不上报**（服务器通道共享容量真实缺陷除外）

## 重点审阅机器查不到的部分
1. 跨端 wire 兼容与自建中转同步（`docs/dev-rules/protocol-compatibility.md`）。
2. device-link 恢复动作的故障半径是否 ≤ 故障来源（单 peer 故障不得强拆共享 relay）。
3. 存量插件升级兼容与 backfill 路径（P0 红线，缺旧布局回归用例即阻断）。
4. 数据库 Schema 变更克制（真实读写闭环、无法运行期替代）与 `PRAGMA temp_store` 顺序。
5. 四引擎（含 `acp`）全链路身份保留、后端准入、跨端收藏 wire `'cc'` 兼容。
6. 服务器通道与读取/轮询累计压力（按真实调用链评估，不凭直觉要求新建限流/CI）。
7. 罕见极端时序、仅降级不损数据的边界（#5143）只登记说明，不要求加复杂持久化/重试机制。
8. **异常吞咽与本机可排查性**（[通用工程规范](docs/dev-rules/engineering-conventions.md) §1、§2）。在丢失根因的边界无痕吞错或把 `Error` 拍扁为裸 `err.message` 写日志，按 `P2` 报告（规范违反，本次必须修）。敏感上下文只记固定操作名、失败阶段与受控诊断码，禁止要求保留原始异常。可选文件 `ENOENT`、主动 `AbortError`、正常取消或探活可免 `warn`/`error`。轮询、心跳和重连按状态跳变记录，持续同类失败可抑制或汇总。普通上下文中间层保留 `cause` 且明确由上层记录时，免重复记录。

## 评审环境限制
仅静态阅读（无依赖、浅历史 100 commits）；拿不准宁可不报。中文 PR 用中文，英文 PR 用英文。
