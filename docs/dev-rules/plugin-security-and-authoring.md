# 插件运行时安全与存量兼容（红线）

> **读取时机**：修改 `.cindy` 插件运行时、沙箱、权限、receipt、manifest 或安装布局之前
> **适用路径**：`apps/desktop/src/main/cindy-brain/**`、`apps/desktop/src/main/plugin-*/**`、`packages/plugin-protocol/**`

- **存量插件兼容 = P0**：用户升级后什么都不做，已装/已批准/已启用插件必须照旧可用。新增字段/校验必须提供旧 receipt backfill 迁移与旧布局 fixture 升级测试，不得把“老数据缺新字段”当篡改拒绝。
- 新增运行时插件能力须为跨 Harness 基准能力并进权限投影；改插件基座的 PR 须白名单放行人明确 Approve。
- 插件宿主工具的批准凭据（receipt）须当次读盘校验，优先读目标实例。跨 `await`、执行写入或变更、返回结果及延迟投递时均重新读盘，校验不通过即拒绝。只可在同一无 `await` 的同步段内复用已验明的凭据；禁止跨调用缓存或以 mtime 替代校验。

## 企业 BYOK 模型转发

`byokModelRelay` 仅申请 BYOK 安装授权；引擎须经 `PUT /harnesses` 上报 `available: true`，且生效的 `hostModelRouting.protocols` 包含 `anthropic-messages`。运行时路由整份覆盖静态声明，省略路由时使用静态声明，与普通宿主路由一致。插件拿不到密钥。首版仅支持来源为企业、由企业统一管理且使用 Anthropic Messages 格式的 BYOK 连接；个人自行配置的 BYOK 不在范围内。个人和企业使用的 Cindy AI 模型都不需要这项授权，也不受它控制。以后若扩大适用范围，必须用新的授权说明 key 让用户重新确认，不能沿用现有批准。需要配对企业 BYOK 时，生效的路由须省略 `providers` 或在名单中包含 `byok`。`byok` 只是供应商筛选条件，不代替批准、组织或模型授权，也不授予调用个人自定义供应商或 xAI 的资格。不能逐个列企业 BYOK ID，显式空数组仍会被拒绝。

`harnesses[].byokModelRelay` 单列安装和更新批准，只对声明且 receipt 明确记录的引擎有效。复用实时企业来源判定，只认非 root 的当前企业市场安装或明确的当前企业 Forge 自测；不把 legacy 或普通引擎批准移作授权。企业 BYOK 密钥仅在 Main 向目录指定的 HTTPS 上游注入。回环连接持有的是包装进程生命周期内的临时通行凭证，不能换取真实密钥，也不是通用 HTTP 代理。拒绝其它组织，并将请求模型改写为任务当次获准的模型；第一版不支持在其它电脑上执行（含供应商分享借用）。对本机任务的同账号远程操作与共享访客输入走现有任务权限，始终以本机当前账号复核企业 BYOK 模型授权；没有存量迁移。不变更 Node 插件同系统用户权限的既有信任模型。统一的宿主模型路由环境变量、撤销和兼容性见 [插件引擎协议](protocol-compatibility.md#本机企业-byok-模型转发)。
