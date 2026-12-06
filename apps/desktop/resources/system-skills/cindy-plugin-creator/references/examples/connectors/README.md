# Forge 连接器合成样例

- `mcp-oauth.json` 用静态工具目录和文档化 PKCE 配置声明一个 HTTPS MCP 连接器。模拟服务支持 `initialize`、`notifications/initialized` 和 `tools/call`。
- `cli-api-key.json` 为随包的 `fixture-cli.cjs` 声明固定 RPC 方法。把适配器放在任务工作目录内，使用该文件当前的 SHA-256。它只返回合成业务状态，检查注入凭证是否存在。
- `mcp-missing-oauth.json` 缺少授权端点、令牌端点和 scope。预期 Forge 报出对应字段并且不写文件。

每份 JSON 是 `ghost_forge_scaffold(template: "connector")` 的 `connector` 参数。样例域名使用保留后缀 `.test`，不应连真实服务。测试通过内存响应模拟 MCP、Host 配置与发布处理。
