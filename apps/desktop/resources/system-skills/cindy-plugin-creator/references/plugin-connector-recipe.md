## 7.5 从 MCP 或 CLI 制作连接器

已有可用的 MCP 服务或 CLI 时，先从发布者的声明、作者文档或目录元数据收集精确端点、工具名、参数和连接方式。调用 `ghost_forge_scaffold`，传 `template: "connector"` 和下面的 `connector` 元数据。Forge 会展示实际生成的草案和出处。用户在 Cindy 确认后，Forge 才写入独立作者目录。

| 来源 | 可直接生成的适配方式 | 凭证交接 |
| --- | --- | --- |
| `kind: "mcp"` | 给出公开 HTTPS Streamable HTTP `endpoint`，支持 JSON 或在本次响应结束的 SSE。填写已知工具目录，不接管全局 MCP。 | Host 按声明注入请求头或通过 OAuth 授权，生成的插件代码看不到凭证。 |
| `kind: "cli"` | 给出工作目录内自包含的 CommonJS CLI 适配器 `bundle.path` 和对应 `bundle.sha256`。适配器实现 §4.12.1 的逐行 JSON-RPC，逐条处理作者声明的方法。 | Host 通过批准的 Node 绑定为本次方法注入 `request.cindy.secrets.api_key` 或 `access_token`。使用可信、审查过的适配器。 |

每条 `tools` 声明携带 Cindy 工具名 `name`、用途 `description`、对象 JSON Schema `inputSchema`，上游工具名或 RPC 方法不同时填写精确 `target`。连接器只调用这些方法。选择具体工具用于当前用途，不填写通用命令或任意转发方法。

`evidence` 及 `auth.evidence` 分别标明工具／来源与授权资料的出处。每项填写 `kind`（`declaration`、`documentation` 或 `metadata`）与 `reference`（公开 HTTPS 文档或作者文件名及小节）。不同来源的作者材料可以在该项指向同一份结构化记录，使草案中的字段都可追溯。

- `auth.kind: "none"` 需要出处明确说明不使用凭证。
- `auth.kind: "api-key"` 只声明如何交接。HTTPS MCP 依据来源填写 `header` 和 `scheme`（`raw` 或 `bearer`）。CLI 适配器使用已声明方法的 Node 凭证绑定。
- `auth.kind: "oauth"` 使用 Host 现有的 PKCE 客户端。给出文档明确支持的 `authorizeUrl`、`tokenUrl`、公开 `clientId` 和精确 `scopes`。只有材料明确表示不请求 scope 时才填写 `[]`。服务商要求固定回调端口、逗号分隔 scope 或 RFC 8707 resource 时，从同一出处填写 `redirectPort`、`scopeDelimiter` 或 `resource`。CLI OAuth 还需要已声明的 HTTPS 服务 `endpoint`。这份配方只接受可使用公开客户端的授权，私密 OAuth client secret 不属于配方参数。

缺少可核对的元数据时报告 `missingFields`，向用户核对文档或结构化声明。网址不得携带凭证、查询参数或片段。生成器不查询来源服务、不启动适配器。stdio MCP 使用已有 `node-mcp` 配方；需要动态注册 OAuth 客户端、独立 SSE 订阅或非 Node 的 CLI 时，先核对 Host 能力并由作者做好适配。

API Key、访问令牌与私密客户端数据只经 Host 的可信连接界面，不能写入聊天、工具参数、适配器、业务返回或日志。CLI 绑定会把短期令牌或手填密钥交给选中的 Node 方法，安装审批会披露这一点。适配器用完即弃，不修改全局环境、不打印或持久化值、不以命令行参数传递凭证。若适配器调用子程序，作者负责绑定已审查的包内程序与固定操作。

生成后沿 §7 校验和打包。用户要求安装时调用 `ghost_forge_install`，按安装回执里的插件标识和命名空间调用 `connect_account`。用只读业务操作确认服务实际可用，再走用户确定的发布目标。公开市场使用 §7.3 的预检和提审，组织发布使用 §7.2。生成草案的确认只授权落盘，安装、连接和提审各自沿用现有授权。

随主机附带的[合成连接器样例](examples/connectors/README.md)包含合法 OAuth MCP、CLI API Key 与缺字段的 OAuth 输入。地址与客户端 ID 只用于本地演练。
