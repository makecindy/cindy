<!--
PR Title 不是下面的正文标题，而是 GitHub PR 页面最上方的标题。
格式：<type>(<scope>): <简短描述>（scope 可省略）

type：feat / fix / refactor / perf / chore / docs / test / revert / build / ci
示例：docs(readme): 补充本地模式与远程开发说明；fix: 修复登录跳转
-->

## 这次改了什么

### 摘要

<!-- 用大白话说明改了什么，以及为什么改。保持单一目标。 -->

### 变更类型

- [ ] `feat` 新功能
- [ ] `fix` 缺陷修复
- [ ] `refactor` / `perf` 重构或性能优化
- [ ] `docs` / `test` / `chore` 文档、测试或工程维护
- [ ] 其他：

### 范围

- 关联 Issue / 需求：
  <!-- 引用 Issue 前先核实原 Issue 确实描述本次同一故障或需求，不拿无关 Issue 包装必要性。
       来自社区反馈时按 CONTRIBUTING.md「给反馈者署名」添加本 PR 的署名记录，触发共同作者校验与发版贡献墙。仅记录本人同意公开的信息。 -->
- 本 PR 包含：
- 明确不包含：
- 用户可见变化：
- 是否存在 breaking change：无 / 有，说明：

### UI 变化

<!-- 涉及 UI 时附截图或录屏，并注明平台；不涉及则写“不涉及”。
普通 Desktop 界面改动用单页验证截图即可：`pnpm ui:check --changed --theme all`（修旧问题加
`--compare` 出改前／改后对照，改动集中在一个元素时加 `--focus`），再运行 `pnpm ui:check:publish`，
它把截图发到作者 fork 的 `pr-assets/<分支>`，输出本段内容，原样贴到这里：正文只放与改动
相关的并排截图，全量总览只给链接；不要把总览图直接嵌进正文。涉及登录、发送、跨设备等
单页验证覆盖不到的变化，仍附完整 Cindy 截图，只放能说明改动的画面。
公开截图遵循 docs/dev-rules/desktop-development.md 里 PR 截图那一段的隐私原则。 -->

- 引用的设计规范：

<!-- 涉及 UI 时必填：列出本次改动遵循的设计规范章节与约束，并说明如何满足。
规范正本为 docs/design-rules/DESIGN.md。写到具体章节/条款，
如“DESIGN.md §间距与栅格：卡片内边距 16px”。
改动命中 UI 代码路径但确无视觉/交互/文案变化时，写“不涉及：<理由>”；
完全不涉及 UI 则写“不涉及”。CI（pr-design-basis）会在变更命中 UI 路径时
校验本字段，判定逻辑见 scripts/check-pr-design-basis.mjs。 -->

## 怎么验证的

### 自动验证

<!-- 列出实际执行的命令及结果，不要只写“已测试”。 -->

<!-- 如新增或改写测试，请在 PR 正文简明说明覆盖的行为与耗时，勿将测试元信息写进代码注释。 -->

<!-- 「提交前检查」里读写开销那一项的次数和字节写在这里或「手工验证」，回包字节注明是实测还是推导；
     涉及通知时说明是否覆盖突发、持续通知和共用连接上的其他业务。未测的写进「未执行的验证」，
     不要求每个 PR 都做压测。 -->

```text
pnpm ...
结果：
```

### 手工验证

<!-- 不只靠 mock 单测交差：按改动类型写明实际执行的 `ui:check`、Playwright/E2E、真实运行态操作路径、
     性能/内存实测（如 WeakRef+GC / 堆快照前后对比）或跨端核对，并注明平台、账号或环境；不涉及则写“不涉及”。 -->

### 未执行的验证

<!-- 没有执行某项验证时，说明原因；没有则写“无”。iOS／Android 的 Expo 本地验证注明
branch/worktree、Metro 归属与 __DEV__ build label。鸿蒙注明源码版本、HAP 包标识与构建类型、
DevEco/SDK 版本、模拟器或签名真机，以及仍待真机核对的能力。跨端截图逐张注明实际拍摄平台和测试数据来源。 -->

## 风险

### 风险分类

- [ ] 无已知风险
- [ ] SQLite / migration
- [ ] system prompt
- [ ] 协议兼容
- [ ] 权限 / 安全 / 用户数据
- [ ] 存量插件兼容（批准状态 / 指纹 / manifest 校验 / 安装布局 / 包格式）
- [ ] 插件引擎（ACP）与插件模型影响面（新任务 / 模型选择器 / 权限 / 多端 / 引擎枚举分支）
- [ ] 原生层 / fingerprint / OTA
- [ ] 跨平台差异
- [ ] 其他：

### 影响与回滚

- 影响范围：
- 回滚 / 降级方式：

<!-- 命中 SQLite migration、system prompt、协议、原生层、fingerprint/OTA 或跨平台差异时，
必须写清影响和回滚/降级方式；不涉及风险时明确写“无”。

命中「存量插件兼容」时，必须写明「存量插件影响：无」或「有 + 迁移与提示方案」，并说明
基于旧布局的升级用例跑在哪。会让用户已装插件失效或需要重装／重新确认的改动，
需把关人对该影响明确确认；规则见 docs/dev-rules/plugin-security-and-authoring.md 第 5 节。

改动会改变 mobile runtime fingerprint（即触发冷更）时，只需简明写清影响哪些平台、
带来的体验或能力变化（确认是有意原生改动而非误碰指纹），以及未升级旧原生包的兼容／降级表现；
不要求论证冷更不可避免或填写发版节奏建议。冷更 PR 按普通流程审查与合并，可保持 Ready，
不因冷更要求新建讨论 issue 或转为 draft。规则见
docs/dev-rules/mobile-development.md 的「冷更边界」。 -->

### 提交前检查

- [ ] 已运行 `pnpm rules:changed`，并对照 `docs/dev-rules/development-workflow.md` 与 `REVIEW.md` 独立自审完整 diff（引用关联 Issue 时已核实原 Issue 描述同一故障/需求）
- [ ] 每个 commit 都带 DCO 签名（`git commit -s`，见 [DCO](../DCO)）
- [ ] UI 改动已在「UI 变化」注明引用的设计规范章节（不涉及 UI 则跳过）
- [ ] 未提交凭证、令牌或授权文件
- [ ] 已核对受影响的文档，行为变化涉及的旧结论已同步修订（不涉及则无需修改文档）
- [ ] 已完成与改动类型匹配的验证（不只靠 mock 单测：界面/交互、性能/内存、跨端改动已补对应 `ui:check`/E2E/真实运行或实测，无法执行的高相关项已在「未执行的验证」说明原因）
- [ ] 涉及数据读取、通知后刷新、界面频繁写入或常驻视图/热路径时：已核对同文件既有写法与近期性能/内存修复历史（避免常驻组件 `useCallback` 闭包链与刷新整表重建，见 `docs/dev-rules/desktop-development.md`、`mobile-development.md`），修复泄漏/性能回归已同步补回归测试或护栏；已在「怎么验证的」写明每个用户动作和每次通知触发的 list/扫描/IPC/写事务次数（读远程数据再写远程调用次数和回包字节）以及隐藏或卸载后是否停止（见 `docs/dev-rules/engineering-conventions.md`、`server-channel-review.md`）
- [ ] 如用户操作、界面入口或报错发生变化，已同步 `apps/docs` 或说明自动同步会从哪些来源更新。
